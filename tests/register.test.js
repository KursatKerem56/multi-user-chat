// Issue #7: username registration with duplicate rejection.
// Specification: PROTOCOL.md sections 4, 6.3, 7 and 8; DESIGN.md 2.3 and 4.3.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, nameKey } from '../common/protocol.js';
import { startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup(options) {
  const ctx = await startServer(options);
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

/** DESIGN.md 4.3, invariant 1, for every registered session. */
function assertUserTableConsistent(server) {
  for (const [key, session] of server.users) {
    assert.notEqual(session.username, null, `users["${key}"] has no username`);
    assert.equal(nameKey(session.username), key);
    assert.ok(server.sessions.has(session), `users["${key}"] is not an open session`);
  }
  for (const session of server.sessions) {
    if (session.username) assert.equal(server.users.get(nameKey(session.username)), session);
  }
}

describe('register: success', () => {
  test('a valid name is accepted and recorded in the users table', async () => {
    const { server, port } = await setup();
    const client = await TestClient.connect(port);

    assert.deepEqual(await client.register('alice'), {
      type: 'ok',
      id: 1,
      username: 'alice',
    });
    assert.equal(server.users.get('alice').username, 'alice');
    assertUserTableConsistent(server);

    await client.close();
  });

  test('the chosen spelling is kept, but uniqueness ignores case', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);

    const ok = await alice.register('AliCe');
    assert.equal(ok.username, 'AliCe', 'the display spelling must be preserved');
    assert.equal(server.users.has('alice'), true, 'the table is keyed by the lower-case name');

    const other = await TestClient.connect(port);
    const refused = await other.register('ALICE');
    assert.equal(refused.code, ErrorCode.USERNAME_TAKEN);

    await Promise.all([alice.close(), other.close()]);
  });

  test('registering does not stop other clients from registering', async () => {
    const { server, port } = await setup();
    const names = ['ann', 'bob', 'cem', 'dia', 'eli'];
    const clients = await Promise.all(names.map(() => TestClient.connect(port)));

    const replies = await Promise.all(clients.map((c, i) => c.register(names[i])));
    assert.deepEqual(
      replies.map((r) => r.username),
      names,
    );
    assert.equal(server.users.size, names.length);
    assertUserTableConsistent(server);

    await Promise.all(clients.map((c) => c.close()));
  });
});

describe('register: duplicate rejection (acceptance criteria of #7)', () => {
  test('a second client is refused and can retry with another name on the same connection', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);
    await alice.register('alice');

    const second = await TestClient.connect(port);
    const refused = await second.request({ type: 'register', id: 7, username: 'alice' });
    assert.equal(refused.type, 'error');
    assert.equal(refused.code, ErrorCode.USERNAME_TAKEN);
    assert.equal(refused.id, 7, 'the error reply must carry the request id');
    assert.equal(typeof refused.message, 'string');

    // The connection is still usable: the client picks another name.
    assert.equal(second.socket.destroyed, false);
    const ok = await second.request({ type: 'register', id: 8, username: 'bob' });
    assert.deepEqual(ok, { type: 'ok', id: 8, username: 'bob' });

    // The refused attempt must not have left anything behind.
    assert.equal(server.users.get('alice').username, 'alice');
    assert.equal(server.users.size, 2);
    assertUserTableConsistent(server);

    await Promise.all([alice.close(), second.close()]);
  });

  test('two clients asking for the same name at the same time: exactly one wins', async () => {
    const { server, port } = await setup();
    const clients = await Promise.all(Array.from({ length: 8 }, () => TestClient.connect(port)));

    // Every client sends `register` for "race" before any reply is read, so
    // the eight requests are in flight together (DESIGN.md 2.3).
    clients.forEach((c, i) => c.send({ type: 'register', id: i, username: 'race' }));
    const replies = await Promise.all(clients.map((c) => c.next()));

    const winners = replies.filter((r) => r.type === 'ok');
    const losers = replies.filter((r) => r.type === 'error');
    assert.equal(winners.length, 1, 'exactly one client may hold the name');
    assert.equal(losers.length, clients.length - 1);
    for (const loser of losers) assert.equal(loser.code, ErrorCode.USERNAME_TAKEN);

    assert.equal(server.users.size, 1);
    assert.equal(
      server.sessions
        .values()
        .filter((s) => s.username !== null)
        .toArray().length,
      1,
      'only the winner may have a username set',
    );
    assertUserTableConsistent(server);

    await Promise.all(clients.map((c) => c.close()));
  });
});

describe('register: invalid names (PROTOCOL.md section 7)', () => {
  const rejected = {
    empty: '',
    'too long': 'a'.repeat(21),
    'a space': 'two words',
    'a dot': 'alice.b',
    'non-ASCII': 'ziyâd',
    emoji: 'alice😀',
    'a newline': 'alice\n',
  };

  for (const [what, username] of Object.entries(rejected)) {
    test(`rejects ${what} with INVALID_USERNAME`, async () => {
      const { server, port } = await setup();
      const client = await TestClient.connect(port);

      const reply = await client.request({ type: 'register', id: 1, username });
      assert.equal(reply.code, ErrorCode.INVALID_USERNAME);
      assert.equal(server.users.size, 0);
      assert.equal(client.socket.destroyed, false, 'the connection must stay open');

      await client.close();
    });
  }

  test('accepts the longest allowed name and the full character set', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);

    const name = `${'a'.repeat(18)}_-`;
    assert.equal(name.length, 20);
    assert.equal((await client.register(name)).username, name);

    await client.close();
  });

  test('a missing or non-string username is BAD_REQUEST, not INVALID_USERNAME', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);

    assert.equal((await client.request({ type: 'register', id: 1 })).code, ErrorCode.BAD_REQUEST);
    assert.equal(
      (await client.request({ type: 'register', id: 2, username: 42 })).code,
      ErrorCode.BAD_REQUEST,
    );
    assert.equal(
      (await client.request({ type: 'register', id: 3, username: null })).code,
      ErrorCode.BAD_REQUEST,
    );

    await client.close();
  });
});

describe('register: session state machine (PROTOCOL.md section 8)', () => {
  test('a registered client cannot change its name', async () => {
    const { server, port } = await setup();
    const client = await TestClient.connect(port);
    await client.register('alice');

    const reply = await client.request({ type: 'register', id: 2, username: 'alice2' });
    assert.equal(reply.code, ErrorCode.ALREADY_REGISTERED);
    assert.equal(server.users.has('alice2'), false);
    assert.equal(server.users.get('alice').username, 'alice');

    await client.close();
  });

  test('an unregistered client is refused other requests, but ping and quit work', async () => {
    const { port } = await setup();
    const client = await TestClient.connect(port);

    const refused = await client.request({ type: 'users', id: 1 });
    assert.equal(refused.code, ErrorCode.NOT_REGISTERED);
    assert.deepEqual(await client.request({ type: 'ping', id: 2 }), { type: 'pong', id: 2 });

    // Still able to register afterwards.
    assert.equal((await client.register('alice')).type, 'ok');
    await client.close();
  });

  test('a failed registration does not stop the register timeout from firing', async () => {
    const { server, port } = await setup({ registerTimeoutMs: 150 });
    const alice = await TestClient.connect(port);
    await alice.register('alice');

    const squatter = await TestClient.connect(port);
    assert.equal((await squatter.register('alice')).code, ErrorCode.USERNAME_TAKEN);

    // It never registered, so the 30 s timeout (150 ms here) still applies.
    await squatter.closed;
    await waitFor(
      () => server.stats.disconnects['register-timeout'] === 1,
      2000,
      'the server to record the register timeout',
    );

    await alice.close();
  });
});

describe('register: the name is freed on disconnect', () => {
  test('after a clean quit the name can be taken again', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);
    await alice.register('alice');
    await alice.request({ type: 'quit', id: 2 });
    await alice.closed;
    await waitFor(() => server.users.size === 0, 2000, 'the username to be released');

    const next = await TestClient.connect(port);
    assert.equal((await next.register('alice')).username, 'alice');
    assertUserTableConsistent(server);

    await next.close();
  });

  test('after an abrupt disconnect the name can be taken again', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);
    await alice.register('Alice');

    // No FIN: the socket is reset, as if the client process was killed (#12).
    alice.socket.resetAndDestroy();
    await waitFor(() => server.users.size === 0, 2000, 'the username to be released');

    const next = await TestClient.connect(port);
    // Also checks the new client may choose a different spelling.
    assert.equal((await next.register('ALICE')).username, 'ALICE');
    assert.equal(server.users.get('alice').username, 'ALICE');
    assertUserTableConsistent(server);

    await next.close();
  });

  test('a client that never registered leaves the table untouched', async () => {
    const { server, port } = await setup();
    const alice = await TestClient.connect(port);
    await alice.register('alice');

    const anon = await TestClient.connect(port);
    await anon.close();
    await waitFor(() => server.sessions.size === 1, 2000, 'the anonymous session to close');

    assert.equal(server.users.size, 1);
    assert.equal(server.users.get('alice').username, 'alice');
    assertUserTableConsistent(server);

    await alice.close();
  });
});
