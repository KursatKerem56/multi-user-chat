// Client side of one TCP connection to the chat server (docs/PROTOCOL.md).
//
// ChatConnection owns the socket and a FrameDecoder, waits for the server's
// `welcome`, matches every `ok`/`error`/`pong` reply to its request by `id`,
// and emits everything else (room messages, private messages, join/leave
// notices, shutdown) as 'event'. It knows nothing about the terminal; the UI
// lives in client/index.js.

import { EventEmitter } from 'node:events';
import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../common/framing.js';
import {
  ErrorCode,
  Event,
  MAX_FRAME_SIZE,
  PROTOCOL_VERSION,
  Reply,
  Request,
} from '../common/protocol.js';

/**
 * How long connecting may take: the TCP handshake plus the server's
 * `welcome`. Without it, an unreachable host would hang for the OS default
 * (a minute or more). Issue #14; tested by evidence/errors case E4.
 */
export const CONNECT_TIMEOUT_MS = 5000;

/**
 * Heartbeat (issue #16). A server whose machine loses power or network sends
 * no FIN or RST, so TCP alone never tells an idle client it is gone (the
 * half-open connection problem, DESIGN.md section 6.3); a client that sends
 * would only find out after several minutes of TCP retransmissions.
 *
 * So when nothing has arrived from the server for HEARTBEAT_INTERVAL_MS, the
 * client sends a `ping` request (PROTOCOL.md section 4) and treats the
 * connection as lost if no `pong` arrives within HEARTBEAT_TIMEOUT_MS. A dead
 * server is noticed within about 20 s, at a cost of one tiny frame per 15 s
 * of silence; an active chat sends no pings at all.
 */
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_TIMEOUT_MS = 5000;

/** Connecting failed. `message` is a complete sentence for the user. */
export class ConnectError extends Error {
  constructor(message, { code = null, cause } = {}) {
    super(message, { cause });
    this.name = 'ConnectError';
    this.code = code;
  }
}

/** The server answered a request with `error`. */
export class ServerError extends Error {
  constructor(reply) {
    super(reply.message ?? reply.code);
    this.name = 'ServerError';
    this.code = reply.code;
    this.reply = reply;
  }
}

const seconds = (ms) => `${Number((ms / 1000).toFixed(1))} s`;

/**
 * Turn a socket error from connecting into one readable sentence.
 * Exported for tests: some of these (timeouts, unreachable networks) cannot
 * be produced reliably on a test machine.
 */
export function describeConnectError(err, { host, port, timeoutMs = CONNECT_TIMEOUT_MS }) {
  const target = `${host}:${port}`;
  switch (err.code) {
    case 'ECONNREFUSED':
      return `cannot connect to ${target}: connection refused (is the server running, and is the port right?)`;
    case 'ENOTFOUND':
      return `cannot connect to ${target}: unknown host "${host}" (check the spelling or use an IP address)`;
    case 'EAI_AGAIN':
      return `cannot connect to ${target}: could not look up "${host}" (DNS is not answering; check the network)`;
    case 'ETIMEDOUT':
      return `cannot connect to ${target}: timed out after ${seconds(timeoutMs)} (host unreachable, or a firewall is dropping the connection)`;
    case 'EHOSTUNREACH':
      return `cannot connect to ${target}: host unreachable (is it on the same network?)`;
    case 'ENETUNREACH':
      return `cannot connect to ${target}: network unreachable (are you connected to a network?)`;
    case 'ECONNRESET':
      return `cannot connect to ${target}: the connection was reset (is this the chat server's port?)`;
    case 'EADDRNOTAVAIL':
      return `cannot connect to ${target}: address not available`;
    default:
      return `cannot connect to ${target}: ${err.code ?? err.message}`;
  }
}

/**
 * Why an established connection ended, as one sentence for the user
 * (issue #16). `info` is what ChatConnection passes to its 'close' event.
 */
export function describeClose(info) {
  switch (info.reason) {
    case 'shutdown':
      return 'Disconnected: the server has shut down.';
    case 'heartbeat-timeout':
      return `Connection lost: the server has not answered for ${seconds(info.silentMs ?? 0)} (the network is down, or the server has frozen or lost power).`;
    case 'protocol-error':
      return 'Connection lost: the server sent data this client cannot decode.';
  }
  switch (info.error?.code) {
    case undefined:
      return 'Connection lost: the server closed the connection.';
    case 'ECONNRESET':
      return 'Connection lost: the connection was reset (the server may have crashed or been killed).';
    case 'EPIPE':
      return 'Connection lost while sending: the server had already closed the connection.';
    case 'ETIMEDOUT':
      return 'Connection lost: the network stopped responding.';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ENETDOWN':
      return `Connection lost: the network is unreachable (${info.error.code}).`;
    default:
      return `Connection lost (${info.error.code ?? info.error.message}).`;
  }
}

export class ChatConnection extends EventEmitter {
  /** The server's `welcome` event (server name, version, maxFrameSize). */
  welcome = null;
  /** Largest payload the server accepts, from `welcome`. */
  maxFrameSize = MAX_FRAME_SIZE;
  /** True once the socket has closed. */
  closed = false;

  #socket;
  #decoder = new FrameDecoder();
  #nextId = 1;
  #pending = new Map(); // request id → { resolve, reject }
  #closeInfo = { reason: 'closed', error: null };
  #lastReceived = Date.now(); // when the server last sent anything
  #heartbeatTimer = null;
  #awaitingPong = false;

  constructor(socket) {
    super();
    this.#socket = socket;
    socket.setNoDelay(true); // DESIGN.md section 3: chat frames are small and interactive
    // A coarse OS-level backstop; the heartbeat below is what notices in time.
    socket.setKeepAlive(true, 60_000);
    socket.on('data', (chunk) => {
      this.#lastReceived = Date.now();
      this.#onData(chunk);
    });
    socket.on('error', (err) => {
      this.#closeInfo.error ??= err;
    });
    socket.on('end', () => {
      if (this.#closeInfo.reason === 'closed') this.#closeInfo.reason = 'eof';
    });
    socket.on('close', () => this.#onClose());
  }

  /**
   * Connect to the server and wait for its `welcome`.
   * Rejects with a ConnectError whose message can be shown to the user as is.
   */
  static connect({ host, port, timeoutMs = CONNECT_TIMEOUT_MS }) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const connection = new ChatConnection(socket);
      let settled = false;
      let tcpConnected = false;

      const fail = (message, code, cause) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new ConnectError(message, { code, cause }));
      };

      const timer = setTimeout(() => {
        if (tcpConnected) {
          fail(
            `connected to ${host}:${port}, but no chat server answered within ${seconds(timeoutMs)} (is this the right port?)`,
            'NO_WELCOME',
          );
        } else {
          const err = Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' });
          fail(describeConnectError(err, { host, port, timeoutMs }), 'ETIMEDOUT', err);
        }
      }, timeoutMs);

      socket.once('connect', () => (tcpConnected = true));
      socket.once('error', (err) => {
        const message = tcpConnected
          ? `lost the connection to ${host}:${port} before the server greeted us (${err.code ?? err.message})`
          : describeConnectError(err, { host, port, timeoutMs });
        fail(message, err.code ?? null, err);
      });

      // Before `welcome`, the server may refuse us with an error (SERVER_FULL).
      connection.once('server-error', (reply) => {
        const why = reply.code === ErrorCode.SERVER_FULL ? 'the server is full' : reply.code;
        fail(`${host}:${port} refused the connection: ${why} (${reply.message})`, reply.code);
      });
      connection.once('close', () =>
        fail(
          `${host}:${port} closed the connection before greeting us (is this the chat server?)`,
          'CLOSED',
        ),
      );
      connection.once('welcome', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        connection.removeAllListeners('server-error');
        connection.removeAllListeners('close');
        resolve(connection);
      });
    });
  }

  /**
   * Send a request and resolve with its `ok` (or `pong`) reply.
   * Rejects with ServerError if the server answers `error`, or with
   * ProtocolError FRAME_TOO_LARGE, before sending anything, if the request
   * would not fit in one frame.
   */
  request(type, fields = {}) {
    if (this.closed) return Promise.reject(new Error('not connected'));
    const id = this.#nextId++;
    let frame;
    try {
      // Encode first: an oversized message is refused here and never sent.
      frame = encode({ type, id, ...fields }, { maxFrameSize: this.maxFrameSize });
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.write(frame);
    });
  }

  /** Send a message that expects no reply (e.g. `pong`). */
  send(message) {
    if (!this.closed) this.#socket.write(encode(message, { maxFrameSize: this.maxFrameSize }));
  }

  /**
   * Start checking that the server is still there (see HEARTBEAT_INTERVAL_MS).
   * If a `ping` goes unanswered, the connection is closed with reason
   * 'heartbeat-timeout'.
   */
  startHeartbeat({ intervalMs = HEARTBEAT_INTERVAL_MS, timeoutMs = HEARTBEAT_TIMEOUT_MS } = {}) {
    this.stopHeartbeat();
    // Check often, so a ping goes out soon after the silence passes intervalMs.
    const checkMs = Math.max(10, Math.min(1000, intervalMs / 4));
    this.#heartbeatTimer = setInterval(() => this.#beat(intervalMs, timeoutMs), checkMs);
    this.#heartbeatTimer.unref(); // never keeps the process alive on its own
  }

  stopHeartbeat() {
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
  }

  #beat(intervalMs, timeoutMs) {
    if (this.closed || this.#awaitingPong) return;
    if (Date.now() - this.#lastReceived < intervalMs) return;
    this.#awaitingPong = true;
    const timer = setTimeout(() => {
      this.#closeInfo.reason = 'heartbeat-timeout';
      this.#closeInfo.silentMs = Date.now() - this.#lastReceived;
      this.#socket.destroy();
    }, timeoutMs);
    timer.unref();
    this.request(Request.PING)
      .catch(() => {}) // closed meanwhile: the 'close' event reports it
      .finally(() => {
        clearTimeout(timer);
        this.#awaitingPong = false;
      });
  }

  /** Close gracefully (FIN after anything already written). */
  end() {
    this.stopHeartbeat();
    this.#socket.end();
  }

  /** Close at once. */
  destroy() {
    this.#socket.destroy();
  }

  #onData(chunk) {
    // Decode first, then deliver. Only decoding errors count as the server's
    // fault: an exception thrown by a UI handler during delivery must not be
    // reported as "the server sent bad data".
    const messages = [];
    let decodeError = null;
    try {
      for (const payload of this.#decoder.push(chunk)) messages.push(parsePayload(payload));
    } catch (err) {
      decodeError = err;
    }
    // Messages that arrived before the bad data are still delivered, in order.
    for (const message of messages) this.#onMessage(message);
    if (decodeError) {
      // The stream is no longer trustworthy (PROTOCOL.md section 6.1): stop here.
      this.#closeInfo.reason = 'protocol-error';
      this.#closeInfo.error = decodeError;
      this.#socket.destroy();
    }
  }

  #onMessage(message) {
    const { type, id } = message;
    if (type === Reply.OK || type === Reply.ERROR || type === Reply.PONG) {
      const waiter = id === null || id === undefined ? undefined : this.#pending.get(id);
      if (waiter) {
        this.#pending.delete(id);
        if (type === Reply.ERROR) waiter.reject(new ServerError(message));
        else waiter.resolve(message);
      } else if (type === Reply.ERROR) {
        // Not tied to a request (SERVER_FULL, FRAME_TOO_LARGE, ...).
        this.emit('server-error', message);
      }
      return;
    }
    switch (type) {
      case Event.WELCOME:
        this.welcome = message;
        if (Number.isInteger(message.maxFrameSize) && message.maxFrameSize > 0) {
          this.maxFrameSize = Math.min(message.maxFrameSize, MAX_FRAME_SIZE);
        }
        if (message.version !== PROTOCOL_VERSION) {
          this.emit(
            'warning',
            `the server speaks protocol version ${message.version}, this client speaks ${PROTOCOL_VERSION}`,
          );
        }
        this.emit('welcome', message);
        return;
      case Event.PING:
        // The server checks that we are alive (PROTOCOL.md section 5.2, #17).
        this.send({ type: Reply.PONG, id: message.id ?? null });
        return;
      case Event.SHUTDOWN:
        this.#closeInfo.reason = 'shutdown';
        this.#closeInfo.shutdownReason = message.reason ?? null;
        this.emit('event', message);
        return;
      default:
        this.emit('event', message);
    }
  }

  #onClose() {
    this.closed = true;
    this.stopHeartbeat();
    const info = this.#closeInfo;
    const error = new Error('connection closed');
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
    this.emit('close', info);
  }
}
