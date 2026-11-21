// Client tests (issue #14): connecting, connection errors, registration.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { encode, FrameDecoder, parsePayload, ProtocolError } from '../common/framing.js';
import { ErrorCode, MAX_FRAME_SIZE, nameKey, USERNAME_PATTERN } from '../common/protocol.js';
import {
  ChatConnection,
  ConnectError,
  describeConnectError,
  ServerError,
} from '../client/connection.js';
import { LineReader } from '../client/line-reader.js';
import { register } from '../client/register.js';
import { fakeRegister, startServer, TestClient, waitFor } from './helpers.js';

/**
 * The `register` handler (#7) is not merged yet. helpers.js's fakeRegister
 * accepts any name, so this wraps it with the two checks the client reacts
 * to (PROTOCOL.md sections 4 and 7): INVALID_USERNAME and USERNAME_TAKEN.
 */
const strictRegister = {
  register(ctx) {
    const { username } = ctx.message;
    if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
      throw new ProtocolError(ErrorCode.INVALID_USERNAME, `invalid username "${username}"`);
    }
    if (ctx.server.users.has(nameKey(username))) {
      throw new ProtocolError(ErrorCode.USERNAME_TAKEN, `username "${username}" is already in use`);
    }
    fakeRegister.register(ctx);
  },
};

const servers = [];
async function setup(options = {}) {
  const ctx = await startServer({ handlers: strictRegister, ...options });
  servers.push(ctx.server);
  return ctx;
}
const rawServers = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close({ graceMs: 50 })));
  for (const s of rawServers) s.close();
});

/** A port with nothing listening on it. */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A plain TCP server with a custom connection handler (not a chat server). */
async function rawServer(onConnection) {
  const server = net.createServer(onConnection);
  rawServers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

/**
 * A minimal scripted chat server: sends `welcome`, then calls
 * `onRequest(message, reply)` for every frame the client sends. Used for
 * server behaviour the real server never shows (never answering, failing).
 */
function fakeChatServer(onRequest) {
  return rawServer((socket) => {
    const decoder = new FrameDecoder();
    const reply = (message) => socket.write(encode(message));
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      for (const payload of decoder.push(chunk)) onRequest(parsePayload(payload), reply, socket);
    });
    reply({ type: 'welcome', server: 'fake', version: 1, maxFrameSize: MAX_FRAME_SIZE });
  });
}

/** Stand-in for LineReader that hands out scripted lines, then null. */
const scriptedLines = (...script) => ({ next: async () => script.shift() ?? null });

describe('describeConnectError', () => {
  const where = { host: 'chat.example', port: 5050, timeoutMs: 5000 };
  const cases = {
    ECONNREFUSED: /chat\.example:5050: connection refused \(is the server running/,
    ENOTFOUND: /unknown host "chat\.example"/,
    EAI_AGAIN: /could not look up "chat\.example"/,
    ETIMEDOUT: /timed out after 5 s/,
    EHOSTUNREACH: /host unreachable/,
    ENETUNREACH: /network unreachable/,
    ECONNRESET: /connection was reset/,
    EWEIRD: /chat\.example:5050: EWEIRD/,
  };
  for (const [code, pattern] of Object.entries(cases)) {
    test(code, () => {
      assert.match(describeConnectError({ code }, where), pattern);
    });
  }
});

describe('ChatConnection.connect', () => {
  test('connects and receives welcome', async () => {
    const { port } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    assert.equal(connection.welcome.type, 'welcome');
    assert.equal(connection.maxFrameSize, MAX_FRAME_SIZE);
    connection.end();
  });

  test('server not running → ConnectError ECONNREFUSED with a readable message', async () => {
    const port = await freePort();
    await assert.rejects(ChatConnection.connect({ host: '127.0.0.1', port }), (err) => {
      assert.ok(err instanceof ConnectError);
      assert.equal(err.code, 'ECONNREFUSED');
      assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${port}: connection refused`));
      return true;
    });
  });

  test('server full → ConnectError SERVER_FULL', async () => {
    const { port } = await setup({ maxClients: 1 });
    const first = await TestClient.connect(port);
    await assert.rejects(ChatConnection.connect({ host: '127.0.0.1', port }), (err) => {
      assert.equal(err.code, ErrorCode.SERVER_FULL);
      assert.match(err.message, /the server is full/);
      return true;
    });
    await first.close();
  });

  test('a TCP server that never sends welcome → timeout naming the port', async () => {
    const port = await rawServer(() => {}); // accepts, then says nothing
    const started = Date.now();
    await assert.rejects(
      ChatConnection.connect({ host: '127.0.0.1', port, timeoutMs: 200 }),
      (err) => {
        assert.equal(err.code, 'NO_WELCOME');
        assert.match(err.message, /no chat server answered within 0\.2 s/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000, 'gave up promptly');
  });

  test('a server that closes at once → ConnectError CLOSED', async () => {
    const port = await rawServer((socket) => socket.end());
    await assert.rejects(ChatConnection.connect({ host: '127.0.0.1', port }), {
      code: 'CLOSED',
    });
  });
});

describe('ChatConnection requests and events', () => {
  test('matches replies to requests; errors reject with ServerError', async () => {
    const { port } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    const reply = await connection.request('register', { username: 'alice' });
    assert.equal(reply.username, 'alice');
    await assert.rejects(connection.request('register', { username: 'again' }), (err) => {
      assert.ok(err instanceof ServerError);
      assert.equal(err.code, ErrorCode.ALREADY_REGISTERED);
      return true;
    });
    connection.end();
  });

  test('refuses an oversized request before sending it', async () => {
    const { port, logs } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    await assert.rejects(connection.request('say', { room: 'r', text: 'x'.repeat(70_000) }), {
      code: ErrorCode.FRAME_TOO_LARGE,
    });
    // Still connected: the frame never reached the server.
    assert.equal((await connection.request('ping')).type, 'pong');
    assert.ok(!logs.some((line) => line.includes('framing error')));
    connection.end();
  });

  test('answers a ping from the server with pong', async () => {
    let gotPong;
    const pong = new Promise((resolve) => (gotPong = resolve));
    const port = await rawServer((socket) => {
      const decoder = new FrameDecoder();
      socket.on('data', (chunk) => {
        for (const payload of decoder.push(chunk)) gotPong(parsePayload(payload));
      });
      socket.write(encode({ type: 'welcome', server: 'fake', version: 1, maxFrameSize: 1024 }));
      socket.write(encode({ type: 'ping', id: 42 }));
    });
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    assert.equal(connection.maxFrameSize, 1024);
    assert.deepEqual(await pong, { type: 'pong', id: 42 });
    connection.destroy();
  });

  test('emits shutdown, then close with the reason', async () => {
    const { server, port } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    const events = [];
    connection.on('event', (e) => events.push(e));
    const closed = new Promise((resolve) => connection.on('close', resolve));
    await server.close({ reason: 'maintenance', graceMs: 50 });
    const info = await closed;
    assert.deepEqual(events, [{ type: 'shutdown', reason: 'maintenance' }]);
    assert.equal(info.reason, 'shutdown');
  });

  test('bad data from the server: earlier messages still arrive, then close as protocol-error', async () => {
    const port = await rawServer((socket) => {
      socket.on('error', () => {});
      const welcome = { type: 'welcome', server: 'fake', version: 1, maxFrameSize: 1024 };
      const notice = { type: 'joined', room: 'lab', user: 'bob' };
      const garbage = Buffer.from('{not json');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(garbage.length);
      socket.write(encode(welcome));
      // One write: the good event and the bad frame arrive in the same chunk.
      setTimeout(() => socket.write(Buffer.concat([encode(notice), header, garbage])), 50);
    });
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    const events = [];
    connection.on('event', (e) => events.push(e));
    const info = await new Promise((resolve) => connection.on('close', resolve));
    assert.deepEqual(events, [{ type: 'joined', room: 'lab', user: 'bob' }]);
    assert.equal(info.reason, 'protocol-error');
    assert.equal(info.error.code, ErrorCode.MALFORMED);
  });
});

describe('register', () => {
  test('rejects invalid names locally, retries on USERNAME_TAKEN, then succeeds', async () => {
    const { port } = await setup();
    const bob = await TestClient.connect(port);
    await bob.register('bob');
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    const printed = [];
    const name = await register(connection, scriptedLines('', 'a b', 'bob', 'carol'), {
      username: 'x'.repeat(21),
      print: (text) => printed.push(text),
    });
    assert.equal(name, 'carol');
    assert.equal(printed.length, 4);
    assert.match(printed[0], /"x{21}" is not a valid username/);
    assert.match(printed[1], /A username is required/);
    assert.match(printed[2], /"a b" is not a valid username/);
    assert.match(printed[3], /USERNAME_TAKEN.*choose another username/);
    connection.end();
    await bob.close();
  });

  test('returns null when input ends before a name is accepted', async () => {
    const { port } = await setup();
    const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
    assert.equal(await register(connection, scriptedLines(), { print: () => {} }), null);
    connection.end();
  });
});

describe('LineReader', () => {
  test('queues lines that arrive before anyone asks, then returns null at the end', async () => {
    const input = new PassThrough();
    const lines = new LineReader({ input });
    input.end('first\nsecond\nthird\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await lines.next(), 'first');
    assert.equal(await lines.next(), 'second');
    assert.equal(await lines.next(), 'third');
    assert.equal(await lines.next(), null);
  });
});

describe('command-line client', () => {
  const entry = fileURLToPath(new URL('../client/index.js', import.meta.url));

  /** Run the client with `args`, feeding `input` on stdin. */
  function run(args, input = '') {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`client did not exit\n${stdout}\n${stderr}`));
      }, 10_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }

  test('server down → clear message on stderr, exit code 1', async () => {
    const port = await freePort();
    const { code, stdout, stderr } = await run(['--port', String(port)]);
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /^error: cannot connect to 127\.0\.0\.1:\d+: connection refused/);
    assert.doesNotMatch(stderr, /at .*\.js:\d+/, 'no stack trace');
  });

  test('invalid --port → usage, exit code 2', async () => {
    const { code, stderr } = await run(['--port', 'abc']);
    assert.equal(code, 2);
    assert.match(stderr, /--port must be an integer 1–65535/);
    assert.match(stderr, /Usage:/);
  });

  test('--help → usage, exit code 0', async () => {
    const { code, stdout } = await run(['--help']);
    assert.equal(code, 0);
    assert.match(stdout, /--username <name>/);
  });

  test('registers with --username and leaves with /quit, exit code 0', async () => {
    const { port, logs } = await setup();
    const { code, stdout } = await run(['--port', String(port), '--username', 'alice'], '/quit\n');
    assert.equal(code, 0);
    assert.match(stdout, /Connected to multi-user-chat at 127\.0\.0\.1:\d+/);
    assert.match(stdout, /Registered as alice\./);
    // The server may run its cleanup just after the client process has exited.
    await waitFor(
      () => logs.some((line) => /alice .* disconnected: quit/.test(line)),
      2000,
      'the server to log the quit',
    );
  });

  test('/quit gives up after 2 s if the server never answers, exit code 0', async () => {
    const port = await fakeChatServer((message, reply) => {
      if (message.type === 'register') reply({ type: 'ok', id: message.id, username: 'alice' });
      // `quit` is ignored, as by a frozen server or over a dropped network.
    });
    const started = Date.now();
    const { code, stderr } = await run(['--port', String(port), '--username', 'alice'], '/quit\n');
    const elapsed = Date.now() - started;
    assert.equal(code, 0);
    assert.match(stderr, /the server did not answer within 2 s; closing anyway/);
    assert.ok(elapsed >= 1900 && elapsed < 6000, `took ${elapsed} ms`);
  });

  test('a failed registration is reported once, not as a server disconnect', async () => {
    const port = await fakeChatServer((message, reply) => {
      if (message.type === 'register') {
        reply({
          type: 'error',
          id: message.id,
          code: 'INTERNAL_ERROR',
          message: 'internal server error',
        });
      }
    });
    const { code, stderr } = await run(['--port', String(port), '--username', 'alice']);
    assert.equal(code, 1);
    assert.equal(stderr, 'error: registration failed: internal server error\n');
  });

  // Windows cannot deliver SIGINT to a child process; this runs in CI (Linux).
  test(
    'a second Ctrl+C while leaving exits at once with code 130',
    { skip: process.platform === 'win32' && 'SIGINT cannot be sent to a child on Windows' },
    async () => {
      const port = await fakeChatServer((message, reply) => {
        if (message.type === 'register') reply({ type: 'ok', id: message.id, username: 'alice' });
      });
      const child = spawn(process.execPath, [entry, '--port', String(port), '--username', 'alice']);
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      const exited = new Promise((resolve) => child.on('exit', resolve));
      await waitFor(() => stdout.includes('Registered as alice'), 5000, 'registration');
      child.kill('SIGINT'); // starts quitting; the fake server never answers `quit`
      await new Promise((r) => setTimeout(r, 200));
      const started = Date.now();
      child.kill('SIGINT');
      assert.equal(await exited, 130);
      assert.ok(Date.now() - started < 1000, 'did not wait for the quit timeout');
    },
  );

  test('a taken --username asks again; piped lines are not lost', async () => {
    const { port } = await setup();
    const bob = await TestClient.connect(port);
    await bob.register('bob');
    const { code, stdout } = await run(
      ['--port', String(port), '--username', 'bob'],
      'carol\n/quit\n',
    );
    assert.equal(code, 0);
    assert.match(stdout, /USERNAME_TAKEN\)\. Please choose another username\./);
    assert.match(stdout, /Registered as carol\./);
    await bob.close();
  });

  test('server shutdown → notice and exit code 1', async () => {
    const { server, port } = await setup();
    const child = spawn(process.execPath, [entry, '--port', String(port), '--username', 'dave']);
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    await waitFor(() => stdout.includes('Registered as dave'), 5000, 'registration');
    await server.close({ reason: 'maintenance', graceMs: 200 });
    assert.equal(await exited, 1);
    assert.match(stdout, /The server is shutting down: maintenance/);
    assert.match(stdout, /Disconnected: the server has shut down\./);
  });
});
