// Lost connections on the client side (issue #16): server shutdown, a killed
// server, and a server that vanishes without closing the connection.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { encode, FrameDecoder, parsePayload } from '../common/framing.js';
import { MAX_FRAME_SIZE } from '../common/protocol.js';
import { ChatConnection, describeClose } from '../client/connection.js';
import { specHandlers } from './fixtures/spec-handlers.js';
import { startServer, waitFor } from './helpers.js';

const clientEntry = fileURLToPath(new URL('../client/index.js', import.meta.url));
const serverFixture = fileURLToPath(new URL('./fixtures/spec-server.js', import.meta.url));

const cleanups = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function setup() {
  const ctx = await startServer({ handlers: specHandlers });
  cleanups.push(() => ctx.server.close({ graceMs: 50 }));
  return ctx;
}

/** A TCP server that sends `welcome`, then hands every request to `onRequest`. */
async function fakeChatServer(onRequest = () => {}, onSocket = () => {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const decoder = new FrameDecoder();
    const reply = (message) => socket.write(encode(message));
    socket.on('data', (chunk) => {
      for (const payload of decoder.push(chunk)) onRequest(parsePayload(payload), reply);
    });
    reply({ type: 'welcome', server: 'fake', version: 1, maxFrameSize: MAX_FRAME_SIZE });
    onSocket(socket, reply);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

/** Start the client as a child process; stdin stays open until `end()`. */
function startClient(args) {
  const child = spawn(process.execPath, [clientEntry, ...args]);
  const result = { stdout: '', stderr: '', code: undefined };
  child.stdout.on('data', (d) => (result.stdout += d));
  child.stderr.on('data', (d) => (result.stderr += d));
  const exited = new Promise((resolve) =>
    child.on('exit', (code) => {
      result.code = code;
      resolve(code);
    }),
  );
  cleanups.push(() => {
    if (result.code === undefined) child.kill();
  });
  return {
    result,
    exited,
    type: (line) => child.stdin.write(`${line}\n`),
    sees: (text, ms = 5000) =>
      waitFor(() => result.stdout.includes(text), ms, `client output to include "${text}"`),
  };
}

describe('describeClose', () => {
  const cases = [
    [{ reason: 'shutdown' }, /^Disconnected: the server has shut down\.$/],
    [{ reason: 'heartbeat-timeout', silentMs: 20_000 }, /has not answered for 20 s/],
    [{ reason: 'protocol-error' }, /cannot decode/],
    [{ reason: 'eof' }, /^Connection lost: the server closed the connection\.$/],
    [{ reason: 'closed', error: { code: 'ECONNRESET' } }, /reset \(the server may have crashed/],
    [{ reason: 'closed', error: { code: 'EPIPE' } }, /^Connection lost while sending/],
    [{ reason: 'closed', error: { code: 'ETIMEDOUT' } }, /network stopped responding/],
    [{ reason: 'closed', error: { code: 'ENETUNREACH' } }, /network is unreachable/],
    [{ reason: 'closed', error: { code: 'EWEIRD' } }, /^Connection lost \(EWEIRD\)\.$/],
  ];
  for (const [info, pattern] of cases) {
    test(JSON.stringify(info), () => assert.match(describeClose(info), pattern));
  }
});

describe('heartbeat', () => {
  test('a server that stops answering is detected and reported as heartbeat-timeout', async () => {
    const port = await fakeChatServer(); // answers nothing after welcome, never closes
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    const started = Date.now();
    connection.startHeartbeat({ intervalMs: 100, timeoutMs: 150 });
    const info = await new Promise((resolve) => connection.on('close', resolve));
    const elapsed = Date.now() - started;
    assert.equal(info.reason, 'heartbeat-timeout');
    assert.ok(info.silentMs >= 250, `silent for ${info.silentMs} ms`);
    assert.ok(elapsed < 2000, `noticed after ${elapsed} ms`);
    assert.match(describeClose(info), /has not answered for/);
  });

  test('a live server answers the pings and the connection stays open', async () => {
    const { server, port } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    connection.startHeartbeat({ intervalMs: 50, timeoutMs: 300 });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(connection.closed, false);
    assert.ok(server.stats.framesIn >= 3, `server saw ${server.stats.framesIn} pings`);
    connection.end();
  });

  test('no pings while the server is sending anyway', async () => {
    let pings = 0;
    const port = await fakeChatServer(
      (message) => {
        if (message.type === 'ping') pings++;
      },
      (socket, reply) => {
        const timer = setInterval(() => reply({ type: 'joined', room: 'r', user: 'u' }), 30);
        socket.on('close', () => clearInterval(timer));
      },
    );
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    connection.startHeartbeat({ intervalMs: 150, timeoutMs: 150 });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(pings, 0);
    assert.equal(connection.closed, false);
    connection.end();
  });
});

describe('command-line client', () => {
  test('server shutdown ends every client, including one at the username prompt', async () => {
    const { server, port } = await setup();
    const alice = startClient(['--port', String(port), '--username', 'alice']);
    const bob = startClient(['--port', String(port), '--username', 'bob']);
    const nobody = startClient(['--port', String(port)]); // waits at the prompt
    await alice.sees('Registered as alice');
    await bob.sees('Registered as bob');
    alice.type('/join general');
    await alice.sees('You joined #general');
    await nobody.sees('Connected to');

    const started = Date.now();
    await server.close({ reason: 'maintenance', graceMs: 2000 });
    const codes = await Promise.all([alice.exited, bob.exited, nobody.exited]);
    const elapsed = Date.now() - started;

    assert.deepEqual(codes, [1, 1, 1]);
    assert.ok(elapsed < 3000, `all clients ended after ${elapsed} ms`);
    for (const client of [alice, bob, nobody]) {
      assert.match(client.result.stdout, /\*\*\* The server is shutting down: maintenance/);
      assert.match(client.result.stdout, /Disconnected: the server has shut down\./);
      assert.equal(client.result.stderr, '');
    }
  });

  test('a killed server (no shutdown notice): the client says so and exits, also when sending', async () => {
    const serverProcess = spawn(process.execPath, [serverFixture]);
    cleanups.push(() => serverProcess.kill('SIGKILL'));
    let out = '';
    serverProcess.stdout.on('data', (d) => (out += d));
    await waitFor(() => /port \d+/.test(out), 5000, 'the server to start');
    const port = /port (\d+)/.exec(out)[1];

    const idle = startClient(['--port', port, '--username', 'idle']);
    const sender = startClient(['--port', port, '--username', 'sender']);
    await idle.sees('Registered as idle');
    await sender.sees('Registered as sender');
    sender.type('/join general');
    await sender.sees('You joined #general');

    const started = Date.now();
    serverProcess.kill('SIGKILL');
    sender.type('anyone there?'); // sending right after the crash
    const codes = await Promise.all([idle.exited, sender.exited]);
    const elapsed = Date.now() - started;

    assert.deepEqual(codes, [1, 1]);
    assert.ok(elapsed < 3000, `clients ended after ${elapsed} ms`);
    for (const client of [idle, sender]) {
      assert.match(client.result.stderr, /^Connection lost/m);
      assert.doesNotMatch(client.result.stderr, /at .*\.js:\d+/, 'no stack trace');
      assert.doesNotMatch(client.result.stdout, /shutting down/);
    }
  });
});
