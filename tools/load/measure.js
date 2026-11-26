// Pure measurement logic of the load generator (issue #19): message contents,
// delivery checking, latency summary and the CSV format. No sockets here.

/** Smallest --size: room for the header (marker, sender, sequence, send time). */
export const MIN_TEXT_SIZE = 48;

// Printable ASCII with nothing JSON has to escape, so one character is one byte
// on the wire.
const FILLER = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEADER = /^lg\|(\d+)\|(\d+)\|(\d+\.\d{3})\|/;

/**
 * Text of message `seq` from bot `sender`, exactly `size` bytes long. It
 * carries the sequence number and the send time (milliseconds on the
 * generator's monotonic clock). The filler starts at a different place for
 * every message, so bytes from two messages cannot be swapped unnoticed.
 */
export function buildText(sender, seq, sentAt, size) {
  const header = `lg|${sender}|${seq}|${sentAt.toFixed(3)}|`;
  const length = size - header.length;
  if (length < 0) throw new RangeError(`size ${size} is too small for the message header`);
  const start = (sender * 31 + seq * 7) % FILLER.length;
  const repeats = Math.ceil((start + length) / FILLER.length);
  return header + FILLER.repeat(repeats).slice(start, start + length);
}

/** The header fields of a text made by buildText, or null. */
export function parseHeader(text) {
  const match = typeof text === 'string' ? HEADER.exec(text) : null;
  return match ? { sender: Number(match[1]), seq: Number(match[2]) } : null;
}

/**
 * Checks every delivery of one run. All bots live in one process, so the
 * receiver's check can use what the sender recorded.
 */
export class DeliveryTracker {
  #size;
  #bots; // [{ name, room }]
  #sentAt; // per sender: send time of every message sent so far
  #seen = new Map(); // "receiver:sender" -> { got: Uint8Array, highest: number }
  #messages;
  #roomSizes = new Map();
  latencies = [];
  counts = { sent: 0, expected: 0, received: 0, corrupted: 0, duplicated: 0, outOfOrder: 0 };

  constructor({ bots, messages, size }) {
    this.#bots = bots;
    this.#messages = messages;
    this.#size = size;
    this.#sentAt = bots.map(() => []);
    for (const { room } of bots) this.#roomSizes.set(room, (this.#roomSizes.get(room) ?? 0) + 1);
  }

  /** Record the next message of `sender` as sent at `now`, and return its text. */
  send(sender, now) {
    const seq = this.#sentAt[sender].length;
    const sentAt = Number(now.toFixed(3));
    this.#sentAt[sender].push(sentAt);
    this.counts.sent++;
    // Every member of the room, the sender included, should get a copy.
    this.counts.expected += this.#roomSizes.get(this.#bots[sender].room);
    return buildText(sender, seq, sentAt, this.#size);
  }

  /** Check one `message` event that bot `receiver` got at time `now`. */
  receive(receiver, { room, from, text }, now) {
    const header = parseHeader(text);
    const sender = header && this.#bots[header.sender];
    const sentAt = sender ? this.#sentAt[header.sender][header.seq] : undefined;
    if (
      sentAt === undefined ||
      from !== sender.name ||
      room !== sender.room ||
      room !== this.#bots[receiver].room ||
      text !== buildText(header.sender, header.seq, sentAt, this.#size)
    ) {
      this.counts.corrupted++;
      return;
    }
    const key = `${receiver}:${header.sender}`;
    let state = this.#seen.get(key);
    if (!state) {
      state = { got: new Uint8Array(this.#messages), highest: -1 };
      this.#seen.set(key, state);
    }
    if (state.got[header.seq]) {
      this.counts.duplicated++;
      return;
    }
    state.got[header.seq] = 1;
    if (header.seq < state.highest) this.counts.outOfOrder++;
    else state.highest = header.seq;
    this.counts.received++;
    this.latencies.push(now - sentAt);
  }

  /** Deliveries that never arrived intact. */
  get lost() {
    return this.counts.expected - this.counts.received;
  }
}

/** min, mean, 95th percentile (nearest rank) and max; null if there are no samples. */
export function summarize(samples) {
  if (samples.length === 0) return { min: null, avg: null, p95: null, max: null };
  const sorted = Float64Array.from(samples).sort();
  let sum = 0;
  for (const value of sorted) sum += value;
  return {
    min: sorted[0],
    avg: sum / sorted.length,
    p95: sorted[Math.ceil((95 * sorted.length) / 100) - 1],
    max: sorted[sorted.length - 1],
  };
}

export const CSV_COLUMNS = [
  'timestamp',
  'clients',
  'rooms',
  'messages_per_client',
  'msg_size_bytes',
  'rate_per_client',
  'sent',
  'expected',
  'received',
  'lost',
  'corrupted',
  'duplicated',
  'out_of_order',
  'error_replies',
  'disconnects',
  'duration_s',
  'latency_min_ms',
  'latency_avg_ms',
  'latency_p95_ms',
  'latency_max_ms',
  'throughput_msg_s',
  'throughput_bytes_s',
  'generator_cpu_percent',
  'server_cpu_percent',
  'server_rss_max_mb',
];

export const CSV_HEADER = CSV_COLUMNS.join(',');

/** One CSV line. Every value is a number or an ISO time, so nothing needs quoting. */
export function toCsvRow(result) {
  return CSV_COLUMNS.map((column) => {
    const value = result[column];
    if (value === null || value === undefined) return '';
    if (typeof value === 'number' && !Number.isInteger(value)) return value.toFixed(3);
    return String(value);
  }).join(',');
}
