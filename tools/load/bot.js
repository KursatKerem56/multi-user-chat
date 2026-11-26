// One load-generator client: its own TCP connection, speaking the protocol
// with the shared framing codec.

import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';
import { ErrorCode, Event, HEADER_SIZE, Reply, Request } from '../../common/protocol.js';

export class Bot {
  /** Called with (event, frameBytes) for every `message` event. */
  onMessage = () => {};
  /** Called for every `ok` or `error` reply to a `say`. */
  onSayReply = () => {};
  /** Called once if the connection ends before close(). */
  onDisconnect = () => {};
  /** Why the connection ended, if the server or the socket said. */
  failure = null;
  alive = true;

  #socket;
  #decoder = new FrameDecoder();
  #nextId = 1;
  #pending = new Map(); // id -> { resolve, reject }, setup requests only
  #welcome = null; // { resolve, reject } until `welcome` arrives
  #closing = false;

  constructor(socket) {
    this.#socket = socket;
    socket.setNoDelay(true); // like the real client (DESIGN.md section 3)
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (err) => (this.failure ??= err.code ?? err.message));
    socket.on('close', () => this.#onClose());
  }

  /** Connect and wait for the server's `welcome`. */
  static connect({ host, port, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const bot = new Bot(socket);
      const timer = setTimeout(() => {
        bot.failure ??= `no welcome within ${timeoutMs} ms`;
        socket.destroy();
      }, timeoutMs);
      bot.#welcome = {
        resolve: () => {
          clearTimeout(timer);
          resolve(bot);
        },
        reject: () => {
          clearTimeout(timer);
          reject(new Error(`cannot connect to ${host}:${port}: ${bot.failure ?? 'closed'}`));
        },
      };
    });
  }

  /** A setup request (register, join): resolves on `ok`, rejects on `error`. */
  request(type, fields, { timeoutMs }) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new Error(`${type} failed: connection closed (${this.failure ?? 'by the server'})`));
        return;
      }
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`no reply to ${type} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (reason) => {
          clearTimeout(timer);
          reject(new Error(`${type} failed: ${reason}`));
        },
      });
      this.#socket.write(encode({ type, id, ...fields }));
    });
  }

  /**
   * Send one `say`. If the socket's send buffer is full, resolves only once it
   * has drained, so a fast sender cannot pile up unsent data in memory.
   */
  say(room, text) {
    const frame = encode({ type: Request.SAY, id: this.#nextId++, room, text });
    if (this.#socket.write(frame)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.#socket.off('drain', done);
        this.#socket.off('close', done);
        resolve();
      };
      this.#socket.on('drain', done);
      this.#socket.on('close', done);
    });
  }

  close() {
    this.#closing = true;
    this.#socket.destroy();
  }

  #onData(chunk) {
    try {
      for (const payload of this.#decoder.push(chunk)) {
        this.#onFrame(parsePayload(payload), HEADER_SIZE + payload.length);
      }
    } catch (err) {
      this.failure ??= `undecodable data from the server: ${err.message}`;
      this.#socket.destroy();
    }
  }

  #onFrame(message, bytes) {
    switch (message.type) {
      case Event.MESSAGE:
        this.onMessage(message, bytes);
        return;
      case Event.PING:
        // The server drops clients that do not answer (PROTOCOL.md section 5.3).
        this.#socket.write(encode({ type: Reply.PONG }));
        return;
      case Event.WELCOME:
        this.#welcome?.resolve();
        this.#welcome = null;
        return;
      case Reply.OK:
      case Reply.ERROR: {
        const waiter = this.#pending.get(message.id);
        if (waiter) {
          this.#pending.delete(message.id);
          if (message.type === Reply.OK) waiter.resolve(message);
          else waiter.reject(`${message.code} (${message.message})`);
        } else if (message.id === null) {
          // Not tied to a request, usually sent just before the server closes.
          this.failure ??= message.code ?? ErrorCode.INTERNAL_ERROR;
        } else {
          this.onSayReply(message);
        }
        return;
      }
    }
  }

  #onClose() {
    this.alive = false;
    this.#welcome?.reject();
    this.#welcome = null;
    for (const { reject } of this.#pending.values()) {
      reject(`connection closed (${this.failure ?? 'by the server'})`);
    }
    this.#pending.clear();
    if (!this.#closing) this.onDisconnect(this.failure ?? 'closed by the server');
  }
}
