// Issue #9: deliver room messages to all members.
// Specification: PROTOCOL.md sections 4, 5.2 and 6.3; DESIGN.md 2.3, 2.4 and 5.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, MAX_FRAME_SIZE } from '../common/protocol.js';
import { startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Unsolicited events (PROTOCOL.md 5.2); everything else is a reply. */
const EVENTS = new Set(['welcome', 'message', 'private', 'joined', 'left', 'shutdown', 'ping']);

/** Events set aside by ask() while it looked for a reply, per client. */
const stashed = new WeakMap();

/** Next message for `client`, taking anything ask() set aside first. */
function nextMessage(client, ms) {
  const queue = stashed.get(client);
  if (queue?.length) return Promise.resolve(queue.shift());
  return client.next(ms);
}

/**
 * Send a request and return its reply. Events that arrive first (the sender's
 * own echo, which comes before the `ok`; a `joined` from a later arrival) are
 * kept for collect() rather than dropped.
 */
async function ask(client, message) {
  client.send(message);
  for (;;) {
    // Read from the socket, never from the stash: a stashed event would
    // otherwise be taken and stashed again forever.
    const m = await client.next();
    if (!EVENTS.has(m.type)) return m;
    if (!stashed.has(client)) stashed.set(client, []);
    stashed.get(client).push(m);
  }
}

/** A registered client, optionally already in `room`. */
async function user(port, username, room) {
  const client = await TestClient.connect(port);
  assert.equal((await client.register(username)).type, 'ok');
  if (room) assert.equal((await ask(client, { type: 'join', id: 2, room })).type, 'ok');
  return client;
}

/** Read `n` messages, skipping the `joined` events of later arrivals. */
async function collect(client, n) {
  const out = [];
  while (out.length < n) {
    const m = await nextMessage(client);
    if (m.type !== 'joined' && m.type !== 'left') out.push(m);
  }
  return out;
}

describe('say: delivery', () => {
  test('every member receives the message, the sender included', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');
    const carol = await user(port, 'carol', 'lab');

    const ok = await ask(alice, { type: 'say', id: 5, room: 'lab', text: 'hello' });
    assert.equal(ok.type, 'ok');
    assert.equal(ok.id, 5);
    assert.equal(typeof ok.ts, 'number');

    const expected = { type: 'message', room: 'lab', from: 'alice', text: 'hello', ts: ok.ts };
    // The sender's echo doubles as its delivery confirmation (PROTOCOL.md 4).
    assert.deepEqual((await collect(alice, 1))[0], expected);
    assert.deepEqual((await collect(bob, 1))[0], expected);
    assert.deepEqual((await collect(carol, 1))[0], expected);

    await Promise.all([alice.close(), bob.close(), carol.close()]);
  });

  test('one timestamp from the server clock is shared by every copy', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');

    const before = Date.now();
    const ok = await ask(alice, { type: 'say', id: 5, room: 'lab', text: 'hi' });
    const after = Date.now();

    const mine = (await collect(alice, 1))[0];
    const theirs = (await collect(bob, 1))[0];
    assert.equal(mine.ts, ok.ts);
    assert.equal(theirs.ts, ok.ts);
    assert.ok(ok.ts >= before && ok.ts <= after, 'ts is taken when the request is handled');

    await Promise.all([alice.close(), bob.close()]);
  });

  test('a message goes only to its own room', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    await ask(alice, { type: 'join', id: 3, room: 'other' });
    const bob = await user(port, 'bob', 'other');
    await alice.next(); // bob's `joined` for "other"

    await ask(alice, { type: 'say', id: 5, room: 'lab', text: 'only in lab' });
    const mine = (await collect(alice, 1))[0];
    assert.equal(mine.room, 'lab');
    // bob is in "other" only, so nothing reached him.
    assert.equal(bob.pending, 0);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('the room is addressed case-insensitively and echoed in its own spelling', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'Lab');

    const ok = await ask(alice, { type: 'say', id: 5, room: 'lAB', text: 'hi' });
    assert.equal(ok.type, 'ok');
    assert.equal((await collect(alice, 1))[0].room, 'Lab');

    await alice.close();
  });

  test('text is relayed byte for byte, including newlines and emoji', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');

    const text = 'line one\nline two\ttabbed  "quoted" \\ ğüşiöç 😀🙂';
    await ask(alice, { type: 'say', id: 5, room: 'lab', text });
    assert.equal((await collect(bob, 1))[0].text, text);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('a message filling the frame arrives whole, over many TCP segments', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');

    // Well inside the limit; the exact boundary has its own tests below.
    const text = 'x'.repeat(MAX_FRAME_SIZE - 200);
    await ask(alice, { type: 'say', id: 5, room: 'lab', text });

    const got = (await collect(bob, 1))[0];
    assert.equal(got.text.length, text.length);
    assert.equal(got.text, text);

    await Promise.all([alice.close(), bob.close()]);
  });
});

describe('say: the frame-size boundary (exactly one reply per request)', () => {
  /** Longest ASCII text whose `message` event from `from` to `room` still fits in one frame. */
  function longestText(room, from) {
    const empty = { type: 'message', room, from, text: '', ts: Date.now() };
    return MAX_FRAME_SIZE - Buffer.byteLength(JSON.stringify(empty));
  }

  test('the longest text whose event fits is delivered to everyone', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');

    const text = 'x'.repeat(longestText('lab', 'alice'));
    const ok = await ask(alice, { type: 'say', id: 3, room: 'lab', text });
    assert.equal(ok.type, 'ok');
    assert.equal((await collect(bob, 1))[0].text.length, text.length);
    assert.equal((await collect(alice, 1))[0].text.length, text.length);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('one byte more: one FRAME_TOO_LARGE reply, the connection stays, nobody gets it', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const bob = await user(port, 'bob', 'lab');
    assert.equal((await alice.next()).type, 'joined'); // bob's

    const text = 'x'.repeat(longestText('lab', 'alice') + 1);
    const request = { type: 'say', id: 3, room: 'lab', text };
    // The request itself fits: only the event it would produce does not.
    assert.ok(Buffer.byteLength(JSON.stringify(request)) <= MAX_FRAME_SIZE);

    alice.send(request);
    const reply = await alice.next();
    assert.equal(reply.type, 'error');
    assert.equal(reply.code, ErrorCode.FRAME_TOO_LARGE);
    assert.equal(reply.id, 3);

    // Exactly one reply: the next thing alice receives answers her ping, so
    // there was no `ok`, no second error and no echo for request 3.
    assert.deepEqual(await alice.request({ type: 'ping', id: 4 }), { type: 'pong', id: 4 });
    assert.equal(alice.socket.destroyed, false);
    // bob received nothing either: his ping reply is the first thing he gets.
    assert.deepEqual(await bob.request({ type: 'ping', id: 5 }), { type: 'pong', id: 5 });

    await Promise.all([alice.close(), bob.close()]);
  });
});

describe('say: acceptance criteria — 5 clients sending at once', () => {
  test('every client receives every message, intact and in one order', async () => {
    const { port } = await setup();
    const names = ['u0', 'u1', 'u2', 'u3', 'u4'];
    const clients = [];
    for (const name of names) clients.push(await user(port, name, 'lab'));
    // Drain the `joined` events the earlier arrivals received.
    for (const c of clients) while (c.pending) await c.next();

    const perClient = 10;
    // Every client sends all its messages without waiting for any reply, so
    // the 50 requests are interleaved on the server.
    for (const [i, client] of clients.entries()) {
      for (let n = 0; n < perClient; n++) {
        client.send({ type: 'say', id: 100 + n, room: 'lab', text: `${names[i]}-${n}` });
      }
    }

    const total = names.length * perClient;
    const transcripts = await Promise.all(
      clients.map(async (c) => {
        const seen = [];
        // `ok` replies and `message` events share the connection; keep the latter.
        while (seen.length < total) {
          const m = await c.next(5000);
          if (m.type === 'message') seen.push(m);
        }
        return seen;
      }),
    );

    for (const [i, seen] of transcripts.entries()) {
      assert.equal(seen.length, total, `${names[i]} did not receive every message`);
      // Nothing corrupted: every text is one of the ones that were sent.
      const expected = new Set(
        names.flatMap((n) => Array.from({ length: perClient }, (_, k) => `${n}-${k}`)),
      );
      assert.deepEqual(new Set(seen.map((m) => m.text)), expected);
      // Each sender's own messages kept their order.
      for (const name of names) {
        const fromName = seen.filter((m) => m.from === name).map((m) => m.text);
        assert.deepEqual(
          fromName,
          Array.from({ length: perClient }, (_, k) => `${name}-${k}`),
          `${names[i]} saw ${name}'s messages out of order`,
        );
      }
    }

    // Every member saw the room in the same order (DESIGN.md 2.3).
    const order = (seen) => seen.map((m) => `${m.from}:${m.text}`).join(',');
    for (const seen of transcripts.slice(1)) {
      assert.equal(order(seen), order(transcripts[0]), 'members disagree on the room order');
    }

    await Promise.all(clients.map((c) => c.close()));
  });
});

describe('say: errors (PROTOCOL.md 6.3)', () => {
  test('a non-member gets NOT_IN_ROOM and nobody else is disturbed', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const outsider = await user(port, 'outsider');

    const refused = await ask(outsider, { type: 'say', id: 5, room: 'lab', text: 'hi' });
    assert.equal(refused.code, ErrorCode.NOT_IN_ROOM);
    assert.equal(refused.id, 5);
    assert.equal(alice.pending, 0, 'the refused message must not reach the room');

    await Promise.all([alice.close(), outsider.close()]);
  });

  test('a room that does not exist is NOT_IN_ROOM, not NO_SUCH_ROOM', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const refused = await ask(alice, { type: 'say', id: 5, room: 'ghost', text: 'hi' });
    assert.equal(refused.code, ErrorCode.NOT_IN_ROOM);
    await alice.close();
  });

  test('empty or whitespace-only text is EMPTY_MESSAGE', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');

    for (const [i, text] of ['', '   ', '\n\t '].entries()) {
      const refused = await ask(alice, { type: 'say', id: 10 + i, room: 'lab', text });
      assert.equal(refused.code, ErrorCode.EMPTY_MESSAGE, `"${text}" should be refused`);
    }
    // Whitespace around real text is kept, not trimmed away.
    await ask(alice, { type: 'say', id: 20, room: 'lab', text: '  hi  ' });
    assert.equal((await collect(alice, 1))[0].text, '  hi  ');

    await alice.close();
  });

  test('the field-value checks come before the membership check', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    // Not a member of "lab", and the text is empty: EMPTY_MESSAGE wins (6.3).
    assert.equal(
      (await ask(alice, { type: 'say', id: 5, room: 'lab', text: ' ' })).code,
      ErrorCode.EMPTY_MESSAGE,
    );
    // An unusable room name is INVALID_ROOM, checked before the text.
    assert.equal(
      (await ask(alice, { type: 'say', id: 6, room: 'two words', text: ' ' })).code,
      ErrorCode.INVALID_ROOM,
    );

    await alice.close();
  });

  test('a missing room or text is BAD_REQUEST', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice', 'lab');

    assert.equal(
      (await ask(alice, { type: 'say', id: 5, room: 'lab' })).code,
      ErrorCode.BAD_REQUEST,
    );
    assert.equal(
      (await ask(alice, { type: 'say', id: 6, text: 'hi' })).code,
      ErrorCode.BAD_REQUEST,
    );
    assert.equal(
      (await ask(alice, { type: 'say', id: 7, room: 'lab', text: 42 })).code,
      ErrorCode.BAD_REQUEST,
    );

    await alice.close();
  });

  test('an unregistered client cannot say anything', async () => {
    const { port } = await setup();
    const anon = await TestClient.connect(port);
    const refused = await ask(anon, { type: 'say', id: 1, room: 'lab', text: 'hi' });
    assert.equal(refused.code, ErrorCode.NOT_REGISTERED);
    await anon.close();
  });
});

describe('say: a member that is going away does not stop the others', () => {
  test('a dead socket in the room is skipped and cleaned up', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice', 'lab');
    const dead = await user(port, 'dead', 'lab');
    const carol = await user(port, 'carol', 'lab');
    for (const c of [alice, dead, carol]) while (c.pending) await c.next();

    // Gone without a FIN: the server has not noticed yet when `say` runs.
    dead.socket.resetAndDestroy();

    const ok = await ask(alice, { type: 'say', id: 5, room: 'lab', text: 'still works' });
    assert.equal(ok.type, 'ok');
    assert.equal((await collect(carol, 1))[0].text, 'still works');
    assert.equal((await collect(alice, 1))[0].text, 'still works');

    await waitFor(() => server.users.size === 2, 2000, 'the dead session to be cleaned up');
    assert.equal(server.rooms.get('lab').members.size, 2);

    await Promise.all([alice.close(), carol.close()]);
  });

  test('a client that stops reading is dropped; the room keeps working', async () => {
    // disconnect.test.js (#12) covers the slow-consumer rule with a stand-in
    // handler; this checks it holds for a real room broadcast.
    const { server, port, logs } = await setup({ maxOutboundBuffer: 256 * 1024 });
    const alice = await user(port, 'alice', 'lab');
    const stuck = await user(port, 'stuck', 'lab');
    await alice.next(); // stuck's `joined`

    stuck.socket.pause(); // stops reading: TCP flow control does the rest
    const text = 'y'.repeat(60_000);
    // Batches of 10, each answered before the next is sent, so alice never has
    // much more than one batch (600 KB) queued. Without that, the server can
    // read dozens of coalesced `say`s in one event-loop turn and queue their
    // echoes to alice faster than she reads them, past the 4 MiB hard limit,
    // and alice is dropped as well. Only the stuck client's queue keeps growing.
    let oks = 0;
    let echoes = 0;
    for (let batch = 0; batch < 28; batch++) {
      for (let i = 0; i < 10; i++) {
        alice.send({ type: 'say', id: 200 + batch * 10 + i, room: 'lab', text });
      }
      while (oks < (batch + 1) * 10) {
        const m = await alice.next(10_000);
        if (m.type === 'ok') oks++;
        else if (m.type === 'message') echoes++;
      }
    }

    await waitFor(() => server.users.size === 1, 10_000, 'the slow consumer to be dropped');
    assert.equal(server.stats.disconnects['slow-consumer'], 1);
    assert.ok(logs.some((l) => l.includes('stuck') && l.includes('is not reading')));
    // alice was never blocked: every one of her requests was answered while
    // the stuck client's queue was growing, and she is still connected.
    assert.equal(alice.socket.destroyed, false);
    assert.equal(server.sessions.size, 1);
    assert.equal(server.rooms.get('lab').members.size, 1);
    assert.equal(oks, 280, 'alice should have been answered for every say');
    assert.equal(echoes, 280, 'alice should have received her own echo for every say');

    stuck.socket.destroy();
    await alice.close();
  });
});
