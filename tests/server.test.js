import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encode, FrameDecoder, parsePayload, ProtocolError } from '../common/framing.js';
import { ErrorCode, MAX_FRAME_SIZE, PROTOCOL_VERSION } from '../common/protocol.js';
import { fakeRegister, startServer, TestClient, waitFor } from './helpers.js';

const header = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const rawFrame = (text) => Buffer.concat([header(Buffer.byteLength(text)), Buffer.from(text)]);

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

describe('accepting clients', () => {
  test('a new client gets welcome first', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    assert.deepEqual(client.welcome, {
      type: 'welcome',
      server: 'multi-user-chat',
      version: PROTOCOL_VERSION,
      maxFrameSize: MAX_FRAME_SIZE,
    });
    await client.close();
  });

  test('serves at least 10 clients at the same time', async () => {
    const { server, port } = await setup();
    const clients = await Promise.all(Array.from({ length: 10 }, () => TestClient.connect(port)));
    assert.equal(server.sessions.size, 10);
    // Every client pings at once; every reply must go to the right client.
    clients.forEach((c, i) => c.send({ type: 'ping', id: 100 + i }));
    const replies = await Promise.all(clients.map((c) => c.next()));
    replies.forEach((r, i) => assert.deepEqual(r, { type: 'pong', id: 100 + i }));
    await Promise.all(clients.map((c) => c.close()));
    await waitFor(() => server.sessions.size === 0, 2000, 'sessions to close');
    assert.equal(server.stats.peak, 10);
  });

  test('rejects clients over --max-clients with SERVER_FULL, then accepts again', async () => {
    const { server, port } = await setup({ maxClients: 2 });
    const a = await TestClient.connect(port);
    const b = await TestClient.connect(port);
    const c = await TestClient.connect(port, { welcome: false });
    const refused = await c.next();
    assert.equal(refused.code, ErrorCode.SERVER_FULL);
    assert.equal(refused.id, null);
    await c.closed;
    assert.equal(server.stats.rejected, 1);

    await a.close();
    await waitFor(() => server.sessions.size === 1);
    const d = await TestClient.connect(port);
    assert.equal(d.welcome.type, 'welcome');
    await Promise.all([b.close(), d.close()]);
  });
});

describe('order of checks (PROTOCOL.md 6.3)', () => {
  test('ping works before registering; a missing id is answered with id null', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    assert.deepEqual(await client.request({ type: 'ping', id: 7 }), { type: 'pong', id: 7 });
    assert.deepEqual(await client.request({ type: 'ping' }), { type: 'pong', id: null });
    await client.close();
  });

  test('unknown type before registering → UNKNOWN_TYPE (not NOT_REGISTERED)', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    const reply = await client.request({ type: 'dance', id: 3 });
    assert.equal(reply.code, ErrorCode.UNKNOWN_TYPE);
    assert.equal(reply.id, 3);
    await client.close();
  });

  test('known request before registering → NOT_REGISTERED', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    for (const type of ['join', 'leave', 'say', 'pm', 'rooms', 'users', 'members']) {
      const reply = await client.request({ type, id: 4 });
      assert.equal(reply.code, ErrorCode.NOT_REGISTERED, type);
      assert.equal(reply.id, 4);
    }
    await client.close();
  });

  test('register twice → ALREADY_REGISTERED', async () => {
    const { port } = await setup({ handlers: fakeRegister });
    const client = await TestClient.connect(port);
    assert.equal((await client.register('alice')).type, 'ok');
    const reply = await client.request({ type: 'register', id: 2, username: 'bob' });
    assert.equal(reply.code, ErrorCode.ALREADY_REGISTERED);
    await client.close();
  });

  test('an invalid id → BAD_REQUEST with id null', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    for (const id of [-1, 1.5, 'x', [1]]) {
      const reply = await client.request({ type: 'ping', id });
      assert.equal(reply.code, ErrorCode.BAD_REQUEST, JSON.stringify(id));
      assert.equal(reply.id, null);
    }
    await client.close();
  });

  test('MALFORMED payloads are answered and the connection stays usable', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    for (const text of ['{"type":', '[1,2]', '{"id":1}']) {
      client.sendRaw(rawFrame(text));
      const reply = await client.next();
      assert.equal(reply.code, ErrorCode.MALFORMED, text);
      assert.equal(reply.id, null);
    }
    assert.equal((await client.request({ type: 'ping', id: 1 })).type, 'pong');
    await client.close();
  });
});

describe('framing errors', () => {
  for (const [name, bytes] of [
    ['zero length', header(0)],
    ['1 MiB declared length', header(1024 * 1024)],
  ]) {
    test(`${name}: error with id null, then the server closes the connection`, async () => {
      const { server, port, logs } = await setup();
      const bystander = await TestClient.connect(port);
      const client = await TestClient.connect(port);
      client.sendRaw(bytes);
      const reply = await client.next();
      assert.equal(reply.code, ErrorCode.FRAME_TOO_LARGE);
      assert.equal(reply.id, null);
      await client.closed;
      await waitFor(
        () => logs.some((l) => l.includes('disconnected: protocol-error')),
        2000,
        'protocol-error disconnect in the log',
      );
      // Other clients are not affected.
      assert.equal((await bystander.request({ type: 'ping', id: 9 })).type, 'pong');
      assert.equal(server.sessions.size, 1);
      await bystander.close();
    });
  }

  test('data after a framing error is ignored: one warning, one error reply', async () => {
    const { server, port, logs } = await setup();
    // allowHalfOpen: the client keeps sending after the server's FIN, as one
    // whose data was already on its way would.
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    socket.on('error', () => {});
    const received = [];
    const decoder = new FrameDecoder();
    socket.on('data', (chunk) => {
      for (const payload of decoder.push(chunk)) received.push(parsePayload(payload));
    });
    const closed = new Promise((resolve) => socket.on('close', resolve));
    await new Promise((resolve) => socket.once('connect', resolve));
    await waitFor(() => received.length === 1, 2000, 'welcome');

    socket.write(header(0));
    await waitFor(() => received.length === 2, 2000, 'the error reply');
    // Three more chunks, each in its own TCP write after a pause, so the server
    // gets them as separate 'data' events.
    for (const text of ['{"type":"ping","id":1}', 'more', 'and more']) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      socket.write(rawFrame(text));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.end();
    await closed;
    await waitFor(() => server.sessions.size === 0);

    assert.equal(received[1].code, ErrorCode.FRAME_TOO_LARGE);
    assert.equal(received.length, 2, 'no reply to anything sent after the framing error');
    const warnings = logs.filter((l) => l.includes('framing error'));
    assert.equal(warnings.length, 1, warnings.join('\n'));
  });
});

describe('request handling', () => {
  test('several requests in one TCP write are answered in order', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);
    client.sendRaw(Buffer.concat([1, 2, 3].map((id) => encode({ type: 'ping', id }))));
    for (const id of [1, 2, 3]) assert.deepEqual(await client.next(), { type: 'pong', id });
    await client.close();
  });

  test('a ProtocolError from a handler becomes an error reply', async () => {
    const handlers = {
      ...fakeRegister,
      rooms() {
        throw new ProtocolError(ErrorCode.NO_SUCH_ROOM, 'nope');
      },
    };
    const { port } = await setup({ handlers });
    const client = await TestClient.connect(port);
    await client.register('alice');
    const reply = await client.request({ type: 'rooms', id: 5 });
    assert.deepEqual(reply, { type: 'error', id: 5, code: 'NO_SUCH_ROOM', message: 'nope' });
    await client.close();
  });

  test('a crashing handler → INTERNAL_ERROR; the client and the server keep working', async () => {
    const handlers = {
      ...fakeRegister,
      users() {
        throw new TypeError('bug');
      },
    };
    const { server, port, logs } = await setup({ handlers });
    const client = await TestClient.connect(port);
    const other = await TestClient.connect(port);
    await client.register('alice');
    const reply = await client.request({ type: 'users', id: 6 });
    assert.equal(reply.code, ErrorCode.INTERNAL_ERROR);
    assert.equal(reply.id, 6);
    assert.ok(logs.some((l) => l.startsWith('ERROR') && l.includes('bug')));
    assert.equal((await client.request({ type: 'ping', id: 7 })).type, 'pong');
    assert.equal((await other.request({ type: 'ping', id: 8 })).type, 'pong');
    assert.equal(server.sessions.size, 2);
    await Promise.all([client.close(), other.close()]);
  });

  test('quit → ok, then the server closes; frames after quit are ignored', async () => {
    const { server, port, logs } = await setup();
    const client = await TestClient.connect(port);
    client.sendRaw(
      Buffer.concat([encode({ type: 'quit', id: 1 }), encode({ type: 'ping', id: 2 })]),
    );
    assert.deepEqual(await client.next(), { type: 'ok', id: 1 });
    await client.closed;
    assert.equal(client.pending, 0, 'no pong after quit');
    await waitFor(() => server.sessions.size === 0);
    assert.ok(logs.some((l) => l.includes('disconnected: quit')));
  });
});

describe('register timeout', () => {
  test('a client that never registers is disconnected', async () => {
    const { server, port, logs } = await setup({ registerTimeoutMs: 100 });
    const client = await TestClient.connect(port);
    await client.closed;
    await waitFor(() => server.sessions.size === 0);
    assert.ok(logs.some((l) => l.includes('disconnected: register-timeout')));
  });

  test('a registered client is not', async () => {
    const { server, port } = await setup({ registerTimeoutMs: 100, handlers: fakeRegister });
    const client = await TestClient.connect(port);
    await client.register('alice');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(server.sessions.size, 1);
    await client.close();
  });
});

describe('closing with end() (#72)', () => {
  // allowHalfOpen: these clients get the server's FIN but never send their own,
  // like a peer that has vanished. end() alone would wait for TCP to give up.
  const halfOpen = { allowHalfOpen: true };
  const gone = (server) => waitFor(() => server.sessions.size === 0, 2000, 'session to close');
  /**
   * A half-open client does not notice that the server destroyed its side: it
   * already had the server's FIN, and nothing else comes. Data it sends to a
   * destroyed socket is answered with RST, though, which a socket the server
   * is still holding open would accept and ignore. (Windows reports the RST
   * as ECONNABORTED.)
   */
  async function assertDestroyed(socket) {
    const result = new Promise((resolve) => {
      socket.on('error', (err) => resolve(err.code));
      socket.on('close', () => resolve('closed'));
      setTimeout(() => resolve('still open'), 1000).unref();
    });
    socket.write(rawFrame('{"type":"ping","id":1}'));
    socket.write(rawFrame('{"type":"ping","id":2}'));
    const outcome = await result;
    assert.ok(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'closed'].includes(outcome), outcome);
  }

  test('register timeout: a client that keeps its side open is destroyed', async () => {
    const { server, port, logs } = await setup({ registerTimeoutMs: 50, closeGraceMs: 100 });
    const client = await TestClient.connect(port, halfOpen);
    await gone(server);
    assert.ok(logs.some((l) => l.includes('did not close its side within 100 ms')));
    assert.ok(logs.some((l) => l.includes('disconnected: register-timeout')));
    await assertDestroyed(client.socket);
  });

  test('quit: the username is free again without waiting for TCP', async () => {
    const { server, port, logs } = await setup({ handlers: fakeRegister, closeGraceMs: 100 });
    const client = await TestClient.connect(port, halfOpen);
    await client.register('alice');
    assert.deepEqual(await client.request({ type: 'quit', id: 1 }), { type: 'ok', id: 1 });
    await gone(server);
    assert.ok(logs.some((l) => l.includes('disconnected: quit')));
    assert.equal(server.users.size, 0);
    const again = await TestClient.connect(port);
    assert.equal((await again.register('alice')).type, 'ok');
    client.socket.destroy();
    await again.close();
  });

  test('framing error: the connection is destroyed after the grace period', async () => {
    const { server, port, logs } = await setup({ closeGraceMs: 100 });
    const client = await TestClient.connect(port, halfOpen);
    client.sendRaw(header(0));
    assert.equal((await client.next()).code, ErrorCode.FRAME_TOO_LARGE);
    await gone(server);
    assert.ok(logs.some((l) => l.includes('disconnected: protocol-error')));
    client.socket.destroy();
  });

  test('SERVER_FULL: the refused connection is closed too', async () => {
    const { port } = await setup({ maxClients: 1, closeGraceMs: 100 });
    const first = await TestClient.connect(port);
    const refused = await TestClient.connect(port, { welcome: false, ...halfOpen });
    assert.equal((await refused.next()).code, ErrorCode.SERVER_FULL);
    await new Promise((r) => setTimeout(r, 300));
    await assertDestroyed(refused.socket);
    await first.close();
  });

  test('a client that closes normally never reaches the timer', async () => {
    const { server, port, logs } = await setup({ closeGraceMs: 100 });
    const client = await TestClient.connect(port);
    assert.deepEqual(await client.request({ type: 'quit', id: 1 }), { type: 'ok', id: 1 });
    await client.closed;
    await gone(server);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!logs.some((l) => l.includes('did not close its side')));
  });
});

describe('shutdown', () => {
  test('every client gets shutdown and is closed; close() resolves', async () => {
    const { server, port } = await setup();
    const clients = await Promise.all([1, 2, 3].map(() => TestClient.connect(port)));
    const closing = server.close({ reason: 'test over' });
    for (const c of clients) {
      assert.deepEqual(await c.next(), { type: 'shutdown', reason: 'test over' });
      await c.closed;
    }
    await closing;
    assert.equal(server.sessions.size, 0);
  });

  test('a client that never closes its side is destroyed after the grace period', async () => {
    const { server, port } = await setup();
    // allowHalfOpen: this client does not answer the server's FIN with its own.
    const stubborn = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    stubborn.on('error', () => {});
    await new Promise((r) => stubborn.once('connect', r));
    await waitFor(() => server.sessions.size === 1);
    const started = Date.now();
    await server.close({ graceMs: 150 });
    assert.ok(Date.now() - started >= 140, 'waited for the grace period');
    assert.equal(server.sessions.size, 0);
    stubborn.destroy();
  });

  test('new connections are refused while shutting down', async () => {
    const { server, port } = await setup();
    const keep = await TestClient.connect(port);
    keep.socket.pause(); // do not react, so the server stays in its grace period
    const closing = server.close({ graceMs: 200 });
    const late = net.connect({ host: '127.0.0.1', port });
    const result = await new Promise((resolve) => {
      late.on('error', (err) => resolve(err.code));
      late.on('close', () => resolve('closed'));
    });
    assert.ok(['closed', 'ECONNREFUSED', 'ECONNRESET'].includes(result), result);
    keep.socket.resume();
    await closing;
  });
});
