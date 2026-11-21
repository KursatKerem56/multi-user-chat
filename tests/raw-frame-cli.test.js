import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const tool = fileURLToPath(new URL('../tools/raw-frame/index.js', import.meta.url));

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/**
 * Run the tool as a child process. Asynchronous on purpose: execFileSync would
 * block this process, and with it the test server the tool talks to.
 */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('raw-frame command line', () => {
  test('--list prints every case with its plan id', async () => {
    const { status, stdout } = await run(['--list']);
    assert.equal(status, 0);
    for (const part of ['e8-sequence', 'E8d–E8i', 'idle', 'E14']) {
      assert.ok(stdout.includes(part), `missing "${part}" in:\n${stdout}`);
    }
  });

  test('no --case or --all is a usage error', async () => {
    const { status, stderr } = await run([]);
    assert.equal(status, 2);
    assert.match(stderr, /--case or --all/);
  });

  test('an unknown case id is a usage error', async () => {
    const { status, stderr } = await run(['--case', 'nope']);
    assert.equal(status, 2);
    assert.match(stderr, /unknown case: nope/);
  });

  test('--port abc is a usage error', async () => {
    const { status, stderr } = await run(['--port', 'abc', '--all']);
    assert.equal(status, 2);
    assert.match(stderr, /--port must be an integer/);
  });

  test('runs cases against a live server and exits 0', async () => {
    const { port } = await setup();
    const { status, stdout } = await run([
      '--port',
      String(port),
      '--case',
      'zero-length,unknown-type',
    ]);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /2 cases: 2 PASS, 0 FAIL/);
  });

  test('a FAIL exits 1', async () => {
    const ping = ({ session, message }) => session.ok(message); // ok instead of pong
    const { port } = await setup({ handlers: { ping } });
    const { status, stdout } = await run(['--port', String(port), '--case', 'split']);
    assert.equal(status, 1);
    assert.match(stdout, /FAIL/);
  });

  test('connection refused exits 1', async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const { status, stderr } = await run(['--port', String(port), '--case', 'zero-length']);
    assert.equal(status, 1);
    assert.match(stderr, /cannot connect to 127\.0\.0\.1:\d+/);
  });
});
