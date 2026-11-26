// Load generator (issue #19): delivery checking, statistics, and whole runs
// against a real server and against deliberately faulty ones.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { encode } from '../common/framing.js';
import { handlers } from '../server/handlers.js';
import {
  buildText,
  CSV_COLUMNS,
  CSV_HEADER,
  DeliveryTracker,
  parseHeader,
  summarize,
  toCsvRow,
} from '../tools/load/measure.js';
import { checkConfig, runLoad } from '../tools/load/run.js';
import { startServer } from './helpers.js';

const CLI = fileURLToPath(new URL('../tools/load/index.js', import.meta.url));

describe('load generator: message text', () => {
  it('is exactly the requested size and carries sender and sequence number', () => {
    for (const size of [48, 100, 1024, 16_384]) {
      const text = buildText(3, 41, 12345.678, size);
      assert.equal(Buffer.byteLength(text), size);
      assert.deepEqual(parseHeader(text), { sender: 3, seq: 41 });
    }
  });

  it('rejects text that is not one of its messages', () => {
    assert.equal(parseHeader('hello'), null);
    assert.equal(parseHeader(undefined), null);
  });
});

describe('load generator: delivery checking', () => {
  const bots = [
    { name: 'a', room: 'r0' },
    { name: 'b', room: 'r0' },
    { name: 'c', room: 'r1' },
  ];
  const make = () => new DeliveryTracker({ bots, messages: 3, size: 64 });
  const event = (text, from = 'a', room = 'r0') => ({ type: 'message', room, from, text });

  it('expects one copy per room member and measures latency', () => {
    const tracker = make();
    const text = tracker.send(0, 100);
    assert.equal(tracker.counts.expected, 2);
    tracker.receive(0, event(text), 103);
    tracker.receive(1, event(text), 105);
    assert.equal(tracker.lost, 0);
    assert.deepEqual(tracker.latencies, [3, 5]);
  });

  it('counts a missing copy as lost', () => {
    const tracker = make();
    tracker.receive(0, event(tracker.send(0, 1)), 2);
    assert.equal(tracker.lost, 1);
  });

  it('counts changed text, a wrong sender or a wrong room as corrupted', () => {
    const tracker = make();
    const text = tracker.send(0, 1);
    const changed = `${text.slice(0, -1)}!`;
    tracker.receive(1, event(changed), 2);
    tracker.receive(1, event(text.slice(0, -1)), 2);
    tracker.receive(1, event(text, 'b'), 2);
    tracker.receive(1, event(text, 'a', 'r1'), 2);
    tracker.receive(2, event(text), 2); // bot c is not in r0
    assert.equal(tracker.counts.corrupted, 5);
    assert.equal(tracker.counts.received, 0);
  });

  it('counts a second copy as duplicated', () => {
    const tracker = make();
    const text = tracker.send(0, 1);
    tracker.receive(1, event(text), 2);
    tracker.receive(1, event(text), 3);
    assert.equal(tracker.counts.duplicated, 1);
    assert.equal(tracker.counts.received, 1);
  });

  it('checks the order per sender, not between senders', () => {
    const tracker = make();
    const a0 = tracker.send(0, 1);
    const a1 = tracker.send(0, 2);
    const b0 = tracker.send(1, 3);
    tracker.receive(0, event(b0, 'b'), 4);
    tracker.receive(0, event(a1), 4);
    assert.equal(tracker.counts.outOfOrder, 0);
    tracker.receive(0, event(a0), 4);
    assert.equal(tracker.counts.outOfOrder, 1);
  });
});

describe('load generator: statistics, CSV and limits', () => {
  it('summarizes latencies with a nearest-rank 95th percentile', () => {
    const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
    assert.deepEqual(summarize(samples), { min: 1, avg: 50.5, p95: 95, max: 100 });
    assert.deepEqual(summarize([]), { min: null, avg: null, p95: null, max: null });
  });

  it('writes one field per column and leaves missing values empty', () => {
    const row = toCsvRow({ clients: 5, duration_s: 1.23456 }).split(',');
    assert.equal(row.length, CSV_COLUMNS.length);
    assert.equal(row[CSV_COLUMNS.indexOf('clients')], '5');
    assert.equal(row[CSV_COLUMNS.indexOf('duration_s')], '1.235');
    assert.equal(row[CSV_COLUMNS.indexOf('server_cpu_percent')], '');
  });

  it('refuses configurations that cannot work', () => {
    const base = { clients: 5, rooms: 1, messages: 10, size: 100 };
    assert.doesNotThrow(() => checkConfig(base));
    assert.throws(() => checkConfig({ ...base, rooms: 6 }), /--rooms/);
    assert.throws(() => checkConfig({ ...base, size: 10 }), /at least/);
    assert.throws(() => checkConfig({ ...base, size: 65_500 }), /too large/);
    assert.throws(() => checkConfig({ ...base, clients: 100, messages: 100_000 }), /deliveries/);
  });
});

describe('load generator: whole runs', () => {
  const servers = [];
  const start = async (options) => {
    const started = await startServer(options);
    servers.push(started.server);
    return started;
  };
  after(() => Promise.all(servers.map((s) => s.close({ graceMs: 100 }))));

  const run = (port, overrides = {}) =>
    runLoad({
      host: '127.0.0.1',
      port,
      clients: 5,
      rooms: 1,
      messages: 20,
      size: 200,
      idleTimeoutMs: 500,
      ...overrides,
    });

  it('is clean against the real server', async () => {
    const { port } = await start();
    const { result, problems } = await run(port);
    assert.deepEqual(problems, []);
    assert.equal(result.sent, 100);
    assert.equal(result.expected, 500);
    assert.equal(result.received, 500);
    assert.equal(result.lost, 0);
    assert.ok(result.latency_min_ms >= 0);
    assert.ok(result.latency_min_ms <= result.latency_avg_ms);
    assert.ok(result.latency_p95_ms <= result.latency_max_ms);
    assert.ok(result.throughput_msg_s > 0);
    assert.ok(result.throughput_bytes_s > result.throughput_msg_s * 200);
  });

  it('counts deliveries per room when there are several rooms', async () => {
    const { port } = await start();
    const { result, problems } = await run(port, { clients: 5, rooms: 2, messages: 4 });
    assert.deepEqual(problems, []);
    assert.equal(result.expected, (3 * 3 + 2 * 2) * 4);
  });

  it('keeps to the send rate', async () => {
    const { port } = await start();
    const { result, problems } = await run(port, { clients: 2, messages: 6, rate: 20 });
    assert.deepEqual(problems, []);
    assert.ok(result.duration_s >= 0.24, `duration ${result.duration_s} s`);
  });

  it('answers heartbeat pings, so quiet bots are not dropped', async () => {
    const { port } = await start({ pingIntervalMs: 100, maxMissedPings: 1 });
    // One message every 500 ms: the bots are silent long enough to be pinged.
    const { problems } = await run(port, { clients: 1, messages: 3, rate: 2 });
    assert.deepEqual(problems, []);
  });

  // A server whose `say` is wrong in one specific way for every delivery to
  // the second member of the room.
  const faultyServer = (deliver) =>
    start({
      handlers: {
        say(ctx) {
          const { session, message } = ctx;
          const room = [...session.rooms][0];
          const victim = [...room.members][1];
          const members = room.members;
          room.members = new Set([...members].filter((m) => m !== victim));
          try {
            handlers.say(ctx);
          } finally {
            room.members = members;
          }
          const base = { type: 'message', room: room.name, from: session.username, ts: Date.now() };
          deliver(victim, { ...base, text: message.text });
        },
      },
    });

  it('detects lost deliveries', async () => {
    const { port } = await faultyServer(() => {});
    const { result, problems } = await run(port);
    assert.equal(result.lost, 100);
    assert.equal(result.received, 400);
    assert.ok(problems.includes('100 deliveries lost'));
  });

  it('detects corrupted deliveries', async () => {
    const { port } = await faultyServer((victim, event) =>
      victim.sendFrame(encode({ ...event, text: event.text.toUpperCase() })),
    );
    const { result } = await run(port);
    assert.equal(result.corrupted, 100);
    assert.equal(result.lost, 100);
  });

  it('detects duplicated deliveries', async () => {
    const { port } = await faultyServer((victim, event) => {
      victim.send(event);
      victim.send(event);
    });
    const { result } = await run(port);
    assert.equal(result.duplicated, 100);
    assert.equal(result.lost, 0);
  });

  it('detects reordered deliveries', async () => {
    const held = new Map(); // sender -> the event held back
    const { port } = await faultyServer((victim, event) => {
      const earlier = held.get(event.from);
      if (!earlier) {
        held.set(event.from, event);
        return;
      }
      victim.send(event);
      victim.send(earlier);
      held.delete(event.from);
    });
    const { result } = await run(port);
    assert.equal(result.out_of_order, 50);
    assert.equal(result.lost, 0);
  });

  it('reports a bot the server disconnects in the middle of a run', async () => {
    let says = 0;
    const { port } = await start({
      handlers: {
        say(ctx) {
          if (++says === 10) ctx.session.destroy('test');
          else handlers.say(ctx);
        },
      },
    });
    const { result, problems } = await run(port);
    assert.equal(result.disconnects, 1);
    assert.ok(result.sent <= 100);
    assert.ok(problems.some((p) => p.startsWith('disconnected ')));
  });

  it('reports error replies', async () => {
    const { port } = await start({
      handlers: {
        say({ session, message }) {
          session.error(message, 'INTERNAL_ERROR', 'test');
        },
      },
    });
    const { result, problems } = await run(port, { clients: 2, messages: 3 });
    assert.equal(result.error_replies, 6);
    assert.ok(problems.includes('6 error replies: INTERNAL_ERROR'));
  });

  it('fails with a clear message when the server is full', async () => {
    const { port } = await start({ maxClients: 3 });
    await assert.rejects(run(port), /SERVER_FULL/);
  });

  it('can be interrupted', async () => {
    const { port } = await start();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(run(port, { rate: 1, signal: controller.signal }), {
      name: 'AbortError',
    });
  });

  it(
    'records the CPU and memory of a server process',
    { skip: process.platform !== 'linux' },
    async () => {
      const { port } = await start();
      // The server runs inside this test process.
      const { result } = await run(port, { serverPid: process.pid });
      assert.ok(result.server_cpu_percent >= 0);
      assert.ok(result.server_rss_max_mb > 1);
    },
  );
});

describe('load generator: command line', () => {
  let dir;
  let server;
  after(async () => {
    await server?.close({ graceMs: 100 });
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const cli = (args) =>
    promisify(execFile)(process.execPath, [CLI, ...args]).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
    );

  it('appends one row per command to a CSV file with a single header', async () => {
    dir = await mkdtemp(join(tmpdir(), 'load-'));
    const started = await startServer();
    server = started.server;
    const out = join(dir, 'new-folder', 'results.csv');
    const args = ['--port', String(started.port), '--messages', '5', '--out', out];
    for (let i = 0; i < 2; i++) {
      const { code, stdout, stderr } = await cli(args);
      assert.equal(code, 0, stderr);
      assert.equal(stdout.split('\n')[0], CSV_HEADER);
    }
    const lines = (await readFile(out, 'utf8')).trimEnd().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], CSV_HEADER);
    assert.equal(lines[2].split(',').length, CSV_COLUMNS.length);
  });

  it('will not append to a file with other columns', async () => {
    const out = join(dir, 'other.csv');
    await writeFile(out, 'a,b\n1,2\n');
    const { code, stderr } = await cli(['--out', out]);
    assert.equal(code, 1);
    assert.match(stderr, /different columns/);
    assert.equal(await readFile(out, 'utf8'), 'a,b\n1,2\n');
  });

  it('exits 2 on bad options and 1 when there is no server', async () => {
    assert.equal((await cli(['--clients', '0'])).code, 2);
    assert.equal((await cli(['--nope'])).code, 2);
    assert.equal((await cli(['--rate', ''])).code, 2);
    // Port 1 is not used by anything on a test machine.
    const { code, stderr } = await cli(['--port', '1']);
    assert.equal(code, 1);
    assert.match(stderr, /ECONNREFUSED/);
  });
});
