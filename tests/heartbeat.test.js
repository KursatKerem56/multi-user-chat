// Issue #17: the server pings a registered client that has gone quiet and
// drops it when it stops answering (PROTOCOL.md section 5.3, DESIGN.md 6.4).

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_MISSED_PINGS, PING_INTERVAL_MS } from '../common/protocol.js';
import { ChatConnection } from '../client/connection.js';
import { heartbeatStep } from '../server/heartbeat.js';
import { startServer, TestClient, waitFor } from './helpers.js';

/** Like memoryLogger in helpers.js, plus the debug lines (`<-` / `->` frames). */
function debugLogger() {
  const lines = [];
  const add = (level) => (msg) => lines.push(`${level} ${msg}`);
  return {
    lines,
    debugEnabled: true,
    debug: add('DEBUG'),
    info: add('INFO'),
    warn: add('WARN'),
    error: add('ERROR'),
  };
}

const servers = [];
async function setup(options = {}) {
  const logger = debugLogger();
  const ctx = await startServer({ logger, ...options });
  servers.push(ctx.server);
  return { ...ctx, logs: logger.lines };
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Resolve with `promise`, or reject if it takes longer than `ms`. */
function within(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const rule = { intervalMs: PING_INTERVAL_MS, maxMissed: MAX_MISSED_PINGS };
/** A session that last sent something at time 0 and has not been pinged. */
const quiet = () => ({ lastSeen: 0, lastPingAt: null, missedPings: 0 });

describe('the heartbeat rule', () => {
  test('no ping while the client has sent something within the interval', () => {
    const s = quiet();
    assert.equal(heartbeatStep(s, 14_999, rule), null);
    assert.equal(s.lastPingAt, null);
  });

  test('the first ping goes out after PING_INTERVAL_MS of silence', () => {
    const s = quiet();
    assert.equal(heartbeatStep(s, 15_000, rule), 'ping');
    assert.equal(s.lastPingAt, 15_000);
    assert.equal(s.missedPings, 0);
  });

  test('stepping once a second: two pings, then the drop at 45 s', () => {
    const s = quiet();
    const actions = [];
    for (let now = 0; now <= 45_000; now += 1000) {
      const action = heartbeatStep(s, now, rule);
      if (action) actions.push([now, action]);
    }
    assert.deepEqual(actions, [
      [15_000, 'ping'],
      [30_000, 'ping'],
      [45_000, 'drop'],
    ]);
    assert.equal(s.missedPings, 2);
  });

  test('any data after a ping is the answer and starts the count again', () => {
    const s = quiet();
    assert.equal(heartbeatStep(s, 15_000, rule), 'ping');
    assert.equal(heartbeatStep(s, 30_000, rule), 'ping'); // the first one went unanswered
    assert.equal(s.missedPings, 1);
    s.lastSeen = 30_500; // then the pong arrived
    assert.equal(heartbeatStep(s, 31_000, rule), null);
    assert.equal(s.lastPingAt, null);
    assert.equal(s.missedPings, 0);
    // A new silence gets the full two pings again before the drop.
    const actions = [];
    for (let now = 31_000; now <= 75_500; now += 500) {
      const action = heartbeatStep(s, now, rule);
      if (action) actions.push([now, action]);
    }
    assert.deepEqual(actions, [
      [45_500, 'ping'],
      [60_500, 'ping'],
      [75_500, 'drop'],
    ]);
  });

  test('an answer in the same millisecond as the ping counts', () => {
    const s = quiet();
    assert.equal(heartbeatStep(s, 15_000, rule), 'ping');
    s.lastSeen = 15_000; // on loopback the pong can arrive within the same millisecond
    assert.equal(heartbeatStep(s, 15_001, rule), null);
    assert.equal(s.lastPingAt, null);
  });

  test('with maxMissed 1 the client is dropped one interval after the first ping', () => {
    const s = quiet();
    const once = { ...rule, maxMissed: 1 };
    assert.equal(heartbeatStep(s, 15_000, once), 'ping');
    assert.equal(heartbeatStep(s, 29_999, once), null);
    assert.equal(heartbeatStep(s, 30_000, once), 'drop');
  });
});

describe('the pong answer', () => {
  test('the server never replies to a pong, before or after register', async () => {
    const { port, logs } = await setup();
    const client = await TestClient.connect(port);
    const pongs = [{ type: 'pong' }, { type: 'pong', id: 7 }, { type: 'pong', id: 'x' }];

    for (const pong of pongs) client.send(pong);
    assert.deepEqual(await client.request({ type: 'ping', id: 8 }), { type: 'pong', id: 8 });

    assert.equal((await client.register('pat')).type, 'ok');
    for (const pong of pongs) client.send(pong);
    assert.deepEqual(await client.request({ type: 'ping', id: 9 }), { type: 'pong', id: 9 });

    assert.ok(logs.some((l) => l.includes('<- pong 19 B')));
    assert.ok(!logs.some((l) => l.includes('<- "pong"')));
    await client.close();
  });
});

describe('pings and the drop', () => {
  const fast = { pingIntervalMs: 100, maxMissedPings: 2 };

  test('a client that stops answering gets 2 pings, then is dropped like any other disconnect', async () => {
    const { server, port, logs } = await setup(fast);
    // alice is the real client, which answers every ping.
    const alice = await ChatConnection.connect({ host: '127.0.0.1', port });
    const events = [];
    alice.on('event', (message) => events.push(message));
    await alice.request('register', { username: 'alice' });
    await alice.request('join', { room: 'lab' });

    // bob never answers and never closes his side, like a peer whose cable
    // was pulled: allowHalfOpen keeps him from answering our FIN with his own.
    const bob = await TestClient.connect(port, { allowHalfOpen: true });
    const gone = new Promise((resolve) => {
      bob.socket.once('end', resolve);
      bob.socket.once('close', resolve);
    });
    assert.equal((await bob.register('bob')).type, 'ok');
    bob.send({ type: 'join', id: 2, room: 'lab' }); // the last thing bob ever sends

    await within(gone, 3000, 'bob to be dropped');
    const received = [];
    while (bob.pending) received.push(await bob.next());
    // After the join reply exactly two pings, however the timers ran: an
    // earlier ping (a slow machine) was answered by the join itself.
    const joined = received.findIndex((m) => m.type === 'ok' && m.id === 2);
    assert.ok(joined >= 0, `no join reply in ${JSON.stringify(received)}`);
    assert.deepEqual(received.slice(joined + 1), [{ type: 'ping' }, { type: 'ping' }]);

    await waitFor(() => server.sessions.size === 1, 3000, 'bob to be cleaned up');
    await waitFor(() => events.some((m) => m.type === 'left'), 2000, 'the left event');
    assert.deepEqual(
      events.find((m) => m.type === 'left'),
      { type: 'left', room: 'lab', user: 'bob', reason: 'disconnect' },
    );
    assert.equal(server.users.has('bob'), false);
    assert.ok(logs.some((l) => /bob .*did not answer 2 pings, disconnecting/.test(l)));
    assert.ok(logs.some((l) => /bob .*disconnected: heartbeat-timeout \(by the server\)/.test(l)));

    // The name is free again at once.
    const bob2 = await TestClient.connect(port);
    assert.equal((await bob2.register('bob')).type, 'ok');
    bob.socket.destroy();
    alice.end();
    await bob2.close();
  });

  test("the real client answers the server's pings and is never dropped", async () => {
    const { server, port, logs } = await setup(fast);
    const lurker = await ChatConnection.connect({ host: '127.0.0.1', port });
    const errors = [];
    lurker.on('server-error', (message) => errors.push(message));
    await lurker.request('register', { username: 'lurker' });

    await new Promise((resolve) => setTimeout(resolve, 1000)); // lurker sends nothing itself

    assert.equal(lurker.closed, false);
    assert.ok(server.users.has('lurker'));
    assert.deepEqual(errors, []);
    const count = (text) => logs.filter((l) => l.includes('lurker') && l.includes(text)).length;
    assert.ok(count('-> ping') >= 3, `pings sent: ${count('-> ping')}`);
    assert.ok(count('<- pong') >= 3, `pongs received: ${count('<- pong')}`);
    lurker.end();
  });

  test('setting the system clock back does not delay the drop', async () => {
    const { server, port, logs } = await setup(fast);
    const bob = await TestClient.connect(port, { allowHalfOpen: true });
    const gone = new Promise((resolve) => {
      bob.socket.once('end', resolve);
      bob.socket.once('close', resolve);
    });
    assert.equal((await bob.register('bob')).type, 'ok');

    // An NTP correction or WSL resyncing its clock: the wall clock jumps back 60 s.
    const realNow = Date.now;
    Date.now = () => realNow() - 60_000;
    try {
      await within(gone, 3000, 'bob to be dropped');
    } finally {
      Date.now = realNow;
    }
    await waitFor(() => server.sessions.size === 0, 3000, 'bob to be cleaned up');
    assert.ok(logs.some((l) => /bob .*did not answer 2 pings, disconnecting/.test(l)));
    bob.socket.destroy();
  });

  test('no pings before register; the register timeout still closes the connection', async () => {
    const { port, logs } = await setup({ ...fast, registerTimeoutMs: 400 });
    const client = await TestClient.connect(port); // reads welcome, then never registers
    await within(client.closed, 3000, 'the register timeout');
    assert.equal(client.pending, 0, 'nothing (no ping) arrived before the close');
    await waitFor(
      () => logs.some((l) => /disconnected: register-timeout/.test(l)),
      2000,
      'the disconnect line',
    );
  });
});

describe('the documented values', () => {
  test('PROTOCOL.md states the heartbeat values of common/protocol.js', () => {
    const spec = readFileSync(new URL('../docs/PROTOCOL.md', import.meta.url), 'utf8');
    assert.ok(spec.includes(`PING_INTERVAL = ${PING_INTERVAL_MS / 1000} s`), 'PING_INTERVAL');
    assert.ok(spec.includes(`MAX_MISSED_PINGS = ${MAX_MISSED_PINGS}`), 'MAX_MISSED_PINGS');
  });
});
