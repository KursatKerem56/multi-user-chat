# Test scenario: normal operation

Issue #21. Required scenario from the assignment: _"Normal operation: correct functioning of expected features."_

For every step we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Expected behaviour follows [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) and [`docs/DESIGN.md`](../../docs/DESIGN.md).

> **Status: run, all 13 steps PASS** (2026-12-02, single machine). The run uses the real chat client: [`tools/normal-run/`](../../tools/normal-run/) starts five `client/index.js` processes, types each step into them as a user would, and checks what every client printed. Its transcripts are the evidence (see [Evidence files](#evidence-files)). The repeat across machines is part of #28.

## Results summary

| ID  | Step                             | Result |
| --- | -------------------------------- | ------ |
| N1  | Server starts                    | PASS   |
| N2  | Five clients register            | PASS   |
| N3  | List online users                | PASS   |
| N4  | Join a room                      | PASS   |
| N5  | List rooms                       | PASS   |
| N6  | List the members of a room       | PASS   |
| N7  | Room message reaches all members | PASS   |
| N8  | Messages stay inside their room  | PASS   |
| N9  | One user in two rooms            | PASS   |
| N10 | Private message                  | PASS   |
| N11 | Leave a room                     | PASS   |
| N12 | Quit                             | PASS   |
| N13 | Help lists every command         | PASS   |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

| Item            | Value                                                       |
| --------------- | ----------------------------------------------------------- |
| Date            | 2026-12-02                                                  |
| Tester(s)       | @ismailkeremerkul                                           |
| Commit          | `main` at `8da685b`, plus the runner added with this file (#21) |
| Node.js version | v22.14.0                                                    |
| OS / machines   | Windows 11, single machine (loopback)                       |
| Server address  | `127.0.0.1:5050`                                            |

The clients print local time (UTC+3) and the server log is in UTC, so `21:26:14` in a transcript is `18:26:14Z` in `server.log`.

## Setup

### Scripted run (how the evidence was recorded)

```sh
# Terminal 0: server, logging to the evidence file
node server/index.js --port 5050 --log-file evidence/normal/server.log

# Terminal 1: all thirteen steps, five clients
node tools/normal-run/index.js --port 5050 --out evidence/normal
```

The runner prints every check with `ok` or `FAIL`, writes the same to `run.txt`, and writes one transcript per client. In a transcript, lines starting with `> ` are what was typed into that client; everything else is what the client printed. The runner exits 0 only if every step passed, and `tests/normal-run.test.js` runs it in CI against a fresh server.

Steps that check that a client received **nothing** wait 400 ms after the expected output has arrived everywhere else, then confirm the client printed nothing at all during the step.

One part of the plan needs a person: N7's "immediately, even while typing", which is about how a message appears in an interactive terminal while a line is half-typed. Piped input cannot show that, so check it by hand (below) when taking the demo screenshots.

### By hand

Six terminals: one for the server and one per user. On one machine use `127.0.0.1`; across machines use the server's LAN address (see the README, "Running across several machines").

```sh
# Terminal 0: server, logging to a file for evidence
node server/index.js --port 5050 --log-file evidence/normal/server.log

# Terminals 1–5: one client each
node client/index.js --host 127.0.0.1 --port 5050 --username alice
node client/index.js --host 127.0.0.1 --port 5050 --username bob
node client/index.js --host 127.0.0.1 --port 5050 --username carol
node client/index.js --host 127.0.0.1 --port 5050 --username dave
node client/index.js --host 127.0.0.1 --port 5050 --username eve
```

The commands run `node` directly rather than `npm run …`, so npm's own `npm notice …` lines do not end up in the evidence.

Steps run in order; each step's initial conditions are the end state of the previous step.

## Steps

### N1: Server starts

- **Initial conditions:** no server running; port 5050 free.
- **Steps:** start the server (terminal 0).
- **Expected:** the server prints that it is listening on `0.0.0.0:5050` and keeps running.
- **Observed:** as expected: `listening on 0.0.0.0:5050 (max 100 clients)`. The runner's first check opens one TCP connection and closes it without registering, to confirm the server is reachable; that is session `#1` in the log (`disconnected: eof`).
- **Evidence:** `server.log`, `run.txt`

### N2: Five clients register

- **Initial conditions:** server running, no clients connected.
- **Steps:** start the five clients (terminals 1–5) with the usernames `alice`, `bob`, `carol`, `dave`, `eve`.
- **Expected:** each client confirms that its username was accepted. The server log shows five connections and five successful registrations.
- **Observed:** as expected. Every client printed `Registered as <name>. Type /help for commands, /join <room> to start.` The log shows sessions `#2`–`#6` connecting and registering.
- **Evidence:** `client-*.txt`, `server.log`

### N3: List online users

- **Initial conditions:** five users registered.
- **Steps:** in alice's client, type `/users`.
- **Expected:** the list contains exactly `alice`, `bob`, `carol`, `dave`, `eve`.
- **Observed:** `*** Online (5): alice, bob, carol, dave, eve`.
- **Evidence:** `client-alice.txt`

### N4: Join a room

- **Initial conditions:** five users, nobody in any room.
- **Steps:** alice, bob and carol each type `/join general`.
- **Expected:** each of the three gets a confirmation listing the current members, and `general` becomes their current room. Members already in the room see a join notice (`joined` event) for each newcomer: alice sees bob and carol join, and bob sees carol join.
- **Observed:** as expected. Confirmations: alice `Members (1): alice`, bob `Members (2): alice, bob`, carol `Members (3): alice, bob, carol`. alice printed `*** bob joined #general` and `*** carol joined #general`; bob printed `*** carol joined #general`. dave and eve printed nothing.
- **Evidence:** `client-alice.txt`, `client-bob.txt`, `client-carol.txt`

### N5: List rooms

- **Initial conditions:** `general` has members alice, bob, carol.
- **Steps:** in dave's client, type `/rooms`.
- **Expected:** `general` is listed with 3 members.
- **Observed:** `*** Rooms (1): #general (3)`.
- **Evidence:** `client-dave.txt`

### N6: List the members of a room

- **Initial conditions:** as N5.
- **Steps:** in dave's client, type `/who general`.
- **Expected:** exactly `alice`, `bob`, `carol`.
- **Observed:** `*** Members of #general (3): alice, bob, carol`.
- **Evidence:** `client-dave.txt`

### N7: Room message reaches all members

- **Initial conditions:** as N5.
- **Steps:** in alice's client, type `hello general`.
- **Expected:** alice, bob and carol each show `[time] [#general] alice: hello general` immediately, even while typing. alice sees it too, because the server echoes room messages to the sender. All three show the same time, because timestamps come from the server clock. dave and eve receive nothing.
- **Observed:** as expected. alice (the sender), bob and carol each printed `[21:26:14] [#general] alice: hello general`, with the same timestamp. dave and eve printed nothing. ("Even while typing" needs an interactive terminal; see [Setup](#scripted-run-how-the-evidence-was-recorded).)
- **Evidence:** `client-alice.txt`, `client-bob.txt`, `client-carol.txt`, and the empty N7 sections of `client-dave.txt` and `client-eve.txt`

### N8: Messages stay inside their room

- **Initial conditions:** as N7.
- **Steps:** dave and eve type `/join random`. dave types `hi random`.
- **Expected:** dave and eve show `[#random] dave: hi random`. alice, bob and carol receive nothing.
- **Observed:** as expected. dave and eve printed `[#random] dave: hi random`; alice, bob and carol printed nothing during the step.
- **Evidence:** `client-dave.txt`, `client-eve.txt`, and the empty N8 sections of the other three

### N9: One user in two rooms

- **Initial conditions:** `general` = {alice, bob, carol}, `random` = {dave, eve}.
- **Steps:** carol types `/join random`. bob types `still here` (to `general`). eve types `welcome carol` (to `random`).
- **Expected:** carol receives both messages, each labelled with its own room (`[#general] bob: …` and `[#random] eve: …`). `/who random` shows carol, dave and eve.
- **Observed:** as expected. carol printed `[#general] bob: still here` and `[#random] eve: welcome carol`. carol's `/who random` gave `*** Members of #random (3): dave, eve, carol` (members are listed in the order they joined).
- **Evidence:** `client-carol.txt`

### N10: Private message

- **Initial conditions:** as N9.
- **Steps:** in bob's client, type `/msg eve are you coming?`.
- **Expected:** only eve shows `[time] [PM from bob] are you coming?`. bob sees that the message was sent. No other client receives it.
- **Observed:** as expected. eve printed `[PM from bob] are you coming?`; bob printed `[PM to eve] are you coming?` as confirmation that it was sent. alice, carol and dave printed nothing.
- **Evidence:** `client-bob.txt`, `client-eve.txt`

### N11: Leave a room

- **Initial conditions:** as N9.
- **Steps:** carol types `/leave general`. alice types `carol left?`.
- **Expected:** carol gets a confirmation. alice and bob see a leave notice for carol. carol does not receive alice's message; bob does. `/who general` shows alice and bob only.
- **Observed:** as expected. carol printed `*** You left #general.`; alice and bob printed `*** carol left #general`. alice's `carol left?` reached bob and not carol. alice's `/who general` gave `*** Members of #general (2): alice, bob`.
- **Evidence:** `client-alice.txt`, `client-bob.txt`, `client-carol.txt`

### N12: Quit

- **Initial conditions:** five users connected.
- **Steps:** in eve's client, type `/quit`.
- **Expected:** eve's client exits with exit code 0. carol and dave see a leave notice for eve in `random`. `/users` in alice's client and `/who random` in dave's client no longer list eve. The server log shows a clean disconnect for eve, not an error.
- **Observed:** as expected. eve's client exited with code 0. carol and dave printed `*** eve left #random (disconnected)`: the `left` event has `reason: "disconnect"` for every way of leaving the server, `/quit` included (PROTOCOL.md §5). alice's `/users` gave `*** Online (4): alice, bob, carol, dave`, and dave's `/who random` gave `*** Members of #random (2): dave, carol`. The log shows `#6 eve … disconnected: quit (clean)`.
- **Evidence:** `client-eve.txt`, `client-carol.txt`, `client-dave.txt`, `server.log`

### N13: Help lists every command

- **Initial conditions:** any connected client.
- **Steps:** type `/help`.
- **Expected:** every command the client supports is listed with a short description.
- **Observed:** all nine commands are listed, each with a description, followed by notes on writing room names with `#` and on `//`.
- **Evidence:** `client-alice.txt`

## Evidence files

| File                | Contents                                                              |
| ------------------- | --------------------------------------------------------------------- |
| `run.txt`           | Output of the runner: every check of N1–N13, with `ok` or `FAIL`      |
| `client-<name>.txt` | Transcript of each client, in sections by step; `> ` marks typed lines |
| `server.log`        | Server log for the whole run (one server process)                     |

After the last step the runner types `/quit` into the four remaining clients, so the log ends with four clean disconnects. The server was then stopped with a signal that skips its shutdown handler, so the log has no shutdown line. A clean shutdown is covered by error case E6.

No screenshots: the transcripts are a complete record of what each user saw. If the report or the slides need a picture, run the steps by hand (see [By hand](#by-hand)) and capture N7 with all five terminals visible.
