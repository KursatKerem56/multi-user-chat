// The users and rooms tables (DESIGN.md section 4.1).
//
// Every change to `server.users` and `server.rooms` that a request handler
// makes goes through this module, so the invariants of DESIGN.md section 4.3
// live in one place instead of being repeated in each handler:
//
//   1. users.get(key) === s  ⇔  s.username !== null and nameKey(s.username) === key
//   2. room.members.has(s)   ⇔  s.rooms.has(room)      (both sides always together)
//   3. every room in `rooms` has at least one member
//   4. s.rooms.size <= MAX_ROOMS_PER_USER
//
// Connection cleanup (ChatServer#onClose) undoes all of this directly, because
// it must run even for a session that is in the middle of a failed request.
//
// These functions are the "server state" step (step 7) of the order of checks
// in PROTOCOL.md section 6.3: they assume the name they are given has already
// passed the pattern check (step 6) and they throw a ProtocolError for a
// conflict with the state as it is at that moment.

import { ProtocolError } from '../common/framing.js';
import { ErrorCode, MAX_ROOMS_PER_USER, nameKey } from '../common/protocol.js';

/**
 * Claim `username` for `session` (#7).
 *
 * The lookup and the claim are a single synchronous sequence with no `await`
 * between them, so no other client's handler can run in between: two clients
 * racing for one name are served one after the other and exactly one finds it
 * free (DESIGN.md section 2.3).
 *
 * @throws {ProtocolError} USERNAME_TAKEN
 */
export function claimUsername(server, session, username) {
  const key = nameKey(username);
  if (server.users.has(key)) {
    throw new ProtocolError(ErrorCode.USERNAME_TAKEN, `username "${username}" is already taken`);
  }
  server.users.set(key, session);
  // The spelling the client chose is what everyone is shown (PROTOCOL.md 3).
  session.username = username;
  return username;
}

/** The session registered under `username`, or undefined. Case-insensitive. */
export function findUser(server, username) {
  return server.users.get(nameKey(username));
}

/** The room called `name`, or undefined. Case-insensitive. */
export function findRoom(server, name) {
  return server.rooms.get(nameKey(name));
}

/**
 * Add `session` to the room called `name`, creating the room if no one is in
 * it yet (DESIGN.md section 4.4). Returns the room.
 *
 * Both error cases are checked before the room is created, so a refused join
 * can never leave an empty room behind (invariant 3).
 *
 * @throws {ProtocolError} ALREADY_IN_ROOM, ROOM_LIMIT
 */
export function joinRoom(server, session, name) {
  const key = nameKey(name);
  const existing = server.rooms.get(key);
  if (existing && session.rooms.has(existing)) {
    throw new ProtocolError(ErrorCode.ALREADY_IN_ROOM, `already in "${existing.name}"`);
  }
  if (session.rooms.size >= MAX_ROOMS_PER_USER) {
    throw new ProtocolError(
      ErrorCode.ROOM_LIMIT,
      `a user may be in at most ${MAX_ROOMS_PER_USER} rooms at once`,
    );
  }
  const room = existing ?? { name, members: new Set(), createdAt: Date.now() };
  if (!existing) server.rooms.set(key, room);
  // Invariant 2: membership is stored on both sides, always together.
  room.members.add(session);
  session.rooms.add(room);
  return room;
}

/**
 * Remove `session` from the room called `name` and return the room, deleting
 * it once its last member is gone (invariant 3).
 *
 * @throws {ProtocolError} NOT_IN_ROOM
 */
export function leaveRoom(server, session, name) {
  const room = findRoom(server, name);
  if (!room || !session.rooms.has(room)) {
    throw new ProtocolError(ErrorCode.NOT_IN_ROOM, `not in "${name}"`);
  }
  room.members.delete(session);
  session.rooms.delete(room);
  if (room.members.size === 0) server.rooms.delete(nameKey(room.name));
  return room;
}

/** The room called `name`, for a request that only reads it. @throws NO_SUCH_ROOM */
export function requireRoom(server, name) {
  const room = findRoom(server, name);
  if (!room) throw new ProtocolError(ErrorCode.NO_SUCH_ROOM, `no room called "${name}"`);
  return room;
}

/** Display names of a room's members, oldest member first. */
export const memberNames = (room) => [...room.members].map((s) => s.username);

/** Every room with its member count, for the `rooms` reply (PROTOCOL.md 4). */
export const roomSummaries = (server) =>
  [...server.rooms.values()].map((room) => ({ name: room.name, members: room.members.size }));

/** Display names of every registered user online, oldest registration first. */
export const onlineUsernames = (server) => [...server.users.values()].map((s) => s.username);
