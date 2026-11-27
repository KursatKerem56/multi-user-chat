// Issue #25: tools/client-kill kills real chat client processes and checks
// the server's side (evidence/client-kill/README.md).

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handlers } from '../server/handlers.js';
import { startServer, waitFor } from './helpers.js';

const runner = fileURLToPath(new URL('../tools/client-kill/index.js', import.meta.url));
const halfFrame = fileURLToPath(new URL('../tools/client-kill/half-frame.js', import.meta.url));
// Windows has no SIGHUP to send, so the hangup case (K2) is skipped there.
const win = process.platform === 'win32';

const servers = [];
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Run the runner against `port`; resolves with its exit code and output. */
function run(port, args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [runner, '--host', '127.0.0.1', '--port', String(port), ...args],
      { timeout: 60_000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }),
    );
  });
}

/** The first disconnect line logged for `name`: the victim's, before any name check. */
const firstDisconnect = (logs, name) =>
  logs.find((l) => l.includes(` ${name} (`) && l.includes('disconnected:'));

describe('tools/client-kill', () => {
  test('every case passes, and every victim died abruptly', async () => {
    const { server, port, logs } = await startServer();
    servers.push(server);
    const { code, output } = await run(port, ['--all']);

    assert.equal(code, 0, output);
    assert.equal(output.match(/=> PASS/g)?.length, win ? 3 : 4, output);
    assert.equal(output.match(/=> SKIP/g)?.length ?? 0, win ? 1 : 0, output);
    const victims = [...output.matchAll(/^\s+pid (\d+) ([A-Za-z0-9_-]+)/gm)].map((m) => ({
      pid: Number(m[1]),
      name: m[2],
    }));
    assert.equal(victims.length, win ? 7 : 8, output); // 1 + 1 + 1 + 5
    for (const { pid, name } of victims) {
      assert.match(firstDisconnect(logs, name) ?? '', /disconnected: (eof|reset) \(abrupt\)/, name);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `pid ${pid} still running`);
    }
    // "While idle": the victims of K1 and K2 sat in the room before they died.
    for (const name of win ? ['killed'] : ['killed', 'hungup']) {
      const seconds = Number(firstDisconnect(logs, name)?.match(/after ([\d.]+) s/)?.[1]);
      assert.ok(seconds >= 0.5, `${name} was idle for only ${seconds} s`);
    }
    assert.ok(
      logs.some(
        (l) => l.includes(' halfway (') && /discarded \d+ bytes of an incomplete frame/.test(l),
      ),
    );
  });

  test('a victim that is gone before the kill fails the run', async () => {
    // The server drops `killed` right after its join, before the runner kills it.
    const join = (ctx) => {
      handlers.join(ctx);
      if (ctx.session.username === 'killed') {
        setTimeout(() => ctx.session.destroy('internal-error'), 0);
      }
    };
    const { server, port } = await startServer({ handlers: { join } });
    servers.push(server);
    // The room hears of `killed` before the kill, so no `left` comes after it:
    // a short --wait-ms keeps that wait from adding 5 s to the test.
    const { code, output } = await run(port, ['--case', 'kill9', '--wait-ms', '500']);

    assert.equal(code, 1, output);
    assert.match(output, /=> FAIL/);
  });

  test('a server that stops relaying after a mass kill fails the several case', async () => {
    // `say` relays until 300 ms after the first client dies, then answers ok
    // and relays nothing: the chat stops shortly after the mass kill.
    let stopAt = null;
    const say = (ctx) => {
      const { eof = 0, reset = 0 } = ctx.server.stats.disconnects;
      if (eof + reset > 0) stopAt ??= Date.now() + 300;
      if (stopAt === null || Date.now() < stopAt) return handlers.say(ctx);
      ctx.session.ok(ctx.message, { ts: Date.now() });
    };
    const { server, port } = await startServer({ handlers: { say } });
    servers.push(server);
    const { code, output } = await run(port, ['--case', 'several']);

    assert.equal(code, 1, output);
    assert.match(output, /FAIL chat1's messages still reach the room/);
  });

  test('half-frame.js exits when its input closes, as it does when the runner dies', async () => {
    const { server, port } = await startServer();
    servers.push(server);
    const args = ['--host', '127.0.0.1', '--port', String(port), '--username', 'orphan'];
    const child = spawn(process.execPath, [halfFrame, ...args, '--room', 'lab']);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const exited = new Promise((resolve) => child.on('exit', () => resolve('exited')));
    await waitFor(() => out.includes('ready'), 5000, 'half-frame to be ready');

    child.stdin.end();
    const result = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve('still running after 3 s'), 3000)),
    ]);
    if (result !== 'exited') child.kill('SIGKILL');
    assert.equal(result, 'exited');
  });

  test('a server that never tells the room fails the run', async () => {
    // `join` announces a new member but records no membership, so when that
    // member dies the server has no room to tell.
    const members = new Set();
    const join = ({ session, message }) => {
      for (const s of members)
        s.send({ type: 'joined', room: message.room, user: session.username });
      members.add(session);
      session.ok(message, { room: message.room, members: [] });
    };
    const { server, port } = await startServer({ handlers: { join } });
    servers.push(server);
    const { code, output } = await run(port, ['--case', 'kill9', '--wait-ms', '500']);

    assert.equal(code, 1, output);
    assert.match(output, /FAIL .*left/);
    assert.match(output, /no left event after the kill within 500 ms/);
    assert.match(output, /=> FAIL/);
  });

  test('a --wait-ms that is not a positive integer is refused', async () => {
    // Port 1: the runner must stop at the option, before it connects.
    for (const bad of ['0', '1.5', 'abc']) {
      const { code, output } = await run(1, ['--case', 'kill9', '--wait-ms', bad]);
      assert.equal(code, 2, `${bad}: ${output}`);
      assert.match(output, /--wait-ms must be a positive integer/, bad);
    }
  });
});
