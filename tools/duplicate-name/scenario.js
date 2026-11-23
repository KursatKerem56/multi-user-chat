// The duplicate-username scenario, case by case (issue #24).
//
// Each case is a function that drives real TCP connections against a running
// server and returns { pass, lines }: `lines` is what goes in the evidence
// file, `pass` is whether the observed behaviour matched PROTOCOL.md.

import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';
import { ErrorCode, Reply } from '../../common/protocol.js';

/** One scripted connection: send frames, read replies, nothing else. */
class Conn {
  #decoder = new FrameDecoder();
  #queue = [];
  #waiters = [];

  constructor(socket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => socket.on('close', resolve));
    socket.on('error', () => {}); // a reset peer is expected in some cases
    socket.on('data', (chunk) => {
      for (const payload of this.#decoder.push(chunk)) {
        const message = parsePayload(payload);
        const waiter = this.#waiters.shift();
        if (waiter) waiter(message);
        else this.#queue.push(message);
      }
    });
  }

  static async open(host, port) {
    const socket = net.connect({ host, port });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const conn = new Conn(socket);
    await conn.next(); // welcome
    return conn;
  }

  next(ms = 5000) {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift());
    return new Promise((resolve, reject) => {
      this.#waiters.push(resolve);
      setTimeout(() => reject(new Error(`no reply within ${ms} ms`)), ms).unref();
    });
  }

  send(message) {
    this.socket.write(encode(message));
  }

  async register(username, id = 1) {
    this.send({ type: 'register', id, username });
    return this.next();
  }
}

/** `ok` / `error CODE` for the evidence file. */
const describe = (reply) =>
  reply.type === Reply.ERROR
    ? `error ${reply.code}`
    : `${reply.type} ${reply.username ?? ''}`.trim();

/** Wait until `check()` is true (the server cleans up on its own schedule). */
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

/** Is `username` free? Asks by trying to take it on a throwaway connection. */
async function nameIsFree(host, port, username) {
  const probe = await Conn.open(host, port);
  const reply = await probe.register(username);
  const free = reply.type === Reply.OK;
  probe.send({ type: 'quit', id: 99 });
  await probe.closed;
  return free;
}

/** `alice` → `AlIcE`: the same name, case alternating per character. */
const mixedCase = (name) =>
  [...name].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase())).join('');

/**
 * A different, valid name for the retry in `sequential`: the name with a
 * suffix, shortened first so the result stays within the 20-character limit.
 */
function otherName(name) {
  for (const suffix of ['-2', '-3']) {
    const candidate = `${name.slice(0, 20 - suffix.length)}${suffix}`;
    if (candidate.toLowerCase() !== name.toLowerCase()) return candidate;
  }
  throw new Error(`no retry name for "${name}"`); // unreachable: -2 and -3 differ
}

export const CASES = {
  async sequential({ host, port, name }) {
    const lines = [];
    const a = await Conn.open(host, port);
    const first = await a.register(name);
    lines.push(`A register "${name}" -> ${describe(first)}`);

    const b = await Conn.open(host, port);
    const taken = await b.register(name, 2);
    lines.push(`B register "${name}" -> ${describe(taken)} (id ${taken.id})`);
    lines.push(`B message: ${JSON.stringify(taken.message)}`);
    lines.push(`B connection still open: ${!b.socket.destroyed}`);

    const second = otherName(name);
    const retry = await b.register(second, 3);
    lines.push(`B retry   "${second}" -> ${describe(retry)} (same connection)`);

    const pass =
      first.type === Reply.OK &&
      taken.type === Reply.ERROR &&
      taken.code === ErrorCode.USERNAME_TAKEN &&
      taken.id === 2 &&
      !b.socket.destroyed &&
      retry.type === Reply.OK;

    for (const c of [a, b]) c.socket.destroy();
    return { pass, lines };
  },

  async variants({ host, port, name }) {
    const lines = [];
    const a = await Conn.open(host, port);
    lines.push(`A register "${name}" -> ${describe(await a.register(name))}`);

    const b = await Conn.open(host, port);
    let pass = true;
    // Case-insensitive uniqueness, but the display spelling is kept (§3, §7).
    for (const [i, variant] of [name.toUpperCase(), mixedCase(name)].entries()) {
      const reply = await b.register(variant, 10 + i);
      lines.push(`B register "${variant}" -> ${describe(reply)}`);
      pass &&= reply.code === ErrorCode.USERNAME_TAKEN;
    }
    // Whitespace is not in the username character set at all, so these are
    // refused as invalid before uniqueness is even considered (§6.3 step 6).
    for (const [i, variant] of [
      ` ${name}`,
      `${name} `,
      `${name.slice(0, 2)} ${name.slice(2)}`,
    ].entries()) {
      const reply = await b.register(variant, 20 + i);
      lines.push(`B register ${JSON.stringify(variant)} -> ${describe(reply)}`);
      pass &&= reply.code === ErrorCode.INVALID_USERNAME;
    }
    lines.push(`B connection still open: ${!b.socket.destroyed}`);
    pass &&= !b.socket.destroyed;

    for (const c of [a, b]) c.socket.destroy();
    return { pass, lines };
  },

  async race({ host, port, name, clients }) {
    const lines = [];
    const conns = [];
    for (let i = 0; i < clients; i++) conns.push(await Conn.open(host, port));

    // Every connection sends `register` before any reply is read, so all the
    // requests are in flight together.
    conns.forEach((c, i) => c.send({ type: 'register', id: i, username: name }));
    const replies = await Promise.all(conns.map((c) => c.next()));

    const winners = replies.filter((r) => r.type === Reply.OK);
    const losers = replies.filter((r) => r.code === ErrorCode.USERNAME_TAKEN);
    lines.push(`${clients} connections sent register "${name}" at the same moment`);
    lines.push(`accepted: ${winners.length} (id ${winners.map((r) => r.id).join(', ')})`);
    lines.push(`USERNAME_TAKEN: ${losers.length}`);
    lines.push(`other replies: ${replies.length - winners.length - losers.length}`);

    const pass = winners.length === 1 && losers.length === clients - 1;
    for (const c of conns) c.socket.destroy();
    return { pass, lines };
  },

  async freedOnQuit({ host, port, name }) {
    const lines = [];
    const a = await Conn.open(host, port);
    lines.push(`A register "${name}" -> ${describe(await a.register(name))}`);

    a.send({ type: 'quit', id: 2 });
    lines.push(`A quit -> ${describe(await a.next())}, then the server closes the connection`);
    await a.closed;

    const freed = await until(() => nameIsFree(host, port, name));
    lines.push(`"${name}" available again after a clean quit: ${freed}`);
    return { pass: freed, lines };
  },

  async freedOnReset({ host, port, name }) {
    const lines = [];
    const a = await Conn.open(host, port);
    lines.push(`A register "${name}" -> ${describe(await a.register(name))}`);

    // No FIN, no quit: as if the client process was killed or the cable pulled.
    a.socket.resetAndDestroy();
    lines.push('A connection reset (RST), with no quit and no FIN');
    await a.closed;

    const freed = await until(() => nameIsFree(host, port, name));
    lines.push(`"${name}" available again after an abrupt disconnect: ${freed}`);
    return { pass: freed, lines };
  },
};

export const CASE_IDS = Object.keys(CASES);
