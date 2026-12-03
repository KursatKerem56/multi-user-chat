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
  HEADER_SIZE,
  LeaveReason,
  MAX_FRAME_SIZE,
  MAX_MISSED_PINGS,
  nameKey,
  PING_INTERVAL_MS,
  PRE_REGISTER_REQUESTS,
  PROTOCOL_VERSION,
  REGISTER_TIMEOUT_MS,
  Request,
  Reply,
  ROOM_PATTERN,
} from '../common/protocol.js';
import { handlers as defaultHandlers } from './handlers.js';
import { heartbeatStep } from './heartbeat.js';
import { createLogger, quote } from './logger.js';
import { Session } from './session.js';

const KNOWN_REQUESTS = new Set(Object.values(Request));
const SERVER_NAME = 'multi-user-chat';

export const DEFAULT_MAX_CLIENTS = 100;
/**
 * The most connections a server can be configured for (#11). The `users`
 * reply lists every registered user in one frame, and a 20-character name
 * costs 23 bytes there, so about 2,850 users would reach MAX_FRAME_SIZE.
 * 2,000 keeps the reply under 47 KB, with room to spare.
 */
export const MAX_CLIENTS_LIMIT = 2000;
export const SHUTDOWN_GRACE_MS = 2000;
/**
 * How long a connection the server closes with end() (quit, register timeout,
 * framing error, server full) may wait for the client's FIN before it is
 * destroyed (#72, DESIGN.md section 6.5).
 */
export const CLOSE_GRACE_MS = 2000;
/**
 * Slow-consumer limits (DESIGN.md section 5): a client whose send queue stays
 * above MAX_OUTBOUND_BUFFER for SLOW_CONSUMER_GRACE_MS, or ever passes
 * HARD_OUTBOUND_BUFFER, is disconnected.
 */
export const MAX_OUTBOUND_BUFFER = 1024 * 1024;
export const HARD_OUTBOUND_BUFFER = 4 * MAX_OUTBOUND_BUFFER;
export const SLOW_CONSUMER_GRACE_MS = 2000;

/** Request ids must be non-negative integers (PROTOCOL.md section 3). */
const isValidId = (id) => Number.isInteger(id) && id >= 0;

/** Default logger: timestamped lines on the console (server/logger.js). */
export const consoleLogger = createLogger();

export class ChatServer {
  /** Every open connection, registered or not. */
  sessions = new Set();
  /** Registered users: lower-case username → Session (filled by `register`, #7). */
  users = new Map();
  /** Rooms: lower-case room name → { name, members: Set<Session>, createdAt } (#8). */
  rooms = new Map();
  /**
   * Counters (DESIGN.md section 4.2). framesOut, bytesIn and bytesOut hold the
   * totals of closed sessions; snapshot() adds the open ones.
   */
  stats = {
    accepted: 0,
    rejected: 0,
    peak: 0,
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    relayed: 0,
    disconnects: {},
  };

  #netServer = null;
  #closing = null;
  #onDrained = null;
  #statsTimer = null;
  #heartbeatTimer = null;

  constructor({
    maxClients = DEFAULT_MAX_CLIENTS,
    registerTimeoutMs = REGISTER_TIMEOUT_MS,
    maxOutboundBuffer = MAX_OUTBOUND_BUFFER,
    hardOutboundBuffer = Math.max(HARD_OUTBOUND_BUFFER, maxOutboundBuffer),
    slowConsumerGraceMs = SLOW_CONSUMER_GRACE_MS,
    closeGraceMs = CLOSE_GRACE_MS,
    logger = consoleLogger,
    handlers = {},
    statsIntervalMs = 0,
    pingIntervalMs = PING_INTERVAL_MS,
    maxMissedPings = MAX_MISSED_PINGS,
  } = {}) {
    if (!Number.isInteger(maxClients) || maxClients < 1 || maxClients > MAX_CLIENTS_LIMIT) {
      throw new RangeError(`maxClients must be an integer 1-${MAX_CLIENTS_LIMIT}`);
    }
    this.maxClients = maxClients;
    this.registerTimeoutMs = registerTimeoutMs;
    this.maxOutboundBuffer = maxOutboundBuffer;
    this.hardOutboundBuffer = hardOutboundBuffer;
    this.slowConsumerGraceMs = slowConsumerGraceMs;
    this.closeGraceMs = closeGraceMs;
    this.statsIntervalMs = statsIntervalMs;
    this.pingIntervalMs = pingIntervalMs;
    this.maxMissedPings = maxMissedPings;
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
        if (this.statsIntervalMs > 0) {
          this.#statsTimer = setInterval(
            () => this.log.info(`stats: ${JSON.stringify(this.snapshot())}`),
            this.statsIntervalMs,
          );
          this.#statsTimer.unref();
        }
        // Heartbeat (#17): check often, so each step comes at most a second late.
        this.#heartbeatTimer = setInterval(
          () => this.#checkHeartbeats(),
          Math.max(10, Math.min(1000, this.pingIntervalMs / 4)),
        );
        this.#heartbeatTimer.unref();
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
    clearInterval(this.#statsTimer);
    clearInterval(this.#heartbeatTimer);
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
      // Like Session.end(): do not wait forever for the client's FIN (#72).
      const timer = setTimeout(() => socket.destroy(), this.closeGraceMs);
      timer.unref();
      socket.on('close', () => clearTimeout(timer));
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
      hardOutboundBuffer: this.hardOutboundBuffer,
      slowConsumerGraceMs: this.slowConsumerGraceMs,
      closeGraceMs: this.closeGraceMs,
      onEndTimeout: (s) =>
        this.log.info(
          `${s.label} did not close its side within ${this.closeGraceMs} ms, closing it`,
        ),
      onSlowConsumer: (s, queued, sustained) =>
        this.log.warn(
          `${s.label} is not reading: ${queued} bytes queued ` +
            (sustained
              ? `for over ${this.slowConsumerGraceMs} ms, disconnecting`
              : `(limit ${this.hardOutboundBuffer}), disconnecting`),
        ),
      onFrameOut: this.log.debugEnabled
        ? (s, type, bytes) => this.log.debug(`${s.label} -> ${type ?? 'frame'} ${bytes} B`)
        : null,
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
    session.lastSeen = performance.now();
    session.stats.bytesIn += chunk.length;
    // Once the connection is closing (quit, a framing error, a timeout, ...),
    // nothing more it sends is processed. After a framing error the decoder
    // would throw the stored error again for every further chunk, and each
    // one would log another warning and try to send another error.
    if (session.closeReason) return;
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
    const bytes = HEADER_SIZE + payload.length;
    // Step 2: payload.
    let message;
    try {
      message = parsePayload(payload);
    } catch (err) {
      this.#debugIn(session, '(malformed)', bytes);
      this.#reject(session, null, '(malformed)', err.code, err.message);
      return;
    }
    const request = { id: isValidId(message.id) ? message.id : null };
    const { type } = message;
    // Known types print as they are; any other type is client text (#13).
    const what = KNOWN_REQUESTS.has(type) || type === Reply.PONG ? type : quote(type);
    this.#debugIn(session, what, bytes);
    // A `pong` answers our heartbeat ping (#17). It is not a request, so it
    // gets no reply; its bytes already updated lastSeen in #onData.
    if (type === Reply.PONG) return;

    // Step 3: type.
    if (!KNOWN_REQUESTS.has(type)) {
      this.#reject(
        session,
        request,
        what,
        ErrorCode.UNKNOWN_TYPE,
        `unknown request type "${type}"`,
      );
      return;
    }
    // Step 4: session state.
    if (!session.username && !PRE_REGISTER_REQUESTS.has(type)) {
      this.#reject(
        session,
        request,
        what,
        ErrorCode.NOT_REGISTERED,
        `register before sending "${type}"`,
      );
      return;
    }
    if (session.username && type === Request.REGISTER) {
      this.#reject(
        session,
        request,
        what,
        ErrorCode.ALREADY_REGISTERED,
        `already registered as ${session.username}`,
      );
      return;
    }
    // Step 5 (generic part): the id; handlers check their own fields.
    if (message.id !== undefined && !isValidId(message.id)) {
      this.#reject(
        session,
        null,
        what,
        ErrorCode.BAD_REQUEST,
        '"id" must be a non-negative integer',
      );
      return;
    }

    const wasRegistered = session.username !== null;
    let failed = false;
    try {
      this.handlers[type]({ server: this, session, message });
    } catch (err) {
      failed = true;
      if (err instanceof ProtocolError) {
        this.#reject(session, message, what, err.code, err.message);
        if (err.fatal) session.end('protocol-error');
      } else {
        // A bug in a handler must not affect anyone else (DESIGN.md section 2.3).
        this.log.error(`${session.label} "${type}" handler failed: ${err.stack ?? err}`);
        session.error(message, ErrorCode.INTERNAL_ERROR, 'internal server error');
      }
    }
    if (session.username) session.clearRegisterTimer();
    if (!failed) this.#logSuccess(session, message, wasRegistered);
  }

  /** Send an error reply and log it: `<label> <request>: error <CODE> "<text>"` (#13). */
  #reject(session, request, what, code, text) {
    this.log.info(`${session.label} ${what}: error ${code} ${quote(text)}`);
    session.error(request, code, text);
  }

  /** Debug line for an incoming frame: `<label> <- <type> <size> B` (#13). */
  #debugIn(session, what, bytes) {
    if (this.log.debugEnabled) this.log.debug(`${session.label} <- ${what} ${bytes} B`);
  }

  /** Log what a successful request changed, and count relayed messages (#13). */
  #logSuccess(session, message, wasRegistered) {
    switch (message.type) {
      case Request.REGISTER:
        if (!wasRegistered && session.username) this.log.info(`${session.label} registered`);
        break;
      case Request.JOIN:
        this.log.info(`${session.label} joined ${this.#roomText(message.room)}`);
        break;
      case Request.LEAVE:
        this.log.info(`${session.label} left ${this.#roomText(message.room)}`);
        break;
      case Request.SAY:
      case Request.PM:
        this.stats.relayed++;
        break;
    }
  }

  /** A room for a log line: its stored spelling when it exists; quoted unless a valid name. */
  #roomText(requested) {
    const stored = typeof requested === 'string' ? this.rooms.get(nameKey(requested))?.name : null;
    const name = stored ?? requested;
    return typeof name === 'string' && ROOM_PATTERN.test(name) ? name : quote(name);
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
      if (session !== except && session.sendFrame(frame, message.type)) delivered++;
    }
    return delivered;
  }

  /**
   * Heartbeat (#17, DESIGN.md section 6.4): ping registered clients that have
   * gone quiet, and drop the ones that stopped answering. Unregistered
   * connections are left to the register timer.
   */
  #checkHeartbeats() {
    const now = performance.now(); // the same monotonic clock as lastSeen
    const rule = { intervalMs: this.pingIntervalMs, maxMissed: this.maxMissedPings };
    for (const session of this.sessions) {
      if (!session.username || session.closeReason) continue;
      const action = heartbeatStep(session, now, rule);
      if (action === 'ping') {
        session.send({ type: Event.PING });
      } else if (action === 'drop') {
        const silent = ((now - session.lastSeen) / 1000).toFixed(1);
        this.log.warn(
          `${session.label} sent nothing for ${silent} s and did not answer ${this.maxMissedPings} pings, disconnecting`,
        );
        // destroy(), not end(): a vanished peer never sends the FIN that end() waits for.
        session.destroy('heartbeat-timeout');
      }
    }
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
    session.clearTimers();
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
    this.stats.bytesIn += session.stats.bytesIn;
    this.stats.bytesOut += session.stats.bytesOut;
    this.stats.disconnects[reason] = (this.stats.disconnects[reason] ?? 0) + 1;
    const seconds = ((Date.now() - session.connectedAt) / 1000).toFixed(1);
    this.log.info(
      `${session.label} disconnected: ${reason} (${disconnectKind(reason)}) after ${seconds} s (${this.sessions.size} clients)`,
    );
  }

  /** Live counters: the closed sessions' totals plus the open sessions' own (#13). */
  snapshot() {
    let { framesOut, bytesIn, bytesOut } = this.stats;
    for (const s of this.sessions) {
      framesOut += s.stats.framesOut;
      bytesIn += s.stats.bytesIn;
      bytesOut += s.stats.bytesOut;
    }
    const { accepted, rejected, peak, framesIn, relayed, disconnects } = this.stats;
    return {
      clients: this.sessions.size,
      peak,
      accepted,
      rejected,
      framesIn,
      framesOut,
      bytesIn,
      bytesOut,
      relayed,
      disconnects: { ...disconnects },
    };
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

const BY_THE_SERVER = [
  'protocol-error',
  'register-timeout',
  'heartbeat-timeout',
  'slow-consumer',
  'shutdown',
  'internal-error',
];

/** Clean, abrupt or by the server, for the disconnect log line (DESIGN.md section 6.3). */
function disconnectKind(reason) {
  if (reason === 'quit') return 'clean';
  if (['eof', 'reset', 'timeout'].includes(reason) || reason.startsWith('error ')) return 'abrupt';
  return BY_THE_SERVER.includes(reason) ? 'by the server' : 'unknown';
}
