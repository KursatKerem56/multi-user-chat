// Plays one raw-frame case (see cases.js) over a real TCP connection and
// reports what was sent, what came back, how the connection ended, and
// whether another client was still served (issue #20).

import net from 'node:net';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';
import { Event, REGISTER_TIMEOUT_MS, Reply, Request } from '../../common/protocol.js';

const CLOSED = Symbol('closed');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const END_TEXT = {
  server: 'closed by the server (FIN)',
  reset: 'reset by the server (RST)',
  client: 'closed by the tool',
  open: 'left open, then closed by the tool',
};

/** "error MALFORMED", "ok", "pong": how replies and expectations are compared and shown. */
const kind = (message) => (message.code ? `${message.type} ${message.code}` : message.type);

/** Bytes as space-separated hex pairs, shortened after `max` bytes. */
export function hex(bytes, max = 32) {
  const pairs = [...bytes.subarray(0, max)].map((b) => b.toString(16).padStart(2, '0'));
  return pairs.join(' ') + (bytes.length > max ? ` … (${bytes.length} bytes)` : '');
}

/** One TCP connection to the server: its replies in arrival order and how it ended. */
class Connection {
  #decoder = new FrameDecoder();
  #queue = [];
  #wake = null;
  endedBy = null; // 'server' (FIN), 'reset' (RST) or 'client' (the tool closed first)
  closed = false;
  closedAt = null;

  static open(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const fail = (reason) => {
        socket.destroy();
        reject(new Error(`cannot connect to ${host}:${port}: ${reason}`));
      };
      const timer = setTimeout(() => fail(`no answer within ${timeoutMs} ms`), timeoutMs);
      const onError = (err) => {
        clearTimeout(timer);
        fail(err.code ?? err.message);
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('error', onError);
        socket.setNoDelay(true); // every write leaves at once, even a single byte
        resolve(new Connection(socket));
      });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.whenClosed = new Promise((resolve) =>
      socket.on('close', () => {
        this.closed = true;
        this.closedAt = Date.now();
        resolve();
        this.#wake?.();
      }),
    );
    socket.on('end', () => (this.endedBy ??= 'server'));
    // Errors are recorded, never thrown; 'close' always follows.
    socket.on('error', (err) => {
      if (err.code === 'ECONNRESET') this.endedBy = 'reset';
    });
    socket.on('data', (chunk) => {
      try {
        for (const payload of this.#decoder.push(chunk)) this.#queue.push(readable(payload));
      } catch (err) {
        this.#queue.push({ type: 'unreadable', message: err.message });
      }
      if (this.#queue.length) this.#wake?.();
    });
  }

  /** The next message; null if none arrives within `ms`; CLOSED if the connection closes first. */
  next(ms) {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift());
    if (this.closed) return Promise.resolve(CLOSED);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#wake = null;
        resolve(null);
      }, ms);
      this.#wake = () => {
        clearTimeout(timer);
        this.#wake = null;
        resolve(this.#queue.length ? this.#queue.shift() : CLOSED);
      };
    });
  }

  /** True once the connection is closed, false if `ms` pass first. */
  waitClosed(ms) {
    if (this.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.whenClosed.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Every message received but not read yet, taken off the queue. */
  drain() {
    return this.#queue.splice(0);
  }

  /** Write unless the connection is already closing; false if it was. */
  write(bytes) {
    if (!this.socket.writable) return false;
    this.socket.write(bytes);
    return true;
  }

  end() {
    this.endedBy ??= 'client';
    this.socket.end();
  }

  /** End our side and wait for the close, so the server sees a clean FIN. */
  async close(timeoutMs) {
    if (!this.closed) {
      this.end();
      await this.waitClosed(timeoutMs);
    }
  }
}

function readable(payload) {
  try {
    return parsePayload(payload);
  } catch (err) {
    return { type: 'unreadable', message: err.message };
  }
}

/** null if `reply` is what `expect` describes, otherwise what went wrong. */
function problemWith(reply, expect, timeoutMs) {
  if (reply === CLOSED) return 'closed before the reply';
  if (reply === null) return `no reply within ${timeoutMs} ms`;
  if (reply.type !== expect.type || (expect.code && reply.code !== expect.code)) {
    return `expected ${kind(expect)}, got ${kind(reply)}`;
  }
  return null;
}

/** Connect and read the server's welcome; a case cannot run without one. */
async function connect(host, port, timeoutMs) {
  const conn = await Connection.open(host, port, timeoutMs);
  const first = await conn.next(timeoutMs);
  if (first?.type !== Event.WELCOME) {
    conn.socket.destroy();
    const reason =
      first === null || first === CLOSED ? `within ${timeoutMs} ms` : `(got ${kind(first)})`;
    throw new Error(`no welcome from ${host}:${port} ${reason}`);
  }
  return conn;
}

/** Write a step's bytes, in chunks if the step says so; false if the connection was closing. */
async function send(conn, { bytes, chunkSize, delayMs }) {
  if (!chunkSize) return conn.write(bytes);
  for (let i = 0; i < bytes.length; i += chunkSize) {
    if (!conn.write(bytes.subarray(i, i + chunkSize))) return false;
    await sleep(delayMs);
  }
  return true;
}

/**
 * Play one case and report it. Rejects only when the case cannot run at all
 * (no connection, or no welcome); everything else is a PASS or a FAIL.
 */
export async function runCase(
  testCase,
  {
    host = '127.0.0.1',
    port,
    timeoutMs = 2000,
    settleMs = 200,
    closeWaitMs = REGISTER_TIMEOUT_MS + 5000,
  } = {},
) {
  const startedAt = new Date().toISOString();
  const bystander = testCase.bystander === false ? null : await connect(host, port, timeoutMs);
  let conn;
  try {
    conn = await connect(host, port, timeoutMs);
  } catch (err) {
    bystander?.socket.destroy();
    throw err;
  }
  try {
    return await play(testCase, conn, bystander, { timeoutMs, settleMs, closeWaitMs, startedAt });
  } finally {
    conn.socket.destroy();
    bystander?.socket.destroy();
  }
}

async function play(testCase, conn, bystander, { timeoutMs, settleMs, closeWaitMs, startedAt }) {
  const t0 = Date.now();
  const steps = [];
  for (const step of testCase.steps) {
    const record = { label: step.label, sent: null, reply: null, extra: [], problem: null };
    steps.push(record);
    if (step.bytes) {
      record.sent = step.bytes;
      if (!(await send(conn, step))) {
        record.problem = step.expect ? 'closed before the reply' : 'closed before this step';
        continue;
      }
    }
    if (step.close) conn.end();
    if (step.waitForClose) await conn.waitClosed(closeWaitMs);
    if (step.expect) {
      const reply = await conn.next(timeoutMs);
      if (typeof reply === 'object' && reply !== null) record.reply = reply;
      record.problem = problemWith(reply, step.expect, timeoutMs);
    } else if (step.expect === null) {
      const reply = await conn.next(settleMs);
      if (typeof reply === 'object' && reply !== null) {
        record.reply = reply;
        record.problem = `expected no reply, got ${kind(reply)}`;
      }
    }
    // Every request gets exactly one reply (PROTOCOL.md section 3): whatever is
    // already queued behind it is an extra reply to this step.
    record.extra = conn.drain();
  }

  await conn.waitClosed(testCase.end === 'server' ? timeoutMs : settleMs);
  const unexpected = conn.drain(); // arrived after the last step was answered
  const end = conn.endedBy ?? 'open';
  const endAfterMs = (conn.closedAt ?? Date.now()) - t0;
  await conn.close(timeoutMs);

  const problems = [];
  for (const s of steps) {
    if (s.problem) problems.push(`${s.label}: ${s.problem}`);
    for (const m of s.extra) problems.push(`${s.label}: extra reply ${kind(m)}`);
  }
  for (const m of unexpected) problems.push(`unexpected message after the last step: ${kind(m)}`);
  if (end !== testCase.end) {
    problems.push(`connection ${END_TEXT[end]}, expected ${END_TEXT[testCase.end]}`);
  }

  let checked = null;
  if (bystander) {
    const sentAt = Date.now();
    const ping = encode({ type: Request.PING, id: 1 });
    const reply = bystander.write(ping) ? await bystander.next(timeoutMs) : CLOSED;
    const problem = problemWith(reply, { type: Reply.PONG }, timeoutMs);
    checked = { ok: problem === null, ms: Date.now() - sentAt };
    if (problem) problems.push(`bystander: ${problem}`);
    await bystander.close(timeoutMs);
  }

  return {
    id: testCase.id,
    plan: testCase.plan,
    title: testCase.title,
    startedAt,
    steps,
    unexpected,
    end,
    endAfterMs,
    bystander: checked,
    pass: problems.length === 0,
    problems,
  };
}

function replyText(reply) {
  const parts = [kind(reply)];
  if ('id' in reply) parts.push(`id=${reply.id}`);
  if (reply.message) parts.push(JSON.stringify(reply.message));
  return parts.join(' ');
}

/** The result as text: one block per case, ready to paste into test evidence. */
export function formatResult(result) {
  const lines = [`${result.startedAt}  ${result.id} (${result.plan}): ${result.title}`];
  for (const step of result.steps) {
    if (step.sent) {
      lines.push(`  -> ${hex(step.sent)}  (${step.label})`);
      lines.push(`  <- ${step.reply ? replyText(step.reply) : '(no reply)'}`);
    } else {
      lines.push(`  .. ${step.label}`);
    }
    for (const m of step.extra) lines.push(`  <- (extra) ${replyText(m)}`);
  }
  for (const m of result.unexpected) lines.push(`  <- (unexpected) ${replyText(m)}`);
  lines.push(`  connection: ${END_TEXT[result.end]} after ${result.endAfterMs} ms`);
  const by = result.bystander;
  const bystanderText = by === null ? 'skipped' : by.ok ? `pong in ${by.ms} ms` : 'no pong';
  lines.push(`  bystander: ${bystanderText}`);
  lines.push(result.pass ? '  PASS' : `  FAIL: ${result.problems.join('; ')}`);
  return lines.join('\n');
}
