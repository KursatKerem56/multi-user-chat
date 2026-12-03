// Issue #12: sudden disconnections must not stop the server, and every kind of
// disconnect must leave the server state clean (DESIGN.md section 6).

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encode } from '../common/framing.js';
import { assertInvariants, startServer, TestClient, waitFor } from './helpers.js';

// The real register and join handlers (#7, #8), so cleanup is checked against
// the state they actually build.
const servers = [];
async function setup(options = {}) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** Connect, register and join `room`; skips the join notices of later joiners. */
async function member(port, username, room = 'lab') {
  const client = await TestClient.connect(port);
  assert.equal((await client.register(username)).type, 'ok');
  assert.equal((await client.request({ type: 'join', id: 2, room })).type, 'ok');
  return client;
}

/** Read messages until one matches. */
async function nextOfType(client, type) {
  for (;;) {
    const message = await client.next();
    if (message.type === type) return message;
  }
}

/** The server state must not mention `username` any more. */
function assertGone(server, username) {
  assert.equal(server.users.has(username), false, 'username freed');
  for (const session of server.sessions) assert.notEqual(session.username, username);
  for (const room of server.rooms.values()) {
    for (const s of room.members) assert.notEqual(s.username, username, `still in ${room.name}`);
  }
  assertInvariants(server);
}

const ways = {
  'closes its socket without quit (FIN)': (client) => client.socket.end(),
  'resets the connection (RST)': (client) => client.socket.resetAndDestroy(),
  'dies in the middle of a frame (half a frame, then RST)': (client) => {
    const frame = encode({ type: 'say', id: 3, room: 'lab', text: 'x'.repeat(5000) });
    client.socket.write(frame.subarray(0, 1000));
    setTimeout(() => client.socket.resetAndDestroy(), 50);
  },
};

describe('a client that disappears', () => {
  for (const [how, disconnect] of Object.entries(ways)) {
    test(how, async () => {
      const { server, port, logs } = await setup();
      const alice = await member(port, 'alice');
      const bob = await member(port, 'bob');
      await nextOfType(alice, 'joined'); // bob joined

      disconnect(bob);

      // The remaining member is told, with reason "disconnect".
      assert.deepEqual(await nextOfType(alice, 'left'), {
        type: 'left',
        room: 'lab',
        user: 'bob',
        reason: 'disconnect',
      });
      await waitFor(() => server.sessions.size === 1, 2000, 'cleanup');
      assertGone(server, 'bob');
      assert.deepEqual(
        [...server.rooms.get('lab').members].map((s) => s.username),
        ['alice'],
      );

      // The username is free again immediately, and the server keeps working.
      const bob2 = await member(port, 'bob');
      assert.equal((await alice.request({ type: 'ping', id: 9 })).type, 'joined'); // bob2's join
      assert.equal((await alice.next()).type, 'pong');
      await Promise.all([alice.close(), bob2.close()]);
      assert.ok(logs.some((l) => l.includes('bob') && l.includes('disconnected')));
    });
  }

  test('logs the reason: eof for FIN, reset for RST, and the discarded partial frame', async () => {
    const { server, port, logs } = await setup();
    const a = await member(port, 'a');
    const b = await member(port, 'b');
    const c = await member(port, 'c');
    ways['closes its socket without quit (FIN)'](a);
    ways['resets the connection (RST)'](b);
    ways['dies in the middle of a frame (half a frame, then RST)'](c);
    await waitFor(() => server.sessions.size === 0, 3000, 'all three to be cleaned up');
    const line = (name) =>
      logs.find((l) => l.includes(` ${name} (`) && l.includes('disconnected:'));
    assert.match(line('a'), /disconnected: eof/);
    assert.match(line('b'), /disconnected: reset/);
    assert.match(line('c'), /disconnected: reset/);
    assert.ok(
      logs.some((l) => l.includes(' c (') && /discarded 1000 bytes of an incomplete frame/.test(l)),
    );
  });

  test('a killed client process (kill -9 / TerminateProcess) mid-frame', async () => {
    const { server, port, logs } = await setup();
    const alice = await member(port, 'alice');
    const script = fileURLToPath(new URL('./fixtures/dying-client.js', import.meta.url));
    const child = spawn(process.execPath, [script, String(port), 'mallory', 'lab']);
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => String(d).includes('ready') && resolve());
      child.on('exit', (code) => reject(new Error(`child exited early (${code})`)));
    });
    await nextOfType(alice, 'joined');
    assert.equal(server.sessions.size, 2);

    child.kill('SIGKILL');

    const left = await nextOfType(alice, 'left');
    assert.equal(left.user, 'mallory');
    assert.equal(left.reason, 'disconnect');
    await waitFor(() => server.sessions.size === 1);
    assertGone(server, 'mallory');
    assert.ok(logs.some((l) => l.includes('mallory') && l.includes('incomplete frame')));

    // Server is still up and the name can be taken again right away.
    const again = await TestClient.connect(port);
    assert.equal((await again.register('mallory')).type, 'ok');
    await Promise.all([alice.close(), again.close()]);
  });

  test('the last member leaving deletes the room; other rooms are untouched', async () => {
    const { server, port } = await setup();
    const solo = await member(port, 'solo', 'quiet');
    const x = await member(port, 'x', 'busy');
    const y = await member(port, 'y', 'busy');
    solo.socket.resetAndDestroy();
    await waitFor(() => !server.rooms.has('quiet'), 2000, 'room deletion');
    assert.equal(server.rooms.get('busy').members.size, 2);
    await Promise.all([x.close(), y.close()]);
    await waitFor(() => server.rooms.size === 0, 2000, 'all rooms gone');
  });

  test('a user in several rooms is removed from all of them, each room told once', async () => {
    const { server, port } = await setup();
    const roamer = await member(port, 'roamer', 'r1');
    assert.equal((await roamer.request({ type: 'join', id: 3, room: 'r2' })).type, 'ok');
    const w1 = await member(port, 'w1', 'r1');
    const w2 = await member(port, 'w2', 'r2');
    roamer.socket.end();
    assert.equal((await nextOfType(w1, 'left')).room, 'r1');
    assert.equal((await nextOfType(w2, 'left')).room, 'r2');
    await waitFor(() => server.sessions.size === 2);
    assertGone(server, 'roamer');
    // Nobody got a second notice.
    assert.equal((await w1.request({ type: 'ping', id: 1 })).type, 'pong');
    assert.equal((await w2.request({ type: 'ping', id: 1 })).type, 'pong');
    await Promise.all([w1.close(), w2.close()]);
  });

  test('an unregistered client disconnecting leaves no trace', async () => {
    const { server, port } = await setup();
    const anon = await TestClient.connect(port);
    anon.socket.resetAndDestroy();
    await waitFor(() => server.sessions.size === 0);
    assert.equal(server.users.size, 0);
  });

  test('20 clients killed at once while others are chatting', async () => {
    const { server, port } = await setup();
    const stay = await member(port, 'stay');
    const doomed = await Promise.all(Array.from({ length: 20 }, (_, i) => member(port, `d${i}`)));
    for (const d of doomed) d.socket.resetAndDestroy();
    await waitFor(() => server.sessions.size === 1, 3000, 'mass cleanup');
    assert.deepEqual([...server.users.keys()], ['stay']);
    assert.deepEqual(
      [...server.rooms.get('lab').members].map((s) => s.username),
      ['stay'],
    );
    assert.equal(
      (await stay.request({ type: 'ping', id: 1 }).then(() => nextPong(stay))).type,
      'pong',
    );
    await stay.close();
  });
});

/** Skip the joined/left notices that queued up and return the pong. */
async function nextPong(client) {
  return nextOfType(client, 'pong');
}

describe('slow consumers (DESIGN.md section 5)', () => {
  test('a client that stops reading is dropped; the others keep receiving', async () => {
    const flood = {
      // Test-only stand-in for room traffic: sends ~16 MiB to the requester.
      users({ session, message }) {
        const big = encode({
          type: 'message',
          room: 'lab',
          from: 'x',
          text: 'y'.repeat(60_000),
          ts: 0,
        });
        for (let i = 0; i < 280 && !session.closeReason; i++) session.sendFrame(big);
        session.ok(message);
      },
    };
    const { server, port, logs } = await setup({
      handlers: flood,
      maxOutboundBuffer: 256 * 1024,
    });
    const reader = await member(port, 'reader');
    const sleeper = await member(port, 'sleeper');
    await nextOfType(reader, 'joined');
    sleeper.socket.pause(); // stops reading: TCP flow control does the rest

    sleeper.send({ type: 'users', id: 1 });

    assert.deepEqual(await nextOfType(reader, 'left'), {
      type: 'left',
      room: 'lab',
      user: 'sleeper',
      reason: 'disconnect',
    });
    await waitFor(() => server.sessions.size === 1);
    assert.ok(logs.some((l) => l.includes('sleeper') && l.includes('disconnected: slow-consumer')));
    assert.ok(logs.some((l) => l.includes('is not reading')));
    assert.equal((await reader.request({ type: 'ping', id: 2 })).type, 'pong');
    sleeper.socket.destroy();
    await reader.close();
  });

  test('clients that are reading survive a burst of long messages (default limits)', async () => {
    // 5 readers each get 40 frames of 60 KB in one event-loop turn: 2.4 MB,
    // over the 1 MiB limit for a moment but under the 4 MiB hard limit. On
    // Windows the whole burst counts as queued until the next turn, which used
    // to drop every one of them as a slow consumer.
    const COUNT = 40;
    const burst = {
      users({ server, session, message }) {
        const big = { type: 'message', room: 'lab', from: 'x', text: 'y'.repeat(60_000), ts: 0 };
        for (let i = 0; i < COUNT; i++) server.broadcast(server.sessions, big);
        session.ok(message);
      },
    };
    const { server, port } = await setup({ handlers: burst });
    const clients = [];
    for (let i = 0; i < 5; i++) clients.push(await member(port, `reader${i}`));
    // Skip the join notices of later joiners.
    await Promise.all(clients.slice(0, 4).map((c, i) => waitFor(() => c.pending >= 4 - i)));
    for (const c of clients) while (c.pending) await c.next();

    clients[0].send({ type: 'users', id: 3 });
    for (const c of clients) {
      let got = 0;
      while (got < COUNT) if ((await c.next(10_000)).type === 'message') got++;
    }
    assert.equal(server.sessions.size, 5);
    assert.equal(server.stats.disconnects['slow-consumer'] ?? 0, 0);
    await Promise.all(clients.map((c) => c.close()));
  });
});

describe('writes to a closing connection', () => {
  test('sending to a session that is gone returns false and does not throw', async () => {
    const { server, port } = await setup();
    const client = await member(port, 'ghost');
    const [session] = server.sessions;
    client.socket.resetAndDestroy();
    await waitFor(() => server.sessions.size === 0);
    assert.equal(session.send({ type: 'pong', id: null }), false);
    assert.equal(server.broadcast([session], { type: 'pong', id: null }), 0);
  });

  test('no left notices are sent while the server shuts down', async () => {
    const { server, port } = await setup();
    const a = await member(port, 'a');
    const b = await member(port, 'b');
    await nextOfType(a, 'joined');
    await server.close({ graceMs: 200 });
    assert.equal((await a.next()).type, 'shutdown');
    await a.closed;
    assert.equal(a.pending, 0, 'nothing after shutdown');
    assert.equal((await b.next()).type, 'shutdown');
    assert.equal(b.pending, 0);
  });
});

describe('slow-consumer limits of ChatServer', () => {
  test('the hard limit is 4 MiB, and never below the soft limit', async () => {
    const { ChatServer, HARD_OUTBOUND_BUFFER } = await import('../server/server.js');
    assert.equal(HARD_OUTBOUND_BUFFER, 4 * 1024 * 1024);
    // A small soft limit (as tests use) must not shrink the hard one: on
    // Windows a reading client can briefly hold a whole event-loop turn of
    // writes, which can be more than 1 MiB.
    assert.equal(
      new ChatServer({ maxOutboundBuffer: 256 * 1024 }).hardOutboundBuffer,
      HARD_OUTBOUND_BUFFER,
    );
    assert.equal(
      new ChatServer({ maxOutboundBuffer: 8 * 1024 * 1024 }).hardOutboundBuffer,
      8 * 1024 * 1024,
    );
  });
});
