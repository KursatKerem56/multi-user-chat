// Issue #8: join, leave and list rooms.
// Specification: PROTOCOL.md sections 4, 5.2, 6.2, 6.3 and 7; DESIGN.md 4.3, 4.4.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, MAX_ROOMS_PER_USER, nameKey } from '../common/protocol.js';
import { startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** A registered client. */
async function user(port, username) {
  const client = await TestClient.connect(port);
  const ok = await client.register(username);
  assert.equal(ok.type, 'ok', `${username} could not register`);
  return client;
}

/** DESIGN.md 4.3, invariants 2, 3 and 4. */
function assertRoomTablesConsistent(server) {
  for (const [key, room] of server.rooms) {
    assert.equal(nameKey(room.name), key);
    assert.ok(room.members.size > 0, `room "${room.name}" is empty but still listed`);
    for (const member of room.members) {
      assert.ok(member.rooms.has(room), `${member.username} is a member but has no back-reference`);
    }
  }
  for (const session of server.sessions) {
    assert.ok(session.rooms.size <= MAX_ROOMS_PER_USER);
    for (const room of session.rooms) {
      assert.ok(room.members.has(session), 'back-reference to a room that has no such member');
      assert.equal(server.rooms.get(nameKey(room.name)), room, 'room is not in the table');
    }
  }
}

describe('join', () => {
  test('the first join creates the room; the member list contains the joiner', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');

    const ok = await alice.request({ type: 'join', id: 2, room: 'networks' });
    assert.deepEqual(ok, { type: 'ok', id: 2, room: 'networks', members: ['alice'] });
    assert.equal(server.rooms.size, 1);
    assertRoomTablesConsistent(server);

    await alice.close();
  });

  test('two users in one room: the second sees the first, the first is notified', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'networks' });

    const ok = await bob.request({ type: 'join', id: 2, room: 'networks' });
    assert.deepEqual(ok.members, ['alice', 'bob'], 'members are listed oldest first');

    assert.deepEqual(await alice.next(), {
      type: 'joined',
      room: 'networks',
      user: 'bob',
    });
    // The joiner is not told about its own join: the member list said so.
    assert.equal(bob.pending, 0);
    assert.equal(server.rooms.get('networks').members.size, 2);
    assertRoomTablesConsistent(server);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('the room keeps the spelling of its creator, and is found case-insensitively', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    await alice.request({ type: 'join', id: 2, room: 'NetWorks' });
    const ok = await bob.request({ type: 'join', id: 2, room: 'networks' });
    assert.equal(ok.room, 'NetWorks');
    assert.equal(server.rooms.size, 1, 'the two spellings are one room');
    assert.deepEqual((await alice.next()).room, 'NetWorks');

    await Promise.all([alice.close(), bob.close()]);
  });

  test('a user may be in several rooms at once, up to the limit', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');

    for (let i = 0; i < MAX_ROOMS_PER_USER; i++) {
      const ok = await alice.request({ type: 'join', id: 10 + i, room: `room-${i}` });
      assert.equal(ok.type, 'ok');
    }
    assert.equal(alice.socket.destroyed, false);

    const refused = await alice.request({ type: 'join', id: 99, room: 'one-too-many' });
    assert.equal(refused.code, ErrorCode.ROOM_LIMIT);
    assert.equal(server.rooms.size, MAX_ROOMS_PER_USER, 'a refused join creates no room');
    assert.equal(server.rooms.has('one-too-many'), false);
    assertRoomTablesConsistent(server);

    await alice.close();
  });

  test('joining a room you are already in is ALREADY_IN_ROOM and changes nothing', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    await alice.request({ type: 'join', id: 2, room: 'lab' });

    const refused = await alice.request({ type: 'join', id: 3, room: 'LAB' });
    assert.equal(refused.code, ErrorCode.ALREADY_IN_ROOM);
    assert.equal(refused.id, 3);
    assert.equal(server.rooms.get('lab').members.size, 1);
    assertRoomTablesConsistent(server);

    await alice.close();
  });

  for (const [what, room] of Object.entries({
    empty: '',
    'too long': 'r'.repeat(33),
    'a space': 'two words',
    'a leading #': '#networks',
    'non-ASCII': 'günlük',
  })) {
    test(`rejects a room name with ${what} as INVALID_ROOM`, async () => {
      const { server, port } = await setup();
      const alice = await user(port, 'alice');

      const refused = await alice.request({ type: 'join', id: 2, room });
      assert.equal(refused.code, ErrorCode.INVALID_ROOM);
      assert.equal(server.rooms.size, 0);
      assert.equal(alice.socket.destroyed, false);

      await alice.close();
    });
  }

  test('a missing or non-string room is BAD_REQUEST', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    assert.equal((await alice.request({ type: 'join', id: 2 })).code, ErrorCode.BAD_REQUEST);
    assert.equal(
      (await alice.request({ type: 'join', id: 3, room: 7 })).code,
      ErrorCode.BAD_REQUEST,
    );

    await alice.close();
  });
});

describe('leave', () => {
  test('leaving notifies the remaining members with reason "leave"', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'lab' });
    await bob.request({ type: 'join', id: 2, room: 'lab' });
    await alice.next(); // bob's `joined`

    const ok = await bob.request({ type: 'leave', id: 3, room: 'lab' });
    assert.deepEqual(ok, { type: 'ok', id: 3, room: 'lab' });
    assert.deepEqual(await alice.next(), {
      type: 'left',
      room: 'lab',
      user: 'bob',
      reason: 'leave',
    });
    // The leaver is not told about its own departure.
    assert.equal(bob.pending, 0);
    assert.equal(server.rooms.get('lab').members.size, 1);
    assertRoomTablesConsistent(server);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('the room disappears when its last member leaves, and can be made again', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');

    await alice.request({ type: 'join', id: 2, room: 'lab' });
    await alice.request({ type: 'leave', id: 3, room: 'lab' });
    assert.equal(server.rooms.size, 0, 'an empty room must be deleted (DESIGN.md 4.3)');
    // Invariant 2: the session's own back-reference is gone as well.
    assert.equal([...server.sessions][0].rooms.size, 0);

    const again = await alice.request({ type: 'join', id: 4, room: 'lab' });
    assert.deepEqual(again.members, ['alice']);
    assertRoomTablesConsistent(server);

    await alice.close();
  });

  test('leaving a room you are not in, or one that does not exist, is NOT_IN_ROOM', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'lab' });

    assert.equal(
      (await bob.request({ type: 'leave', id: 3, room: 'lab' })).code,
      ErrorCode.NOT_IN_ROOM,
    );
    assert.equal(
      (await bob.request({ type: 'leave', id: 4, room: 'nowhere' })).code,
      ErrorCode.NOT_IN_ROOM,
    );
    // Nobody else was disturbed by the refusals.
    assert.equal(server.rooms.get('lab').members.size, 1);
    assert.equal(alice.pending, 0);
    assertRoomTablesConsistent(server);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('an invalid room name is INVALID_ROOM, not NOT_IN_ROOM', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const refused = await alice.request({ type: 'leave', id: 2, room: 'two words' });
    assert.equal(refused.code, ErrorCode.INVALID_ROOM);
    await alice.close();
  });

  test('leaving one room does not affect the others', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    await alice.request({ type: 'join', id: 2, room: 'one' });
    await alice.request({ type: 'join', id: 3, room: 'two' });

    await alice.request({ type: 'leave', id: 4, room: 'one' });
    assert.deepEqual([...server.rooms.keys()], ['two']);
    assertRoomTablesConsistent(server);

    await alice.close();
  });
});

describe('rooms and members listings', () => {
  test('rooms lists every room with its member count', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    assert.deepEqual((await alice.request({ type: 'rooms', id: 2 })).rooms, []);

    await alice.request({ type: 'join', id: 3, room: 'Lab' });
    await bob.request({ type: 'join', id: 3, room: 'lab' });
    await bob.request({ type: 'join', id: 4, room: 'quiet' });
    await alice.next(); // bob's `joined`

    const reply = await alice.request({ type: 'rooms', id: 5 });
    assert.deepEqual(reply.rooms, [
      { name: 'Lab', members: 2 },
      { name: 'quiet', members: 1 },
    ]);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('members lists who is in a room, for a non-member too', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    const nosy = await user(port, 'nosy');
    await alice.request({ type: 'join', id: 2, room: 'lab' });
    await bob.request({ type: 'join', id: 2, room: 'lab' });
    await alice.next();

    const reply = await nosy.request({ type: 'members', id: 3, room: 'LAB' });
    assert.deepEqual(reply, { type: 'ok', id: 3, room: 'lab', members: ['alice', 'bob'] });

    await Promise.all([alice.close(), bob.close(), nosy.close()]);
  });

  test('members of a room that does not exist is NO_SUCH_ROOM', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const refused = await alice.request({ type: 'members', id: 2, room: 'ghost' });
    assert.equal(refused.code, ErrorCode.NO_SUCH_ROOM);
    await alice.close();
  });

  test('both listings need a registered user', async () => {
    const { port } = await setup();
    const anon = await TestClient.connect(port);
    assert.equal((await anon.request({ type: 'rooms', id: 1 })).code, ErrorCode.NOT_REGISTERED);
    assert.equal(
      (await anon.request({ type: 'members', id: 2, room: 'lab' })).code,
      ErrorCode.NOT_REGISTERED,
    );
    await anon.close();
  });
});

describe('rooms and disconnects (#12 cleanup, exercised through the real handlers)', () => {
  test('a disconnect removes the user from every room and tells the members', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'lab' });
    await alice.request({ type: 'join', id: 3, room: 'quiet' });
    await bob.request({ type: 'join', id: 2, room: 'lab' });
    await alice.next(); // bob's `joined`

    bob.socket.resetAndDestroy();
    assert.deepEqual(await alice.next(), {
      type: 'left',
      room: 'lab',
      user: 'bob',
      reason: 'disconnect',
    });
    await waitFor(() => server.users.size === 1, 2000, 'bob to be cleaned up');
    assert.deepEqual([...server.rooms.keys()], ['lab', 'quiet']);
    assertRoomTablesConsistent(server);

    await alice.close();
  });

  test('the last member disconnecting deletes the room', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    await alice.request({ type: 'join', id: 2, room: 'lab' });

    alice.socket.resetAndDestroy();
    await waitFor(() => server.sessions.size === 0, 2000, 'the session to close');
    assert.equal(server.rooms.size, 0);
    assertRoomTablesConsistent(server);
  });
});
