// Request handlers, one per request type (docs/PROTOCOL.md, section 4).
//
// A handler is `(ctx) => void` with ctx = { server, session, message }.
// By the time a handler runs, the dispatcher has already done steps 1-4 of
// the order of checks (PROTOCOL.md section 6.3) and validated `id`. The
// handler does steps 5-7: check its own fields (use `requireFields`), then
// field values, then server state, and replies with exactly one
// `session.ok(...)` or `throw new ProtocolError(code, text)`.
// Any other exception is turned into an INTERNAL_ERROR reply.

import { ProtocolError } from '../common/framing.js';
import { ErrorCode, nameKey, Reply, Request, USERNAME_PATTERN } from '../common/protocol.js';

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

/** Placeholder for handlers owned by other issues, until they are merged. */
const notImplemented = (issue) => () => {
  throw new Error(`not implemented yet (issue ${issue})`);
};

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
    // Step 7: server state. Names are unique case-insensitively, but the
    // spelling the client chose is what everyone is shown (PROTOCOL.md 3).
    //
    // Race safety (DESIGN.md 2.3): the lookup and the claim below are plain
    // synchronous statements with no `await` between them, so this handler
    // runs to completion before any other client's handler starts. Two
    // clients sending `register` with the same name in the same instant are
    // served one after the other and exactly one finds the name free.
    const key = nameKey(username);
    if (server.users.has(key)) {
      throw new ProtocolError(ErrorCode.USERNAME_TAKEN, `username "${username}" is already taken`);
    }
    server.users.set(key, session);
    session.username = username;
    // The connection stays open after INVALID_USERNAME or USERNAME_TAKEN, so a
    // client can simply try another name on the same connection. The name is
    // released by the server's cleanup when the connection closes, however it
    // ends (server.js, step 3 of #onClose).
    session.ok(message, { username });
  },

  [Request.JOIN]: notImplemented('#8'),
  [Request.LEAVE]: notImplemented('#8'),
  [Request.ROOMS]: notImplemented('#8'),
  [Request.MEMBERS]: notImplemented('#8'),
  [Request.SAY]: notImplemented('#9'),
  [Request.PM]: notImplemented('#10'),
  [Request.USERS]: notImplemented('#11'),
};
