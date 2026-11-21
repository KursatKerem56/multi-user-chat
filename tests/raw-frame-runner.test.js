import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encode } from '../common/framing.js';
import { ErrorCode } from '../common/protocol.js';
import { requireFields } from '../server/handlers.js';
import { selectCases } from '../tools/raw-frame/cases.js';
import { formatResult, runCase } from '../tools/raw-frame/runner.js';
import { fakeRegister, startServer, waitFor } from './helpers.js';

const byId = (id) => selectCases([id])[0];

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** A bare TCP server for the failure cases, instead of a ChatServer. */
const fakeSockets = new Set();
const fakeServers = [];
async function fakeServer(onConnection) {
  const server = net.createServer((socket) => {
    fakeSockets.add(socket);
    socket.on('error', () => {}); // the tool may reset the connection; nothing to check here
    onConnection(socket);
  });
  fakeServers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
const fakeWelcome = { type: 'welcome', server: 'fake', version: 1, maxFrameSize: 65536 };
after(() => {
  for (const socket of fakeSockets) socket.destroy();
  for (const server of fakeServers) server.close();
});

const passes = (r) => assert.equal(r.pass, true, r.problems.join('; '));

describe('raw-frame runner', () => {
  test('zero-length: FRAME_TOO_LARGE, closed by the server, bystander still answered', async () => {
    const { port } = await setup();
    const r = await runCase(byId('zero-length'), { port });
    passes(r);
    assert.equal(r.steps[0].reply.code, ErrorCode.FRAME_TOO_LARGE);
    assert.equal(r.steps[0].reply.id, null);
    assert.equal(r.end, 'server');
    assert.equal(r.bystander.ok, true);
  });

  test('garbage: FRAME_TOO_LARGE and closed', async () => {
    const { port } = await setup();
    const r = await runCase(byId('garbage'), { port });
    passes(r);
    assert.equal(r.steps[0].reply.code, ErrorCode.FRAME_TOO_LARGE);
    assert.equal(r.end, 'server');
  });

  test('truncated: no reply, closed by the tool, and the server logs the discarded bytes', async () => {
    const { port, logs } = await setup();
    const r = await runCase(byId('truncated'), { port });
    passes(r);
    assert.equal(r.steps[0].reply, null);
    assert.equal(r.end, 'client');
    // 4-byte header + 10 payload bytes
    await waitFor(() => logs.some((l) => l.includes('discarded 14 bytes of an incomplete frame')));
  });

  test('invalid-json, not-object and unknown-type keep the connection open', async () => {
    const { port } = await setup();
    for (const id of ['invalid-json', 'not-object', 'unknown-type']) {
      const r = await runCase(byId(id), { port });
      passes(r);
      assert.equal(r.end, 'open', id);
    }
  });

  test('before-register: NOT_REGISTERED four times, then pong', async () => {
    const { port } = await setup();
    const r = await runCase(byId('before-register'), { port });
    passes(r);
    assert.deepEqual(
      r.steps.map((s) => s.reply.code ?? s.reply.type),
      ['NOT_REGISTERED', 'NOT_REGISTERED', 'NOT_REGISTERED', 'NOT_REGISTERED', 'pong'],
    );
  });

  test('split: a ping sent one byte at a time gets its pong', async () => {
    const { port } = await setup();
    const r = await runCase(byId('split'), { port });
    passes(r);
    assert.deepEqual(r.steps[0].reply, { type: 'pong', id: 7 });
  });

  test('e8-sequence passes with register and join stand-ins', async () => {
    const strictJoin = ({ session, message }) => {
      requireFields(message, { room: 'string' });
      session.ok(message, { room: message.room, members: [] });
    };
    const { port } = await setup({ handlers: { ...fakeRegister, join: strictJoin } });
    passes(await runCase(byId('e8-sequence'), { port }));
  });

  test('a wrong reply is a FAIL that names both', async () => {
    const register = ({ session, message }) =>
      session.error(message, ErrorCode.INVALID_USERNAME, 'no');
    const { port } = await setup({ handlers: { register } });
    const r = await runCase(byId('e8-sequence'), { port });
    assert.equal(r.pass, false);
    assert.match(r.problems[0], /expected ok, got error INVALID_USERNAME/);
  });

  test('idle: the server closes an unregistered connection', async () => {
    const { port } = await setup({ registerTimeoutMs: 200 });
    const r = await runCase(byId('idle'), { port, closeWaitMs: 2000 });
    passes(r);
    assert.equal(r.end, 'server');
    assert.ok(r.endAfterMs >= 150 && r.endAfterMs < 2000, `${r.endAfterMs} ms`);
    assert.equal(r.bystander, null);
  });

  test('a silent server is reported, not waited on', async () => {
    const port = await fakeServer(() => {});
    await assert.rejects(
      runCase(byId('zero-length'), { port, timeoutMs: 300 }),
      /no welcome from 127\.0\.0\.1:\d+ within 300 ms/,
    );
  });

  test('a connection closed before the reply is a FAIL, found at once', async () => {
    // The server reads the frame, then hangs up without answering.
    const port = await fakeServer((socket) => {
      socket.write(encode(fakeWelcome));
      socket.on('data', () => socket.end());
    });
    const startedAt = Date.now();
    const r = await runCase(byId('unknown-type'), { port });
    assert.equal(r.pass, false);
    assert.equal(r.steps[0].problem, 'closed before the reply');
    assert.ok(Date.now() - startedAt < 1000, 'waited for the reply timeout instead');
  });

  test('a second reply in the same chunk is a FAIL on its step', async () => {
    const twoReplies = Buffer.concat([
      encode({ type: 'error', id: null, code: 'UNKNOWN_TYPE', message: 'unknown type' }),
      encode({ type: 'error', id: null, code: 'INTERNAL_ERROR', message: 'internal error' }),
    ]);
    const port = await fakeServer((socket) => {
      socket.write(encode(fakeWelcome));
      socket.on('data', () => socket.write(twoReplies));
    });
    const r = await runCase(byId('unknown-type'), { port });
    assert.equal(r.pass, false);
    assert.ok(
      r.problems.includes('unknown type: extra reply error INTERNAL_ERROR'),
      r.problems.join('; '),
    );
  });

  test('a reply after the last step is a FAIL and is printed', async () => {
    const late = { type: 'error', id: null, code: 'INTERNAL_ERROR', message: 'late' };
    const port = await fakeServer((socket) => {
      socket.write(encode(fakeWelcome));
      socket.on('data', () => {
        socket.write(encode({ type: 'error', id: null, code: 'UNKNOWN_TYPE', message: 'x' }));
        setTimeout(() => socket.destroyed || socket.write(encode(late)), 50);
      });
    });
    const r = await runCase(byId('unknown-type'), { port });
    assert.equal(r.pass, false);
    assert.ok(
      r.problems.includes('unexpected message after the last step: error INTERNAL_ERROR'),
      r.problems.join('; '),
    );
    assert.match(formatResult(r), /<- \(unexpected\) error INTERNAL_ERROR/);
  });

  test('formatResult shows the bytes, the reply, the end and the verdict', async () => {
    const { port } = await setup();
    const text = formatResult(await runCase(byId('zero-length'), { port }));
    for (const part of [
      '-> 00 00 00 00',
      'FRAME_TOO_LARGE',
      'closed by the server (FIN)',
      'PASS',
    ]) {
      assert.ok(text.includes(part), `missing "${part}" in:\n${text}`);
    }
  });
});
