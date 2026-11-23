// Issue #10: private messages between users.
// Specification: PROTOCOL.md sections 4, 5.2, 6.2 and 6.3.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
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

describe('pm: delivery', () => {
  test('only the target receives it; the sender gets an ok with the timestamp', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    const carol = await user(port, 'carol');

    const ok = await alice.request({ type: 'pm', id: 5, to: 'bob', text: 'just for you' });
    assert.equal(ok.type, 'ok');
    assert.equal(ok.id, 5);
    assert.equal(typeof ok.ts, 'number');

    assert.deepEqual(await bob.next(), {
      type: 'private',
      from: 'alice',
      to: 'bob',
      text: 'just for you',
      ts: ok.ts,
    });
    // Acceptance criteria: nobody else sees it, not even the sender.
    assert.equal(carol.pending, 0);
    assert.equal(alice.pending, 0);

    await Promise.all([alice.close(), bob.close(), carol.close()]);
  });

  test('the target is found case-insensitively and named in its own spelling', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'BoB');

    const ok = await alice.request({ type: 'pm', id: 5, to: 'bob', text: 'hi' });
    assert.equal(ok.type, 'ok');
    const got = await bob.next();
    assert.equal(got.to, 'BoB', "the target's own spelling is used");
    assert.equal(got.from, 'alice');

    await Promise.all([alice.close(), bob.close()]);
  });

  test('a private message needs no shared room', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.request({ type: 'join', id: 2, room: 'lab' });

    assert.equal((await alice.request({ type: 'pm', id: 5, to: 'bob', text: 'hi' })).type, 'ok');
    assert.equal((await bob.next()).text, 'hi');

    await Promise.all([alice.close(), bob.close()]);
  });

  test('text is relayed byte for byte', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    const text = 'line one\nline two\t"quoted" \\ ğüşiöç 😀';
    await alice.request({ type: 'pm', id: 5, to: 'bob', text });
    assert.equal((await bob.next()).text, text);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('two users can hold a private conversation both ways', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    await alice.request({ type: 'pm', id: 5, to: 'bob', text: 'ping' });
    assert.equal((await bob.next()).text, 'ping');
    await bob.request({ type: 'pm', id: 5, to: 'alice', text: 'pong' });
    assert.equal((await alice.next()).text, 'pong');

    await Promise.all([alice.close(), bob.close()]);
  });
});

describe('pm: the frame-size boundary (exactly one reply per request)', () => {
  /** Longest ASCII text whose `private` event from `from` to `to` still fits in one frame. */
  function longestText(from, to) {
    const empty = { type: 'private', from, to, text: '', ts: Date.now() };
    return MAX_FRAME_SIZE - Buffer.byteLength(JSON.stringify(empty));
  }

  test('the longest text whose event fits is delivered', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    const text = 'x'.repeat(longestText('alice', 'bob'));
    assert.equal((await alice.request({ type: 'pm', id: 4, to: 'bob', text })).type, 'ok');
    assert.equal((await bob.next()).text.length, text.length);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('one byte more: one FRAME_TOO_LARGE reply, the connection stays, the target gets nothing', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    const text = 'x'.repeat(longestText('alice', 'bob') + 1);
    const request = { type: 'pm', id: 4, to: 'bob', text };
    // The request itself fits: only the event it would produce does not.
    assert.ok(Buffer.byteLength(JSON.stringify(request)) <= MAX_FRAME_SIZE);

    const reply = await alice.request(request);
    assert.equal(reply.code, ErrorCode.FRAME_TOO_LARGE);
    assert.equal(reply.id, 4);
    // Exactly one reply: the next thing alice receives answers her ping.
    assert.deepEqual(await alice.request({ type: 'ping', id: 5 }), { type: 'pong', id: 5 });
    assert.equal(alice.socket.destroyed, false);
    // bob received nothing: his ping reply is the first thing he gets.
    assert.deepEqual(await bob.request({ type: 'ping', id: 6 }), { type: 'pong', id: 6 });

    await Promise.all([alice.close(), bob.close()]);
  });
});

describe('pm: errors (PROTOCOL.md 6.3)', () => {
  test('an unknown target is NO_SUCH_USER and the connection stays open', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    const refused = await alice.request({ type: 'pm', id: 5, to: 'nobody', text: 'hi' });
    assert.equal(refused.code, ErrorCode.NO_SUCH_USER);
    assert.equal(refused.id, 5);
    assert.equal(alice.socket.destroyed, false);
    // Acceptance criteria: the error goes to the sender, and only the sender.
    assert.equal((await alice.request({ type: 'ping', id: 6 })).type, 'pong');

    await alice.close();
  });

  test('a user who has disconnected is NO_SUCH_USER again', async () => {
    const { server, port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    assert.equal((await alice.request({ type: 'pm', id: 5, to: 'bob', text: 'hi' })).type, 'ok');
    await bob.next();

    bob.socket.resetAndDestroy();
    await waitFor(() => server.users.size === 1, 2000, 'bob to be cleaned up');
    assert.equal(
      (await alice.request({ type: 'pm', id: 6, to: 'bob', text: 'still there?' })).code,
      ErrorCode.NO_SUCH_USER,
    );

    await alice.close();
  });

  test('a client that connected but never registered is not reachable', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const anon = await TestClient.connect(port);

    assert.equal(
      (await alice.request({ type: 'pm', id: 5, to: 'anon', text: 'hi' })).code,
      ErrorCode.NO_SUCH_USER,
    );
    assert.equal(anon.pending, 0);

    await Promise.all([alice.close(), anon.close()]);
  });

  test('messaging yourself is INVALID_TARGET, whatever the spelling', async () => {
    const { port } = await setup();
    const alice = await user(port, 'Alice');

    for (const [i, to] of ['Alice', 'alice', 'ALICE'].entries()) {
      const refused = await alice.request({ type: 'pm', id: 10 + i, to, text: 'hi' });
      assert.equal(refused.code, ErrorCode.INVALID_TARGET, `"${to}" should be refused`);
    }
    assert.equal(alice.pending, 0, 'no copy of the refused message was delivered');

    await alice.close();
  });

  test('empty or whitespace-only text is EMPTY_MESSAGE', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');

    for (const [i, text] of ['', '  ', '\n\t'].entries()) {
      assert.equal(
        (await alice.request({ type: 'pm', id: 10 + i, to: 'bob', text })).code,
        ErrorCode.EMPTY_MESSAGE,
      );
    }
    assert.equal(bob.pending, 0);

    await Promise.all([alice.close(), bob.close()]);
  });

  test('the field-value checks come before the lookups', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    // Unknown target and empty text: the name is checked first, and it is a
    // valid name, so the text decides.
    assert.equal(
      (await alice.request({ type: 'pm', id: 5, to: 'nobody', text: ' ' })).code,
      ErrorCode.EMPTY_MESSAGE,
    );
    // A name that cannot exist at all is INVALID_USERNAME, not NO_SUCH_USER.
    assert.equal(
      (await alice.request({ type: 'pm', id: 6, to: 'two words', text: 'hi' })).code,
      ErrorCode.INVALID_USERNAME,
    );
    // Your own name with empty text: the text is checked before INVALID_TARGET.
    assert.equal(
      (await alice.request({ type: 'pm', id: 7, to: 'alice', text: '' })).code,
      ErrorCode.EMPTY_MESSAGE,
    );

    await alice.close();
  });

  test('a missing or non-string field is BAD_REQUEST', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');

    assert.equal(
      (await alice.request({ type: 'pm', id: 5, text: 'hi' })).code,
      ErrorCode.BAD_REQUEST,
    );
    assert.equal(
      (await alice.request({ type: 'pm', id: 6, to: 'bob' })).code,
      ErrorCode.BAD_REQUEST,
    );
    assert.equal(
      (await alice.request({ type: 'pm', id: 7, to: 42, text: 'hi' })).code,
      ErrorCode.BAD_REQUEST,
    );

    await alice.close();
  });

  test('an unregistered client cannot send a private message', async () => {
    const { port } = await setup();
    await user(port, 'alice');
    const anon = await TestClient.connect(port);
    assert.equal(
      (await anon.request({ type: 'pm', id: 1, to: 'alice', text: 'hi' })).code,
      ErrorCode.NOT_REGISTERED,
    );
    await anon.close();
  });
});
