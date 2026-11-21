// Stand-ins for the server's request handlers #7–#11, which are not merged
// yet, so the client (#14, #15) can be tested against the real ChatServer.
// They follow docs/PROTOCOL.md (sections 4, 6.3, 7) and the state rules in
// docs/DESIGN.md (section 4). They are test fixtures only: the real handlers
// in server/handlers.js replace them once #7–#11 land.

import { ProtocolError } from '../../common/framing.js';
import {
  ErrorCode,
  Event,
  LeaveReason,
  MAX_ROOMS_PER_USER,
  nameKey,
  ROOM_PATTERN,
  USERNAME_PATTERN,
} from '../../common/protocol.js';
import { requireFields } from '../../server/handlers.js';

const fail = (code, message) => {
  throw new ProtocolError(code, message);
};
const names = (sessions) => [...sessions].map((s) => s.username);

function checkText(text) {
  if (text.trim() === '') fail(ErrorCode.EMPTY_MESSAGE, 'message is empty');
}

function checkRoom(room) {
  if (!ROOM_PATTERN.test(room)) fail(ErrorCode.INVALID_ROOM, `invalid room name "${room}"`);
}

export const specHandlers = {
  register({ server, session, message }) {
    const { username } = requireFields(message, { username: 'string' });
    if (!USERNAME_PATTERN.test(username)) {
      fail(ErrorCode.INVALID_USERNAME, `invalid username "${username}"`);
    }
    if (server.users.has(nameKey(username))) {
      fail(ErrorCode.USERNAME_TAKEN, `username "${username}" is already in use`);
    }
    session.username = username;
    server.users.set(nameKey(username), session);
    session.ok(message, { username });
  },

  join({ server, session, message }) {
    const { room: name } = requireFields(message, { room: 'string' });
    checkRoom(name);
    const key = nameKey(name);
    let room = server.rooms.get(key);
    if (room?.members.has(session)) fail(ErrorCode.ALREADY_IN_ROOM, `already in #${room.name}`);
    if (session.rooms.size >= MAX_ROOMS_PER_USER) {
      fail(ErrorCode.ROOM_LIMIT, `you are already in ${MAX_ROOMS_PER_USER} rooms`);
    }
    if (!room) {
      room = { name, members: new Set(), createdAt: Date.now() };
      server.rooms.set(key, room);
    }
    server.broadcast(room.members, { type: Event.JOINED, room: room.name, user: session.username });
    room.members.add(session);
    session.rooms.add(room);
    session.ok(message, { room: room.name, members: names(room.members) });
  },

  leave({ server, session, message }) {
    const { room: name } = requireFields(message, { room: 'string' });
    checkRoom(name);
    const room = server.rooms.get(nameKey(name));
    if (!room?.members.has(session)) fail(ErrorCode.NOT_IN_ROOM, `you are not in #${name}`);
    room.members.delete(session);
    session.rooms.delete(room);
    if (room.members.size === 0) server.rooms.delete(nameKey(name));
    server.broadcast(room.members, {
      type: Event.LEFT,
      room: room.name,
      user: session.username,
      reason: LeaveReason.LEAVE,
    });
    session.ok(message, { room: room.name });
  },

  say({ server, session, message }) {
    const { room: name, text } = requireFields(message, { room: 'string', text: 'string' });
    checkRoom(name);
    checkText(text);
    const room = server.rooms.get(nameKey(name));
    if (!room?.members.has(session)) fail(ErrorCode.NOT_IN_ROOM, `you are not in #${name}`);
    const ts = Date.now();
    server.broadcast(room.members, {
      type: Event.MESSAGE,
      room: room.name,
      from: session.username,
      text,
      ts,
    });
    session.ok(message, { ts });
  },

  pm({ server, session, message }) {
    const { to, text } = requireFields(message, { to: 'string', text: 'string' });
    checkText(text);
    const target = server.users.get(nameKey(to));
    if (!target) fail(ErrorCode.NO_SUCH_USER, `${to} is not online`);
    if (target === session) fail(ErrorCode.INVALID_TARGET, 'you cannot message yourself');
    const ts = Date.now();
    target.send({ type: Event.PRIVATE, from: session.username, to: target.username, text, ts });
    session.ok(message, { ts });
  },

  rooms({ server, session, message }) {
    const rooms = [...server.rooms.values()].map((r) => ({
      name: r.name,
      members: r.members.size,
    }));
    session.ok(message, { rooms });
  },

  users({ server, session, message }) {
    session.ok(message, { users: names(server.users.values()) });
  },

  members({ server, session, message }) {
    const { room: name } = requireFields(message, { room: 'string' });
    checkRoom(name);
    const room = server.rooms.get(nameKey(name));
    if (!room) fail(ErrorCode.NO_SUCH_ROOM, `no room called #${name}`);
    session.ok(message, { room: room.name, members: names(room.members) });
  },
};
