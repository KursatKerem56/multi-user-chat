// ChatServer: accepts TCP clients and dispatches their requests
// (docs/DESIGN.md: concurrency model in section 2, lifecycle in section 6).
//
// Everything runs on Node's single event loop: each 'data' event is handled
// to completion before the next one, so the state tables below need no locks.

import net from 'node:net';
import { encode, parsePayload, ProtocolError } from '../common/framing.js';
import {
  ErrorCode,
  Event,
  LeaveReason,
  MAX_FRAME_SIZE,
  nameKey,
  PRE_REGISTER_REQUESTS,
  PROTOCOL_VERSION,
  REGISTER_TIMEOUT_MS,
  Request,
  Reply,
} from '../common/protocol.js';
import { handlers as defaultHandlers } from './handlers.js';
import { Session } from './session.js';

const KNOWN_REQUESTS = new Set(Object.values(Request));
const SERVER_NAME = 'multi-user-chat';

export const DEFAULT_MAX_CLIENTS = 100;
export const SHUTDOWN_GRACE_MS = 2000;
/** Slow-consumer limit: bytes queued for one client (DESIGN.md section 5). */
export const MAX_OUTBOUND_BUFFER = 1024 * 1024;

/** Request ids must be non-negative integers (PROTOCOL.md section 3). */
const isValidId = (id) => Number.isInteger(id) && id >= 0;

/** Default logger: timestamped lines on the console. */
export const consoleLogger = {
  info: (msg) => console.log(`${new Date().toISOString()} INFO  ${msg}`),
  warn: (msg) => console.log(`${new Date().toISOString()} WARN  ${msg}`),
  error: (msg) => console.error(`${new Date().toISOString()} ERROR ${msg}`),
};

export class ChatServer {
  /** Every open connection, registered or not. */
  sessions = new Set();
  /** Registered users: lower-case username → Session (filled by `register`, #7). */
  users = new Map();
  /** Rooms: lower-case room name → { name, members: Set<Session>, createdAt } (#8). */
  rooms = new Map();
  stats = { accepted: 0, rejected: 0, peak: 0, framesIn: 0, framesOut: 0, disconnects: {} };

  #netServer = null;
  #closing = null;
  #onDrained = null;

  constructor({
    maxClients = DEFAULT_MAX_CLIENTS,
    registerTimeoutMs = REGISTER_TIMEOUT_MS,
    maxOutboundBuffer = MAX_OUTBOUND_BUFFER,
    logger = consoleLogger,
    handlers = {},
  } = {}) {
    this.maxClients = maxClients;
    this.registerTimeoutMs = registerTimeoutMs;
    this.maxOutboundBuffer = maxOutboundBuffer;
    this.log = logger;
    this.handlers = { ...defaultHandlers, ...handlers };
  }

  /** Start listening. Resolves with the bound { address, port }. */
  listen({ host = '0.0.0.0', port = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: false }, (socket) =>
        this.#onConnection(socket),
      );
      server.once('error', reject);
      server.listen({ host, port }, () => {
        server.off('error', reject);
        server.on('error', (err) => this.log.error(`listener error: ${err.message}`));
        this.#netServer = server;
        const { address, port: boundPort } = server.address();
        this.log.info(`listening on ${address}:${boundPort} (max ${this.maxClients} clients)`);
        resolve({ address, port: boundPort });
      });
    });
  }

  /**
   * Graceful shutdown (DESIGN.md section 8): stop accepting, send `shutdown`
   * to everyone, close their sockets, and destroy whatever is still open
   * after `graceMs`.
   */
  close({ reason = 'server stopping', graceMs = SHUTDOWN_GRACE_MS } = {}) {
    this.#closing ??= this.#shutdown(reason, graceMs);
    return this.#closing;
  }

  async #shutdown(reason, graceMs) {
    if (!this.#netServer) return;
    this.log.info(`shutting down: ${reason} (${this.sessions.size} clients connected)`);
    const listenerClosed = new Promise((resolve) => this.#netServer.close(() => resolve()));
    // Resolved by #onClose when the last session has been cleaned up.
    const drained =
      this.sessions.size === 0
        ? Promise.resolve()
        : new Promise((resolve) => (this.#onDrained = resolve));
    for (const session of this.sessions) {
      session.send({ type: Event.SHUTDOWN, reason });
      session.end('shutdown');
    }
    const timer = setTimeout(() => {
      for (const session of this.sessions) session.destroy('shutdown');
    }, graceMs);
    await Promise.all([listenerClosed, drained]);
    clearTimeout(timer);
    this.log.info('server stopped');
  }

  #onConnection(socket) {
    if (this.#closing) {
      socket.destroy();
      return;
    }
    if (this.sessions.size >= this.maxClients) {
      this.stats.rejected++;
      this.log.warn(
        `rejected ${socket.remoteAddress}:${socket.remotePort}: server full (${this.maxClients})`,
      );
      socket.on('error', () => {}); // the client may already be gone; nothing to do
      socket.end(
        encode({
          type: Reply.ERROR,
          id: null,
          code: ErrorCode.SERVER_FULL,
          message: `the server is full (${this.maxClients} clients)`,
        }),
      );
      return;
    }

    socket.setNoDelay(true); // DESIGN.md section 3: no Nagle delay for small chat frames
    socket.setKeepAlive(true, 60_000);

    const session = new Session(socket, {
      maxOutboundBuffer: this.maxOutboundBuffer,
      onSlowConsumer: (s, queued) =>
        this.log.warn(`${s.label} is not reading: ${queued} bytes queued, disconnecting`),
    });
    this.sessions.add(session);
    this.stats.accepted++;
    this.stats.peak = Math.max(this.stats.peak, this.sessions.size);

    session.registerTimer = setTimeout(() => {
      this.log.info(`${session.label} did not register within ${this.registerTimeoutMs} ms`);
      session.end('register-timeout');
    }, this.registerTimeoutMs);
    session.registerTimer.unref();

    socket.on('data', (chunk) => this.#onData(session, chunk));
    socket.on('end', () => session.setCloseReason('eof'));
    // Errors (RST, broken pipe, ...) are logged, never rethrown; 'close' follows.
    socket.on('error', (err) => {
      session.setCloseReason(reasonFor(err));
      this.log.warn(`${session.label} socket error: ${err.code ?? err.message}`);
    });
    // 'close' fires exactly once per socket, whatever ended it.
    socket.on('close', () => this.#onClose(session));

    this.log.info(`${session.label} connected (${this.sessions.size} clients)`);
    session.send({
      type: Event.WELCOME,
      server: SERVER_NAME,
      version: PROTOCOL_VERSION,
      maxFrameSize: MAX_FRAME_SIZE,
    });
  }

  #onData(session, chunk) {
    session.lastSeen = Date.now();
    session.stats.bytesIn += chunk.length;
    try {
      for (const payload of session.decoder.push(chunk)) {
        // After quit, a framing error or a timeout, ignore anything else in the chunk.
        if (session.closeReason) break;
        session.stats.framesIn++;
        this.stats.framesIn++;
        this.#dispatch(session, payload);
      }
    } catch (err) {
      if (err instanceof ProtocolError && err.fatal) {
        // PROTOCOL.md section 6.1: the stream can no longer be trusted.
        this.log.warn(`${session.label} framing error: ${err.message}`);
        session.error(null, err.code, err.message);
        session.end('protocol-error');
      } else {
        this.log.error(`${session.label} unexpected error: ${err.stack ?? err}`);
        session.destroy('internal-error');
      }
    }
  }

  /** Order of checks, PROTOCOL.md section 6.3, then the request handler. */
  #dispatch(session, payload) {
    // Step 2: payload.
    let message;
    try {
      message = parsePayload(payload);
    } catch (err) {
      session.error(null, err.code, err.message);
      return;
    }
    const request = { id: isValidId(message.id) ? message.id : null };
    const { type } = message;

    // Step 3: type.
    if (!KNOWN_REQUESTS.has(type)) {
      session.error(request, ErrorCode.UNKNOWN_TYPE, `unknown request type "${type}"`);
      return;
    }
    // Step 4: session state.
    if (!session.username && !PRE_REGISTER_REQUESTS.has(type)) {
      session.error(request, ErrorCode.NOT_REGISTERED, `register before sending "${type}"`);
      return;
    }
    if (session.username && type === Request.REGISTER) {
      session.error(
        request,
        ErrorCode.ALREADY_REGISTERED,
        `already registered as ${session.username}`,
      );
      return;
    }
    // Step 5 (generic part): the id; handlers check their own fields.
    if (message.id !== undefined && !isValidId(message.id)) {
      session.error(null, ErrorCode.BAD_REQUEST, '"id" must be a non-negative integer');
      return;
    }

    try {
      this.handlers[type]({ server: this, session, message });
    } catch (err) {
      if (err instanceof ProtocolError) {
        session.error(message, err.code, err.message);
        if (err.fatal) session.end('protocol-error');
      } else {
        // A bug in a handler must not affect anyone else (DESIGN.md section 2.3).
        this.log.error(`${session.label} "${type}" handler failed: ${err.stack ?? err}`);
        session.error(message, ErrorCode.INTERNAL_ERROR, 'internal server error');
      }
    }
    if (session.username) session.clearRegisterTimer();
  }

  /**
   * Send one message to many sessions. The frame is encoded once and the same
   * Buffer is written to every recipient (DESIGN.md section 2.4). A recipient
   * whose connection is going away is skipped; it never stops delivery to the
   * others. Returns the number of sessions the frame was written to.
   */
  broadcast(recipients, message, { except = null } = {}) {
    const frame = encode(message);
    let delivered = 0;
    for (const session of recipients) {
      if (session !== except && session.sendFrame(frame)) delivered++;
    }
    return delivered;
  }

  /**
   * Cleanup, DESIGN.md section 6.2. Runs from the socket's 'close' event only,
   * which fires exactly once whatever ended the connection (quit, FIN, RST,
   * failed write, framing error, timeout, slow consumer, shutdown), and is
   * guarded by `session.closed` as well.
   */
  #onClose(session) {
    if (session.closed) return;
    session.closed = true;
    session.clearRegisterTimer();
    const reason = session.closeReason ?? 'closed';

    // 1. An incomplete frame is discarded, never processed.
    if (session.decoder.hasPartialFrame) {
      this.log.info(
        `${session.label} discarded ${session.decoder.bufferedBytes} bytes of an incomplete frame`,
      );
    }
    session.decoder.reset();

    // 2. Leave every room; tell the remaining members; delete empty rooms.
    //    (A user who sent `leave` before is no longer in session.rooms.)
    //    No notices during shutdown: everyone is being disconnected anyway.
    for (const room of session.rooms) {
      room.members.delete(session);
      if (room.members.size === 0) {
        this.rooms.delete(nameKey(room.name));
      } else if (!this.#closing) {
        this.broadcast(room.members, {
          type: Event.LEFT,
          room: room.name,
          user: session.username,
          reason: LeaveReason.DISCONNECT,
        });
      }
    }
    session.rooms.clear();

    // 3. Free the username at once, so it can be registered again.
    if (session.username) {
      const key = nameKey(session.username);
      if (this.users.get(key) === session) this.users.delete(key);
    }

    // 4. Forget the session.
    this.sessions.delete(session);
    if (this.sessions.size === 0) this.#onDrained?.();
    this.stats.framesOut += session.stats.framesOut;
    this.stats.disconnects[reason] = (this.stats.disconnects[reason] ?? 0) + 1;
    const seconds = ((Date.now() - session.connectedAt) / 1000).toFixed(1);
    this.log.info(
      `${session.label} disconnected: ${reason} after ${seconds} s (${this.sessions.size} clients)`,
    );
  }
}

/** Disconnect reason for a socket error code (shown in logs and stats). */
function reasonFor(err) {
  switch (err.code) {
    case 'ECONNRESET':
    case 'EPIPE':
      return 'reset';
    case 'ETIMEDOUT':
      return 'timeout';
    default:
      return `error ${err.code ?? err.message}`;
  }
}
