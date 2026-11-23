// Issue #11: list online users.
// Specification: PROTOCOL.md sections 4 and 6.3.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encode } from '../common/framing.js';
import { ErrorCode, HEADER_SIZE, MAX_FRAME_SIZE } from '../common/protocol.js';
import { ChatServer, MAX_CLIENTS_LIMIT } from '../server/server.js';
import { startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

async function user(port, username) {
  const client = await TestClient.connect(port);
  assert.equal((await client.register(username)).type, 'ok');
  return client;
}

const listUsers = async (client, id = 50) => (await client.request({ type: 'users', id })).users;

describe('users', () => {
  test('lists everyone online, the caller included', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    assert.deepEqual(await listUsers(alice), ['alice']);

    const bob = await user(port, 'BoB');
    const reply = await alice.request({ type: 'users', id: 51 });
    assert.deepEqual(reply, { type: 'ok', id: 51, users: ['alice', 'BoB'] });
    // Names are listed in the spelling each user registered with.
    assert.deepEqual(await listUsers(bob), ['alice', 'BoB']);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('acceptance criteria: the list updates as users connect and disconnect', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    const carol = await user(port, 'carol');
    assert.deepEqual(await listUsers(alice), ['alice', 'bob', 'carol']);

    // A clean quit.
    await bob.request({ type: 'quit', id: 9 });
    await bob.closed;
    await waitFor(() => server.users.size === 2, 2000, 'bob to be cleaned up');
    assert.deepEqual(await listUsers(alice), ['alice', 'carol']);

    // An abrupt disconnect.
    carol.socket.resetAndDestroy();
    await waitFor(() => server.users.size === 1, 2000, 'carol to be cleaned up');
    assert.deepEqual(await listUsers(alice), ['alice']);

    // And a new arrival, which may reuse a freed name.
    const carol2 = await user(port, 'Carol');
    assert.deepEqual(await listUsers(alice), ['alice', 'Carol']);

    await Promise.all([alice.close(), carol2.close()]);
  });

  test('a client that has connected but not registered is not listed', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const anon = await TestClient.connect(port);

    assert.deepEqual(await listUsers(alice), ['alice']);

    assert.equal((await anon.register('late')).type, 'ok');
    assert.deepEqual(await listUsers(alice), ['alice', 'late']);

    await Promise.all([alice.close(), anon.close()]);
  });

  test('the list does not depend on rooms', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'lab' });

    // bob is in no room at all and is still online.
    assert.deepEqual(await listUsers(bob), ['alice', 'bob']);

    await alice.request({ type: 'leave', id: 3, room: 'lab' });
    assert.deepEqual(await listUsers(bob), ['alice', 'bob']);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('forty users with the longest names are listed in one reply', async () => {
    // Real connections, at a size a test can open quickly. The largest size
    // the server can reach is checked by the next test.
    const maxClients = 40;
    const { port } = await setup({ maxClients });
    const clients = [];
    for (let i = 0; i < maxClients; i++) {
      clients.push(await user(port, `${'u'.repeat(17)}${String(i).padStart(3, '0')}`));
    }

    const users = await listUsers(clients[0]);
    assert.equal(users.length, maxClients);
    assert.ok(users.every((name) => name.length === 20));

    await Promise.all(clients.map((c) => c.close()));
  });

  test('at the connection cap the reply still fits in one frame; without it, it would not', () => {
    // The worst case the server can reach: every connection registered with a
    // 20-character name, and the largest id a client can send.
    const reply = (n) => ({
      type: 'ok',
      id: Number.MAX_SAFE_INTEGER,
      users: Array.from({ length: n }, (_, i) => `${'u'.repeat(16)}${String(i).padStart(4, '0')}`),
    });
    const atCap = encode(reply(MAX_CLIENTS_LIMIT));
    assert.ok(
      atCap.length <= HEADER_SIZE + MAX_FRAME_SIZE,
      `${MAX_CLIENTS_LIMIT} users take ${atCap.length} B`,
    );
    // The cap is what makes this hold: the old limit of 100,000 did not.
    assert.throws(() => encode(reply(2900)), { code: ErrorCode.FRAME_TOO_LARGE });
  });

  test('the server refuses a connection limit above the cap', () => {
    assert.throws(() => new ChatServer({ maxClients: MAX_CLIENTS_LIMIT + 1 }), RangeError);
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            fileURLToPath(new URL('../server/index.js', import.meta.url)),
            '--max-clients',
            String(MAX_CLIENTS_LIMIT + 1),
          ],
          { stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /--max-clients must be an integer/.test(err.stderr),
    );
  });

  test('an unregistered client cannot list users', async () => {
    const { port } = await setup();
    const anon = await TestClient.connect(port);
    assert.equal((await anon.request({ type: 'users', id: 1 })).code, ErrorCode.NOT_REGISTERED);
    await anon.close();
  });

  test('extra fields are ignored and a missing id is answered with id null', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    const reply = await alice.request({ type: 'users', id: 5, room: 'ignored' });
    assert.deepEqual(reply, { type: 'ok', id: 5, users: ['alice'] });
    assert.deepEqual(await alice.request({ type: 'users' }), {
      type: 'ok',
      id: null,
      users: ['alice'],
    });

    await alice.close();
  });
});
