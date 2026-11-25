// Issue #17: the server pings a registered client that has gone quiet and
// drops it when it stops answering (PROTOCOL.md section 5.3, DESIGN.md 6.4).

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MISSED_PINGS, PING_INTERVAL_MS } from '../common/protocol.js';
import { heartbeatStep } from '../server/heartbeat.js';
import { startServer, TestClient } from './helpers.js';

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
