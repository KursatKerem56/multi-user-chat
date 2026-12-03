// Test helpers: start a server on a free port, and a scripted protocol client.
// (Not a test file itself: node --test only runs *.test.js here.)

import assert from 'node:assert/strict';
import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../common/framing.js';
import { MAX_ROOMS_PER_USER, nameKey } from '../common/protocol.js';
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
 * The four invariants of DESIGN.md section 4.3, which must hold after every
 * handler returns and after every disconnect (#18). Works on a ChatServer or
 * on a plain `{ users, rooms, sessions? }` object (the state.js unit tests).
 */
export function assertInvariants(server) {
  const { users, rooms, sessions } = server;

  // 1. users.get(key) === s  ⇔  s.username !== null, nameKey(s.username) === key, s is open
  for (const [key, session] of users) {
    assert.notEqual(session.username, null, `users["${key}"] has no username`);
    assert.equal(nameKey(session.username), key, `users["${key}"] is filed under the wrong key`);
    if (sessions) {
      assert.ok(sessions.has(session), `users["${key}"] is not an open session`);
      assert.ok(!session.closed, `users["${key}"] is a closed session`);
    }
  }
  for (const session of sessions ?? []) {
    if (session.username !== null) {
      assert.equal(
        users.get(nameKey(session.username)),
        session,
        `${session.username} not in users`,
      );
    }
  }

  // 2. room.members.has(s)  ⇔  s.rooms.has(room)
  // 3. every room in `rooms` has at least one member
  for (const [key, room] of rooms) {
    assert.equal(nameKey(room.name), key, `room "${room.name}" is filed under the wrong key`);
    assert.ok(room.members.size > 0, `room "${room.name}" is empty but still listed`);
    for (const member of room.members) {
      assert.ok(member.rooms.has(room), `${member.username} is in "${room.name}" one-sidedly`);
      if (sessions) assert.ok(sessions.has(member), `"${room.name}" has a member that is gone`);
    }
  }
  for (const session of sessions ?? []) {
    // 4. s.rooms.size <= MAX_ROOMS_PER_USER
    assert.ok(session.rooms.size <= MAX_ROOMS_PER_USER, `${session.username} is in too many rooms`);
    for (const room of session.rooms) {
      assert.ok(room.members.has(session), `${session.username} has a stale room reference`);
      assert.equal(rooms.get(nameKey(room.name)), room, `"${room.name}" is not in the rooms table`);
    }
  }
}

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
