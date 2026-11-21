// One Session per TCP connection (docs/DESIGN.md, section 4.2).

import { encode, FrameDecoder } from '../common/framing.js';
import { Reply } from '../common/protocol.js';

let nextId = 1;

export class Session {
  /**
   * @param {import('node:net').Socket} socket
   * @param {object} [options]
   * @param {number} [options.maxOutboundBuffer] bytes that may wait in Node's
   *   send queue before the client counts as a slow consumer (DESIGN.md 5)
   * @param {(session: Session, queued: number) => void} [options.onSlowConsumer]
   * @param {(session: Session, type: string | null, bytes: number) => void} [options.onFrameOut]
   *   called after every frame written (the debug log, #13)
   */
  constructor(
    socket,
    { maxOutboundBuffer = Infinity, onSlowConsumer = () => {}, onFrameOut = null } = {},
  ) {
    this.maxOutboundBuffer = maxOutboundBuffer;
    this.onSlowConsumer = onSlowConsumer;
    this.onFrameOut = onFrameOut;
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
    this.lastSeen = this.connectedAt;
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
    // Slow consumer (DESIGN.md section 5): the client is not reading, TCP flow
    // control has filled the kernel buffers, and Node is now queueing in
    // memory. Drop this client instead of letting the queue grow without bound.
    const queued = this.socket.writableLength;
    if (queued > this.maxOutboundBuffer) {
      this.onSlowConsumer(this, queued);
      this.destroy('slow-consumer');
    }
    return true;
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

  /** Graceful close: flush what was written, then send FIN. */
  end(reason) {
    this.setCloseReason(reason);
    this.clearRegisterTimer();
    this.socket.end();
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
}
