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
import { ErrorCode, Reply, Request } from '../common/protocol.js';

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

  [Request.REGISTER]: notImplemented('#7'),
  [Request.JOIN]: notImplemented('#8'),
  [Request.LEAVE]: notImplemented('#8'),
  [Request.ROOMS]: notImplemented('#8'),
  [Request.MEMBERS]: notImplemented('#8'),
  [Request.SAY]: notImplemented('#9'),
  [Request.PM]: notImplemented('#10'),
  [Request.USERS]: notImplemented('#11'),
};
