// Message framing codec shared by server and client (docs/PROTOCOL.md, section 2).
//
// Frame = 4-byte big-endian payload length + UTF-8 JSON payload.
// TCP is a byte stream: one 'data' event can hold part of a frame or several
// frames. FrameDecoder buffers bytes per connection and hands out complete
// payloads only.

import { ErrorCode, HEADER_SIZE, MAX_FRAME_SIZE } from './protocol.js';

/**
 * A protocol error with one of the codes from docs/PROTOCOL.md, section 6.2.
 * `fatal` errors mean the byte stream can no longer be trusted and the
 * connection must be closed (section 6.1).
 */
export class ProtocolError extends Error {
  constructor(code, message, { fatal = false } = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.fatal = fatal;
  }
}

/**
 * Encode one message into a complete frame (header + payload in one Buffer,
 * so it can be sent with a single socket.write()).
 *
 * Throws ProtocolError FRAME_TOO_LARGE if the payload would exceed
 * `maxFrameSize`, so senders can refuse an oversized message before it goes
 * on the wire.
 */
export function encode(message, { maxFrameSize = MAX_FRAME_SIZE } = {}) {
  const json = JSON.stringify(message);
  if (typeof json !== 'string' || json[0] !== '{') {
    throw new TypeError('message must be a plain object');
  }
  const length = Buffer.byteLength(json, 'utf8');
  if (length > maxFrameSize) {
    throw new ProtocolError(
      ErrorCode.FRAME_TOO_LARGE,
      `message is ${length} bytes, the limit is ${maxFrameSize}`,
    );
  }
  const frame = Buffer.allocUnsafe(HEADER_SIZE + length);
  frame.writeUInt32BE(length, 0);
  frame.write(json, HEADER_SIZE, 'utf8');
  return frame;
}

/**
 * Streaming decoder: feed it raw chunks from the socket, get back complete
 * payloads.
 *
 *   const decoder = new FrameDecoder();
 *   socket.on('data', (chunk) => {
 *     try {
 *       for (const payload of decoder.push(chunk)) handle(parsePayload(payload));
 *     } catch (err) { ... }  // err.fatal → send error, close the connection
 *   });
 *
 * push() returns an iterator, so frames that arrived before a bad header are
 * still handed out (in order) before the framing error is thrown.
 */
export class FrameDecoder {
  #maxFrameSize;
  #chunks = []; // received chunks not consumed yet
  #offset = 0; // bytes of #chunks[0] already consumed
  #buffered = 0; // unconsumed bytes across all chunks
  #need = -1; // payload length of the frame in progress, -1 = header not read yet
  #error = null; // set after a framing error; the decoder is then unusable

  constructor({ maxFrameSize = MAX_FRAME_SIZE } = {}) {
    this.#maxFrameSize = maxFrameSize;
  }

  /** Bytes of the frame in progress received so far (header included). */
  get bufferedBytes() {
    return this.#buffered + (this.#need >= 0 ? HEADER_SIZE : 0);
  }

  /** True if part of a frame has been received (useful to log on disconnect). */
  get hasPartialFrame() {
    return this.bufferedBytes > 0;
  }

  /** Append a chunk and iterate over every payload that is now complete. */
  push(chunk) {
    if (this.#error) throw this.#error;
    if (chunk.length > 0) {
      this.#chunks.push(chunk);
      this.#buffered += chunk.length;
    }
    return this.#frames();
  }

  /** Drop buffered bytes, e.g. when the connection closes mid-frame. */
  reset() {
    this.#chunks = [];
    this.#offset = 0;
    this.#buffered = 0;
    this.#need = -1;
  }

  *#frames() {
    for (;;) {
      if (this.#need < 0) {
        if (this.#buffered < HEADER_SIZE) return;
        const length = this.#take(HEADER_SIZE).readUInt32BE(0);
        if (length === 0 || length > this.#maxFrameSize) {
          this.#error = new ProtocolError(
            ErrorCode.FRAME_TOO_LARGE,
            length === 0
              ? 'frame length is 0'
              : `frame length ${length} exceeds the limit of ${this.#maxFrameSize}`,
            { fatal: true },
          );
          this.reset();
          throw this.#error;
        }
        this.#need = length;
      }
      if (this.#buffered < this.#need) return;
      const payload = this.#take(this.#need);
      this.#need = -1;
      yield payload;
    }
  }

  /** Remove exactly n bytes from the front of the buffer (caller checked availability). */
  #take(n) {
    const first = this.#chunks[0];
    // Fast path: the bytes are inside the first chunk, no copy needed.
    if (first.length - this.#offset >= n) {
      const out = first.subarray(this.#offset, this.#offset + n);
      this.#offset += n;
      if (this.#offset === first.length) {
        this.#chunks.shift();
        this.#offset = 0;
      }
      this.#buffered -= n;
      return out;
    }
    // Slow path: the bytes span several chunks; copy them into one buffer.
    // Fully used chunks are dropped with one slice() at the end: calling
    // shift() per chunk would be quadratic when a frame arrives byte by byte.
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    let index = 0;
    while (filled < n) {
      const chunk = this.#chunks[index];
      const count = Math.min(chunk.length - this.#offset, n - filled);
      chunk.copy(out, filled, this.#offset, this.#offset + count);
      filled += count;
      this.#offset += count;
      if (this.#offset === chunk.length) {
        index++;
        this.#offset = 0;
      }
    }
    this.#chunks = this.#chunks.slice(index);
    this.#buffered -= n;
    return out;
  }
}

// fatal: invalid UTF-8 throws instead of being replaced with U+FFFD.
// ignoreBOM: keep a BOM so JSON.parse rejects it (the spec says "no BOM").
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Turn a payload into a message object (PROTOCOL.md section 6.3, step 2).
 * Throws ProtocolError MALFORMED (not fatal: framing is still intact) if the
 * payload is not valid UTF-8, not valid JSON, not an object, or has no string
 * `type`. Field checks are left to the request handlers.
 */
export function parsePayload(payload) {
  let text;
  try {
    text = utf8.decode(payload);
  } catch {
    throw new ProtocolError(ErrorCode.MALFORMED, 'payload is not valid UTF-8');
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    throw new ProtocolError(ErrorCode.MALFORMED, 'payload is not valid JSON');
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new ProtocolError(ErrorCode.MALFORMED, 'payload must be a JSON object');
  }
  if (typeof message.type !== 'string') {
    throw new ProtocolError(ErrorCode.MALFORMED, 'payload has no string "type" field');
  }
  return message;
}
