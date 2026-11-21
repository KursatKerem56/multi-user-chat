import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../server/index.js', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-log-cli-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run the server until it exits on its own (bad options); killed after 10 s. */
function runToExit(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [entry, ...args], { timeout: 10_000 }, (err, stdout, stderr) =>
      resolve({ status: err ? err.code : 0, stdout, stderr }),
    );
  });
}

/** Resolve with the first truthy value of `fn()`, polling; reject after `ms`. */
async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Start the server with these options and collect its stdout. */
function start(args) {
  const child = spawn(process.execPath, [entry, '--host', '127.0.0.1', '--port', '0', ...args]);
  const out = { text: '' };
  child.stdout.on('data', (d) => (out.text += d));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const port = () =>
    until(() => out.text.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1], 'the listening line');
  return { child, out, exited, port };
}

test('--log-level verbose is a usage error', async () => {
  const { status, stderr } = await runToExit(['--log-level', 'verbose']);
  assert.equal(status, 2);
  assert.match(stderr, /--log-level must be one of debug, info, warn, error/);
});

test('--stats-interval -1 is a usage error', async () => {
  const { status, stderr } = await runToExit(['--stats-interval=-1']);
  assert.equal(status, 2);
  assert.match(stderr, /--stats-interval must be an integer/);
});

test('a log file in a missing folder: one line, exit 1', async () => {
  const file = path.join(dir, 'missing', 'server.log');
  const { status, stderr } = await runToExit(['--port', '0', '--log-file', file]);
  assert.equal(status, 1);
  assert.match(stderr, /cannot open log file .*missing.*: ENOENT/);
  assert.ok(!/\n\s+at /.test(stderr), `no stack trace expected:\n${stderr}`);
});

test(
  "--log-file has the console's lines, ending with the final stats",
  { skip: process.platform === 'win32' && 'a test cannot send SIGINT on Windows' },
  async () => {
    const file = path.join(dir, 'server.log');
    const server = start(['--log-file', file]);
    try {
      const socket = net.connect({ host: '127.0.0.1', port: Number(await server.port()) });
      socket.on('error', () => {});
      await new Promise((resolve) => socket.once('data', resolve)); // the welcome
      socket.end();
      await until(() => server.out.text.includes('disconnected:'), 'the disconnect line');
      server.child.kill('SIGINT');
      assert.equal(await server.exited, 0);
    } finally {
      server.child.kill();
    }
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const expected = [
      'listening on',
      'connected',
      'disconnected: eof (abrupt)',
      'server stopped',
      'final stats: {',
    ];
    let at = -1;
    for (const phrase of expected) {
      const next = lines.findIndex((l, i) => i > at && l.includes(phrase));
      assert.ok(next > at, `missing or out of order: ${phrase}\n${lines.join('\n')}`);
      at = next;
    }
    for (const line of lines) assert.ok(server.out.text.includes(line), `not on stdout: ${line}`);
  },
);

test('--log-level debug prints frames', async () => {
  const server = start(['--log-level', 'debug']);
  try {
    const socket = net.connect({ host: '127.0.0.1', port: Number(await server.port()) });
    socket.on('error', () => {});
    await until(() => /-> welcome \d+ B/.test(server.out.text), 'the debug line for welcome');
    socket.destroy();
  } finally {
    server.child.kill();
  }
});

test(
  'a console pipe closed before Ctrl+C does not stop the log file or the clean exit',
  { skip: process.platform === 'win32' && 'a test cannot send SIGINT on Windows' },
  async () => {
    const file = path.join(dir, 'pipe-gone.log');
    const server = start(['--log-file', file]);
    try {
      await server.port();
      server.child.stdout.destroy(); // like a `| tee` stopped by the same Ctrl+C
      server.child.kill('SIGINT');
      assert.equal(await server.exited, 0);
    } finally {
      server.child.kill();
    }
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(
      lines.some((l) => l.includes('server stopped')),
      lines.join('\n'),
    );
    assert.ok(lines.at(-1).includes('final stats: {'), lines.join('\n'));
  },
);
