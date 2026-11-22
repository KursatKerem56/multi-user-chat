// Slow-consumer rule of Session (DESIGN.md section 5), with a stand-in socket
// whose send queue the test controls. That makes the rule testable the same
// way on every OS: a real socket's queue depends on the kernel's buffers, and
// on Windows on when write completions are processed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../server/session.js';

const KiB = 1024;

/** Socket stand-in: writes pile up in `writableLength` until `flush()`. */
function fakeSocket() {
  return {
    remoteAddress: '127.0.0.1',
    remotePort: 1,
    writable: true,
    writableLength: 0,
    destroyed: false,
    write(frame) {
      this.writableLength += frame.length;
    },
    flush() {
      this.writableLength = 0;
    },
    destroy() {
      this.destroyed = true;
      this.writable = false;
    },
    end() {
      this.writable = false;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(options) {
  const socket = fakeSocket();
  const drops = [];
  const session = new Session(socket, {
    maxOutboundBuffer: 100 * KiB,
    hardOutboundBuffer: 400 * KiB,
    slowConsumerGraceMs: 50,
    onSlowConsumer: (s, queued, sustained) => drops.push({ queued, sustained }),
    ...options,
  });
  return { socket, session, drops };
}

const frame = (bytes) => Buffer.alloc(bytes);

test('a burst over the limit that drains in time is not a slow consumer', async () => {
  // What Windows shows for a client that is reading normally: a burst of long
  // messages counts as queued until the next event-loop turn, then is gone.
  const { socket, session, drops } = setup();
  for (let i = 0; i < 5; i++) session.sendFrame(frame(60 * KiB));
  assert.equal(socket.writableLength, 300 * KiB);
  assert.equal(socket.destroyed, false, 'not dropped on the spot');
  socket.flush();
  await sleep(100);
  assert.equal(socket.destroyed, false);
  assert.equal(session.closeReason, null);
  assert.deepEqual(drops, []);
});

test('a queue still over the limit after the grace period is dropped', async () => {
  const { socket, session, drops } = setup();
  for (let i = 0; i < 3; i++) session.sendFrame(frame(60 * KiB));
  await sleep(100);
  assert.equal(socket.destroyed, true);
  assert.equal(session.closeReason, 'slow-consumer');
  assert.deepEqual(drops, [{ queued: 180 * KiB, sustained: true }]);
});

test('a queue that shrinks but stays over the limit is still dropped', async () => {
  const { socket, session } = setup();
  for (let i = 0; i < 3; i++) session.sendFrame(frame(60 * KiB));
  socket.writableLength = 120 * KiB; // some was sent, not enough
  await sleep(100);
  assert.equal(session.closeReason, 'slow-consumer');
});

test('passing the hard limit drops the client at once', () => {
  const { socket, session, drops } = setup();
  for (let i = 0; i < 7; i++) session.sendFrame(frame(60 * KiB));
  assert.equal(socket.destroyed, true, 'no waiting for the grace period');
  assert.equal(session.closeReason, 'slow-consumer');
  assert.deepEqual(drops, [{ queued: 420 * KiB, sustained: false }]);
  assert.equal(session.sendFrame(frame(10)), false, 'nothing is written after that');
});

test('a timer that fires after the connection closed does nothing', async () => {
  const { socket, session, drops } = setup();
  for (let i = 0; i < 3; i++) session.sendFrame(frame(60 * KiB));
  session.end('quit');
  await sleep(100);
  assert.equal(session.closeReason, 'quit');
  assert.equal(socket.destroyed, false);
  assert.deepEqual(drops, []);
});

test('clearTimers() cancels a pending check', async () => {
  const { session, drops } = setup();
  for (let i = 0; i < 3; i++) session.sendFrame(frame(60 * KiB));
  session.clearTimers();
  await sleep(100);
  assert.deepEqual(drops, []);
});

test('without a hard limit, only the grace period decides', async () => {
  const { socket, session } = setup({ hardOutboundBuffer: Infinity });
  for (let i = 0; i < 20; i++) session.sendFrame(frame(60 * KiB));
  assert.equal(socket.destroyed, false);
  await sleep(100);
  assert.equal(session.closeReason, 'slow-consumer');
});
