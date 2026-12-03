// Issue #18: unit tests for the users and rooms tables (server/state.js).
//
// These run the state functions on plain objects, without sockets, so every
// branch and every invariant of DESIGN.md section 4.3 can be checked directly.
// The integration tests (scenario.test.js and the per-feature files) check the
// same invariants through a real server.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, MAX_ROOMS_PER_USER } from '../common/protocol.js';
import {
  claimUsername,
  findRoom,
  findUser,
  joinRoom,
  leaveRoom,
  memberNames,
  onlineUsernames,
  requireRoom,
  roomSummaries,
} from '../server/state.js';
import { assertInvariants } from './helpers.js';

/** The part of a ChatServer that state.js uses. */
function fakeServer() {
  return { users: new Map(), rooms: new Map(), sessions: new Set() };
}

/** The part of a Session that state.js uses, already open on `server`. */
function fakeSession(server) {
  const session = { username: null, rooms: new Set(), closed: false };
  server.sessions.add(session);
  return session;
}

/** A session that has registered as `username`. */
function registered(server, username) {
  const session = fakeSession(server);
  claimUsername(server, session, username);
  return session;
}

const fails = (code) => (err) => {
  assert.equal(err.name, 'ProtocolError');
  assert.equal(err.code, code);
  return true;
};

describe('claimUsername', () => {
  test('records the session under the lower-case key and keeps the spelling', () => {
    const server = fakeServer();
    const session = fakeSession(server);

    assert.equal(claimUsername(server, session, 'AliCe'), 'AliCe');
    assert.equal(session.username, 'AliCe');
    assert.equal(server.users.get('alice'), session);
    assertInvariants(server);
  });

  test('a name taken in any spelling is USERNAME_TAKEN and nothing changes', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const other = fakeSession(server);

    for (const name of ['alice', 'ALICE', 'Alice']) {
      assert.throws(() => claimUsername(server, other, name), fails(ErrorCode.USERNAME_TAKEN));
    }
    assert.equal(other.username, null, 'the loser stays unregistered');
    assert.equal(server.users.get('alice'), alice, 'the owner keeps the name');
    assert.equal(server.users.size, 1);
    assertInvariants(server);
  });

  test('findUser is case-insensitive and undefined for unknown names', () => {
    const server = fakeServer();
    const bob = registered(server, 'Bob');

    assert.equal(findUser(server, 'bob'), bob);
    assert.equal(findUser(server, 'BOB'), bob);
    assert.equal(findUser(server, 'carol'), undefined);
  });
});

describe('joinRoom', () => {
  test('the first join creates the room in the creator’s spelling', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');

    const room = joinRoom(server, alice, 'Networks');
    assert.equal(room.name, 'Networks');
    assert.equal(server.rooms.get('networks'), room);
    assert.deepEqual(memberNames(room), ['alice']);
    assert.ok(alice.rooms.has(room));
    assertInvariants(server);
  });

  test('a later join, in any spelling, adds to the same room', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const bob = registered(server, 'bob');

    const first = joinRoom(server, alice, 'Networks');
    const second = joinRoom(server, bob, 'NETWORKS');
    assert.equal(second, first);
    assert.equal(server.rooms.size, 1);
    assert.equal(second.name, 'Networks', 'the creator’s spelling is kept');
    assert.deepEqual(memberNames(first), ['alice', 'bob'], 'oldest member first');
    assertInvariants(server);
  });

  test('joining a room you are in is ALREADY_IN_ROOM and changes nothing', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const room = joinRoom(server, alice, 'lab');

    assert.throws(() => joinRoom(server, alice, 'LAB'), fails(ErrorCode.ALREADY_IN_ROOM));
    assert.equal(room.members.size, 1);
    assert.equal(alice.rooms.size, 1);
    assertInvariants(server);
  });

  test(`the ${MAX_ROOMS_PER_USER + 1}th room is ROOM_LIMIT and is not created`, () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    for (let i = 0; i < MAX_ROOMS_PER_USER; i++) joinRoom(server, alice, `room${i}`);

    assert.throws(() => joinRoom(server, alice, 'one-more'), fails(ErrorCode.ROOM_LIMIT));
    assert.equal(findRoom(server, 'one-more'), undefined, 'a refused join leaves no empty room');
    assert.equal(alice.rooms.size, MAX_ROOMS_PER_USER);
    assertInvariants(server);
  });

  test('at the limit, joining an existing room is still ROOM_LIMIT', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const bob = registered(server, 'bob');
    const busy = joinRoom(server, bob, 'busy');
    for (let i = 0; i < MAX_ROOMS_PER_USER; i++) joinRoom(server, alice, `room${i}`);

    assert.throws(() => joinRoom(server, alice, 'busy'), fails(ErrorCode.ROOM_LIMIT));
    assert.deepEqual(memberNames(busy), ['bob']);
    assertInvariants(server);
  });
});

describe('leaveRoom', () => {
  test('removes the member on both sides and keeps a room that still has members', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const bob = registered(server, 'bob');
    const room = joinRoom(server, alice, 'lab');
    joinRoom(server, bob, 'lab');

    assert.equal(leaveRoom(server, alice, 'LAB'), room);
    assert.equal(room.members.has(alice), false);
    assert.equal(alice.rooms.has(room), false);
    assert.equal(findRoom(server, 'lab'), room);
    assertInvariants(server);
  });

  test('the last member leaving deletes the room; a new join makes a fresh one', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const old = joinRoom(server, alice, 'Lab');

    leaveRoom(server, alice, 'lab');
    assert.equal(server.rooms.size, 0);
    assertInvariants(server);

    const fresh = joinRoom(server, alice, 'LAB');
    assert.notEqual(fresh, old);
    assert.equal(fresh.name, 'LAB', 'the new creator’s spelling');
    assertInvariants(server);
  });

  test('a room you are not in, or one that does not exist, is NOT_IN_ROOM', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const bob = registered(server, 'bob');
    joinRoom(server, bob, 'lab');

    assert.throws(() => leaveRoom(server, alice, 'lab'), fails(ErrorCode.NOT_IN_ROOM));
    assert.throws(() => leaveRoom(server, alice, 'nowhere'), fails(ErrorCode.NOT_IN_ROOM));
    assert.deepEqual(memberNames(findRoom(server, 'lab')), ['bob']);
    assertInvariants(server);
  });

  test('leaving one room leaves the user’s other rooms alone', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    joinRoom(server, alice, 'a');
    const b = joinRoom(server, alice, 'b');

    leaveRoom(server, alice, 'a');
    assert.deepEqual([...alice.rooms], [b]);
    assert.deepEqual(
      roomSummaries(server).map((r) => r.name),
      ['b'],
    );
    assertInvariants(server);
  });
});

describe('read-only lookups and listings', () => {
  test('requireRoom finds a room case-insensitively, else NO_SUCH_ROOM', () => {
    const server = fakeServer();
    const room = joinRoom(server, registered(server, 'alice'), 'Lab');

    assert.equal(requireRoom(server, 'lab'), room);
    assert.throws(() => requireRoom(server, 'nowhere'), fails(ErrorCode.NO_SUCH_ROOM));
  });

  test('roomSummaries gives every room with its member count, in creation order', () => {
    const server = fakeServer();
    const alice = registered(server, 'alice');
    const bob = registered(server, 'bob');
    joinRoom(server, alice, 'first');
    joinRoom(server, bob, 'second');
    joinRoom(server, bob, 'first');

    assert.deepEqual(roomSummaries(server), [
      { name: 'first', members: 2 },
      { name: 'second', members: 1 },
    ]);
  });

  test('onlineUsernames lists registered users in registration order', () => {
    const server = fakeServer();
    fakeSession(server); // connected, never registered
    registered(server, 'Zed');
    registered(server, 'amy');

    assert.deepEqual(onlineUsernames(server), ['Zed', 'amy']);
  });
});

describe('assertInvariants itself', () => {
  // The integration tests trust this checker, so make sure it does catch each
  // kind of broken state instead of passing everything.
  const broken = {
    'a user filed under the wrong key': (server) => {
      server.users.set('mallory', registered(server, 'alice'));
    },
    'a closed session still in users': (server) => {
      registered(server, 'alice').closed = true;
    },
    'membership on one side only': (server) => {
      const alice = registered(server, 'alice');
      joinRoom(server, alice, 'lab');
      alice.rooms.clear();
    },
    'an empty room still listed': (server) => {
      const alice = registered(server, 'alice');
      const room = joinRoom(server, alice, 'lab');
      room.members.clear();
      alice.rooms.clear();
    },
    'a member that has disconnected': (server) => {
      const alice = registered(server, 'alice');
      joinRoom(server, alice, 'lab');
      server.sessions.delete(alice);
      server.users.delete('alice');
    },
    'too many rooms': (server) => {
      const alice = registered(server, 'alice');
      for (let i = 0; i <= MAX_ROOMS_PER_USER; i++) {
        const room = { name: `r${i}`, members: new Set([alice]) };
        server.rooms.set(room.name, room);
        alice.rooms.add(room);
      }
    },
  };

  for (const [what, breakIt] of Object.entries(broken)) {
    test(`catches ${what}`, () => {
      const server = fakeServer();
      breakIt(server);
      assert.throws(() => assertInvariants(server), assert.AssertionError);
    });
  }
});
