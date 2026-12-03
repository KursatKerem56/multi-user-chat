// Issue #29: tools/pcap/scenario.js plays each capture scenario with real chat
// client processes. Here it runs against a local test server, without the
// network namespaces that tools/pcap/capture.sh adds around it.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handlers } from '../server/handlers.js';
import { startServer, waitFor } from './helpers.js';

const scenario = fileURLToPath(new URL('../tools/pcap/scenario.js', import.meta.url));
// Windows has no SIGSTOP, and there a killed idle client may reset (PR #73 review).
const win = process.platform === 'win32';

const servers = [];
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Run one scenario against `port`; resolves with its exit code and output. */
function run(port, name) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scenario, name, '--host', '127.0.0.1', '--port', String(port)],
      { timeout: 60_000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }),
    );
  });
}

/** The server's disconnect line for `name`, once it has been logged. */
async function disconnectLine(logs, name) {
  const find = () => logs.find((l) => l.includes(` ${name} (`) && l.includes('disconnected:'));
  await waitFor(find, 3000, `the disconnect line of ${name}`);
  return find();
}

async function server(options) {
  const started = await startServer(options);
  servers.push(started.server);
  return started;
}

describe('tools/pcap/scenario.js', () => {
  test('connect-quit: alice joins, says hi and quits cleanly', async () => {
    const { port, logs } = await server();
    const { code, output } = await run(port, 'connect-quit');

    assert.equal(code, 0, output);
    assert.match(await disconnectLine(logs, 'alice'), /disconnected: quit \(clean\)/);
  });

  test('kill-idle: an idle client killed by SIGKILL', async () => {
    const { port, logs } = await server();
    const { code, output } = await run(port, 'kill-idle');

    assert.equal(code, 0, output);
    const line = await disconnectLine(logs, 'bob');
    assert.match(
      line,
      win ? /disconnected: (eof|reset) \(abrupt\)/ : /disconnected: eof \(abrupt\)/,
    );
  });

  test('kill-unread: a stopped client killed with unread data resets', { skip: win }, async () => {
    const { port, logs } = await server();
    const { code, output } = await run(port, 'kill-unread');

    assert.equal(code, 0, output);
    assert.match(await disconnectLine(logs, 'bob'), /disconnected: reset \(abrupt\)/);
  });

  test('long-message: bob gets alice’s 60,000 characters whole', async () => {
    const { port } = await server();
    const { code, output } = await run(port, 'long-message');

    assert.equal(code, 0, output);
  });

  test('coalesce: bob gets carol’s 30 messages in order', async () => {
    const { port } = await server();
    const { code, output } = await run(port, 'coalesce');

    assert.equal(code, 0, output);
  });

  test('coalesce fails when the server loses a message', async () => {
    // `say` answers ok to m15 but relays it to nobody.
    const say = (ctx) =>
      ctx.message.text === 'm15'
        ? ctx.session.ok(ctx.message, { ts: Date.now() })
        : handlers.say(ctx);
    const { port } = await server({ handlers: { say } });
    const { code, output } = await run(port, 'coalesce');

    assert.equal(code, 1, output);
    assert.match(output, /m15/);
  });

  test('adapter-down is refused without --ns-pid', async () => {
    // Port 1: it must stop at the options, before it connects.
    const { code, output } = await run(1, 'adapter-down');

    assert.equal(code, 2, output);
    assert.match(output, /adapter-down needs --ns-pid/);
  });

  test('an unknown scenario is refused', async () => {
    const { code, output } = await run(1, 'no-such-scenario');

    assert.equal(code, 2, output);
    assert.match(output, /unknown scenario "no-such-scenario"/);
  });
});
