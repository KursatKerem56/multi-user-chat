// The error-conditions scenario, case by case (issue #26).
//
// Each case drives real processes, as a user or a misbehaving peer would: chat
// clients typed into through stdin (tools/lib/chat-client.js), the raw-frame
// tool of #20 for frames the normal client cannot send, and server processes
// that the runner starts, interrupts and kills itself (server-process.js).
// Expected results come from evidence/errors/README.md.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatClient, sleep } from '../lib/chat-client.js';
import { ServerProcess } from './server-process.js';

const RAW_FRAME = fileURLToPath(new URL('../raw-frame/index.js', import.meta.url));

/** How long to keep listening for output that should NOT appear. */
const QUIET_MS = 400;

/** A Node.js stack trace line, which no error message shown to a user should contain. */
const STACK_TRACE = /^\s+at .+[(\s].*:\d+:\d+\)?$/m;

/** A TCP port nothing is listening on right now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Run the raw-frame tool of #20; resolves { status, output }. */
function rawFrame(host, port, cases) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      RAW_FRAME,
      '--host',
      host,
      '--port',
      String(port),
      '--case',
      cases,
    ]);
    let output = `$ node tools/raw-frame/index.js --host ${host} --port ${port} --case ${cases}\n`;
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (status) => resolve({ status, output }));
  });
}

/**
 * Run the cases in `ids` (default: all) and return
 * { cases: [{ id, title, pass, lines }], files: { name: text } }.
 * `files` are the transcripts and tool outputs to keep as evidence; the server
 * logs are written by the servers themselves into `outDir`.
 */
export async function runErrors({ host = '127.0.0.1', port, outDir, skip = [], log = () => {} }) {
  const results = [];
  const files = {};
  const clients = [];
  const servers = [];
  const keep = (client) => {
    clients.push(client);
    return client;
  };
  const save = (name, text) => (files[name] = text);
  const logPath = (name) => path.join(outDir, name);

  async function runCase(id, title, body) {
    if (skip.includes(id)) {
      results.push({ id, title, pass: null, lines: ['skipped'] });
      log(results.at(-1));
      return;
    }
    const lines = [];
    let pass = true;
    const check = (ok, text) => {
      lines.push(`${ok ? 'ok  ' : 'FAIL'} ${text}`);
      if (!ok) pass = false;
    };
    const note = (text) => lines.push(`     ${text}`);
    try {
      await body(check, note);
    } catch (err) {
      check(false, `could not run: ${err.message}`);
    }
    results.push({ id, title, pass, lines });
    log(results.at(-1));
  }

  /** A one-shot client: no stdin, records how long it ran and its exit code. */
  async function oneShot(name, args) {
    const started = Date.now();
    const client = keep(new ChatClient(name, args));
    client.endInput();
    const code = await client.waitExit(15_000);
    return { client, code, ms: Date.now() - started };
  }

  /** Checks shared by every "cannot connect" case. */
  function connectFailed(check, { client, code }, messagePattern, what) {
    check(code !== 0 && code !== 'still running', `client exited with a non-zero code (${code})`);
    const line = client.out.trim();
    check(messagePattern.test(line), `message says ${what}: ${JSON.stringify(line)}`);
    check(!STACK_TRACE.test(client.out), 'no stack trace');
  }

  /** Have `from` say `text` in its current room, and check that `to` receives it. */
  async function stillRelays(check, from, to, text) {
    const mark = to.mark();
    from.type(text);
    const got = await to.waitFor(new RegExp(`\\] ${from.name}: ${text}\\n`), mark);
    check(Boolean(got), `bob still receives alice's messages ("${text}")`);
  }

  try {
    // ---------------------------------------------------------- inaccessible server

    await runCase('E1', 'Server not running', async (check) => {
      const p = await freePort();
      const run = await oneShot('E01', ['--host', host, '--port', String(p)]);
      connectFailed(
        check,
        run,
        new RegExp(`${host}:${p}: connection refused`),
        '"connection refused"',
      );
      save('E01-server-not-running.txt', run.client.transcriptText());
    });

    // The main server for E2, E5 and E8–E14. Debug level logs every frame, so the
    // log shows what was (and was not) sent.
    const main = await ServerProcess.start({
      port,
      logFile: logPath('server.log'),
      logLevel: 'debug',
    });
    servers.push(main);

    await runCase('E2', 'Wrong port', async (check) => {
      const p = await freePort();
      const mark = main.mark();
      const run = await oneShot('E02', ['--host', host, '--port', String(p)]);
      connectFailed(
        check,
        run,
        new RegExp(`${host}:${p}: connection refused`),
        '"connection refused"',
      );
      check(
        !/connected/.test(main.logSince(mark)),
        `no connection in the log of the server on ${port}`,
      );
      save('E02-wrong-port.txt', run.client.transcriptText());
    });

    await runCase('E3', 'Unknown host name', async (check) => {
      const run = await oneShot('E03', ['--host', 'no-such-host.invalid', '--port', String(port)]);
      connectFailed(check, run, /unknown host "no-such-host\.invalid"/, 'the host is unknown');
      save('E03-unknown-host.txt', run.client.transcriptText());
    });

    await runCase('E4', 'Unreachable host (timeout)', async (check, note) => {
      const run = await oneShot('E04', ['--host', '10.255.255.1', '--port', String(port)]);
      connectFailed(check, run, /timed out after 5 s/, 'the connection timed out');
      const s = (run.ms / 1000).toFixed(1);
      check(run.ms >= 4500 && run.ms < 8000, `gave up after ${s} s (connect timeout is 5 s)`);
      note('the time includes starting Node.js, about 0.3-0.6 s');
      save('E04-timeout.txt', `${run.client.transcriptText()}[ran for ${s} s]\n`);
    });

    // ---------------------------------------------------------------- registration

    await runCase('E5', 'Invalid username', async (check) => {
      const mark = main.mark();
      const client = keep(new ChatClient('E05', ['--host', host, '--port', String(port)]));
      await client.waitFor(/Connected to/);
      const invalid = [
        ['', /A username is required/],
        ['a b', /"a b" is not a valid username/],
        ['abcdefghijklmnopqrstu', /"abcdefghijklmnopqrstu" is not a valid username/],
        ['ali$ce', /"ali\$ce" is not a valid username/],
        ['ömer', /"ömer" is not a valid username/],
      ];
      for (const [name, pattern] of invalid) {
        const at = client.mark();
        client.type(name);
        const m = await client.waitFor(pattern, at);
        check(Boolean(m), `${JSON.stringify(name)} refused: ${m ? m[0] : 'no message'}`);
      }
      const at = client.mark();
      client.type('alice_01');
      check(Boolean(await client.waitFor(/Registered as alice_01\./, at)), '"alice_01" accepted');
      check(client.exitCode === undefined, 'same connection throughout (client still running)');
      const registers = main.logSince(mark).match(/<- register/g) ?? [];
      check(
        registers.length === 1,
        `server received ${registers.length} register request(s): the invalid names were refused by the client before sending`,
      );
      client.type('/quit');
      await client.waitExit();
      save('E05-invalid-username.txt', client.transcriptText());
    });

    // ------------------------------------------------- invalid commands (E9-E11)
    // alice and bob stay connected through E8-E13; bob is in #general.

    const alice = keep(ChatClient.connect('alice', host, port));
    const bob = keep(ChatClient.connect('bob', host, port));
    await alice.waitFor(/Registered as alice\./);
    await bob.waitFor(/Registered as bob\./);
    bob.type('/join general');
    await bob.waitFor(/You joined #general/);

    await runCase('E9', 'Unknown command', async (check) => {
      alice.header('E9');
      bob.header('E9');
      const mark = main.mark();
      const at = alice.mark();
      alice.type('/frobnicate');
      const m = await alice.waitFor(/unknown command "\/frobnicate".*\/help.*\n/, at);
      check(Boolean(m), `alice: ${m ? m[0].trim() : 'no message'}`);
      await sleep(QUIET_MS);
      check(
        !/alice .*<- /.test(main.logSince(mark)),
        'nothing sent: no request from alice in the log',
      );
    });

    await runCase('E10', 'Private message to an unknown user', async (check) => {
      alice.header('E10');
      bob.header('E10');
      let at = alice.mark();
      alice.type('/msg nobody hello');
      const a = await alice.waitFor(/.*\(NO_SUCH_USER\)\n/, at);
      check(Boolean(a), `/msg nobody hello -> ${a ? a[0].trim() : 'no error'}`);
      at = alice.mark();
      alice.type('/msg alice hi');
      const b = await alice.waitFor(/.*\(INVALID_TARGET\)\n/, at);
      check(Boolean(b), `/msg alice hi -> ${b ? b[0].trim() : 'no error'}`);
      check(alice.exitCode === undefined, 'alice still connected');
    });

    await runCase('E11', 'Leave a room you are not in', async (check) => {
      alice.header('E11');
      bob.header('E11');
      const bobMark = bob.mark();
      for (const [line, code] of [
        ['/leave general', 'NOT_IN_ROOM'],
        ['/leave nowhere', 'NOT_IN_ROOM'],
        ['/who nowhere', 'NO_SUCH_ROOM'],
      ]) {
        const at = alice.mark();
        alice.type(line);
        const m = await alice.waitFor(new RegExp(`.*\\(${code}\\)\\n`), at);
        check(Boolean(m), `${line} -> ${m ? m[0].trim() : 'no error'}`);
      }
      await sleep(QUIET_MS);
      check(bob.since(bobMark) === '', 'bob (in #general) received nothing, so no "left" notice');
      check(alice.exitCode === undefined, 'alice still connected');
    });

    // ------------------------------------------------------ corrupted messages (E8)

    await runCase('E8', 'Malformed and corrupted frames', async (check, note) => {
      alice.header('E8');
      bob.header('E8');
      alice.type('/join general');
      await alice.waitFor(/You joined #general/);
      let output = '';
      // E8a-E8c each on a fresh connection, E8d-E8i together on one.
      for (const [sub, name] of [
        ['E8a', 'zero-length'],
        ['E8b', 'huge-length'],
        ['E8c', 'truncated'],
        ['E8d-E8i', 'e8-sequence'],
      ]) {
        const run = await rawFrame(host, port, name);
        output += `${run.output}\n`;
        const replies = run.output
          .split('\n')
          .filter((l) => /^\s+(<-|connection:)/.test(l))
          .map((l) => l.trim());
        check(run.status === 0, `${sub} (${name}): raw-frame tool reports PASS`);
        for (const reply of replies) note(reply);
        await stillRelays(check, alice, bob, `after ${name}`);
      }
      check(main.alive(), 'server still running');
      save('E08-raw-frame.txt', output);
    });

    await runCase('E12', 'Chat commands before registration', async (check, note) => {
      alice.header('E12');
      bob.header('E12');
      const bobMark = bob.mark();
      const run = await rawFrame(host, port, 'before-register');
      check(run.status === 0, 'raw-frame tool reports PASS');
      for (const l of run.output.split('\n').filter((x) => /^\s+(<-|connection:)/.test(x)))
        note(l.trim());
      await sleep(QUIET_MS);
      check(bob.since(bobMark) === '', 'nothing reached bob (in #general)');
      save('E12-raw-frame.txt', run.output);
    });

    await runCase('E13', 'Message longer than the frame limit', async (check) => {
      // alice leaves first: the piped client registers as alice.
      alice.header('E13');
      bob.header('E13');
      alice.type('/quit');
      await alice.waitExit();
      const bobMark = bob.mark();
      const client = keep(ChatClient.connect('alice', host, port));
      client.transcript = client.transcript.replace(/\n$/, ' (input piped, as in the README)\n');
      client.type('/join general');
      client.type('x'.repeat(70_000));
      client.type('after the long one');
      client.type('/quit');
      client.endInput();
      const code = await client.waitExit();
      const refused = /message not sent: it is too long.*\n/.exec(client.out);
      check(Boolean(refused), `alice: ${refused ? refused[0].trim() : 'long line not refused'}`);
      check(code === 0, `alice's client exited with code ${code}`);
      await bob.waitFor(/\] alice: after the long one\n/, bobMark);
      const fromAlice = bob
        .since(bobMark)
        .split('\n')
        .filter((l) => /\] alice: /.test(l));
      check(
        fromAlice.length === 1 && fromAlice[0].endsWith('alice: after the long one'),
        `bob received only "after the long one" from alice (${fromAlice.length} message(s))`,
      );
      // Keep the transcript readable: 70,000 x's are replaced by a marker.
      save(
        'E13-message-too-long.txt',
        client.transcriptText().replace(/x{70000}/, '<70,000 × "x">'),
      );
    });

    await runCase('E14', 'Connection that never registers', async (check, note) => {
      const started = Date.now();
      const run = await rawFrame(host, port, 'idle');
      const s = ((Date.now() - started) / 1000).toFixed(1);
      check(run.status === 0, 'raw-frame tool reports PASS');
      for (const l of run.output.split('\n').filter((x) => /^\s+(<-|connection:)/.test(x)))
        note(l.trim());
      note(`tool ran for ${s} s in all`);
      save('E14-register-timeout.txt', run.output);
    });

    bob.header('end of run');
    bob.type('/quit');
    await bob.waitExit();
    save('client-alice.txt', alice.transcriptText());
    save('client-bob.txt', bob.transcriptText());
    main.interrupt();
    await main.waitExit();

    // --------------------------------------------------------------- disconnection
    // Each needs its own server, since the server does not survive the case.

    for (const [id, title, how] of [
      ['E6', 'Server stopped with clients connected', 'interrupt'],
      ['E7', 'Server process killed', 'kill'],
    ]) {
      await runCase(id, title, async (check, note) => {
        const tag = id === 'E6' ? 'E06' : 'E07';
        const p = await freePort();
        const server = await ServerProcess.start({
          port: p,
          logFile: logPath(`${tag}-server.log`),
        });
        servers.push(server);
        const three = ['alice', 'bob', 'carol'].map((n) => keep(ChatClient.connect(n, host, p)));
        for (const c of three) await c.waitFor(new RegExp(`Registered as ${c.name}\\.`));
        for (const c of three.slice(0, 2)) {
          c.type('/join general');
          await c.waitFor(/You joined #general/);
        }
        for (const c of three)
          c.header(how === 'interrupt' ? 'server gets Ctrl+C' : 'server killed');

        let stoppedAt = Date.now();
        if (how === 'interrupt') {
          server.interrupt();
        } else {
          server.kill();
          // Try to send right away, before (or while) alice notices.
          three[0].type('anyone there?');
        }
        const codes = await Promise.all(three.map((c) => c.waitExit(10_000)));
        if (how === 'interrupt') {
          // Time from when the server itself saw Ctrl+C, so the time it takes to
          // deliver Ctrl+C (a PowerShell helper on Windows) is not counted.
          const at = /^(\S+) INFO {2}shutting down/m.exec(server.log());
          if (at) stoppedAt = Date.parse(at[1]);
          note('times are measured from the server log line "shutting down"');
        }
        for (const [i, c] of three.entries()) {
          const ms = c.exitedAt ? c.exitedAt - stoppedAt : null;
          const said = c
            .since(0)
            .split('\n')
            .filter((l) => /shutting down|Disconnected|Connection lost|connection/i.test(l))
            .filter((l) => !/^Connected to/.test(l))
            .join(' / ');
          check(
            codes[i] !== 'still running' && ms !== null && ms < 5000,
            `${c.name} exited on its own after ${ms} ms with code ${codes[i]}: ${said}`,
          );
          check(!STACK_TRACE.test(c.out), `${c.name}: no stack trace`);
          if (how === 'interrupt') {
            check(
              /server is shutting down/.test(c.out) &&
                /Disconnected: the server has shut down\./.test(c.out),
              `${c.name} showed the shutdown notice`,
            );
          } else {
            check(/Connection lost/.test(c.out), `${c.name} said the connection was lost`);
          }
        }
        check(await server.waitExit(), 'server process ended');
        const logText = server.log();
        if (how === 'interrupt') {
          check(/server stopped/.test(logText), 'server log ends with a clean shutdown');
        } else {
          check(!/shutting down/.test(logText), 'server log has no shutdown: it was killed');
          note('alice typed "anyone there?" right after the kill');
        }
        for (const c of three) save(`${tag}-client-${c.name}.txt`, c.transcriptText());
      });
    }
  } finally {
    for (const c of clients) if (c.exitCode === undefined) c.child.kill();
    for (const s of servers) s.kill();
  }

  return { cases: results, files };
}
