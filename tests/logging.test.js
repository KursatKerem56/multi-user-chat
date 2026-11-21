import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../server/logger.js';
import { rawFrame } from '../tools/raw-frame/cases.js';
import { specHandlers } from './fixtures/spec-handlers.js';
import { startServer, TestClient, waitFor } from './helpers.js';

/** A real logger whose writes are kept in `writes`, one entry per line. */
function captureLogger(level) {
  const writes = [];
  const sink = { write: (s) => writes.push(s) };
  return { logger: createLogger({ level, stdout: sink, stderr: sink }), writes };
}

const servers = [];
async function setup({ level = 'info', ...options } = {}) {
  const { logger, writes } = captureLogger(level);
  const ctx = await startServer({ logger, handlers: specHandlers, ...options });
  servers.push(ctx.server);
  return { ...ctx, writes };
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

const has = (writes, re) => writes.some((w) => re.test(w));
const count = (writes, re) => writes.filter((w) => re.test(w)).length;

describe('server log', () => {
  test('a session can be followed from connect to quit in the log', async () => {
    const { port, writes } = await setup();
    const alice = await TestClient.connect(port);
    await alice.register('alice');
    await alice.request({ type: 'join', id: 2, room: 'general' });
    alice.send({ type: 'say', id: 3, room: 'general', text: 'hi' });
    await alice.next(); // the message event
    await alice.next(); // the ok
    await alice.request({ type: 'leave', id: 4, room: 'general' });
    alice.send({ type: 'quit', id: 5 });
    await alice.closed;
    await waitFor(() => has(writes, /disconnected:/), 2000, 'the disconnect line');

    const expected = [
      /#\d+ \(127\.0\.0\.1:\d+\) connected/,
      /#\d+ alice \(127\.0\.0\.1:\d+\) registered\n$/,
      /alice \(127\.0\.0\.1:\d+\) joined general\n$/,
      /alice \(127\.0\.0\.1:\d+\) left general\n$/,
      /alice \(127\.0\.0\.1:\d+\) disconnected: quit \(clean\) after/,
    ];
    let at = -1;
    for (const re of expected) {
      const next = writes.findIndex((w, i) => i > at && re.test(w));
      assert.ok(next > at, `missing or out of order: ${re}\n${writes.join('')}`);
      at = next;
    }
  });

  test('request errors are logged with the request type, the code and the text', async () => {
    const { port, writes } = await setup();
    const client = await TestClient.connect(port);
    client.sendRaw(rawFrame('not json'));
    await client.next();
    await client.request({ type: 'dance' });
    await client.request({ type: 'join', id: 1, room: 'general' });
    assert.ok(has(writes, /\(malformed\): error MALFORMED "payload is not valid JSON"/));
    assert.ok(has(writes, /"dance": error UNKNOWN_TYPE "unknown request type \\"dance\\""/));
    assert.ok(has(writes, /join: error NOT_REGISTERED "register before sending \\"join\\""/));
  });

  test('user text cannot add a line to the log', async () => {
    const { port, writes } = await setup();
    const client = await TestClient.connect(port);
    const forged = 'x\n2026-01-01T00:00:00.000Z INFO  #9 mallory (10.0.0.9:5000) registered';
    await client.request({ type: forged + 'y'.repeat(60000) });
    for (const w of writes) {
      assert.equal(w.indexOf('\n'), w.length - 1, `one write, one line: ${w.slice(0, 120)}`);
      assert.match(w, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [A-Z]{4,5} +\S/);
      assert.ok(!w.startsWith('2026-01-01T00:00:00.000Z'), w.slice(0, 120));
    }
    const line = writes.find((w) => w.includes('UNKNOWN_TYPE'));
    assert.ok(line.length < 1000, `${line.length} characters`);
  });

  test('disconnects say whether they were clean, abrupt or by the server', async () => {
    const { port, writes } = await setup();
    const quitter = await TestClient.connect(port);
    await quitter.register('quitter');
    quitter.send({ type: 'quit', id: 2 });
    await quitter.closed;
    const closer = await TestClient.connect(port);
    await closer.register('closer');
    await closer.close(); // FIN without quit
    const resetter = await TestClient.connect(port);
    await resetter.register('resetter');
    resetter.socket.resetAndDestroy();
    const framer = await TestClient.connect(port);
    await framer.register('framer');
    framer.sendRaw(Buffer.alloc(4)); // length prefix 0
    await framer.closed;
    await waitFor(() => count(writes, /disconnected:/) === 4, 2000, 'four disconnect lines');
    assert.ok(has(writes, /quitter .*disconnected: quit \(clean\)/));
    assert.ok(has(writes, /closer .*disconnected: eof \(abrupt\)/));
    assert.ok(has(writes, /resetter .*disconnected: reset \(abrupt\)/));
    assert.ok(has(writes, /framer .*disconnected: protocol-error \(by the server\)/));
  });

  test('debug logs every frame in and out with its type and size; info does not', async () => {
    const debug = await setup({ level: 'debug' });
    const a = await TestClient.connect(debug.port);
    await a.request({ type: 'ping', id: 1 });
    // {"type":"ping","id":1} is 22 bytes, plus the 4-byte header; the pong is the same size.
    assert.ok(has(debug.writes, /DEBUG #\d+ \(127\.0\.0\.1:\d+\) <- ping 26 B\n$/));
    assert.ok(has(debug.writes, /DEBUG #\d+ \(127\.0\.0\.1:\d+\) -> pong 26 B\n$/));
    assert.ok(has(debug.writes, /-> welcome \d+ B\n$/));

    const info = await setup({ level: 'info' });
    const b = await TestClient.connect(info.port);
    await b.request({ type: 'ping', id: 1 });
    assert.ok(!info.writes.some((w) => w.includes(' <- ') || w.includes(' -> ')));
  });

  test('snapshot counts clients, bytes and messages relayed, and keeps them after a disconnect', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);
    const bob = await TestClient.connect(port);
    await alice.register('alice');
    await bob.register('bob');
    await alice.request({ type: 'join', id: 2, room: 'general' });
    await bob.request({ type: 'join', id: 2, room: 'general' });
    alice.send({ type: 'say', id: 3, room: 'general', text: 'hi' });
    await waitFor(() => server.snapshot().relayed === 1, 2000, 'one relayed message');
    const before = server.snapshot();
    assert.equal(before.clients, 2);
    assert.ok(before.bytesIn > 0 && before.bytesOut > 0, JSON.stringify(before));

    bob.send({ type: 'quit', id: 4 });
    await bob.closed;
    await waitFor(() => server.snapshot().clients === 1, 2000, 'bob gone');
    const later = server.snapshot();
    assert.ok(later.bytesIn >= before.bytesIn, JSON.stringify(later));
    assert.ok(later.bytesOut >= before.bytesOut, JSON.stringify(later));
    assert.equal(later.relayed, 1);
  });

  test('stats are logged every statsIntervalMs and stop after close()', async () => {
    const { server, writes } = await setup({ statsIntervalMs: 30 });
    const stats = / stats: \{/;
    await waitFor(() => count(writes, stats) >= 2, 2000, 'two stats lines');
    const json = writes.find((w) => stats.test(w)).split(' stats: ')[1];
    assert.equal(JSON.parse(json).clients, 0);
    await server.close({ graceMs: 50 });
    const n = count(writes, stats);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(count(writes, stats), n);
  });
});
