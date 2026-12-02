# Test scenario: error conditions

Issue #26. Required scenario from the assignment: _"Error conditions: disconnections, inaccessible servers, corrupted messages, or connection failures."_

For every case we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Error codes and limits are taken from [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) and [`docs/DESIGN.md`](../../docs/DESIGN.md).

> **Status: run, all 14 cases PASS** (2026-12-02, single machine). The run is scripted with [`tools/error-run/`](../../tools/error-run/), which uses the real chat client (typing into its stdin), the raw-frame tool of #20 for frames the client cannot send, and server processes that it starts, stops with a real Ctrl+C and kills itself. Its transcripts, tool output and server logs are the evidence (see [Evidence files](#evidence-files)).

Related scenarios run by teammates, not repeated here: existing username (#24), sudden termination of a client (#25), dead-connection detection (#17).

## Results summary

| ID  | Case                                  | Group               | Result |
| --- | ------------------------------------- | ------------------- | ------ |
| E1  | Server not running                    | Inaccessible server | PASS   |
| E2  | Wrong port                            | Inaccessible server | PASS   |
| E3  | Unknown host name                     | Inaccessible server | PASS   |
| E4  | Unreachable host (timeout)            | Inaccessible server | PASS   |
| E5  | Invalid username                      | Registration        | PASS   |
| E6  | Server stopped with clients connected | Disconnection       | PASS   |
| E7  | Server process killed                 | Disconnection       | PASS   |
| E8  | Malformed and corrupted frames        | Corrupted messages  | PASS   |
| E9  | Unknown command                       | Invalid commands    | PASS   |
| E10 | Private message to an unknown user    | Invalid commands    | PASS   |
| E11 | Leave a room you are not in           | Invalid commands    | PASS   |
| E12 | Chat commands before registration     | Invalid commands    | PASS   |
| E13 | Message longer than the frame limit   | Invalid commands    | PASS   |
| E14 | Connection that never registers       | Registration        | PASS   |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

| Item            | Value                                                                  |
| --------------- | ---------------------------------------------------------------------- |
| Date            | 2026-12-02                                                             |
| Tester(s)       | @ismailkeremerkul                                                      |
| Commit          | `main` at `8da685b`, plus the runners added by #21 and this issue (#26) |
| Node.js version | v22.14.0                                                               |
| OS / machines   | Windows 11, single machine (loopback)                                  |
| Server address  | `127.0.0.1:5050` (E1, E2, E6, E7: a free port picked by the runner)    |

The clients print local time (UTC+3) and the server logs are in UTC.

## How the run was recorded

```sh
node tools/error-run/index.js --out evidence/errors --port 5050
```

The runner starts its own servers, so nothing else may be listening on port 5050. It prints every check with `ok` or `FAIL`, writes the same to `run.txt`, and exits 0 only if every case passed. `--skip E4,E14` leaves out the two slow cases (5 s and 30 s); `tests/error-run.test.js` runs the rest in CI.

- **Order.** The cases run in the order E1–E5, E9–E11, E8, E12–E14, E6, E7, because E11 needs alice in no room and E8 needs her in `general`, and E6 and E7 each end their server. The cases are described below in plan order.
- **One server for E2, E5 and E8–E14**, at `--log-level debug`, which logs every frame received (`<-`) and sent (`->`). That shows what the client did *not* send in E5 and E9. alice and bob stay connected from E9 to E13, bob in `general`.
- **E6 and E7** each start a fresh server with three clients.
- **Ctrl+C on Windows (E6).** Node cannot send SIGINT to another process on Windows: `kill('SIGINT')` ends it outright, which would turn E6 into E7. So the runner starts that server in its own hidden console and sends it a real console Ctrl+C event, the same event that pressing Ctrl+C in the server's window produces. On Linux and macOS it sends SIGINT. See `tools/error-run/server-process.js`.
- **Screenshots.** None: the transcripts show the command, everything the client printed and its exit code. If the report wants a picture, run a case by hand with the commands below.

## Checking the client's exit code

Several cases expect the client to exit with a non-zero code. Right after the client exits:

- bash / zsh: `echo $?`
- PowerShell: `$LASTEXITCODE`

Run the client with `node client/index.js …` rather than `npm run client` for these cases, so the exit code is the client's own and npm's error output does not clutter the screenshot.

## Inaccessible server

### E1: Server not running

- **Initial conditions:** no server running on the machine.
- **Steps:** `node client/index.js --host 127.0.0.1 --port 5050`, then check the exit code.
- **Expected:** a one-line message saying the server refused the connection (for example "connection refused: is the server running on 127.0.0.1:5050?"), no stack trace, exit code non-zero.
- **Observed:** as expected: `error: cannot connect to 127.0.0.1:59591: connection refused (is the server running, and is the port right?)`, exit code 1, no stack trace. (The runner used a free port with nothing on it rather than 5050.)
- **Evidence:** `E01-server-not-running.txt`

### E2: Wrong port

- **Initial conditions:** server running on port 5050.
- **Steps:** `node client/index.js --host 127.0.0.1 --port 5051`, then check the exit code.
- **Expected:** same as E1: a clear "connection refused" message naming port 5051, exit code non-zero. The server log shows no connection attempt.
- **Observed:** as expected: the same `connection refused` message naming the wrong port, exit code 1. `server.log` has no connection at that time.
- **Evidence:** `E02-wrong-port.txt`, `server.log`

### E3: Unknown host name

- **Initial conditions:** none.
- **Steps:** `node client/index.js --host no-such-host.invalid --port 5050`, then check the exit code.
- **Expected:** a clear message that the host name could not be resolved, no stack trace, exit code non-zero.
- **Observed:** as expected: `error: cannot connect to no-such-host.invalid:5050: unknown host "no-such-host.invalid" (check the spelling or use an IP address)`, exit code 1.
- **Evidence:** `E03-unknown-host.txt`

### E4: Unreachable host (timeout)

- **Initial conditions:** none. `10.255.255.1` is an address that normally drops packets, so the TCP handshake never completes.
- **Steps:** `node client/index.js --host 10.255.255.1 --port 5050`, time how long it takes, then check the exit code.
- **Expected:** after the client's 5-second connect timeout (specified in #14), not the OS default of a minute or more, the client prints a clear "timed out" message and exits with a non-zero code.
- **Observed:** as expected: after **5.1 s** in all (including starting Node.js), `error: cannot connect to 10.255.255.1:5050: timed out after 5 s (host unreachable, or a firewall is dropping the connection)`, exit code 1. On a network that answers for `10.255.255.1` with "host unreachable" the client would fail sooner, with a different message; that did not happen here.
- **Evidence:** `E04-timeout.txt`

## Registration

### E5: Invalid username

- **Initial conditions:** server running.
- **Steps:** start a client without `--username`. Usernames must match `^[A-Za-z0-9_-]{1,20}$`. At the prompt, enter in turn:
  - an empty name
  - `a b` (space)
  - `abcdefghijklmnopqrstu` (21 characters)
  - `ali$ce` (forbidden character)
  - `ömer` (non-ASCII)

  Then enter `alice_01`.

- **Expected:** for each invalid name the client shows the reason (`INVALID_USERNAME`) and asks again on the same connection. The client may reject a name locally before sending it, and the server log shows whether the request was sent. `alice_01` is accepted.
- **Observed:** as expected, with every invalid name refused **by the client, before sending**: `A username is required (1–20 letters, digits, _ or -).` for the empty name, and `"<name>" is not a valid username: use 1–20 letters, digits, _ or -.` for the other four. The client asked again each time on the same connection, then `Registered as alice_01.` The debug log shows exactly one `<- register` frame for this session, for `alice_01`. The server's own `INVALID_USERNAME` check is covered by #24 (D2) and `tests/register.test.js`.
- **Evidence:** `E05-invalid-username.txt`, `server.log`

## Disconnection

### E6: Server stopped with clients connected

- **Initial conditions:** server running; three clients registered (alice, bob, carol); alice and bob in room `general`; carol idle.
- **Steps:** press `Ctrl+C` in the server terminal. Note the time. Check every client and its exit code.
- **Expected:** the server sends a `shutdown` event to every client. Each client prints the shutdown notice with its reason within a few seconds, then exits on its own. No client hangs or needs a second `Ctrl+C`. The server log shows a clean shutdown.
- **Observed:** as expected. Every client printed `*** The server is shutting down: server stopping (SIGINT)` and then `Disconnected: the server has shut down.`, and exited on its own **33 ms** after the server logged `shutting down` (all three), with exit code 1. The log shows `shutting down … (3 clients connected)`, three `disconnected: shutdown (by the server)` lines, `server stopped` and the final counters.
- **Evidence:** `E06-client-alice.txt`, `E06-client-bob.txt`, `E06-client-carol.txt`, `E06-server.log`

### E7: Server process killed

- **Initial conditions:** as E6.
- **Steps:** kill the server process without letting it shut down:
  - Linux / macOS: `kill -9 <pid>`
  - Windows: `Stop-Process -Id <pid> -Force`

  Then, in alice's client, try to send a message.

- **Expected:** idle clients notice that the connection was closed or reset and exit with a "connection lost" message. Sending after the kill does not crash the client with a stack trace.
- **Observed:** as expected. The server was ended with `TerminateProcess`, what `Stop-Process -Force` does. The OS reset its connections, and all three clients printed `Connection lost: the connection was reset (the server may have crashed or been killed).` and exited with code 1 within 17–18 ms. alice typed `anyone there?` straight after the kill; the client reported the lost connection and exited, with no stack trace. The server log simply stops: no shutdown lines.
- **Evidence:** `E07-client-alice.txt`, `E07-client-bob.txt`, `E07-client-carol.txt`, `E07-server.log`

## Corrupted messages

### E8: Malformed and corrupted frames

Uses the raw-frame tool from #20. A frame is a 4-byte big-endian length followed by a UTF-8 JSON payload of 1 to 65 536 bytes. Framing errors close the connection; payload and request errors keep it open (PROTOCOL.md §6.1).

E8a–E8c each use a fresh connection. E8d–E8i are sent in order on **one** connection, to show that it stays open and in sync after each error.

E8d–E8g are sent before registering. They still get `MALFORMED` or `UNKNOWN_TYPE`, not `NOT_REGISTERED`, because the server checks the payload and the type before the session state (order of checks, PROTOCOL.md §6.3).

| Sub-case | Frame sent                                                                | Expected reply                                     | Connection   |
| -------- | ------------------------------------------------------------------------- | -------------------------------------------------- | ------------ |
| E8a      | Length header `00 00 00 00` (zero length)                                 | `error` `FRAME_TOO_LARGE`, `id: null`              | closed       |
| E8b      | Length header `00 10 00 00` (1 MiB), with no payload                      | `error` `FRAME_TOO_LARGE`, `id: null`              | closed       |
| E8c      | Header for 100 bytes, then only 10 bytes, then the tool closes the socket | none: the partial frame is discarded               | closed by us |
| E8d      | Valid header, payload `{"type":"register",` (invalid JSON)                | `error` `MALFORMED`                                | stays open   |
| E8e      | Valid header, payload bytes `ff fe fd` (invalid UTF-8)                    | `error` `MALFORMED`                                | stays open   |
| E8f      | Valid header, payload `[1,2,3]` (JSON but not an object)                  | `error` `MALFORMED`                                | stays open   |
| E8g      | Valid frame `{"type":"dance"}`                                            | `error` `UNKNOWN_TYPE`                             | stays open   |
| E8h      | A valid `register` frame                                                  | `ok`: the stream is still in sync after the errors | stays open   |
| E8i      | `{"type":"join"}` (missing `room`)                                        | `error` `BAD_REQUEST`                              | stays open   |

- **Initial conditions:** server running; two normal clients (alice, bob) registered and in room `general`.
- **Steps:** send each sub-case from the raw-frame tool. After each one, have alice send a message to `general`.
- **Expected:** each sub-case gets the reply in the table, and the server logs it. The server never crashes or hangs, and other clients are not affected: bob still receives alice's message after every sub-case. For E8b the server's memory use does not grow, because it rejects the frame from its header alone.
- **Observed:** as expected, every sub-case:
  - E8a: `error FRAME_TOO_LARGE id=null "frame length is 0"`, connection closed by the server.
  - E8b: `error FRAME_TOO_LARGE id=null "frame length 1048576 exceeds the limit of 65536"`, connection closed by the server 2 ms after the 4-byte header, before any payload was sent, so the server never buffers it. (Memory use was not measured separately.)
  - E8c: no reply; the tool closed the connection, and the server logged `discarded 14 bytes of an incomplete frame` (the 4-byte header and 10 payload bytes) before `disconnected: eof`.
  - E8d–E8f: `MALFORMED` (`payload is not valid JSON` / `… not valid UTF-8` / `… must be a JSON object`), connection open.
  - E8g: `UNKNOWN_TYPE "unknown request type \"dance\""`, connection open.
  - E8h: `ok id=1`: the stream was still in sync after four errors.
  - E8i: `BAD_REQUEST "\"join\" needs a string field \"room\""`, connection open.

  After each of the four tool runs, alice's message reached bob (`after zero-length`, `after huge-length`, `after truncated`, `after e8-sequence`), and the server kept running.
- **Evidence:** `E08-raw-frame.txt`, `server.log`, `client-alice.txt`, `client-bob.txt`

## Invalid commands

### E9: Unknown command

- **Initial conditions:** one registered client.
- **Steps:** type `/frobnicate`.
- **Expected:** the client says the command is unknown and suggests `/help`. Nothing is sent to the server (the server log shows no request).
- **Observed:** as expected: `error: unknown command "/frobnicate"; type /help for the list of commands`. The debug log has no frame from alice at that time.
- **Evidence:** `client-alice.txt` (section E9), `server.log`

### E10: Private message to an unknown user

- **Initial conditions:** alice registered; no user called `nobody`.
- **Steps:** in alice's client, type `/msg nobody hello`, then `/msg alice hi` (a message to yourself).
- **Expected:** the first is rejected with `NO_SUCH_USER`, the second with `INVALID_TARGET`. The client shows both errors, and alice stays connected.
- **Observed:** as expected: `error: no user called "nobody" is online (NO_SUCH_USER)`, then `error: you cannot send a private message to yourself (INVALID_TARGET)`. alice stayed connected.
- **Evidence:** `client-alice.txt` (section E10), `server.log`

### E11: Leave a room you are not in

- **Initial conditions:** alice and bob registered; bob is in `general`; alice is in no rooms.
- **Steps:** in alice's client, type `/leave general` (a room that exists), then `/leave nowhere` (a room that does not exist), then `/who nowhere`.
- **Expected:** both `/leave` commands are rejected with `NOT_IN_ROOM`. `/who nowhere` is rejected with `NO_SUCH_ROOM`. bob gets no `left` notice, and alice stays connected.
- **Observed:** as expected: `error: not in "general" (NOT_IN_ROOM)`, `error: not in "nowhere" (NOT_IN_ROOM)`, `error: no room called "nowhere" (NO_SUCH_ROOM)`. bob printed nothing, and alice stayed connected.
- **Evidence:** `client-alice.txt`, `client-bob.txt` (section E11), `server.log`

### E12: Chat commands before registration

The normal client registers before it lets the user type commands, so this case uses the raw-frame tool (#20) to act as a misbehaving client.

- **Initial conditions:** server running.
- **Steps:** open a connection with the raw-frame tool and, without registering, send valid frames for: join a room, send a room message, send a private message, list users.
- **Expected:** each request is rejected with `NOT_REGISTERED` and the connection stays open. No message reaches other clients. A `ping` on the same connection still gets `pong`.
- **Observed:** as expected: `join`, `say`, `pm` and `users` each got `error NOT_REGISTERED` with their own id (`register before sending "join"` etc.), the connection stayed open, and `ping` got `pong id=5`. bob printed nothing.
- **Evidence:** `E12-raw-frame.txt`, `server.log`

### E13: Message longer than the frame limit

- **Initial conditions:** bob registered (interactive client) and in `general`; no user called alice.
- **Steps:** pasting about 70 KB into a terminal is unreliable, especially on Windows, so the input is generated and piped into alice's client. The same command works in bash and PowerShell:

  ```sh
  node -e "console.log('/join general'); console.log('x'.repeat(70000)); console.log('after the long one'); console.log('/quit')" | node client/index.js --host 127.0.0.1 --port 5050 --username alice
  ```

  This needs the client to read commands from piped stdin, and to hold typed lines until registration has finished (#14, #15).

- **Expected:** alice's client refuses to send the 70,000-character line (over the 64 KiB frame limit) and explains that it is too long, instead of sending a frame the server would reject and losing the connection. bob receives `after the long one` from alice and nothing else. alice's client then quits with exit code 0.
- **Observed:** as expected: `error: message not sent: it is too long (message is 70048 bytes, the limit is 65536)`. bob received `[#general] alice: after the long one` and no other message from alice, and alice's client exited with code 0. The runner wrote the same four lines to the client's stdin as the command above, and the transcript shows `<70,000 × "x">` in place of the long line.
- **Evidence:** `E13-message-too-long.txt`, `client-bob.txt` (section E13)

### E14: Connection that never registers

- **Initial conditions:** server running.
- **Steps:** open a connection with the raw-frame tool (or `nc <host> 5050`) and send nothing. Time how long the connection stays open.
- **Expected:** the server sends `welcome` immediately, and closes the connection after `REGISTER_TIMEOUT` (30 s). The server log records the timeout.
- **Observed:** as expected: `welcome` was sent 1 ms after the connection opened (`-> welcome` in the debug log), and the server closed the connection after **30 005 ms**, logging `did not register within 30000 ms` and `disconnected: register-timeout (by the server) after 30.0 s`.
- **Evidence:** `E14-register-timeout.txt`, `server.log` (session `#15`)

## Evidence files

| File                       | Contents                                                                    |
| -------------------------- | --------------------------------------------------------------------------- |
| `run.txt`                  | Output of the runner: every check of E1–E14, with `ok` or `FAIL`            |
| `Exx-<name>.txt`           | Transcript of the client (command, typed lines `> `, output, exit code) or the raw-frame tool output for case `Exx` |
| `client-alice.txt`, `client-bob.txt` | The two clients that stay connected from E9 to E13, in sections by case |
| `server.log`               | Debug-level log of the server used for E2, E5 and E8–E14                    |
| `E06-*.txt`, `E06-server.log` | E6: the three clients and the server that was stopped with Ctrl+C        |
| `E07-*.txt`, `E07-server.log` | E7: the three clients and the server that was killed                     |
