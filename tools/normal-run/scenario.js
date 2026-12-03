// The normal-operation scenario, step by step (issue #21).
//
// Each step drives real chat-client processes (client/index.js) against a
// running server, typing into their stdin exactly as a user would, and checks
// what each client printed against evidence/normal/README.md. Nothing here
// speaks the protocol directly: the point of this scenario is what a user sees.

import net from 'node:net';
import { COMMANDS } from '../../client/commands.js';
import { ChatClient, escapeRegExp as escape, sleep, WAIT_MS } from '../lib/chat-client.js';

export const USERS = ['alice', 'bob', 'carol', 'dave', 'eve'];

/** How long to keep listening for output that should NOT appear. */
const QUIET_MS = 400;

/** `a, b, c` → sorted array, for comparing name lists in any order. */
const names = (list) =>
  list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
const sameNames = (list, expected) => names(list).join() === [...expected].sort().join();

/** A room message as the client prints it: `[hh:mm:ss] [#room] from: text`. */
const roomLine = (room, from, text) =>
  new RegExp(`\\[(\\d\\d:\\d\\d:\\d\\d)\\] \\[#${escape(room)}\\] ${from}: ${escape(text)}\\n`);

/**
 * Run every step in order against the server at host:port. Each step's initial
 * conditions are the end state of the previous one, as in the README.
 * Returns { steps: [{ id, title, pass, lines }], clients }.
 */
export async function runNormal({ host, port, log = () => {} }) {
  const steps = [];
  const c = {}; // name → ChatClient
  const all = () => USERS.filter((u) => c[u]).map((u) => c[u]);

  async function step(id, title, body) {
    for (const client of all()) client.header(`${id}: ${title}`);
    const lines = [];
    let pass = true;
    const check = (ok, text) => {
      lines.push(`${ok ? 'ok  ' : 'FAIL'} ${text}`);
      if (!ok) pass = false;
    };
    try {
      await body(check, lines);
    } catch (err) {
      check(false, `could not run: ${err.message}`);
    }
    steps.push({ id, title, pass, lines });
    log({ id, title, pass, lines });
  }

  /** Mark every client now, then later assert that some printed nothing since. */
  const markAll = () => Object.fromEntries(all().map((cl) => [cl.name, cl.mark()]));
  async function nothingNew(check, marks, who, what) {
    await sleep(QUIET_MS);
    for (const u of who) {
      const extra = c[u].since(marks[u]);
      check(extra === '', `${u} received nothing${what ? ` (${what})` : ''}`);
      if (extra) check(false, `  ${u} printed: ${JSON.stringify(extra)}`);
    }
  }

  /** Type `line` into `who`'s client and wait for `pattern` in its own output. */
  async function command(who, line, pattern) {
    const mark = c[who].mark();
    c[who].type(line);
    return c[who].waitFor(pattern, mark);
  }

  await step('N1', 'Server starts', async (check) => {
    const ok = await new Promise((resolve) => {
      const socket = net.connect({ host, port });
      // Close with FIN, not a reset, so the server logs a clean disconnect.
      socket.once('connect', () => {
        socket.end();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    check(ok, `server accepts TCP connections on ${host}:${port}`);
    if (!ok) throw new Error('no server; start it first (see evidence/normal/README.md)');
  });

  // Without a server every later step would fail too; one clear failure is enough.
  if (!steps[0].pass) return { steps, clients: c };

  await step('N2', 'Five clients register', async (check) => {
    for (const u of USERS) c[u] = ChatClient.connect(u, host, port);
    for (const u of USERS) {
      const m = await c[u].waitFor(new RegExp(`Registered as ${u}\\.`));
      check(Boolean(m), `${u}: "Registered as ${u}."`);
    }
  });

  await step('N3', 'List online users', async (check) => {
    const m = await command('alice', '/users', /\*\*\* Online \((\d+)\): (.*)\n/);
    check(m && m[1] === '5' && sameNames(m[2], USERS), `alice /users -> ${m ? m[0].trim() : '-'}`);
  });

  await step('N4', 'Join a room', async (check) => {
    const marks = markAll();
    for (const u of ['alice', 'bob', 'carol']) {
      const m = await command(
        u,
        '/join general',
        /\*\*\* You joined #general\. Members \((\d+)\): (.*)\n/,
      );
      check(Boolean(m), `${u}: ${m ? m[0].trim() : 'no join confirmation'}`);
    }
    const seen = (who, newcomer) =>
      c[who].waitFor(new RegExp(`\\*\\*\\* ${newcomer} joined #general\\n`), marks[who]);
    check(Boolean(await seen('alice', 'bob')), 'alice sees "bob joined #general"');
    check(Boolean(await seen('alice', 'carol')), 'alice sees "carol joined #general"');
    check(Boolean(await seen('bob', 'carol')), 'bob sees "carol joined #general"');
    const last = /Members \(3\): (.*)\n/.exec(c.carol.since(marks.carol));
    check(
      last && sameNames(last[1], ['alice', 'bob', 'carol']),
      'carol, the last to join, is shown all three members',
    );
    await nothingNew(check, marks, ['dave', 'eve'], 'not in the room');
  });

  await step('N5', 'List rooms', async (check) => {
    const m = await command('dave', '/rooms', /\*\*\* Rooms \(\d+\): (.*)\n/);
    check(m && m[1] === '#general (3)', `dave /rooms -> ${m ? m[0].trim() : '-'}`);
  });

  await step('N6', 'List the members of a room', async (check) => {
    const m = await command('dave', '/who general', /\*\*\* Members of #general \((\d+)\): (.*)\n/);
    check(
      m && sameNames(m[2], ['alice', 'bob', 'carol']),
      `dave /who general -> ${m ? m[0].trim() : '-'}`,
    );
  });

  await step('N7', 'Room message reaches all members', async (check) => {
    const marks = markAll();
    c.alice.type('hello general');
    const times = [];
    for (const u of ['alice', 'bob', 'carol']) {
      const m = await c[u].waitFor(roomLine('general', 'alice', 'hello general'), marks[u]);
      check(Boolean(m), `${u}: ${m ? m[0].trim() : 'message not shown'}`);
      if (m) times.push(m[1]);
    }
    check(
      times.length === 3 && new Set(times).size === 1,
      'all three show the same server timestamp',
    );
    await nothingNew(check, marks, ['dave', 'eve'], 'not in #general');
  });

  await step('N8', 'Messages stay inside their room', async (check) => {
    const marks = markAll();
    for (const u of ['dave', 'eve']) {
      const m = await command(u, '/join random', /\*\*\* You joined #random\./);
      check(Boolean(m), `${u} joins #random`);
    }
    c.dave.type('hi random');
    for (const u of ['dave', 'eve']) {
      const m = await c[u].waitFor(roomLine('random', 'dave', 'hi random'), marks[u]);
      check(Boolean(m), `${u}: ${m ? m[0].trim() : 'message not shown'}`);
    }
    await nothingNew(check, marks, ['alice', 'bob', 'carol'], 'not in #random');
  });

  await step('N9', 'One user in two rooms', async (check) => {
    const mark = c.carol.mark();
    const joined = await command('carol', '/join random', /\*\*\* You joined #random\./);
    check(Boolean(joined), 'carol joins #random (still in #general)');
    c.bob.type('still here');
    await c.bob.waitFor(roomLine('general', 'bob', 'still here'));
    c.eve.type('welcome carol');
    const g = await c.carol.waitFor(roomLine('general', 'bob', 'still here'), mark);
    const r = await c.carol.waitFor(roomLine('random', 'eve', 'welcome carol'), mark);
    check(Boolean(g), `carol: ${g ? g[0].trim() : "bob's #general message not shown"}`);
    check(Boolean(r), `carol: ${r ? r[0].trim() : "eve's #random message not shown"}`);
    const who = await command(
      'carol',
      '/who random',
      /\*\*\* Members of #random \((\d+)\): (.*)\n/,
    );
    check(
      who && sameNames(who[2], ['carol', 'dave', 'eve']),
      `carol /who random -> ${who ? who[0].trim() : '-'}`,
    );
  });

  await step('N10', 'Private message', async (check) => {
    const marks = markAll();
    c.bob.type('/msg eve are you coming?');
    const got = await c.eve.waitFor(
      /\[\d\d:\d\d:\d\d\] \[PM from bob\] are you coming\?\n/,
      marks.eve,
    );
    check(Boolean(got), `eve: ${got ? got[0].trim() : 'PM not shown'}`);
    const sent = await c.bob.waitFor(
      /\[\d\d:\d\d:\d\d\] \[PM to eve\] are you coming\?\n/,
      marks.bob,
    );
    check(Boolean(sent), `bob: ${sent ? sent[0].trim() : 'no sent confirmation'}`);
    await nothingNew(check, marks, ['alice', 'carol', 'dave'], 'not the recipient');
  });

  await step('N11', 'Leave a room', async (check) => {
    const marks = markAll();
    const left = await command('carol', '/leave general', /\*\*\* You left #general\..*\n/);
    check(Boolean(left), `carol: ${left ? left[0].trim() : 'no leave confirmation'}`);
    for (const u of ['alice', 'bob']) {
      const m = await c[u].waitFor(/\*\*\* carol left #general\n/, marks[u]);
      check(Boolean(m), `${u} sees "carol left #general"`);
    }
    const carolMark = c.carol.mark();
    c.alice.type('carol left?');
    const b = await c.bob.waitFor(roomLine('general', 'alice', 'carol left?'), marks.bob);
    check(Boolean(b), `bob: ${b ? b[0].trim() : 'message not shown'}`);
    await nothingNew(check, { carol: carolMark }, ['carol'], 'no longer in #general');
    const who = await command(
      'alice',
      '/who general',
      /\*\*\* Members of #general \((\d+)\): (.*)\n/,
    );
    check(
      who && sameNames(who[2], ['alice', 'bob']),
      `alice /who general -> ${who ? who[0].trim() : '-'}`,
    );
  });

  await step('N12', 'Quit', async (check) => {
    const marks = markAll();
    c.eve.type('/quit');
    const code = await c.eve.waitExit();
    check(code === 0, `eve's client exited with code ${code}`);
    for (const u of ['carol', 'dave']) {
      const m = await c[u].waitFor(/\*\*\* eve left #random.*\n/, marks[u]);
      check(Boolean(m), `${u}: ${m ? m[0].trim() : 'no leave notice for eve'}`);
    }
    const users = await command('alice', '/users', /\*\*\* Online \((\d+)\): (.*)\n/);
    check(
      users && sameNames(users[2], ['alice', 'bob', 'carol', 'dave']),
      `alice /users -> ${users ? users[0].trim() : '-'}`,
    );
    const who = await command('dave', '/who random', /\*\*\* Members of #random \((\d+)\): (.*)\n/);
    check(
      who && sameNames(who[2], ['carol', 'dave']),
      `dave /who random -> ${who ? who[0].trim() : '-'}`,
    );
  });

  await step('N13', 'Help lists every command', async (check) => {
    const mark = c.alice.mark();
    c.alice.type('/help');
    const last = COMMANDS.at(-1).usage;
    await c.alice.waitFor(new RegExp(`${escape(last)}.*\\n`), mark);
    const help = c.alice.since(mark);
    const missing = COMMANDS.filter(({ usage }) => !help.includes(usage)).map((x) => x.usage);
    check(
      missing.length === 0,
      missing.length
        ? `missing from /help: ${missing.join(', ')}`
        : `all ${COMMANDS.length} commands listed`,
    );
  });

  // Not a step of the plan: leave cleanly so the server log ends tidily.
  for (const client of all()) {
    if (client.exitCode === undefined) {
      client.header('end of run');
      client.type('/quit');
    }
  }
  await Promise.race([Promise.all(all().map((cl) => cl.exited)), sleep(WAIT_MS)]);
  for (const client of all()) if (client.exitCode === undefined) client.child.kill();

  return { steps, clients: c };
}
