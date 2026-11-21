# Test scenario: error conditions

Issue #26. Required scenario from the assignment: _"Error conditions: disconnections, inaccessible servers, corrupted messages, or connection failures."_

For every case we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Screenshots and logs go in this folder and are named after the case ID (see [Evidence files](#evidence-files)).

> **Status: plan.** The cases below are ready to run once the client (#14–#16), the server (#6–#12) and the malformed-frame tool (#20) are merged. Error codes and limits are taken from [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) and [`docs/DESIGN.md`](../../docs/DESIGN.md). The "Observed" fields are filled in during the run.

Related scenarios run by teammates, not repeated here: existing username (#24), sudden termination of a client (#25), dead-connection detection (#17).

## Results summary

| ID  | Case                                  | Group               | Result |
| --- | ------------------------------------- | ------------------- | ------ |
| E1  | Server not running                    | Inaccessible server | –      |
| E2  | Wrong port                            | Inaccessible server | –      |
| E3  | Unknown host name                     | Inaccessible server | –      |
| E4  | Unreachable host (timeout)            | Inaccessible server | –      |
| E5  | Invalid username                      | Registration        | –      |
| E6  | Server stopped with clients connected | Disconnection       | –      |
| E7  | Server process killed                 | Disconnection       | –      |
| E8  | Malformed and corrupted frames        | Corrupted messages  | –      |
| E9  | Unknown command                       | Invalid commands    | –      |
| E10 | Private message to an unknown user    | Invalid commands    | –      |
| E11 | Leave a room you are not in           | Invalid commands    | –      |
| E12 | Chat commands before registration     | Invalid commands    | –      |
| E13 | Message longer than the frame limit   | Invalid commands    | –      |
| E14 | Connection that never registers       | Registration        | –      |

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
- **Observed:**
- **Evidence:** `E01-server-not-running.png`

### E2: Wrong port

- **Initial conditions:** server running on port 5050.
- **Steps:** `node client/index.js --host 127.0.0.1 --port 5051`, then check the exit code.
- **Expected:** same as E1: a clear "connection refused" message naming port 5051, exit code non-zero. The server log shows no connection attempt.
- **Observed:**
- **Evidence:** `E02-wrong-port.png`

### E3: Unknown host name

- **Initial conditions:** none.
- **Steps:** `node client/index.js --host no-such-host.invalid --port 5050`, then check the exit code.
- **Expected:** a clear message that the host name could not be resolved, no stack trace, exit code non-zero.
- **Observed:**
- **Evidence:** `E03-unknown-host.png`

### E4: Unreachable host (timeout)

- **Initial conditions:** none. `10.255.255.1` is an address that normally drops packets, so the TCP handshake never completes.
- **Steps:** `node client/index.js --host 10.255.255.1 --port 5050`, time how long it takes, then check the exit code.
- **Expected:** after the client's 5-second connect timeout (specified in #14), not the OS default of a minute or more, the client prints a clear "timed out" message and exits with a non-zero code.
- **Observed:** (record the time taken)
- **Evidence:** `E04-timeout.png`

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
- **Observed:**
- **Evidence:** `E05-invalid-username.png`

## Disconnection

### E6: Server stopped with clients connected

- **Initial conditions:** server running; three clients registered (alice, bob, carol); alice and bob in room `general`; carol idle.
- **Steps:** press `Ctrl+C` in the server terminal. Note the time. Check every client and its exit code.
- **Expected:** the server sends a `shutdown` event to every client. Each client prints the shutdown notice with its reason within a few seconds, then exits on its own. No client hangs or needs a second `Ctrl+C`. The server log shows a clean shutdown.
- **Observed:** (record how many seconds each client took)
- **Evidence:** `E06-server-stopped.png`, `E06-server.log`

### E7: Server process killed

- **Initial conditions:** as E6.
- **Steps:** kill the server process without letting it shut down:
  - Linux / macOS: `kill -9 <pid>`
  - Windows: `Stop-Process -Id <pid> -Force`

  Then, in alice's client, try to send a message.

- **Expected:** idle clients notice that the connection was closed or reset and exit with a "connection lost" message. Sending after the kill does not crash the client with a stack trace.
- **Observed:**
- **Evidence:** `E07-server-killed.png`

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
- **Observed:** (one line per sub-case)
- **Evidence:** `E08-malformed-frames.png`, `E08-server.log`, and the raw-frame tool output

## Invalid commands

### E9: Unknown command

- **Initial conditions:** one registered client.
- **Steps:** type `/frobnicate`.
- **Expected:** the client says the command is unknown and suggests `/help`. Nothing is sent to the server (the server log shows no request).
- **Observed:**
- **Evidence:** `E09-unknown-command.png`

### E10: Private message to an unknown user

- **Initial conditions:** alice registered; no user called `nobody`.
- **Steps:** in alice's client, type `/msg nobody hello`, then `/msg alice hi` (a message to yourself).
- **Expected:** the first is rejected with `NO_SUCH_USER`, the second with `INVALID_TARGET`. The client shows both errors, and alice stays connected.
- **Observed:**
- **Evidence:** `E10-pm-errors.png`

### E11: Leave a room you are not in

- **Initial conditions:** alice and bob registered; bob is in `general`; alice is in no rooms.
- **Steps:** in alice's client, type `/leave general` (a room that exists), then `/leave nowhere` (a room that does not exist), then `/who nowhere`.
- **Expected:** both `/leave` commands are rejected with `NOT_IN_ROOM`. `/who nowhere` is rejected with `NO_SUCH_ROOM`. bob gets no `left` notice, and alice stays connected.
- **Observed:**
- **Evidence:** `E11-leave-not-member.png`

### E12: Chat commands before registration

The normal client registers before it lets the user type commands, so this case uses the raw-frame tool (#20) to act as a misbehaving client.

- **Initial conditions:** server running.
- **Steps:** open a connection with the raw-frame tool and, without registering, send valid frames for: join a room, send a room message, send a private message, list users.
- **Expected:** each request is rejected with `NOT_REGISTERED` and the connection stays open. No message reaches other clients. A `ping` on the same connection still gets `pong`.
- **Observed:**
- **Evidence:** `E12-before-registration.png`, raw-frame tool output

### E13: Message longer than the frame limit

- **Initial conditions:** bob registered (interactive client) and in `general`; no user called alice.
- **Steps:** pasting about 70 KB into a terminal is unreliable, especially on Windows, so the input is generated and piped into alice's client. The same command works in bash and PowerShell:

  ```sh
  node -e "console.log('/join general'); console.log('x'.repeat(70000)); console.log('after the long one'); console.log('/quit')" | node client/index.js --host 127.0.0.1 --port 5050 --username alice
  ```

  This needs the client to read commands from piped stdin, and to hold typed lines until registration has finished (#14, #15).

- **Expected:** alice's client refuses to send the 70,000-character line (over the 64 KiB frame limit) and explains that it is too long, instead of sending a frame the server would reject and losing the connection. bob receives `after the long one` from alice and nothing else. alice's client then quits with exit code 0.
- **Observed:**
- **Evidence:** `E13-message-too-long.png`

### E14: Connection that never registers

- **Initial conditions:** server running.
- **Steps:** open a connection with the raw-frame tool (or `nc <host> 5050`) and send nothing. Time how long the connection stays open.
- **Expected:** the server sends `welcome` immediately, and closes the connection after `REGISTER_TIMEOUT` (30 s). The server log records the timeout.
- **Observed:** (record the time until close)
- **Evidence:** `E14-register-timeout.png`, `E14-server.log`

## Evidence files

| File             | Contents                                                        |
| ---------------- | --------------------------------------------------------------- |
| `Exx-<name>.png` | Screenshot for case `Exx`, showing the relevant terminals       |
| `Exx-server.log` | Server log captured during case `Exx`, where the case needs one |

Keep screenshots readable: a large terminal font, and the command and its exit code visible in the same screenshot.
