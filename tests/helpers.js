// Test helpers: start a server on a free port, and a scripted protocol client.
// (Not a test file itself: node --test only runs *.test.js here.)

import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../common/framing.js';
import { ChatServer } from '../server/server.js';

/** Logger that records lines instead of printing them. */
export function memoryLogger() {
  const lines = [];
  const add = (level) => (msg) => lines.push(`${level} ${msg}`);
  return { lines, info: add('INFO'), warn: add('WARN'), error: add('ERROR') };
}

/** Start a ChatServer on 127.0.0.1 and a random free port. */
export async function startServer(options = {}) {
  const logger = memoryLogger();
  const server = new ChatServer({ logger, ...options });
  const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
  return { server, port, logs: logger.lines };
}

/**
 * Stand-in for the `register` handler (#7), so tests can get a registered
 * session before #7 is merged. Follows the state contract in DESIGN.md 4.1.
 */
export const fakeRegister = {
  register({ server, session, message }) {
    session.username = message.username;
    server.users.set(message.username.toLowerCase(), session);
    session.ok(message, { username: message.username });
  },
};

/**
 * Stand-in for the `join` handler (#8), so disconnect cleanup can be tested
 * before #8 is merged. Follows the state contract in DESIGN.md 4.1.
 */
export const fakeJoin = {
  join({ server, session, message }) {
    const key = message.room.toLowerCase();
    let room = server.rooms.get(key);
    if (!room) {
      room = { name: message.room, members: new Set(), createdAt: Date.now() };
      server.rooms.set(key, room);
    }
    server.broadcast(room.members, { type: 'joined', room: room.name, user: session.username });
    room.members.add(session);
    session.rooms.add(room);
    session.ok(message, { room: room.name, members: [...room.members].map((s) => s.username) });
  },
};

/** Resolve when `predicate()` is true, polling briefly; reject after `ms`. */
export async function waitFor(predicate, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export class TestClient {
  #decoder = new FrameDecoder();
  #queue = [];
  #waiters = [];

  constructor(socket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => socket.on('close', resolve));
    socket.on('error', (err) => (this.error = err));
    socket.on('data', (chunk) => {
      for (const payload of this.#decoder.push(chunk)) {
        const message = parsePayload(payload);
        const waiter = this.#waiters.shift();
        if (waiter) waiter.resolve(message);
        else this.#queue.push(message);
      }
    });
  }

  /** Connect and wait for the server's `welcome`. */
  static async connect(port, { welcome = true, ...options } = {}) {
    const socket = net.connect({ host: '127.0.0.1', port, ...options });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const client = new TestClient(socket);
    if (welcome) client.welcome = await client.next();
    return client;
  }

  /** Next message from the server, in arrival order. */
  next(ms = 2000) {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve };
      this.#waiters.push(waiter);
      setTimeout(() => {
        const i = this.#waiters.indexOf(waiter);
        if (i >= 0) {
          this.#waiters.splice(i, 1);
          reject(new Error(`no message within ${ms} ms`));
        }
      }, ms).unref();
    });
  }

  /** Messages received but not read yet. */
  get pending() {
    return this.#queue.length;
  }

  send(message) {
    this.socket.write(encode(message));
  }

  sendRaw(bytes) {
    this.socket.write(bytes);
  }

  /** Send a request and return the next message (its reply). */
  async request(message) {
    this.send(message);
    return this.next();
  }

  async register(username) {
    return this.request({ type: 'register', id: 1, username });
  }

  close() {
    this.socket.end();
    return this.closed;
  }
}
