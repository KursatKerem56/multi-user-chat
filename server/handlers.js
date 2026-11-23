// Request handlers, one per request type (docs/PROTOCOL.md, section 4).
//
// A handler is `(ctx) => void` with ctx = { server, session, message }.
// By the time a handler runs, the dispatcher has already done steps 1-4 of
// the order of checks (PROTOCOL.md section 6.3) and validated `id`. The
// handler does steps 5-7: check its own fields (use `requireFields`), then
// field values, then server state, and replies with exactly one
// `session.ok(...)` or `throw new ProtocolError(code, text)`.
// Any other exception is turned into an INTERNAL_ERROR reply.

import { encode, ProtocolError } from '../common/framing.js';
import {
  ErrorCode,
  Event,
  LeaveReason,
  MAX_FRAME_SIZE,
  Reply,
  Request,
  ROOM_PATTERN,
  USERNAME_PATTERN,
} from '../common/protocol.js';
import {
  claimUsername,
  findRoom,
  findUser,
  onlineUsernames,
  joinRoom,
  leaveRoom,
  memberNames,
  requireRoom,
  roomSummaries,
} from './state.js';

/**
 * Step 5 of the order of checks: every listed field must be present with the
 * given JSON type ('string', 'number', 'boolean', 'object').
 *
 *   const { room, text } = requireFields(message, { room: 'string', text: 'string' });
 */
export function requireFields(message, spec) {
  for (const [field, type] of Object.entries(spec)) {
    const value = message[field];
    if (value === undefined || value === null || typeof value !== type) {
      throw new ProtocolError(
        ErrorCode.BAD_REQUEST,
        `"${message.type}" needs a ${type} field "${field}"`,
      );
    }
  }
  return message;
}

/**
 * Step 6 of the order of checks, for the `room` field (PROTOCOL.md section 7).
 * Checked before any lookup, so an unusable name is INVALID_ROOM rather than
 * NOT_IN_ROOM or NO_SUCH_ROOM.
 */
function requireRoomName(room) {
  if (!ROOM_PATTERN.test(room)) {
    throw new ProtocolError(
      ErrorCode.INVALID_ROOM,
      'room name must be 1-32 characters of A-Z a-z 0-9 _ -',
    );
  }
}

/**
 * Step 6 for the `text` field: a message must carry at least one
 * non-whitespace character (PROTOCOL.md section 4).
 */
function requireText(text) {
  if (text.trim().length === 0) {
    throw new ProtocolError(ErrorCode.EMPTY_MESSAGE, 'message text is empty');
  }
}

/**
 * Encode an event before anything about the request has been sent.
 *
 * An event is larger than the request that caused it ("message" instead of
 * "say" or "private" instead of "pm", plus `from` and `ts`, minus `id`), so
 * a request that fits in MAX_FRAME_SIZE can produce an event that does not.
 * Encoding first means
 * such a request fails with one non-fatal FRAME_TOO_LARGE reply and nothing
 * is delivered to anyone, instead of an `ok` followed by a second reply for
 * the same id (PROTOCOL.md section 3: exactly one reply per request).
 */
function encodeEvent(event) {
  try {
    return encode(event);
  } catch (err) {
    if (err instanceof ProtocolError && err.code === ErrorCode.FRAME_TOO_LARGE) {
      throw new ProtocolError(
        ErrorCode.FRAME_TOO_LARGE,
        `text is too long: the ${event.type} event would be over the ${MAX_FRAME_SIZE}-byte frame limit`,
      );
    }
    throw err;
  }
}

export const handlers = {
  [Request.PING]({ session, message }) {
    session.send({ type: Reply.PONG, id: message.id ?? null });
  },

  [Request.QUIT]({ session, message }) {
    session.ok(message);
    session.end('quit');
  },

  /**
   * `register` (#7). Steps 1-4 of the order of checks are already done by the
   * dispatcher: a `register` on a session that already has a username was
   * answered with ALREADY_REGISTERED there, so a name can never be changed.
   */
  [Request.REGISTER]({ server, session, message }) {
    // Step 5: fields.
    const { username } = requireFields(message, { username: 'string' });
    // Step 6: field values (PROTOCOL.md section 7).
    if (!USERNAME_PATTERN.test(username)) {
      throw new ProtocolError(
        ErrorCode.INVALID_USERNAME,
        'username must be 1-20 characters of A-Z a-z 0-9 _ -',
      );
    }
    // Step 7: server state (USERNAME_TAKEN, and the race argument) is in
    // state.js, with the rest of the invariants it has to keep.
    claimUsername(server, session, username);
    // The connection stays open after INVALID_USERNAME or USERNAME_TAKEN, so a
    // client can simply try another name on the same connection. The name is
    // released by the server's cleanup when the connection closes, however it
    // ends (server.js, step 3 of #onClose).
    session.ok(message, { username });
  },

  /**
   * `join` (#8). Creates the room if nobody is in it yet; the sender is
   * acknowledged with the full member list and the other members get a
   * `joined` event.
   */
  [Request.JOIN]({ server, session, message }) {
    const { room: requested } = requireFields(message, { room: 'string' });
    requireRoomName(requested);
    const room = joinRoom(server, session, requested);
    session.ok(message, { room: room.name, members: memberNames(room) });
    // `joined` goes to the other members (PROTOCOL.md 5.2); the sender
    // already learned it from the member list in its own `ok`.
    server.broadcast(
      room.members,
      { type: Event.JOINED, room: room.name, user: session.username },
      { except: session },
    );
  },

  /**
   * `leave` (#8). The room is deleted once its last member leaves, so a
   * `rooms` listing only ever shows rooms somebody is in.
   */
  [Request.LEAVE]({ server, session, message }) {
    const { room: requested } = requireFields(message, { room: 'string' });
    requireRoomName(requested);
    const room = leaveRoom(server, session, requested);
    session.ok(message, { room: room.name });
    // Empty by now means the room is gone; there is nobody left to tell.
    server.broadcast(room.members, {
      type: Event.LEFT,
      room: room.name,
      user: session.username,
      reason: LeaveReason.LEAVE,
    });
  },

  /** `rooms` (#8): every room that exists, with how many members it has. */
  [Request.ROOMS]({ server, session, message }) {
    session.ok(message, { rooms: roomSummaries(server) });
  },

  /** `members` (#8): who is in one room. Readable by any registered user. */
  [Request.MEMBERS]({ server, session, message }) {
    const { room: requested } = requireFields(message, { room: 'string' });
    requireRoomName(requested);
    const room = requireRoom(server, requested);
    session.ok(message, { room: room.name, members: memberNames(room) });
  },

  /**
   * `say` (#9): relay `text` to every member of the room, the sender
   * included. The echo is what tells the sender its message was accepted and
   * where it sits in the room's order (PROTOCOL.md section 4).
   */
  [Request.SAY]({ server, session, message }) {
    const { room: requested, text } = requireFields(message, { room: 'string', text: 'string' });
    // Step 6, in the order PROTOCOL.md 6.3 gives: both field-value checks
    // happen before the membership check, so a `say` with empty text to a
    // room the sender is not in is EMPTY_MESSAGE, not NOT_IN_ROOM.
    requireRoomName(requested);
    requireText(text);
    // Step 7.
    const room = findRoom(server, requested);
    if (!room || !session.rooms.has(room)) {
      throw new ProtocolError(ErrorCode.NOT_IN_ROOM, `not in "${requested}"`);
    }
    // One timestamp from the server clock for every copy, so all members
    // agree on when the message was sent (PROTOCOL.md section 3).
    const ts = Date.now();
    // Encoded once, before anything is sent (see encodeEvent), and that one
    // Buffer is written to every member with a single write each, so two
    // concurrent broadcasts cannot interleave bytes on a socket. A member
    // whose connection is already going away is skipped by sendFrame()
    // without stopping delivery to the rest (DESIGN.md 2.3, 2.4).
    const frame = encodeEvent({
      type: Event.MESSAGE,
      room: room.name,
      from: session.username,
      text,
      ts,
    });
    for (const member of room.members) member.sendFrame(frame, Event.MESSAGE);
    // The echo goes out before the `ok`, as in the example of PROTOCOL.md 9.
    session.ok(message, { ts });
  },

  /**
   * `pm` (#10): deliver `text` to one online user only. The sender gets an
   * `ok` with the timestamp but no copy of its own message: unlike `say`,
   * there is no room order to agree on, and the client already has the text.
   */
  [Request.PM]({ server, session, message }) {
    const { to, text } = requireFields(message, { to: 'string', text: 'string' });
    // Step 6: both field-value checks, before anything is looked up.
    if (!USERNAME_PATTERN.test(to)) {
      throw new ProtocolError(ErrorCode.INVALID_USERNAME, `"${to}" is not a valid username`);
    }
    requireText(text);
    // Step 7. Messaging yourself is refused (PROTOCOL.md section 4); that is
    // checked before NO_SUCH_USER so your own name never reports as offline.
    const target = findUser(server, to);
    if (target === session) {
      throw new ProtocolError(
        ErrorCode.INVALID_TARGET,
        'you cannot send a private message to yourself',
      );
    }
    if (!target) {
      throw new ProtocolError(ErrorCode.NO_SUCH_USER, `no user called "${to}" is online`);
    }
    const ts = Date.now();
    // Encoded before anything is sent, for the same reason as in `say`: the
    // `private` event is larger than the `pm` request, and a request that
    // fits must not get an `ok` for an event that cannot be delivered.
    // `to` is the target's own spelling, so both sides see the same names.
    const frame = encodeEvent({
      type: Event.PRIVATE,
      from: session.username,
      to: target.username,
      text,
      ts,
    });
    target.sendFrame(frame, Event.PRIVATE);
    // Delivery first, then the `ok`, as in the example of PROTOCOL.md 9.
    session.ok(message, { ts });
  },

  /**
   * `users` (#11): every registered user currently online, in the order they
   * registered. The reply is built from the users table itself, so it is
   * always current: a user appears the moment `register` succeeds and is
   * gone as soon as the connection closes (server.js, #onClose).
   *
   * Size: the reply always fits in one frame because the number of
   * connections is capped at MAX_CLIENTS_LIMIT (2,000, server.js), both on
   * the command line and in the ChatServer constructor. At that cap, with
   * every name the full 20 characters, the reply is under 47 KB of the
   * 64 KiB limit; without the cap it would overflow at about 2,850 users.
   */
  [Request.USERS]({ server, session, message }) {
    session.ok(message, { users: onlineUsernames(server) });
  },
};
