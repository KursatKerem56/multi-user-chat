#!/usr/bin/env node
// Issue #23: long messages and message boundaries over TCP. One sender (alice)
// and four receivers in room "lab", against a server that is already running.
// Normally started by run.sh.

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { ChatConnection } from '../../client/connection.js';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';
import { HEADER_SIZE, MAX_FRAME_SIZE } from '../../common/protocol.js';

const { values: options } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '5050' },
    reps: { type: 'string', default: '3' },
    out: { type: 'string' },
    'reads-log': { type: 'string' },
  },
});
const address = { host: options.host, port: Number(options.port) };
const REPS = Number(options.reps);
if (!Number.isInteger(REPS) || REPS < 1) {
  console.error(`--reps must be a whole number of at least 1, not "${options.reps}"`);
  process.exit(2);
}
const ROOM = 'lab';
const SENDER = 'alice';
const RECEIVERS = ['bob', 'carol', 'dave', 'erin'];
const TIMEOUT_MS = 10_000;
const PIECE_BYTES = 1460; // a typical TCP payload size on Ethernet

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

async function waitFor(what, condition) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** How many chunks hold at least one of the bytes in [start, end) of a stream. */
function chunksOverlapping(sizes, start, end) {
  let offset = 0;
  let count = 0;
  for (const size of sizes) {
    if (offset < end && offset + size > start) count++;
    offset += size;
  }
  return count;
}

/** A raw protocol client that records every frame and 'data' chunk it receives. */
class Peer {
  frames = []; // { message, start, end }: position of the frame in the received stream
  chunks = []; // size of each 'data' chunk
  sentBytes = 0;
  closed = false;
  socketError = null;
  #decoder = new FrameDecoder();
  #consumed = 0;

  static async open(name) {
    const peer = new Peer(name);
    await new Promise((resolve, reject) => {
      peer.socket.once('connect', resolve);
      peer.socket.once('error', reject);
    });
    peer.localPort = peer.socket.localPort;
    await peer.request({ type: 'register', username: name });
    await peer.request({ type: 'join', room: ROOM });
    return peer;
  }

  constructor(name) {
    this.name = name;
    this.nextId = 1;
    this.socket = net.connect(address);
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => {
      this.chunks.push(chunk.length);
      for (const payload of this.#decoder.push(chunk)) {
        const start = this.#consumed;
        this.#consumed += HEADER_SIZE + payload.length;
        const message = parsePayload(payload);
        this.frames.push({ message, start, end: this.#consumed });
        if (message.type === 'ping') this.write(encode({ type: 'pong' }));
      }
    });
    this.socket.on('error', (err) => (this.socketError = err.code ?? err.message));
    this.socket.on('close', () => (this.closed = true));
  }

  write(bytes) {
    this.sentBytes += bytes.length;
    this.socket.write(bytes);
  }

  async request(fields) {
    const id = this.nextId++;
    this.write(encode({ id, ...fields }));
    const reply = await this.reply(id);
    if (reply.type !== 'ok') throw new Error(`${this.name}: ${fields.type} got ${reply.code}`);
    return reply;
  }

  async reply(id) {
    let found;
    await waitFor(`${this.name}: reply ${id}`, () => {
      found = this.frames.find(
        (f) => f.message.id === id && ['ok', 'error'].includes(f.message.type),
      );
      return found;
    });
    return found.message;
  }
}

/** Payload bytes of the `say` request that carries this text. */
const requestBytes = (id, text) =>
  utf8Length(JSON.stringify({ type: 'say', id, room: ROOM, text }));

/** Payload bytes of the `message` event the server builds from this text. */
const eventBytes = (text) =>
  utf8Length(JSON.stringify({ type: 'message', room: ROOM, from: SENDER, text, ts: Date.now() }));

/** Random ASCII that needs no JSON escaping: one byte per character, no repeating pattern. */
const asciiText = (bytes) => randomBytes(bytes).toString('base64url').slice(0, bytes);

/** Text of exactly `bytes` UTF-8 bytes, mostly 2, 3 and 4 byte characters. */
function multiByteText(bytes) {
  const characters = ['ş', 'ğ', 'İ', 'م', 'ر', '€', '漢', '😀', '🚀', 'a'];
  let text = '';
  let length = 0;
  for (const byte of randomBytes(bytes)) {
    const next = characters[byte % characters.length];
    if (length + utf8Length(next) > bytes) break;
    text += next;
    length += utf8Length(next);
  }
  return text + 'a'.repeat(bytes - length);
}

// The largest ASCII text whose `message` event still fits in one frame.
const MAX_TEXT = MAX_FRAME_SIZE - eventBytes('');
/** Text length that makes the `say` request payload exactly `payload` bytes. */
const textForRequest = (id, payload) => payload - requestBytes(id, '');

// expected: 'delivered', 'rejected' (error reply, stays connected) or 'closed'.
const CASES = [
  { name: '100 B', text: () => asciiText(100), expected: 'delivered' },
  { name: '1 KB', text: () => asciiText(1024), expected: 'delivered' },
  { name: '16 KB', text: () => asciiText(16 * 1024), expected: 'delivered' },
  { name: '16 KB multi-byte UTF-8', text: () => multiByteText(16 * 1024), expected: 'delivered' },
  { name: 'max', text: () => asciiText(MAX_TEXT), expected: 'delivered' },
  {
    name: 'max, sent in 1460 B pieces',
    text: () => asciiText(MAX_TEXT),
    expected: 'delivered',
    pieces: true,
  },
  { name: 'max + 1', text: () => asciiText(MAX_TEXT + 1), expected: 'rejected' },
  {
    name: 'request payload = frame limit',
    text: (id) => asciiText(textForRequest(id, MAX_FRAME_SIZE)),
    expected: 'rejected',
  },
  {
    name: 'request payload = frame limit + 1',
    text: (id) => asciiText(textForRequest(id, MAX_FRAME_SIZE + 1)),
    expected: 'closed',
  },
  { name: '64 KB of text', text: () => asciiText(64 * 1024), expected: 'closed' },
];

const rows = [];
const receipts = [];
const sentByAlice = []; // what is needed to count the server's reads afterwards

let alice;
let realClient;
const receivers = [];

/** A short message that must reach everyone: proves the connections still work. */
async function marker(from) {
  const text = `marker-${randomBytes(8).toString('hex')}`;
  await from.request({ type: 'say', room: ROOM, text });
  const everyone = [alice, ...receivers].filter((p) => !p.closed);
  await waitFor('the marker at every member', () =>
    everyone.every((p) => p.frames.some((f) => f.message.text === text)),
  );
  return text;
}

/** The `message` events a peer got from alice since frame number `since`, markers left out. */
const received = (peer, since) =>
  peer.frames
    .slice(since)
    .filter((f) => f.message.type === 'message' && !f.message.text.startsWith('marker-'));

function record(rep, name, expected, details) {
  const row = { rep, case: name, expected, ...details };
  rows.push(row);
  console.log(`[${rep}] ${row.pass ? 'PASS' : 'FAIL'}  ${name}: ${row.observed}`);
}

/** Record one receipt per peer and expected text; true if every copy is intact and nothing else came. */
function checkDelivery(rep, name, members, marks, texts) {
  let intact = 0;
  const reads = [];
  for (const peer of members) {
    const got = received(peer, marks.get(peer));
    let good = got.length === texts.length;
    texts.forEach((text, i) => {
      const frame = got[i];
      const match = frame !== undefined && sha256(frame.message.text) === sha256(text);
      const count = frame ? chunksOverlapping(peer.chunks, frame.start, frame.end) : '';
      if (!match) good = false;
      if (frame) reads.push(count);
      receipts.push({
        rep,
        case: name,
        receiver: peer.name,
        message: i + 1,
        received_bytes: frame ? utf8Length(frame.message.text) : '',
        sha256_sent: sha256(text),
        sha256_received: frame ? sha256(frame.message.text) : '',
        match,
        receiver_reads: count,
      });
    });
    if (good) intact++;
  }
  return { intact, reads };
}

const range = (values) =>
  values.length === 0
    ? ''
    : Math.min(...values) === Math.max(...values)
      ? `${values[0]}`
      : `${Math.min(...values)}-${Math.max(...values)}`;

async function runCase(rep, test) {
  const id = alice.nextId++;
  const text = test.text(id);
  const frame = encode({ type: 'say', id, room: ROOM, text }, { maxFrameSize: Infinity });
  const members = [alice, ...receivers];
  const marks = new Map(members.map((p) => [p, p.frames.length]));
  const start = alice.sentBytes;

  if (test.pieces) {
    for (let at = 0; at < frame.length; at += PIECE_BYTES) {
      alice.write(frame.subarray(at, at + PIECE_BYTES));
      await sleep(2);
    }
  } else {
    alice.write(frame);
  }
  const sent = { port: alice.localPort, start, end: alice.sentBytes };

  const details = {
    send_mode: test.pieces ? `${Math.ceil(frame.length / PIECE_BYTES)} writes` : '1 write',
    text_bytes: utf8Length(text),
    request_payload_bytes: frame.length - HEADER_SIZE,
    event_payload_bytes: eventBytes(text),
    sha256_sent: sha256(text),
  };

  if (test.expected === 'closed') {
    await waitFor('the server to close the connection', () => alice.closed);
    await waitFor('the leave notice', () =>
      receivers.every((p) =>
        p.frames
          .slice(marks.get(p))
          .some((f) => f.message.type === 'left' && f.message.user === SENDER),
      ),
    );
    const error = alice.frames.slice(marks.get(alice)).find((f) => f.message.type === 'error');
    await marker(receivers[0]);
    const leaked = receivers.filter((p) => received(p, marks.get(p)).length > 0).length;
    const reply = error ? `${error.message.code} (id ${error.message.id})` : 'no error reply';
    record(rep, test.name, test.expected, {
      ...details,
      observed: `${reply}, sender disconnected, ${leaked} receivers got the message, others still chat`,
      intact_copies: '',
      server_reads: '', // refused from the header: the rest of the frame may never be read
      receiver_reads: '',
      pass: error?.message.code === 'FRAME_TOO_LARGE' && error.message.id === null && leaked === 0,
    });
    alice = await Peer.open(SENDER);
    await marker(alice);
    return;
  }

  const reply = await alice.reply(id);
  await marker(alice); // after this, anything caused by the case has arrived
  if (test.expected === 'delivered') {
    const { intact, reads } = checkDelivery(rep, test.name, members, marks, [text]);
    sentByAlice.push({ row: rows.length, ...sent });
    record(rep, test.name, test.expected, {
      ...details,
      observed: `${reply.type}, ${intact}/${members.length} members got an identical copy`,
      intact_copies: `${intact}/${members.length}`,
      server_reads: '',
      receiver_reads: range(reads),
      pass: reply.type === 'ok' && intact === members.length,
    });
  } else {
    const leaked = members.filter((p) => received(p, marks.get(p)).length > 0).length;
    sentByAlice.push({ row: rows.length, ...sent });
    record(rep, test.name, test.expected, {
      ...details,
      observed: `${reply.type} ${reply.code ?? ''} (id ${reply.id === id ? 'matches' : reply.id}), ${leaked} members got it, sender still connected`,
      intact_copies: '',
      server_reads: '',
      receiver_reads: '',
      pass:
        reply.type === 'error' &&
        reply.code === 'FRAME_TOO_LARGE' &&
        reply.id === id &&
        leaked === 0 &&
        !alice.closed,
    });
  }
}

/** Several frames handed to TCP in one write: the receiver has to find each boundary. */
async function runJoined(rep) {
  const name = '5 messages in 1 write';
  const members = [alice, ...receivers];
  const marks = new Map(members.map((p) => [p, p.frames.length]));
  const texts = Array.from({ length: 5 }, () => asciiText(100));
  const ids = texts.map(() => alice.nextId++);
  const bytes = Buffer.concat(
    texts.map((text, i) => encode({ type: 'say', id: ids[i], room: ROOM, text })),
  );
  const start = alice.sentBytes;
  alice.write(bytes);
  const sent = { port: alice.localPort, start, end: alice.sentBytes };
  const replies = [];
  for (const id of ids) replies.push(await alice.reply(id));
  await marker(alice);
  const { intact, reads } = checkDelivery(rep, name, members, marks, texts);
  sentByAlice.push({ row: rows.length, ...sent });
  record(rep, name, 'delivered', {
    send_mode: '1 write',
    text_bytes: '5 x 100',
    request_payload_bytes: '',
    event_payload_bytes: '',
    sha256_sent: '',
    observed: `${intact}/${members.length} members got all 5, identical and in order`,
    intact_copies: `${intact}/${members.length}`,
    server_reads: '',
    receiver_reads: range(reads),
    pass: replies.every((r) => r.type === 'ok') && intact === members.length,
  });
}

/** The project's own client library must refuse an oversized request before sending it. */
async function runRealClient(rep) {
  const name = 'project client, request over the limit';
  const client = await ChatConnection.connect({ ...address, timeoutMs: TIMEOUT_MS });
  realClient = client; // destroyed at the end, even if this check fails
  await client.request('register', { username: 'frank' });
  await client.request('join', { room: ROOM });
  const marks = new Map(receivers.map((p) => [p, p.frames.length]));
  let code = 'no error';
  try {
    await client.request('say', { room: ROOM, text: asciiText(MAX_FRAME_SIZE) });
  } catch (err) {
    code = err.code ?? err.message;
  }
  let stillWorks = false;
  try {
    await client.request('say', { room: ROOM, text: `marker-client-${rep}` });
    stillWorks = true;
  } catch {
    // recorded below
  }
  await marker(receivers[0]);
  const leaked = receivers.filter((p) => received(p, marks.get(p)).length > 0).length;
  client.end();
  await waitFor('frank to leave', () =>
    receivers.every((p) =>
      p.frames
        .slice(marks.get(p))
        .some((f) => f.message.type === 'left' && f.message.user === 'frank'),
    ),
  );
  record(rep, name, 'refused by the client', {
    send_mode: 'not sent',
    text_bytes: MAX_FRAME_SIZE,
    request_payload_bytes: '',
    event_payload_bytes: '',
    sha256_sent: '',
    observed: `client raised ${code}, ${leaked} receivers got it, ${stillWorks ? 'connection still works' : 'connection broken'}`,
    intact_copies: '',
    server_reads: '',
    receiver_reads: '',
    pass: code === 'FRAME_TOO_LARGE' && stillWorks && leaked === 0,
  });
}

function writeCsv(file, records) {
  const columns = Object.keys(records[0]);
  const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v);
  writeFileSync(
    file,
    [columns.join(','), ...records.map((r) => columns.map((c) => cell(r[c])).join(','))].join(
      '\n',
    ) + '\n',
  );
}

let failedToFinish = false;
try {
  for (const name of RECEIVERS) receivers.push(await Peer.open(name));
  alice = await Peer.open(SENDER);
  console.log(
    `frame limit ${MAX_FRAME_SIZE} B, largest ASCII text from alice to "lab": ${MAX_TEXT} B`,
  );
  for (let rep = 1; rep <= REPS; rep++) {
    for (const test of CASES) await runCase(rep, test);
    await runJoined(rep);
    await runRealClient(rep);
  }
} catch (err) {
  console.error(`the test stopped early: ${err.message}`);
  failedToFinish = true;
}

// Server-side reads, from the log written by count-reads.js.
if (options['reads-log']) {
  const byPort = new Map();
  for (const line of readFileSync(options['reads-log'], 'utf8').trim().split('\n')) {
    const [port, bytes] = line.split(',').map(Number);
    if (!byPort.has(port)) byPort.set(port, []);
    byPort.get(port).push(bytes);
  }
  for (const { row, port, start, end } of sentByAlice) {
    if (rows[row]) rows[row].server_reads = chunksOverlapping(byPort.get(port) ?? [], start, end);
  }
}

for (const peer of [alice, ...receivers]) peer?.socket.destroy();
realClient?.destroy();

const passed = rows.filter((r) => r.pass).length;
if (options.out && rows.length > 0) {
  writeCsv(path.join(options.out, 'results.csv'), rows);
  if (receipts.length > 0) writeCsv(path.join(options.out, 'receipts.csv'), receipts);
}
const copies = receipts.filter((r) => r.match).length;
console.log(
  `\n${passed}/${rows.length} checks passed; ${copies}/${receipts.length} received copies identical (SHA-256)`,
);
process.exitCode = rows.length > 0 && passed === rows.length && !failedToFinish ? 0 : 1;
