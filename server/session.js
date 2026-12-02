// One Session per TCP connection (docs/DESIGN.md, section 4.2).

import { encode, FrameDecoder } from '../common/framing.js';
import { Reply } from '../common/protocol.js';

let nextId = 1;

export class Session {
  #slowTimer = null;
  #endTimer = null;

  /**
   * @param {import('node:net').Socket} socket
   * @param {object} [options]
   * @param {number} [options.maxOutboundBuffer] bytes that may wait in Node's
   *   send queue; a client whose queue stays above this for
   *   `slowConsumerGraceMs` is a slow consumer (DESIGN.md 5)
   * @param {number} [options.hardOutboundBuffer] a queue above this drops the
   *   client at once, without waiting (default: no hard limit)
   * @param {number} [options.slowConsumerGraceMs] how long the queue may stay
   *   above maxOutboundBuffer
   * @param {(session: Session, queued: number, sustained: boolean) => void} [options.onSlowConsumer]
   *   `sustained` is true when the grace period ran out, false for the hard limit
   * @param {(session: Session, type: string | null, bytes: number) => void} [options.onFrameOut]
   *   called after every frame written (the debug log, #13)
   * @param {number} [options.closeGraceMs] how long `end()` waits for the
   *   socket to close before destroying it (DESIGN.md 6.5; default: forever)
   * @param {(session: Session) => void} [options.onEndTimeout] called just
   *   before that destroy
   */
  constructor(
    socket,
    {
      maxOutboundBuffer = Infinity,
      hardOutboundBuffer = Infinity,
      slowConsumerGraceMs = 0,
      onSlowConsumer = () => {},
      onFrameOut = null,
      closeGraceMs = Infinity,
      onEndTimeout = () => {},
    } = {},
  ) {
    this.maxOutboundBuffer = maxOutboundBuffer;
    this.hardOutboundBuffer = hardOutboundBuffer;
    this.slowConsumerGraceMs = slowConsumerGraceMs;
    this.onSlowConsumer = onSlowConsumer;
    this.onFrameOut = onFrameOut;
    this.closeGraceMs = closeGraceMs;
    this.onEndTimeout = onEndTimeout;
    this.id = nextId++;
    this.socket = socket;
    // Captured now: remoteAddress/remotePort are undefined once the socket is closed.
    this.remote = `${socket.remoteAddress}:${socket.remotePort}`;
    /** Display spelling of the username, or null until `register` succeeds (#7). */
    this.username = null;
    /** Rooms this user is in (Room objects, see DESIGN.md section 4.1). */
    this.rooms = new Set();
    this.decoder = new FrameDecoder();
    this.connectedAt = Date.now();
    /**
     * When data last arrived, from performance.now(): a monotonic clock, so a
     * change of the system clock cannot move a heartbeat ping or drop (#17).
     */
    this.lastSeen = performance.now();
    /** Heartbeat (#17): when the latest unanswered ping was sent, or null. */
    this.lastPingAt = null;
    /** Heartbeat (#17): pings in a row that got no answer. */
    this.missedPings = 0;
    this.registerTimer = null;
    this.stats = { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0 };
    /** Why the connection is ending; the first reason recorded wins. */
    this.closeReason = null;
    /** Set once cleanup has run. */
    this.closed = false;
  }

  /** Name for log lines, e.g. `#3 alice (127.0.0.1:52144)`. */
  get label() {
    return `#${this.id}${this.username ? ` ${this.username}` : ''} (${this.remote})`;
  }

  /**
   * Write an already-encoded frame. Broadcasts encode once and call this for
   * every member. `type` is the message type, for the debug log. Returns
   * false if the frame was not written because the connection is going away.
   */
  sendFrame(frame, type = null) {
    // Never write to a connection that is closing: the write would only fail.
    if (this.closed || this.closeReason || !this.socket.writable) return false;
    this.socket.write(frame);
    this.stats.framesOut++;
    this.stats.bytesOut += frame.length;
    this.onFrameOut?.(this, type, frame.length);
    const queued = this.socket.writableLength;
    if (queued > this.maxOutboundBuffer) this.#checkSlowConsumer(queued);
    return true;
  }

  /**
   * Slow consumer (DESIGN.md section 5): the client is not reading, TCP flow
   * control has filled the kernel buffers, and Node is queueing in memory.
   *
   * A large queue right after a write is not proof of that. On Windows,
   * `writableLength` counts every write until its completion is processed on
   * a later event-loop turn, even when the kernel took the bytes at once, so a
   * burst of long messages to a client that is reading normally briefly looks
   * like a big queue. A client is therefore dropped only if its queue is still
   * above the limit after the grace period, or at once if it passes the hard
   * limit, which bounds the memory one client can hold in the meantime.
   */
  #checkSlowConsumer(queued) {
    if (queued > this.hardOutboundBuffer) {
      this.#dropSlowConsumer(queued, false);
      return;
    }
    if (this.#slowTimer) return; // already waiting
    this.#slowTimer = setTimeout(() => {
      this.#slowTimer = null;
      if (this.closed || this.closeReason) return;
      const now = this.socket.writableLength;
      if (now > this.maxOutboundBuffer) this.#dropSlowConsumer(now, true);
    }, this.slowConsumerGraceMs);
    this.#slowTimer.unref();
  }

  #dropSlowConsumer(queued, sustained) {
    this.onSlowConsumer(this, queued, sustained);
    this.destroy('slow-consumer');
  }

  /** Encode and send one message. */
  send(message) {
    return this.sendFrame(encode(message), message.type);
  }

  /** `ok` reply to `request`, with extra result fields. */
  ok(request, fields = {}) {
    return this.send({ type: Reply.OK, id: request?.id ?? null, ...fields });
  }

  /** `error` reply. `request` may be null for errors not tied to a request. */
  error(request, code, message) {
    return this.send({ type: Reply.ERROR, id: request?.id ?? null, code, message });
  }

  /** Record why the connection is closing (only the first reason is kept). */
  setCloseReason(reason) {
    this.closeReason ??= reason;
  }

  /**
   * Graceful close: flush what was written, then send FIN. The socket only
   * closes once the peer's FIN arrives too, which a vanished peer or a client
   * that keeps its side open never sends, so if the socket is still open after
   * `closeGraceMs` it is destroyed (#72, DESIGN.md section 6.5). The reason
   * recorded here is kept.
   */
  end(reason) {
    this.setCloseReason(reason);
    this.clearRegisterTimer();
    this.socket.end();
    if (this.#endTimer || !Number.isFinite(this.closeGraceMs)) return;
    this.#endTimer = setTimeout(() => {
      this.#endTimer = null;
      if (this.closed) return;
      this.onEndTimeout(this);
      this.destroy(reason);
    }, this.closeGraceMs);
    this.#endTimer.unref();
  }

  /** Immediate close, dropping anything still queued. */
  destroy(reason) {
    this.setCloseReason(reason);
    this.clearRegisterTimer();
    this.socket.destroy();
  }

  clearRegisterTimer() {
    if (this.registerTimer) {
      clearTimeout(this.registerTimer);
      this.registerTimer = null;
    }
  }

  /** Stop every timer this session owns; called once the connection is closed. */
  clearTimers() {
    this.clearRegisterTimer();
    clearTimeout(this.#slowTimer);
    this.#slowTimer = null;
    clearTimeout(this.#endTimer);
    this.#endTimer = null;
  }
}
