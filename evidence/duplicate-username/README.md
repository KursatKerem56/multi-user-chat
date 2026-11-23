# Test scenario: connecting with an existing username

Issue #24. Required scenario from the assignment: _"Connecting with an existing username."_

For every step we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Expected behaviour follows [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) sections 4, 6.3, 7 and 8.

Most of this scenario is scripted, because its most interesting case cannot be produced by hand: D3 needs several `register` requests to be in flight **at the same moment**, which no person typing into two terminals can arrange. The runner is [`tools/duplicate-name/`](../../tools/duplicate-name/), which speaks the protocol directly. D1 is also repeated through the real chat client, to show what a user actually sees.

## Results summary

| ID  | Case                                                 | Runner case    | Result |
| --- | ---------------------------------------------------- | -------------- | ------ |
| D1  | Second client is refused and retries on the same connection | `sequential`   | PASS   |
| D2  | Case and whitespace variants                         | `variants`     | PASS   |
| D3  | Two or more clients racing for one name              | `race`         | PASS   |
| D4  | Name freed after a clean quit                        | `freedOnQuit`  | PASS   |
| D5  | Name freed after an abrupt disconnect                | `freedOnReset` | PASS   |
| D6  | D1 as a user sees it, through the chat client        | –              | PASS   |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

| Item            | Value                                        |
| --------------- | -------------------------------------------- |
| Date            | 2026-11-23                                   |
| Tester(s)       | @ziyad-alboghdady                            |
| Commit          | `4ea1e20` (the tool as fixed in review of #66, on top of `main` at `68e2dce`; run at `a0da6a5`, identical code before a test-only fix in #9 was rebased under it) |
| Node.js version | v22.23.5                                     |
| OS / machines   | Linux, single machine (loopback)             |
| Server address  | `127.0.0.1:5050`                             |

Re-run across two physical machines as part of #28; the scenario is unchanged, only `--host` differs.

## Setup

```sh
# Terminal 0: server, logging to the evidence file
node server/index.js --port 5050 --log-file evidence/duplicate-username/server.log

# Terminal 1: the whole scripted scenario
node tools/duplicate-name/index.js --all --port 5050 | tee evidence/duplicate-username/run.txt
```

The runner exits 0 only if every case passed, so it can also be run from CI. Individual cases: `--case sequential,race`. `--list` shows them all. `--name` picks the username the cases compete for; every case derives its variants from it.

D1–D5 and D6 were run against **one** server process, so `server.log` has a single `listening on` line and covers the whole run. D6 was run after the runner finished; its sessions start at `#17`.

## Steps

### D1: A second client is refused and retries on the same connection

This is the acceptance criterion of #7.

- **Initial conditions:** server running, nobody registered.
- **Steps:** client A registers `alice`. Client B connects and registers `alice`, then registers `alice-2` on the same connection.
- **Expected:** A is accepted. B is refused with `USERNAME_TAKEN`, carrying B's own request id, and the connection stays open. B's second attempt succeeds without reconnecting.
- **Observed:** as expected. B's reply was `error USERNAME_TAKEN` with `id 2` and the message `username "alice" is already taken`; the socket stayed open and `alice-2` was accepted on it.
- **Evidence:** `run.txt` (case `sequential`), `server.log`

### D2: Case and whitespace variants

- **Initial conditions:** `alice` registered by A.
- **Steps:** B tries `ALICE`, `AlIcE`, then `" alice"`, `"alice "` and `"al ice"`.
- **Expected:** usernames are unique case-insensitively (PROTOCOL.md §3), so `ALICE` and `AlIcE` are `USERNAME_TAKEN`. Space is not in the username character set at all (`^[A-Za-z0-9_-]{1,20}$`, §7), so the three whitespace variants are `INVALID_USERNAME` — the field-value check comes before the uniqueness check (§6.3, step 6 before step 7). The connection survives all five.
- **Observed:** as expected. `ALICE` and `AlIcE` → `USERNAME_TAKEN`; `" alice"`, `"alice "`, `"al ice"` → `INVALID_USERNAME`. Connection still open afterwards.
- **Evidence:** `run.txt` (case `variants`), `server.log`
- **Note:** the server never trims whitespace, so there is no way to smuggle in a second `alice` by padding it. A client that trimmed input before sending could mask this; ours does not.

### D3: Two or more clients racing for the same name

- **Initial conditions:** server running, `alice` free.
- **Steps:** eight connections each send `register alice` before any of them reads a reply, so all eight requests are in flight together.
- **Expected:** exactly one is accepted and the other seven get `USERNAME_TAKEN`. The server is single-threaded (DESIGN.md §2.3): each handler runs to completion, so the "is the name free? → take it" sequence cannot be interrupted part-way.
- **Observed:** 1 accepted (the connection whose request arrived first, `id 0`), 7 × `USERNAME_TAKEN`, no other replies. The server log shows all eight decisions within two consecutive milliseconds, the accepted one first:

  ```text
  14:30:32.160Z INFO  #5 alice (127.0.0.1:51008) registered
  14:30:32.160Z INFO  #6 (127.0.0.1:51012) register: error USERNAME_TAKEN "username \"alice\" is already taken"
  14:30:32.161Z INFO  #7 (127.0.0.1:51024) register: error USERNAME_TAKEN "username \"alice\" is already taken"
  …five more at 14:30:32.161Z…
  ```

- **Evidence:** `run.txt` (case `race`), `server.log`

### D4: The name is freed after a clean quit

- **Initial conditions:** `alice` registered by A.
- **Steps:** A sends `quit`; the server acknowledges and closes the connection. A new connection then registers `alice`.
- **Expected:** `alice` is free immediately. Cleanup runs from the socket's `close` event, which fires however the connection ended (server.js `#onClose`, step 3).
- **Observed:** as expected; the new connection was accepted. The log shows `disconnected: quit (clean)`.
- **Evidence:** `run.txt` (case `freedOnQuit`), `server.log`

### D5: The name is freed after an abrupt disconnect

- **Initial conditions:** `alice` registered by A.
- **Steps:** A's socket is reset (RST) with no `quit` and no FIN, as if the client process had been killed or the cable pulled. A new connection then registers `alice`.
- **Expected:** same as D4. This is the case #12 exists for: the name must not be held by a session that is already gone.
- **Observed:** as expected; the new connection was accepted.
- **Evidence:** `run.txt` (case `freedOnReset`), `server.log`
- **Note:** this is detected because the OS sends RST and the socket closes. A peer that vanishes *silently* (power loss, cable pulled with no RST) is not noticed until the heartbeat of #17 fires; that case belongs to #17 and #25, not here.

### D6: D1 as a user sees it, through the chat client

- **Initial conditions:** server running; client A connected as `alice`.
- **Steps:** start a second client with `--username alice`. Its keyboard input is piped in rather than typed, so the run is repeatable: `bob` (the answer to the "choose another username" prompt), then `/users`, then `/quit`:

  ```sh
  printf 'bob\n/users\n/quit\n' | node client/index.js --port 5050 --username alice
  ```

  Client A was started the same way with no commands, holding `alice` for about six seconds. Because the input is piped, B's whole session lasts about 0.1 s in the log; typing the same lines by hand gives the same output.
- **Expected:** the client reports that the name is taken and asks for another, on the same connection. The second name is accepted and `/users` lists both.
- **Observed:** exactly that:

  ```text
  Connected to multi-user-chat at 127.0.0.1:5050 (protocol version 1).
  username "alice" is already taken (USERNAME_TAKEN). Please choose another username.
  Registered as bob. Type /help for commands, /join <room> to start.
  *** Online (2): alice, bob
  ```

- **Evidence:** `client-a.txt`, `client-b.txt`, `server.log`

## Evidence files

| File             | Contents                                                         |
| ---------------- | ---------------------------------------------------------------- |
| `run.txt`        | Output of the scripted runner for D1–D5, with its PASS/FAIL lines |
| `server.log`     | Server log for the whole run (one server process), D1–D6         |
| `client-a.txt`   | Transcript of the client holding `alice` (D6)                    |
| `client-b.txt`   | Transcript of the client refused and retrying as `bob` (D6)      |

Screenshots are not used here: the scenario is scripted and the transcripts above are the complete, readable record. If the report wants a picture, take it of two side-by-side client terminals during D6.

## Related automated tests

The same behaviour is pinned by `node --test tests/register.test.js` (issue #7), which runs in CI on every push: duplicate rejection with retry, the eight-way race, every invalid-name shape, and the name being freed after both a clean quit and an RST. This scenario is the manual, evidence-producing counterpart required by the assignment.
