// Issue #11: list online users.
// Specification: PROTOCOL.md sections 4 and 6.3.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from '../common/framing.js';
import { ErrorCode, MAX_FRAME_SIZE } from '../common/protocol.js';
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

  test('a full server still answers inside one frame', async () => {
    // 40 users of the longest allowed name: the worst case this server can
    // reach is far smaller than MAX_FRAME_SIZE, so no pagination is needed.
    const maxClients = 40;
    const { port } = await setup({ maxClients });
    const clients = [];
    for (let i = 0; i < maxClients; i++) {
      clients.push(await user(port, `${'u'.repeat(17)}${String(i).padStart(3, '0')}`));
    }

    const users = await listUsers(clients[0]);
    assert.equal(users.length, maxClients);
    assert.ok(users.every((name) => name.length === 20));
    const frame = encode({ type: 'ok', id: 50, users });
    assert.ok(
      frame.length < MAX_FRAME_SIZE,
      `a full server's user list is ${frame.length} B, which must stay under ${MAX_FRAME_SIZE}`,
    );

    await Promise.all(clients.map((c) => c.close()));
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
