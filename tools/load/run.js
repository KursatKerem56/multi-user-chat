// One load-generator run (issue #19): connect the bots, let them all send,
// check every delivery and return the numbers for one CSV row.

import { randomBytes } from 'node:crypto';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { encode } from '../../common/framing.js';
import { Event, Request } from '../../common/protocol.js';
import { Bot } from './bot.js';
import { DeliveryTracker, MIN_TEXT_SIZE, summarize } from './measure.js';
import { watchProcess } from './process-stats.js';

/** Most deliveries one run may expect: each one keeps a latency sample. */
export const MAX_DELIVERIES = 20_000_000;

/** After the last expected delivery, how long to keep listening for extra copies. */
const SETTLE_MS = 300;
const SETUP_TIMEOUT_MS = 10_000;

/**
 * Usernames and room names of the bots. `tag` keeps them apart from other
 * users and from a second generator running against the same server. Bots are
 * dealt to the rooms in turn.
 */
export function planBots({ clients, rooms, tag }) {
  return Array.from({ length: clients }, (_, i) => ({
    name: `lg${tag}-${i}`,
    room: `lg${tag}-r${i % rooms}`,
  }));
}

/** Check a configuration; throws RangeError with a message for the user. */
export function checkConfig({ clients, rooms, messages, size }) {
  if (rooms > clients) throw new RangeError('--rooms cannot be larger than --clients');
  if (size < MIN_TEXT_SIZE) throw new RangeError(`--size must be at least ${MIN_TEXT_SIZE}`);
  let deliveries = 0;
  for (let r = 0; r < rooms; r++) {
    const members = Math.floor(clients / rooms) + (r < clients % rooms ? 1 : 0);
    deliveries += members * members * messages;
  }
  if (deliveries > MAX_DELIVERIES) {
    throw new RangeError(
      `this run expects ${deliveries} deliveries, the limit is ${MAX_DELIVERIES}: use fewer messages or clients, or more rooms`,
    );
  }
  // The server's `message` event is larger than our `say`, and it is the one
  // that has to fit in a frame. Use the longest names and a long send time.
  const longest = planBots({ clients, rooms, tag: 'ffff' }).at(-1);
  try {
    encode({
      type: Event.MESSAGE,
      room: `lgffff-r${rooms - 1}`,
      from: longest.name,
      text: 'a'.repeat(size),
      ts: Date.now(),
    });
  } catch {
    throw new RangeError(
      `--size ${size} is too large: the delivered frame would be over the limit`,
    );
  }
}

/**
 * Run one configuration against a running server.
 *
 * @returns {Promise<{ result: object, problems: string[] }>} `result` has one
 *   property per CSV column; `problems` is empty for a clean run.
 */
export async function runLoad(config) {
  const {
    host,
    port,
    clients,
    rooms,
    messages,
    size,
    rate = 0,
    idleTimeoutMs = 10_000,
    serverPid = null,
    signal = null,
  } = config;
  checkConfig(config);

  const plan = planBots({ clients, rooms, tag: randomBytes(2).toString('hex') });
  const tracker = new DeliveryTracker({ bots: plan, messages, size });
  const bots = [];
  const errorCodes = new Map();
  const disconnects = [];
  let deliveredBytes = 0;
  let lastActivity;
  let lastDelivery = 0;

  try {
    // Setup, one bot at a time so a large run does not overflow the server's
    // accept queue. Nobody sends until every bot is in its room.
    for (const { name, room } of plan) {
      signal?.throwIfAborted();
      const bot = await Bot.connect({ host, port, timeoutMs: SETUP_TIMEOUT_MS });
      bots.push(bot);
      await bot.request(Request.REGISTER, { username: name }, { timeoutMs: SETUP_TIMEOUT_MS });
      await bot.request(Request.JOIN, { room }, { timeoutMs: SETUP_TIMEOUT_MS });
    }
    // A bot that was dropped while the others joined would make the run meaningless.
    if (bots.some((bot) => !bot.alive)) throw new Error('a bot was disconnected during setup');

    bots.forEach((bot, index) => {
      bot.onMessage = (event, bytes) => {
        const now = performance.now();
        const before = tracker.counts.received;
        tracker.receive(index, event, now);
        if (tracker.counts.received > before) {
          deliveredBytes += bytes;
          lastDelivery = now;
        }
        lastActivity = now;
      };
      bot.onSayReply = (reply) => {
        lastActivity = performance.now();
        if (reply.type === 'error') {
          errorCodes.set(reply.code, (errorCodes.get(reply.code) ?? 0) + 1);
        }
      };
      bot.onDisconnect = (why) => disconnects.push(`${plan[index].name}: ${why}`);
    });

    const server = serverPid === null ? null : await watchProcess(serverPid);
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    lastActivity = startedAt;

    let stopped = false;
    let sendersLeft = bots.length;
    const sendAll = async (bot, index) => {
      for (let seq = 0; seq < messages && bot.alive && !stopped; seq++) {
        if (rate > 0) {
          // Timed from the start, so a late message does not delay the later ones.
          const wait = startedAt + (seq * 1000) / rate - performance.now();
          if (wait > 0) await sleep(wait, undefined, { signal: signal ?? undefined });
          if (!bot.alive || stopped) break;
        }
        const now = performance.now();
        const drained = bot.say(plan[index].room, tracker.send(index, now));
        lastActivity = now;
        await drained;
        // Give the other bots, and incoming data, a turn after every message.
        await nextTurn();
      }
    };
    const senders = bots.map((bot, index) =>
      sendAll(bot, index)
        .catch((err) => {
          if (err.name !== 'AbortError') throw err;
        })
        .finally(() => sendersLeft--),
    );

    // Wait until everything arrived, or nothing has happened for too long.
    const idleLimit = Math.max(idleTimeoutMs, rate > 0 ? 2000 / rate : 0);
    let timedOut = false;
    for (;;) {
      signal?.throwIfAborted();
      if (sendersLeft === 0 && tracker.lost === 0) break;
      if (bots.every((bot) => !bot.alive)) break;
      if (performance.now() - lastActivity > idleLimit) {
        timedOut = true;
        break;
      }
      await sleep(10);
    }
    if (!timedOut) await sleep(SETTLE_MS);
    stopped = true;

    const elapsedMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(cpuBefore);
    const serverUsage = server ? await server.stop() : null;
    // Closing the sockets releases any sender still waiting for 'drain'.
    for (const bot of bots) bot.close();
    await Promise.all(senders);

    const { counts } = tracker;
    const latency = summarize(tracker.latencies);
    // From the first send to the last delivery: the idle wait at the end is not counted.
    const durationS = lastDelivery > startedAt ? (lastDelivery - startedAt) / 1000 : 0;
    const errorReplies = [...errorCodes.values()].reduce((a, b) => a + b, 0);
    const result = {
      timestamp: new Date().toISOString(),
      clients,
      rooms,
      messages_per_client: messages,
      msg_size_bytes: size,
      rate_per_client: rate,
      sent: counts.sent,
      expected: counts.expected,
      received: counts.received,
      lost: tracker.lost,
      corrupted: counts.corrupted,
      duplicated: counts.duplicated,
      out_of_order: counts.outOfOrder,
      error_replies: errorReplies,
      disconnects: disconnects.length,
      duration_s: durationS,
      latency_min_ms: latency.min,
      latency_avg_ms: latency.avg,
      latency_p95_ms: latency.p95,
      latency_max_ms: latency.max,
      throughput_msg_s: durationS > 0 ? counts.received / durationS : 0,
      throughput_bytes_s: durationS > 0 ? deliveredBytes / durationS : 0,
      generator_cpu_percent: (100 * (cpu.user + cpu.system)) / 1000 / elapsedMs,
      server_cpu_percent: serverUsage?.cpuPercent ?? null,
      server_rss_max_mb: serverUsage?.rssMaxMb ?? null,
    };

    const problems = [];
    const unsent = clients * messages - counts.sent;
    if (unsent > 0) problems.push(`${unsent} messages were never sent`);
    for (const [label, count] of [
      ['deliveries lost', tracker.lost],
      ['corrupted deliveries', counts.corrupted],
      ['duplicated deliveries', counts.duplicated],
      ['deliveries out of order', counts.outOfOrder],
    ]) {
      if (count > 0) problems.push(`${count} ${label}`);
    }
    for (const [code, count] of errorCodes) problems.push(`${count} error replies: ${code}`);
    problems.push(...disconnects.map((d) => `disconnected ${d}`));
    return { result, problems };
  } finally {
    for (const bot of bots) bot.close();
  }
}
