#!/usr/bin/env node
// Plays one capture scenario of issue #29 with real chat client processes
// (client/index.js), while tools/pcap/capture.sh records the traffic. The
// "remote" clients are the captured ones: with --ns-pid they run in that
// network namespace, behind the delayed link; without it they run here, like
// the "local" ones (the tests do this). One line per step goes to stdout: an
// ISO time, then what happened.

import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { MAX_MISSED_PINGS, PING_INTERVAL_MS } from '../../common/protocol.js';

const CLIENT = fileURLToPath(new URL('../../client/index.js', import.meta.url));
const ROOM = 'lab';
/** How long a step waits for a client's output before the scenario fails. */
const WAIT_MS = 10_000;
/** Characters in the long message: one frame, well under MAX_FRAME_SIZE. */
const LONG = 60_000;
/** coalesce: messages in carol's burst; kill-unread: messages bob never reads. */
const BURST = 30;
const UNREAD = 20;
/**
 * adapter-down: the server drops bob after MAX_MISSED_PINGS unanswered pings,
 * PING_INTERVAL_MS apart (45 to 48 s after bob's last data, DESIGN.md 6.3);
 * wait one interval more than that.
 */
const CUT_WAIT_MS = (MAX_MISSED_PINGS + 2) * PING_INTERVAL_MS;
/** The captured namespace's end of the veth pair, as tools/pcap/capture.sh names it. */
const B_DEV = 'v1';

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text) => console.log(`${new Date().toISOString()} ${text}`);
const pad = (n) => String(n).padStart(2, '0');
// host, port, localHost and nsPid are set from the options at the end of the file.

/** A real chat client as `name`; its stdout and stderr collect in `output`. */
function startClient(name, { remote }) {
  const args = [
    CLIENT,
    '--host',
    remote ? host : localHost,
    '--port',
    String(port),
    '--username',
    name,
  ];
  const child =
    remote && nsPid !== null
      ? spawn('nsenter', ['-t', String(nsPid), '-n', process.execPath, ...args])
      : spawn(process.execPath, args);
  children.add(child);
  child.name = name;
  child.output = '';
  child.stdout.on('data', (d) => (child.output += d));
  child.stderr.on('data', (d) => (child.output += d));
  child.stdin.on('error', () => {});
  child.exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => {
      children.delete(child);
      resolve({ code, signal });
    }),
  );
  return child;
}

const send = (child, line) => child.stdin.write(`${line}\n`);

/** Wait until `check()` is truthy, polling every 10 ms; false after `ms`. */
async function until(check, ms = WAIT_MS) {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}

async function expectOutput(child, pattern, what, ms = WAIT_MS) {
  if (!(await until(() => pattern.test(child.output), ms)))
    throw new Error(`${child.name}: ${what} not seen within ${ms} ms`);
}

async function join(child) {
  send(child, `/join ${ROOM}`);
  await expectOutput(child, new RegExp(`^\\*\\*\\* You joined #${ROOM}\\.`, 'm'), 'the join');
  step(`${child.name} joined #${ROOM}`);
}

async function quit(child) {
  send(child, '/quit');
  return child.exited;
}

async function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    // adapter-down: a cut-off client gives up by itself (its own heartbeat).
    step(`${child.name} had already exited: ${child.signalCode ?? `code ${child.exitCode}`}`);
    return false;
  }
  child.kill('SIGKILL');
  const { code, signal } = await child.exited;
  step(`SIGKILL to ${child.name}: it exited by ${signal ?? `code ${code}`}`);
  return signal === 'SIGKILL';
}

const tc = (...args) => promisify(execFile)('nsenter', ['-t', String(nsPid), '-n', 'tc', ...args]);

/** Drop everything to and from namespace B, but keep its link up. */
async function cutLink() {
  await tc('qdisc', 'add', 'dev', B_DEV, 'ingress');
  try {
    await tc('filter', 'add', 'dev', B_DEV, 'parent', 'ffff:', 'matchall', 'action', 'drop');
  } catch {
    // Kernels without the matchall classifier: a u32 rule that matches everything.
    const match = ['protocol', 'all', 'u32', 'match', 'u32', '0', '0'];
    await tc('filter', 'add', 'dev', B_DEV, 'parent', 'ffff:', ...match, 'action', 'drop');
  }
  await tc('qdisc', 'replace', 'dev', B_DEV, 'root', 'netem', 'loss', '100%');
}

const SCENARIOS = {
  /** Handshake, alice's frames (register = PROTOCOL.md 10's first dump) and a clean close. */
  async 'connect-quit'() {
    const alice = startClient('alice', { remote: true });
    await join(alice);
    send(alice, 'hi');
    await expectOutput(alice, /\] alice: hi$/m, 'the echo of hi');
    step('alice said hi');
    const { code } = await quit(alice);
    step(`alice quit: exit code ${code}`);
    return code === 0;
  },

  /** An idle client killed: its operating system closes the socket (FIN on Linux). */
  async 'kill-idle'() {
    const bob = startClient('bob', { remote: true });
    await join(bob);
    await sleep(500);
    step('bob sat idle for 500 ms');
    return kill(bob);
  },

  /** A client killed with data it never read: its operating system resets (RST). */
  async 'kill-unread'() {
    const bob = startClient('bob', { remote: true });
    const carol = startClient('carol', { remote: false });
    await join(bob);
    await join(carol);
    bob.kill('SIGSTOP');
    step('SIGSTOP to bob: it stops reading');
    for (let i = 1; i <= UNREAD; i++) send(carol, `u${pad(i)}`);
    await expectOutput(carol, new RegExp(`\\] carol: u${pad(UNREAD)}$`, 'm'), 'the last echo');
    await sleep(200);
    step(`carol sent u01 to u${pad(UNREAD)}; bob has not read them`);
    const ok = await kill(bob);
    await quit(carol);
    return ok;
  },

  /** One frame of 60,000 characters, split by TCP into MSS-sized segments. */
  async 'long-message'() {
    const alice = startClient('alice', { remote: true });
    const bob = startClient('bob', { remote: false });
    await join(alice);
    await join(bob);
    send(alice, 'x'.repeat(LONG));
    await expectOutput(bob, new RegExp(`\\] alice: x{${LONG}}$`, 'm'), 'the long message');
    step(`bob printed alice's ${LONG}-character message whole`);
    await Promise.all([quit(alice), quit(bob)]);
    return true;
  },

  /** A burst relayed to bob over the delayed link: frames queue and share segments. */
  async coalesce() {
    const bob = startClient('bob', { remote: true });
    const carol = startClient('carol', { remote: false });
    await join(bob);
    await join(carol);
    const sent = Array.from({ length: BURST }, (_, i) => `m${pad(i + 1)}`);
    for (const text of sent) send(carol, text);
    step(`carol sends ${sent[0]} to ${sent.at(-1)}`);
    await until(() => new RegExp(`\\] carol: ${sent.at(-1)}$`, 'm').test(bob.output));
    const got = [...bob.output.matchAll(/\] carol: (m\d\d)$/gm)].map((m) => m[1]);
    const missing = sent.filter((text) => !got.includes(text));
    const ok = got.join(' ') === sent.join(' ');
    step(
      ok
        ? `bob printed all ${BURST}, in order`
        : `bob printed ${got.length} of ${BURST}` +
            (missing.length > 0 ? `; missing: ${missing.join(' ')}` : '; out of order') +
            `: ${got.join(' ')}`,
    );
    await Promise.all([quit(bob), quit(carol)]);
    return ok;
  },

  /** bob's link is cut: no FIN, no RST; the server's heartbeat drops him. */
  async 'adapter-down'() {
    const bob = startClient('bob', { remote: true });
    const carol = startClient('carol', { remote: false });
    await join(bob);
    await join(carol);
    // Cut a quiet link: once bob has carol's join notice and its ACK is back,
    // the first data after the cut is the server's heartbeat ping.
    await expectOutput(bob, /^\*\*\* carol joined #lab$/m, "carol's join notice");
    await sleep(200);
    step('bob has nothing in flight');
    await cutLink();
    step('cut: everything to and from bob is dropped; the link stays up');
    await expectOutput(
      carol,
      /^\*\*\* bob left #lab \(disconnected\)$/m,
      'bob leaving',
      CUT_WAIT_MS,
    );
    step('carol saw bob leave');
    await kill(bob);
    await quit(carol);
    return true;
  },
};

const usage = `Usage: node tools/pcap/scenario.js <name> --host <addr> --port <n> [--local-host <addr>] [--ns-pid <pid>]

Scenarios: ${Object.keys(SCENARIOS).join(', ')}
  --host <addr>        the server's address for the captured ("remote") clients
  --port <n>           the server's port
  --local-host <addr>  the server's address for the other clients (default 127.0.0.1)
  --ns-pid <pid>       run the remote clients in this process's network namespace
                       (tools/pcap/capture.sh gives it; adapter-down needs it)
Exit status: 0 the scenario's own check held, 1 it did not, 2 bad options.`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'local-host': { type: 'string' },
      'ns-pid': { type: 'string' },
      help: { type: 'boolean' },
    },
  }));
} catch (err) {
  fail(err.message);
}
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (positionals.length !== 1) fail('give one scenario name');
const [name] = positionals;
if (!Object.hasOwn(SCENARIOS, name)) fail(`unknown scenario "${name}"`);
const host = values.host;
if (!host) fail('give --host');
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be an integer 1-65535');
const localHost = values['local-host'] ?? '127.0.0.1';
const nsPid = values['ns-pid'] === undefined ? null : Number(values['ns-pid']);
if (nsPid !== null && !(Number.isInteger(nsPid) && nsPid > 0))
  fail('--ns-pid must be a process id');
if (name === 'adapter-down' && nsPid === null)
  fail('adapter-down needs --ns-pid: it cuts that namespace off');
if (name === 'kill-unread' && process.platform === 'win32')
  fail('kill-unread needs SIGSTOP, which Windows does not have');

let ok = false;
try {
  ok = await SCENARIOS[name]();
} catch (err) {
  step(`failed: ${err.message}`);
}
// Never leave a client process behind, whatever happened above.
for (const child of children) child.kill('SIGKILL');
process.exit(ok ? 0 : 1);
