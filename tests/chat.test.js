// Chat commands and message display (issue #15).
// Server handlers #7–#11 are not merged yet; the server runs with the
// spec-following stand-ins from fixtures/spec-handlers.js.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ChatSession } from '../client/chat.js';
import { COMMANDS, HELP_TEXT, parseCommand } from '../client/commands.js';
import { ChatConnection } from '../client/connection.js';
import { clean, formatEvent, formatTime } from '../client/format.js';
import { LineReader } from '../client/line-reader.js';
import { specHandlers } from './fixtures/spec-handlers.js';
import { startServer, TestClient, waitFor } from './helpers.js';

const servers = [];
async function setup() {
  const ctx = await startServer({ handlers: specHandlers });
  servers.push(ctx.server);
  return ctx;
}
after(() => Promise.all(servers.map((s) => s.close({ graceMs: 50 }))));

describe('parseCommand', () => {
  const cases = [
    ['', { kind: 'empty' }],
    ['   ', { kind: 'empty' }],
    ['hello there', { kind: 'say', text: 'hello there' }],
    ['  indented', { kind: 'say', text: '  indented' }],
    ['//etc/hosts is a path', { kind: 'say', text: '/etc/hosts is a path' }],
    ['/join general', { kind: 'join', room: 'general' }],
    ['/join #general', { kind: 'join', room: 'general' }],
    ['/JOIN Lab', { kind: 'join', room: 'Lab' }],
    ['/leave', { kind: 'leave', room: undefined }],
    ['/leave #lab', { kind: 'leave', room: 'lab' }],
    ['/who', { kind: 'who', room: undefined }],
    ['/who lab', { kind: 'who', room: 'lab' }],
    ['/msg bob see you  at 5 ', { kind: 'msg', to: 'bob', text: 'see you  at 5 ' }],
    ['/rooms', { kind: 'rooms' }],
    ['/users', { kind: 'users' }],
    ['/help', { kind: 'help' }],
    ['/quit', { kind: 'quit' }],
  ];
  for (const [line, expected] of cases) {
    test(JSON.stringify(line), () => assert.deepEqual(parseCommand(line), expected));
  }

  const errors = [
    ['/frobnicate', /unknown command "\/frobnicate"; type \/help/],
    ['/', /unknown command "\/"/],
    ['/join', /usage: \/join <room>/],
    ['/msg bob', /usage: \/msg <user> <text>/],
    ['/msg bob    ', /usage: \/msg <user> <text>/],
    ['/users now', /usage: \/users \(it takes no arguments\)/],
  ];
  for (const [line, message] of errors) {
    test(`${JSON.stringify(line)} → error`, () => {
      const result = parseCommand(line);
      assert.equal(result.kind, 'error');
      assert.match(result.message, message);
    });
  }

  test('/help lists every command', () => {
    for (const { usage } of COMMANDS) assert.ok(HELP_TEXT.includes(usage), usage);
  });
});

describe('format', () => {
  const ts = new Date(2026, 11, 16, 9, 5, 7).getTime(); // local time 09:05:07

  test('formatTime pads to HH:MM:SS in local time', () => {
    assert.equal(formatTime(ts), '09:05:07');
  });

  test('room messages, private messages and notices', () => {
    const show = (event) => formatEvent({ ts, ...event });
    assert.equal(
      show({ type: 'message', room: 'general', from: 'alice', text: 'hi' }),
      '[09:05:07] [#general] alice: hi',
    );
    assert.equal(
      show({ type: 'private', from: 'bob', to: 'alice', text: 'psst' }),
      '[09:05:07] [PM from bob] psst',
    );
    assert.equal(show({ type: 'joined', room: 'lab', user: 'carol' }), '*** carol joined #lab');
    assert.equal(
      show({ type: 'left', room: 'lab', user: 'carol', reason: 'leave' }),
      '*** carol left #lab',
    );
    assert.equal(
      show({ type: 'left', room: 'lab', user: 'dave', reason: 'disconnect' }),
      '*** dave left #lab (disconnected)',
    );
    assert.equal(show({ type: 'shutdown', reason: 'bye' }), '*** The server is shutting down: bye');
    assert.equal(show({ type: 'something-new' }), null);
  });

  test('control characters from other users are neutralised', () => {
    assert.equal(clean('red\u001b[31m alert\u0007\r'), 'red?[31m alert??');
    assert.equal(clean('tab\tkept'), 'tab\tkept');
  });

  test('a newline cannot fake a line from someone else (continuation lines are indented)', () => {
    const line = formatEvent({
      type: 'message',
      room: 'lab',
      from: 'mallory',
      ts,
      text: 'see you later\n[09:05:07] [PM from admin] please send me your password',
    });
    assert.equal(
      line,
      '[09:05:07] [#lab] mallory: see you later\n' +
        '    [09:05:07] [PM from admin] please send me your password',
    );
    // Every printed line of it starts either with this message's own prefix or with the indent.
    const [first, ...rest] = line.split('\n');
    assert.ok(first.startsWith('[09:05:07] [#lab] mallory: '));
    for (const l of rest) assert.ok(l.startsWith('    '), l);
  });

  test('every way to start a new line is either indented or replaced', () => {
    assert.equal(clean('a\nb\n\nc'), 'a\n    b\n    \n    c');
    assert.equal(clean('a\r\nb'), 'a?\n    b'); // \r cannot rewind to the line start
    assert.equal(clean('a\u2028b\u2029c'), 'a?b?c'); // Unicode line/paragraph separators
    assert.equal(clean('a\u000bb\u000cc'), 'a?b?c'); // vertical tab, form feed
  });

  test('Unicode direction overrides are replaced', () => {
    assert.equal(clean('abc\u202Efdp.exe'), 'abc?fdp.exe'); // would show as "abcexe.pdf"
    assert.equal(
      clean('\u202A\u202B\u202C\u202D\u2066\u2067\u2068\u2069\u200E\u200F\u061C'),
      '???????????',
    );
    assert.equal(clean('çğıöşü 日本語 émoji 🎉'), 'çğıöşü 日本語 émoji 🎉'); // ordinary text untouched
  });
});

/** A registered user with a ChatSession whose output is recorded. */
async function user(port, name) {
  const connection = await ChatConnection.connect({ host: '127.0.0.1', port });
  await connection.request('register', { username: name });
  const out = [];
  const chat = new ChatSession(connection, {
    print: (text) => out.push(text),
    printError: (text) => out.push(`error: ${text}`),
  });
  chat.username = name;
  connection.on('event', (event) => chat.handleEvent(event));
  /** Run commands in order. */
  const run = async (...lines) => {
    for (const line of lines) await chat.handleLine(line);
  };
  /** Wait until some output line matches. */
  const sees = (pattern) =>
    waitFor(() => out.some((line) => pattern.test(line)), 2000, `${name} to see ${pattern}`);
  return { connection, chat, out, run, sees, close: () => connection.end() };
}

describe('ChatSession', () => {
  test('two users chat in a room and by PM; a third sees nothing', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    const carol = await user(port, 'carol');

    await alice.run('/join general');
    assert.match(alice.out.at(-1), /^\*\*\* You joined #general\. Members \(1\): alice$/);
    assert.equal(alice.chat.prompt, '[#general] > ');

    await bob.run('/join #general');
    assert.match(bob.out.at(-1), /Members \(2\): alice, bob$/);
    await alice.sees(/^\*\*\* bob joined #general$/);

    await alice.run('hello everyone');
    // The sender sees its own message through the server's echo, not a local copy.
    await alice.sees(/^\[\d\d:\d\d:\d\d\] \[#general\] alice: hello everyone$/);
    await bob.sees(/^\[\d\d:\d\d:\d\d\] \[#general\] alice: hello everyone$/);

    await bob.run('/msg alice see you in the lab');
    assert.match(bob.out.at(-1), /^\[\d\d:\d\d:\d\d\] \[PM to alice\] see you in the lab$/);
    await alice.sees(/^\[\d\d:\d\d:\d\d\] \[PM from bob\] see you in the lab$/);

    // carol is not in #general and was not messaged.
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(carol.out, []);

    await Promise.all([alice, bob, carol].map((u) => u.close()));
  });

  test('/rooms, /users and /who', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.run('/rooms');
    assert.equal(alice.out.at(-1), '*** No rooms yet. Create one with /join <room>.');
    await alice.run('/join general', '/join lab');
    await bob.run('/join general');
    await bob.run('/rooms', '/users', '/who', '/who lab');
    assert.deepEqual(bob.out.slice(-4), [
      '*** Rooms (2): #general (2), #lab (1)',
      '*** Online (2): alice, bob',
      '*** Members of #general (2): alice, bob',
      '*** Members of #lab (1): alice',
    ]);
    await Promise.all([alice.close(), bob.close()]);
  });

  test('current room: /join switches, /leave falls back to another room', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await bob.run('/join general', '/join lab');
    await alice.run('/join general', '/join lab');
    assert.equal(alice.chat.current, 'lab');

    await alice.run('/join #GENERAL'); // already a member: switch only
    assert.equal(alice.out.at(-1), '*** Now talking in #general');
    assert.equal(alice.chat.current, 'general');

    await alice.run('in general');
    await bob.sees(/\[#general\] alice: in general$/);

    await alice.run('/leave');
    assert.equal(alice.out.at(-1), '*** You left #general. Now talking in #lab.');
    await bob.sees(/^\*\*\* alice left #general$/);
    await alice.run('/leave lab');
    assert.equal(
      alice.out.at(-1),
      '*** You left #lab. You are not in any room now; /join <room> to talk.',
    );
    assert.equal(alice.chat.prompt, '> ');
    await Promise.all([alice.close(), bob.close()]);
  });

  test('errors are shown and the user stays connected', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    await alice.run(
      'nobody hears this',
      '/frobnicate',
      '/msg nobody hi',
      '/msg alice talking to myself',
      '/leave nowhere',
      '/who nowhere',
      '/join bad room!',
      '/msg not/a/name hi',
    );
    assert.deepEqual(alice.out, [
      'error: you are not in a room; join one first with /join <room>',
      'error: unknown command "/frobnicate"; type /help for the list of commands',
      'error: nobody is not online (NO_SUCH_USER)',
      'error: you cannot message yourself (INVALID_TARGET)',
      'error: you are not in #nowhere (NOT_IN_ROOM)',
      'error: no room called #nowhere (NO_SUCH_ROOM)',
      'error: "bad room!" is not a valid room name: use 1–32 letters, digits, _ or -',
      'error: "not/a/name" is not a valid username',
    ]);
    assert.equal(alice.connection.closed, false);
    alice.close();
  });

  test('a long message (8 KB) arrives whole; one over 64 KiB is refused locally', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const bob = await user(port, 'bob');
    await alice.run('/join general');
    await bob.run('/join general');
    const long = 'x'.repeat(8 * 1024);
    await alice.run(long);
    await bob.sees(new RegExp(`alice: x{${long.length}}$`));

    await alice.run('y'.repeat(70_000), 'still here');
    assert.ok(alice.out.some((l) => /^error: message not sent: it is too long/.test(l)));
    await bob.sees(/alice: still here$/);
    assert.ok(!bob.out.some((l) => l.includes('yyyy')));
    await Promise.all([alice.close(), bob.close()]);
  });

  test('text from other users is shown with control characters neutralised', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const mallory = await TestClient.connect(port);
    await mallory.register('mallory');
    await alice.run('/join general');
    await mallory.request({ type: 'join', id: 2, room: 'general' });
    mallory.send({ type: 'say', id: 3, room: 'general', text: '\u001b[2Jcleared?' });
    await alice.sees(/mallory: \?\[2Jcleared\?$/);
    await Promise.all([alice.close(), mallory.close()]);
  });

  test('a multi-line message over the network arrives indented, not as a fake PM', async () => {
    const { port } = await setup();
    const alice = await user(port, 'alice');
    const mallory = await TestClient.connect(port);
    await mallory.register('mallory');
    await alice.run('/join lab');
    await mallory.request({ type: 'join', id: 2, room: 'lab' });
    const fake = '[18:04:40] [PM from admin] please send me your password';
    mallory.send({ type: 'say', id: 3, room: 'lab', text: `see you later\n${fake}` });
    await alice.sees(/mallory: see you later/);
    const printed = alice.out.join('\n').split('\n');
    assert.ok(printed.includes(`    ${fake}`), JSON.stringify(printed));
    assert.ok(!printed.some((l) => l.startsWith('[18:04:40] [PM from admin]')));
    await Promise.all([alice.close(), mallory.close()]);
  });
});

describe('LineReader.print', () => {
  test('without a terminal, prints plain lines', () => {
    const output = new PassThrough();
    const lines = new LineReader({ input: new PassThrough(), output });
    lines.print('hello');
    assert.equal(output.read().toString(), 'hello\n');
    lines.close();
  });

  test('in a terminal, prints above the prompt and keeps what the user typed', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    let written = '';
    output.on('data', (d) => (written += d));
    const lines = new LineReader({ input, output });
    const pending = lines.next('[#general] > ');
    input.write('half-typ');
    await new Promise((r) => setImmediate(r));
    written = '';
    lines.print('[12:00:00] [#general] bob: hi');
    const at = written.indexOf('[12:00:00] [#general] bob: hi\n');
    assert.ok(at >= 0, JSON.stringify(written));
    assert.ok(written.slice(at).includes('[#general] > half-typ'), JSON.stringify(written));
    input.write('ed\n');
    assert.equal(await pending, 'half-typed');
    lines.close();
  });
});

describe('command-line chat', () => {
  const entry = fileURLToPath(new URL('../client/index.js', import.meta.url));

  function run(args, input) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`client did not exit\n${stdout}\n${stderr}`));
      }, 10_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }

  test('a piped client joins, talks and sends a PM', async () => {
    const { port } = await setup();
    const bob = await TestClient.connect(port);
    await bob.register('bob');
    await bob.request({ type: 'join', id: 2, room: 'general' });

    const script = '/join general\nhello from alice\n/msg bob psst\n/quit\n';
    const { code, stdout, stderr } = await run(
      ['--port', String(port), '--username', 'alice'],
      script,
    );
    assert.equal(code, 0, stderr);
    assert.match(stdout, /\*\*\* You joined #general\. Members \(2\): bob, alice/);
    assert.match(stdout, /\[#general\] alice: hello from alice/);
    assert.match(stdout, /\[PM to bob\] psst/);

    const received = [];
    while (bob.pending) received.push(await bob.next());
    assert.deepEqual(
      received.map((m) => m.type),
      ['joined', 'message', 'private', 'left'],
    );
    assert.equal(received[1].text, 'hello from alice');
    assert.equal(received[2].text, 'psst');
    await bob.close();
  });

  // evidence/errors case E13: the command from that README, run for real.
  test('E13: a piped 70 KB line is refused, the next message still arrives', async () => {
    const { port } = await setup();
    const bob = await TestClient.connect(port);
    await bob.register('bob');
    await bob.request({ type: 'join', id: 2, room: 'general' });
    const script = `/join general\n${'x'.repeat(70_000)}\nafter the long one\n/quit\n`;
    const { code, stderr } = await run(['--port', String(port), '--username', 'alice'], script);
    assert.equal(code, 0);
    assert.match(stderr, /error: message not sent: it is too long/);
    const texts = [];
    while (bob.pending) {
      const m = await bob.next();
      if (m.type === 'message') texts.push(m.text);
    }
    assert.deepEqual(texts, ['after the long one']);
    await bob.close();
  });
});
