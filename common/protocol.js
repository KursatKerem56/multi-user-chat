// Protocol constants shared by server and client.
// The specification is docs/PROTOCOL.md; keep both in sync.

export const PROTOCOL_VERSION = 1;

/** Size of the length prefix in front of every frame, in bytes. */
export const HEADER_SIZE = 4;

/** Largest allowed payload (JSON bytes, header not included). */
export const MAX_FRAME_SIZE = 64 * 1024;

export const MAX_ROOMS_PER_USER = 10;

/** Clients that do not register within this time are disconnected. */
export const REGISTER_TIMEOUT_MS = 30_000;

/** The server pings a registered client that has sent nothing for this long (section 5.3). */
export const PING_INTERVAL_MS = 15_000;

/** The server disconnects a client once this many pings in a row went unanswered. */
export const MAX_MISSED_PINGS = 2;

export const USERNAME_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
export const ROOM_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Requests a client can send (section 4). */
export const Request = Object.freeze({
  REGISTER: 'register',
  JOIN: 'join',
  LEAVE: 'leave',
  SAY: 'say',
  PM: 'pm',
  ROOMS: 'rooms',
  USERS: 'users',
  MEMBERS: 'members',
  PING: 'ping',
  QUIT: 'quit',
});

/** Requests accepted before the client has registered (section 8). */
export const PRE_REGISTER_REQUESTS = new Set([Request.REGISTER, Request.PING, Request.QUIT]);

/** Replies and events the server sends (section 5). */
export const Reply = Object.freeze({
  OK: 'ok',
  ERROR: 'error',
  PONG: 'pong',
});

export const Event = Object.freeze({
  WELCOME: 'welcome',
  MESSAGE: 'message',
  PRIVATE: 'private',
  JOINED: 'joined',
  LEFT: 'left',
  SHUTDOWN: 'shutdown',
  PING: 'ping',
});

/** Values of the `reason` field in `left` events. */
export const LeaveReason = Object.freeze({
  LEAVE: 'leave',
  DISCONNECT: 'disconnect',
});

/** Error codes (section 6.2). */
export const ErrorCode = Object.freeze({
  FRAME_TOO_LARGE: 'FRAME_TOO_LARGE',
  SERVER_FULL: 'SERVER_FULL',
  MALFORMED: 'MALFORMED',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_REGISTERED: 'NOT_REGISTERED',
  ALREADY_REGISTERED: 'ALREADY_REGISTERED',
  INVALID_USERNAME: 'INVALID_USERNAME',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  INVALID_ROOM: 'INVALID_ROOM',
  ALREADY_IN_ROOM: 'ALREADY_IN_ROOM',
  NOT_IN_ROOM: 'NOT_IN_ROOM',
  ROOM_LIMIT: 'ROOM_LIMIT',
  NO_SUCH_ROOM: 'NO_SUCH_ROOM',
  NO_SUCH_USER: 'NO_SUCH_USER',
  INVALID_TARGET: 'INVALID_TARGET',
  EMPTY_MESSAGE: 'EMPTY_MESSAGE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/**
 * Error codes after which the server closes the connection (section 6.1), when
 * sent with `id: null`. FRAME_TOO_LARGE is also the ordinary, non-fatal reply
 * to a `say` or `pm` whose event would not fit in one frame (section 6.3, step 8).
 */
export const FATAL_ERRORS = new Set([ErrorCode.FRAME_TOO_LARGE, ErrorCode.SERVER_FULL]);

/** Canonical key for case-insensitive username / room lookups (section 3). */
export const nameKey = (name) => name.toLowerCase();
