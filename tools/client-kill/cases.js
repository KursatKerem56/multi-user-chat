// The client-kill scenario, case by case (issue #25).
//
// Each case starts real chat client processes (client/index.js), kills them
// the way issue #25 describes, and checks the server's side through a watcher
// connection in the same room: the room is told, the name is free again, the
// server still answers. It returns { pass, lines }: `lines` is what goes in
// the evidence file.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLIENT = fileURLToPath(new URL('../../client/index.js', import.meta.url));
const HALF_FRAME = fileURLToPath(new URL('./half-frame.js', import.meta.url));
const ROOM = 'lab';
/** How long a check waits for the server. The wait for the room to be told after a
 *  kill uses the runner's --wait-ms instead, which defaults to this. */
export const WAIT_MS = 5000;
/** How long an "idle" victim sits in the room before it is killed (K1, K2). */
const IDLE_MS = 500;
/** K4: how long the chat is watched after the room is told, and the least it must carry. */
const TAIL_MS = 1000;
const MIN_CHAT = 5;

/** Child processes still running, so the runner can kill any that are left. */
export const children = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `check()` is truthy, polling every 10 ms; false after `ms`. */
async function until(check, ms = WAIT_MS) {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}

/** A scripted connection that keeps every message it receives, with its arrival time. */
class Conn {
  #decoder = new FrameDecoder();
  #nextId = 1;
  messages = [];

  constructor(socket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => socket.on('close', resolve));
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      for (const payload of this.#decoder.push(chunk)) {
        const message = parsePayload(payload);
        if (message.type === 'ping')
          this.send({ type: 'pong' }); // the server's heartbeat (#17)
        else this.messages.push({ message, at: performance.now() });
      }
    });
  }

  static async open(host, port) {
    const socket = net.connect({ host, port });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const conn = new Conn(socket);
    if (!(await conn.find((m) => m.type === 'welcome'))) throw new Error('no welcome');
    return conn;
  }

  send(message) {
    this.socket.write(encode(message));
  }

  /** The first { message, at } after index `from` that matches; null after `ms`. */
  async find(match, { from = 0, ms = WAIT_MS } = {}) {
    let found = null;
    await until(() => (found = this.messages.slice(from).find((e) => match(e.message))), ms);
    return found ?? null;
  }

  /** Send a request and return its reply, or null. */
  async request(type, fields = {}) {
    const id = this.#nextId++;
    this.send({ type, id, ...fields });
    return (await this.find((m) => m.id === id))?.message ?? null;
  }

  async quit() {
    this.send({ type: 'quit', id: 0 });
    await this.closed;
  }
}

/** A connection registered as `name` and in the room. */
async function member(host, port, name) {
  const conn = await Conn.open(host, port);
  const reply = await conn.request('register', { username: name });
  if (reply?.type !== 'ok')
    throw new Error(`could not register ${name}: ${reply?.code ?? 'no reply'}`);
  await conn.request('join', { room: ROOM });
  return conn;
}

/** Start `script` as a child process; its output is collected in `child.output`. */
function start(script, args, name, lines) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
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
  lines.push(`pid ${child.pid} ${name}: ${path.relative(ROOT, script)}`);
  return child;
}

/** A real chat client as `name`, told to join the room. Its stdin stays open:
 *  at the end of its input the client would leave with `quit`, cleanly. */
function startClient(host, port, name, lines) {
  const child = start(
    CLIENT,
    ['--host', host, '--port', String(port), '--username', name],
    name,
    lines,
  );
  child.stdin.write(`/join ${ROOM}\n`);
  return child;
}

function check(lines, ok, what, detail = '') {
  lines.push(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
  return ok;
}

/**
 * Send `signal` to every victim in one loop and wait for them to exit. Each
 * must still be running at the kill and must die by that signal. Returns the
 * moment of the kill and the watcher's message count then, so that only what
 * the room hears afterwards counts.
 */
async function kill(victims, signal, watch, lines) {
  const from = watch.messages.length;
  const at = performance.now();
  const sent = victims.map(
    ({ child }) => child.exitCode === null && child.signalCode === null && child.kill(signal),
  );
  const exits = await Promise.all(victims.map(({ child }) => child.exited));
  let ok = true;
  victims.forEach(({ child, name }, i) => {
    const { code, signal: by } = exits[i];
    const how = by ? `by ${by}` : `with code ${code}`;
    const what = `${signal} to pid ${child.pid} (${name}): it exited ${how}`;
    ok =
      check(lines, sent[i] && by === signal, what, sent[i] ? '' : 'not running at the kill') && ok;
  });
  return { at, from, ok };
}

async function roomTold(watch, name, killed, lines, waitMs) {
  const isLeft = (m) => m.type === 'left' && m.user === name;
  const left = await watch.find(isLeft, { from: killed.from, ms: waitMs });
  const ok = left?.message.room === ROOM && left.message.reason === 'disconnect';
  const detail = left
    ? `${Math.round(left.at - killed.at)} ms after the kill`
    : `no left event after the kill within ${waitMs} ms`;
  return check(lines, ok, `the room was told: left { user: ${name}, reason: disconnect }`, detail);
}

async function nameFree(host, port, name, lines) {
  const probe = await Conn.open(host, port);
  const reply = await probe.request('register', { username: name });
  await probe.quit();
  const ok = reply?.type === 'ok';
  return check(
    lines,
    ok,
    `the name ${name} registers again`,
    ok ? '' : `got ${reply?.code ?? 'no reply'}`,
  );
}

async function serverAnswers(watch, lines) {
  const reply = await watch.request('ping');
  return check(lines, reply?.type === 'pong', 'the server still answers: ping gets pong');
}

/** K1, K2: an idle client in the room dies by `signal`. */
async function killIdle({ host, port, waitMs }, { signal, name, how }) {
  const lines = [how];
  const watch = await member(host, port, `watch-${name}`);
  try {
    const victim = startClient(host, port, name, lines);
    if (!(await watch.find((m) => m.type === 'joined' && m.user === name))) {
      check(lines, false, `${name} joined ${ROOM}`, `not within ${WAIT_MS} ms`);
      return { pass: false, lines };
    }
    await sleep(IDLE_MS);
    lines.push(`${name} sat idle in ${ROOM} for ${IDLE_MS} ms`);
    const killed = await kill([{ child: victim, name }], signal, watch, lines);
    const results = [
      killed.ok,
      await roomTold(watch, name, killed, lines, waitMs),
      await nameFree(host, port, name, lines),
      await serverAnswers(watch, lines),
    ];
    return { pass: results.every(Boolean), lines };
  } finally {
    await watch.quit();
  }
}

/** K3: a client dies while sending a long message: half a frame has gone out. */
async function midMessage({ host, port, waitMs }) {
  const name = 'halfway';
  const lines = ['K3: a client is killed (SIGKILL) while sending a 60 000-character message'];
  const watch = await member(host, port, `watch-${name}`);
  try {
    const args = ['--host', host, '--port', String(port), '--username', name, '--room', ROOM];
    const victim = start(HALF_FRAME, args, name, lines);
    if (!(await until(() => victim.output.includes('ready')))) {
      check(
        lines,
        false,
        `${name} sent half a frame`,
        `not within ${WAIT_MS} ms: ${victim.output.trim()}`,
      );
      return { pass: false, lines };
    }
    lines.push(`${name}: ${victim.output.trim()}`);
    const killed = await kill([{ child: victim, name }], 'SIGKILL', watch, lines);
    const results = [
      killed.ok,
      await roomTold(watch, name, killed, lines, waitMs),
      await nameFree(host, port, name, lines),
      await serverAnswers(watch, lines),
    ];
    // After the pong: the server sends in order, so anything it ever relayed
    // from the dead client would have arrived before it.
    const delivered = watch.messages.some(
      (e) => e.message.type === 'message' && e.message.from === name,
    );
    results.push(check(lines, !delivered, 'the half message never reached the room'));
    return { pass: results.every(Boolean), lines };
  } finally {
    await watch.quit();
  }
}

/** K4: five clients die at the same moment while two others keep chatting. */
async function several({ host, port, waitMs }) {
  const lines = ['K4: five idle clients are killed at once (SIGKILL) while two others chat'];
  const names = ['gone1', 'gone2', 'gone3', 'gone4', 'gone5'];
  const watch = await member(host, port, 'watch-several');
  const chatters = [];
  const timers = [];
  try {
    for (const name of ['chat1', 'chat2'])
      chatters.push({ name, conn: await member(host, port, name) });
    const victims = names.map((name) => startClient(host, port, name, lines));
    for (const name of names) {
      if (!(await watch.find((m) => m.type === 'joined' && m.user === name))) {
        check(lines, false, `${name} joined ${ROOM}`, `not within ${WAIT_MS} ms`);
        return { pass: false, lines };
      }
    }
    let n = 0;
    for (const { name, conn } of chatters) {
      timers.push(
        setInterval(
          () => conn.send({ type: 'say', id: 1000 + ++n, room: ROOM, text: `${name} #${n}` }),
          100,
        ),
      );
    }
    await sleep(300); // the chat is under way
    lines.push('SIGKILL to all five in one loop');
    const all = victims.map((child, i) => ({ child, name: names[i] }));
    const killed = await kill(all, 'SIGKILL', watch, lines);
    const results = [killed.ok];
    for (const name of names) results.push(await roomTold(watch, name, killed, lines, waitMs));
    // Only what arrives once the room has been told counts, and the chat must
    // keep flowing: a message every 100 ms is about 10 per chatter in the tail.
    const told = watch.messages.length;
    const repliesFrom = chatters.map(({ conn }) => conn.messages.length);
    await sleep(TAIL_MS);
    chatters.forEach(({ name, conn }, i) => {
      const relayed = watch.messages
        .slice(told)
        .filter((e) => e.message.type === 'message' && e.message.from === name).length;
      const detail = `${relayed} in the ${TAIL_MS} ms after the room was told`;
      results.push(
        check(lines, relayed >= MIN_CHAT, `${name}'s messages still reach the room`, detail),
      );
      const replies = conn.messages.slice(repliesFrom[i]).map((e) => e.message.type);
      const oks = replies.filter((type) => type === 'ok').length;
      const errors = replies.filter((type) => type === 'error').length;
      const accepted = `${oks} ok, ${errors} error`;
      results.push(
        check(lines, oks > 0 && errors === 0, `${name}'s messages are accepted`, accepted),
      );
    });
    const chatterLeft = watch.messages.some(
      (e) => e.message.type === 'left' && chatters.some((c) => c.name === e.message.user),
    );
    results.push(check(lines, !chatterLeft, 'neither chatter was disconnected'));
    for (const name of names) results.push(await nameFree(host, port, name, lines));
    results.push(await serverAnswers(watch, lines));
    return { pass: results.every(Boolean), lines };
  } finally {
    for (const timer of timers) clearInterval(timer);
    for (const { conn } of chatters) await conn.quit();
    await watch.quit();
  }
}

export const CASES = {
  kill9: (ctx) =>
    killIdle(ctx, {
      signal: 'SIGKILL',
      name: 'killed',
      how: 'K1: an idle client is killed: SIGKILL (kill -9; on Windows, Task Manager "End task")',
    }),
  hangup: (ctx) =>
    process.platform === 'win32'
      ? {
          skip: true,
          lines: [
            'K2: skipped on Windows: there is no SIGHUP to send (closing a console window sends CTRL_CLOSE_EVENT, which a script cannot send)',
          ],
        }
      : killIdle(ctx, {
          signal: 'SIGHUP',
          name: 'hungup',
          how: 'K2: the terminal of an idle client is closed: SIGHUP, which a closing terminal sends',
        }),
  'mid-message': midMessage,
  several,
};

export const CASE_IDS = Object.keys(CASES);
