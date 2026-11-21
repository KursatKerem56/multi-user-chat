# Test scenario: normal operation

Issue #21. Required scenario from the assignment: _"Normal operation: correct functioning of expected features."_

For every step we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Screenshots and logs go in this folder and are named after the step ID (see [Evidence files](#evidence-files)).

> **Status: plan.** The steps below are ready to run once the server (#6–#12) and client (#14, #15) are merged. Expected behaviour follows [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) and [`docs/DESIGN.md`](../../docs/DESIGN.md). The "Observed" fields are filled in during the run.

## Results summary

| ID  | Step                             | Result |
| --- | -------------------------------- | ------ |
| N1  | Server starts                    | –      |
| N2  | Five clients register            | –      |
| N3  | List online users                | –      |
| N4  | Join a room                      | –      |
| N5  | List rooms                       | –      |
| N6  | List the members of a room       | –      |
| N7  | Room message reaches all members | –      |
| N8  | Messages stay inside their room  | –      |
| N9  | One user in two rooms            | –      |
| N10 | Private message                  | –      |
| N11 | Leave a room                     | –      |
| N12 | Quit                             | –      |
| N13 | Help lists every command         | –      |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

Fill in on the day of the run.

| Item            | Value |
| --------------- | ----- |
| Date            |       |
| Tester(s)       |       |
| Commit (`main`) |       |
| Node.js version |       |
| OS / machines   |       |
| Server address  |       |

## Setup

Six terminals: one for the server and one per user. On one machine use `127.0.0.1`; across machines use the server's LAN address (see the README, "Running across several machines").

```sh
# Terminal 0: server, logging to a file for evidence
node server/index.js --port 5050 2>&1 | tee evidence/normal/server.log

# Terminals 1–5: one client each
node client/index.js --host 127.0.0.1 --port 5050 --username alice
node client/index.js --host 127.0.0.1 --port 5050 --username bob
node client/index.js --host 127.0.0.1 --port 5050 --username carol
node client/index.js --host 127.0.0.1 --port 5050 --username dave
node client/index.js --host 127.0.0.1 --port 5050 --username eve
```

The commands run `node` directly rather than `npm run …`, so npm's own `npm notice …` lines do not end up in the evidence log. Once #13 adds a log-file option for the server, use that instead of `tee`.

On Windows PowerShell, replace `| tee …` with `| Tee-Object -FilePath evidence/normal/server.log`.

Steps run in order; each step's initial conditions are the end state of the previous step.

## Steps

### N1: Server starts

- **Initial conditions:** no server running; port 5050 free.
- **Steps:** start the server (terminal 0).
- **Expected:** the server prints that it is listening on `0.0.0.0:5050` and keeps running.
- **Observed:**
- **Evidence:** `server.log`

### N2: Five clients register

- **Initial conditions:** server running, no clients connected.
- **Steps:** start the five clients (terminals 1–5) with the usernames `alice`, `bob`, `carol`, `dave`, `eve`.
- **Expected:** each client confirms that its username was accepted. The server log shows five connections and five successful registrations.
- **Observed:**
- **Evidence:** `N02-registration.png`, `server.log`

### N3: List online users

- **Initial conditions:** five users registered.
- **Steps:** in alice's client, type `/users`.
- **Expected:** the list contains exactly `alice`, `bob`, `carol`, `dave`, `eve`.
- **Observed:**
- **Evidence:** `N03-users.png`

### N4: Join a room

- **Initial conditions:** five users, nobody in any room.
- **Steps:** alice, bob and carol each type `/join general`.
- **Expected:** each of the three gets a confirmation listing the current members, and `general` becomes their current room. Members already in the room see a join notice (`joined` event) for each newcomer: alice sees bob and carol join, and bob sees carol join.
- **Observed:**
- **Evidence:** `N04-join.png`

### N5: List rooms

- **Initial conditions:** `general` has members alice, bob, carol.
- **Steps:** in dave's client, type `/rooms`.
- **Expected:** `general` is listed with 3 members.
- **Observed:**
- **Evidence:** `N05-rooms.png`

### N6: List the members of a room

- **Initial conditions:** as N5.
- **Steps:** in dave's client, type `/who general`.
- **Expected:** exactly `alice`, `bob`, `carol`.
- **Observed:**
- **Evidence:** `N06-who.png`

### N7: Room message reaches all members

- **Initial conditions:** as N5.
- **Steps:** in alice's client, type `hello general`.
- **Expected:** alice, bob and carol each show `[time] [#general] alice: hello general` immediately, even while typing. alice sees it too, because the server echoes room messages to the sender. All three show the same time, because timestamps come from the server clock. dave and eve receive nothing.
- **Observed:**
- **Evidence:** `N07-room-message.png` (all five terminals visible)

### N8: Messages stay inside their room

- **Initial conditions:** as N7.
- **Steps:** dave and eve type `/join random`. dave types `hi random`.
- **Expected:** dave and eve show `[#random] dave: hi random`. alice, bob and carol receive nothing.
- **Observed:**
- **Evidence:** `N08-room-isolation.png`

### N9: One user in two rooms

- **Initial conditions:** `general` = {alice, bob, carol}, `random` = {dave, eve}.
- **Steps:** carol types `/join random`. bob types `still here` (to `general`). eve types `welcome carol` (to `random`).
- **Expected:** carol receives both messages, each labelled with its own room (`[#general] bob: …` and `[#random] eve: …`). `/who random` shows carol, dave and eve.
- **Observed:**
- **Evidence:** `N09-two-rooms.png`

### N10: Private message

- **Initial conditions:** as N9.
- **Steps:** in bob's client, type `/msg eve are you coming?`.
- **Expected:** only eve shows `[time] [PM from bob] are you coming?`. bob sees that the message was sent. No other client receives it.
- **Observed:**
- **Evidence:** `N10-private-message.png`

### N11: Leave a room

- **Initial conditions:** as N9.
- **Steps:** carol types `/leave general`. alice types `carol left?`.
- **Expected:** carol gets a confirmation. alice and bob see a leave notice for carol. carol does not receive alice's message; bob does. `/who general` shows alice and bob only.
- **Observed:**
- **Evidence:** `N11-leave.png`

### N12: Quit

- **Initial conditions:** five users connected.
- **Steps:** in eve's client, type `/quit`.
- **Expected:** eve's client exits with exit code 0. carol and dave see a leave notice for eve in `random`. `/users` in alice's client and `/who random` in dave's client no longer list eve. The server log shows a clean disconnect for eve, not an error.
- **Observed:**
- **Evidence:** `N12-quit.png`, `server.log`

### N13: Help lists every command

- **Initial conditions:** any connected client.
- **Steps:** type `/help`.
- **Expected:** every command the client supports is listed with a short description.
- **Observed:**
- **Evidence:** `N13-help.png`

## Evidence files

| File             | Contents                                                  |
| ---------------- | --------------------------------------------------------- |
| `server.log`     | Full server log for the whole run                         |
| `Nxx-<name>.png` | Screenshot for step `Nxx`, showing all relevant terminals |

Keep screenshots readable: a large terminal font, and the window title or prompt showing which user each terminal belongs to.
