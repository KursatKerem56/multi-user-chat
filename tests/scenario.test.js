// Issue #18: integration tests for the server logic as a whole.
//
// The per-feature files (register, rooms, say, pm, users, disconnect, ...)
// test each request in depth. This file drives one real server, with the real
// handlers, through whole sessions of several scripted clients, and checks the
// invariants of DESIGN.md section 4.3 after every step:
//
//   1. a scripted session that uses every request type, its events and its
//      common errors, in the order of the #18 task list;
//   2. a seeded random walk of requests and abrupt disconnects whose every
//      reply is compared with a simple model of what the server should hold.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, nameKey } from '../common/protocol.js';
import { assertInvariants, startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup(options = {}) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Nothing has been sent to `client` that it has not read: a ping is answered next. */
async function assertNothingPending(client, who) {
  const pong = await client.request({ type: 'ping', id: 9999 });
  assert.deepEqual(pong, { type: 'pong', id: 9999 }, `${who} got an unexpected message`);
}

describe('a scripted session through every request type', () => {
  test('register, join/leave, say, pm, listings, errors and quit', async () => {
    const { server, port } = await setup();
    const step = () => assertInvariants(server);
    const alice = await TestClient.connect(port);
    const bob = await TestClient.connect(port);
    const carol = await TestClient.connect(port);
    for (const client of [alice, bob, carol]) assert.equal(client.welcome.type, 'welcome');

    // register, and a duplicate name in another spelling
    assert.deepEqual(await alice.register('alice'), { type: 'ok', id: 1, username: 'alice' });
    const taken = await bob.register('Alice');
    assert.equal(taken.code, ErrorCode.USERNAME_TAKEN);
    assert.deepEqual(await bob.register('bob'), { type: 'ok', id: 1, username: 'bob' });
    assert.equal((await carol.register('carol')).type, 'ok');
    step();

    // join: the joiner gets the member list, the others a `joined` event
    assert.deepEqual(await alice.request({ type: 'join', id: 2, room: 'lab' }), {
      type: 'ok',
      id: 2,
      room: 'lab',
      members: ['alice'],
    });
    assert.deepEqual(await bob.request({ type: 'join', id: 2, room: 'LAB' }), {
      type: 'ok',
      id: 2,
      room: 'lab',
      members: ['alice', 'bob'],
    });
    assert.deepEqual(await alice.next(), { type: 'joined', room: 'lab', user: 'bob' });
    step();

    // say: every member gets the message (the sender first its echo, then ok)
    alice.send({ type: 'say', id: 3, room: 'lab', text: 'hello lab' });
    const echo = await alice.next();
    assert.deepEqual(await alice.next(), { type: 'ok', id: 3, ts: echo.ts });
    assert.deepEqual(echo, {
      type: 'message',
      room: 'lab',
      from: 'alice',
      text: 'hello lab',
      ts: echo.ts,
    });
    assert.deepEqual(await bob.next(), echo);
    await assertNothingPending(carol, 'carol (not in lab)');
    step();

    // pm: only the target gets it; no shared room is needed
    const pmOk = await bob.request({ type: 'pm', id: 4, to: 'CAROL', text: 'psst' });
    assert.equal(pmOk.type, 'ok');
    assert.deepEqual(await carol.next(), {
      type: 'private',
      from: 'bob',
      to: 'carol',
      text: 'psst',
      ts: pmOk.ts,
    });
    await assertNothingPending(alice, 'alice (not the pm target)');
    step();

    // listings, from a user who is in no room
    assert.deepEqual(await carol.request({ type: 'rooms', id: 5 }), {
      type: 'ok',
      id: 5,
      rooms: [{ name: 'lab', members: 2 }],
    });
    assert.deepEqual(await carol.request({ type: 'members', id: 6, room: 'Lab' }), {
      type: 'ok',
      id: 6,
      room: 'lab',
      members: ['alice', 'bob'],
    });
    assert.deepEqual(await carol.request({ type: 'users', id: 7 }), {
      type: 'ok',
      id: 7,
      users: ['alice', 'bob', 'carol'],
    });

    // errors: each is answered and the connection stays usable
    const errors = [
      [carol, { type: 'say', id: 8, room: 'lab', text: 'hi' }, ErrorCode.NOT_IN_ROOM],
      [carol, { type: 'leave', id: 9, room: 'lab' }, ErrorCode.NOT_IN_ROOM],
      [carol, { type: 'members', id: 10, room: 'nowhere' }, ErrorCode.NO_SUCH_ROOM],
      [alice, { type: 'join', id: 11, room: 'lab' }, ErrorCode.ALREADY_IN_ROOM],
      [alice, { type: 'join', id: 12, room: 'bad room!' }, ErrorCode.INVALID_ROOM],
      [alice, { type: 'say', id: 13, room: 'lab', text: '   ' }, ErrorCode.EMPTY_MESSAGE],
      [alice, { type: 'pm', id: 14, to: 'nobody', text: 'hi' }, ErrorCode.NO_SUCH_USER],
      [alice, { type: 'pm', id: 15, to: 'ALICE', text: 'hi' }, ErrorCode.INVALID_TARGET],
      [alice, { type: 'join', id: 16 }, ErrorCode.BAD_REQUEST],
      [alice, { type: 'register', id: 17, username: 'again' }, ErrorCode.ALREADY_REGISTERED],
      [alice, { type: 'dance', id: 18 }, ErrorCode.UNKNOWN_TYPE],
    ];
    for (const [client, request, code] of errors) {
      const reply = await client.request(request);
      assert.equal(reply.type, 'error', `${request.type} should fail with ${code}`);
      assert.equal(reply.id, request.id);
      assert.equal(reply.code, code, `${JSON.stringify(request)}: ${reply.message}`);
      step();
    }
    await assertNothingPending(bob, 'bob (errors are not broadcast)');
    for (const client of [alice, carol]) await assertNothingPending(client, 'after errors');

    // leave: the remaining member is told; the room survives
    assert.deepEqual(await bob.request({ type: 'leave', id: 19, room: 'lab' }), {
      type: 'ok',
      id: 19,
      room: 'lab',
    });
    assert.deepEqual(await alice.next(), {
      type: 'left',
      room: 'lab',
      user: 'bob',
      reason: 'leave',
    });
    assert.equal(server.rooms.get('lab').members.size, 1);
    step();

    // quit: ok, then the server closes; the last member gone deletes the room
    assert.deepEqual(await alice.request({ type: 'quit', id: 20 }), { type: 'ok', id: 20 });
    await alice.closed;
    await waitFor(() => server.sessions.size === 2, 2000, 'alice to be cleaned up');
    assert.equal(server.rooms.size, 0);
    assert.deepEqual((await carol.request({ type: 'users', id: 21 })).users, ['bob', 'carol']);
    step();

    // the freed name can be registered again
    const alice2 = await TestClient.connect(port);
    assert.equal((await alice2.register('ALICE')).username, 'ALICE');
    step();

    await Promise.all([alice2, bob, carol].map((c) => c.close()));
    await waitFor(() => server.sessions.size === 0, 2000, 'everyone to be cleaned up');
    assert.equal(server.users.size, 0);
    step();
  });
});

/** Small seeded PRNG (mulberry32), so a failing walk can be replayed from its seed. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Names in several spellings, so that case-insensitive matching is exercised.
const NAMES = ['ana', 'Ana', 'ben', 'BEN', 'cem', 'deniz', 'Ece', 'fatma'];
const ROOMS = ['lab', 'Lab', 'LAB', 'hall', 'yard'];
const CLIENTS = 6;
const STEPS = 400;
const REPLY_TYPES = new Set(['ok', 'error', 'pong']);

/** Next reply to a request, skipping the events (joined, left, message, private) before it. */
async function reply(client) {
  for (;;) {
    const message = await client.next();
    if (REPLY_TYPES.has(message.type)) return message;
  }
}

/**
 * What the server should hold, kept by the test: users in registration order
 * and rooms with their members in joining order, both keyed by nameKey.
 */
class Model {
  users = new Map(); // key -> display name
  rooms = new Map(); // key -> { name, members: [display names] }

  register(name) {
    if (this.users.has(nameKey(name))) return ErrorCode.USERNAME_TAKEN;
    this.users.set(nameKey(name), name);
    return null;
  }

  memberOf(user, room) {
    return this.rooms.get(nameKey(room))?.members.includes(user) ?? false;
  }

  join(user, room) {
    if (this.memberOf(user, room)) return ErrorCode.ALREADY_IN_ROOM;
    const entry = this.rooms.get(nameKey(room)) ?? { name: room, members: [] };
    entry.members.push(user);
    this.rooms.set(nameKey(room), entry);
    return null;
  }

  leave(user, room) {
    if (!this.memberOf(user, room)) return ErrorCode.NOT_IN_ROOM;
    const entry = this.rooms.get(nameKey(room));
    entry.members = entry.members.filter((m) => m !== user);
    if (entry.members.length === 0) this.rooms.delete(nameKey(room));
    return null;
  }

  disconnect(user) {
    for (const room of [...this.rooms.values()]) {
      if (room.members.includes(user)) this.leave(user, room.name);
    }
    this.users.delete(nameKey(user));
  }
}

async function randomWalk(seed) {
  const rand = random(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const { server, port } = await setup();
  const model = new Model();
  /** One slot per client: its connection and the name it registered (or null). */
  const slots = [];
  for (let i = 0; i < CLIENTS; i++)
    slots.push({ client: await TestClient.connect(port), user: null });

  let id = 0;
  const counts = {};
  for (let n = 0; n < STEPS; n++) {
    const slot = pick(slots);
    const roll = rand();
    const ctx = `seed ${seed}, step ${n}`;

    // About 1 step in 25: an abrupt disconnect (RST), then a fresh connection.
    if (roll < 0.04) {
      counts.drop = (counts.drop ?? 0) + 1;
      const before = server.sessions.size;
      slot.client.socket.resetAndDestroy();
      await waitFor(() => server.sessions.size === before - 1, 2000, `${ctx}: cleanup`);
      if (slot.user) model.disconnect(slot.user);
      slot.client = await TestClient.connect(port);
      slot.user = null;
      assertInvariants(server);
      continue;
    }

    const room = pick(ROOMS);
    const target = pick(NAMES);
    const text = `m${n}`;
    const request = slot.user
      ? pick([
          { type: 'join', room },
          { type: 'join', room },
          { type: 'leave', room },
          { type: 'say', room, text },
          { type: 'pm', to: target, text },
          { type: 'rooms' },
          { type: 'members', room },
          { type: 'users' },
          { type: 'register', username: target },
        ])
      : pick([
          { type: 'register', username: target },
          { type: 'register', username: target },
          { type: 'join', room },
          { type: 'users' },
        ]);
    request.id = ++id;
    counts[request.type] = (counts[request.type] ?? 0) + 1;

    // The expected error code, or null for ok, from the model.
    let expected = null;
    if (!slot.user) {
      expected = request.type === 'register' ? model.register(target) : ErrorCode.NOT_REGISTERED;
    } else if (request.type === 'register') {
      expected = ErrorCode.ALREADY_REGISTERED;
    } else if (request.type === 'join') {
      expected = model.join(slot.user, room);
    } else if (request.type === 'leave') {
      expected = model.leave(slot.user, room);
    } else if (request.type === 'say') {
      expected = model.memberOf(slot.user, room) ? null : ErrorCode.NOT_IN_ROOM;
    } else if (request.type === 'pm') {
      if (nameKey(target) === nameKey(slot.user)) expected = ErrorCode.INVALID_TARGET;
      else if (!model.users.has(nameKey(target))) expected = ErrorCode.NO_SUCH_USER;
    } else if (request.type === 'members') {
      expected = model.rooms.has(nameKey(room)) ? null : ErrorCode.NO_SUCH_ROOM;
    }

    slot.client.send(request);
    const answer = await reply(slot.client);
    const what = `${ctx}: ${slot.user ?? '(unregistered)'} ${JSON.stringify(request)}`;
    assert.equal(answer.id, request.id, `${what}: reply to the wrong request`);
    if (expected) {
      assert.equal(answer.type, 'error', `${what}: expected ${expected}`);
      assert.equal(answer.code, expected, `${what}: ${answer.message}`);
    } else {
      assert.equal(answer.type, 'ok', `${what}: ${answer.code} ${answer.message}`);
    }

    // The contents of successful replies must match the model as well.
    if (!expected) {
      if (request.type === 'register') slot.user = target;
      if (request.type === 'join' || request.type === 'members') {
        const entry = model.rooms.get(nameKey(room));
        assert.equal(answer.room, entry.name, `${what}: room spelling`);
        assert.deepEqual(answer.members, entry.members, `${what}: member list`);
      }
      if (request.type === 'users') {
        assert.deepEqual(answer.users, [...model.users.values()], `${what}: users`);
      }
      if (request.type === 'rooms') {
        const rooms = [...model.rooms.values()].map((r) => ({
          name: r.name,
          members: r.members.length,
        }));
        assert.deepEqual(answer.rooms, rooms, `${what}: rooms`);
      }
    }
    assertInvariants(server);
  }

  // The walk must have covered every kind of step, or it proves little.
  for (const type of [
    'drop',
    'register',
    'join',
    'leave',
    'say',
    'pm',
    'rooms',
    'members',
    'users',
  ]) {
    assert.ok(counts[type] > 0, `seed ${seed}: the walk never did ${type}`);
  }

  // Everyone leaving, cleanly or not, empties the server.
  for (const [i, slot] of slots.entries()) {
    if (i % 2) slot.client.socket.resetAndDestroy();
    else await slot.client.close();
  }
  await waitFor(() => server.sessions.size === 0, 2000, `seed ${seed}: final cleanup`);
  assert.equal(server.users.size, 0);
  assert.equal(server.rooms.size, 0);
}

describe('a seeded random walk of requests and abrupt disconnects', () => {
  for (const seed of [1, 18, 2026]) {
    test(`seed ${seed}: ${STEPS} steps, ${CLIENTS} clients, every reply matches the model`, () =>
      randomWalk(seed));
  }
});
