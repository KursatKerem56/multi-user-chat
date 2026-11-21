# Test scenario: error conditions

Issue #26. Required scenario from the assignment: _"Error conditions: disconnections, inaccessible servers, corrupted messages, or connection failures."_

For every case we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Screenshots and logs go in this folder and are named after the case ID (see [Evidence files](#evidence-files)).

> **Status: plan.** The cases below are ready to run once the client (#14–#16), the server (#6–#12) and the malformed-frame tool (#20) are merged. Error codes and message wording must be checked against `docs/PROTOCOL.md` (#3) before the run, and the "Observed" fields are filled in during the run.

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
- **Expected:** after the client's connect timeout (a few seconds, not the OS default of a minute or more), a clear "timed out" message, exit code non-zero.
- **Observed:** (record the time taken)
- **Evidence:** `E04-timeout.png`

## Registration

### E5: Invalid username

- **Initial conditions:** server running.
- **Steps:** start a client without `--username`. At the prompt, enter in turn: an empty name, a name with spaces (`a b`), a name longer than the protocol's limit, and a name with characters the protocol forbids. Then enter a valid name.
- **Expected:** for each invalid name the server answers `INVALID_USERNAME`, and the client shows the reason and asks again without disconnecting. The valid name is accepted.
- **Observed:**
- **Evidence:** `E05-invalid-username.png`

## Disconnection

### E6: Server stopped with clients connected

- **Initial conditions:** server running; three clients registered (alice, bob, carol); alice and bob in room `general`; carol idle.
- **Steps:** press `Ctrl+C` in the server terminal. Note the time. Check every client and its exit code.
- **Expected:** every client prints the server's shutdown notice (if the protocol sends one) or a clear "connection lost" message within a few seconds, then exits on its own. No client hangs or needs a second `Ctrl+C`. The server log shows a clean shutdown.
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

Uses the raw-frame tool from #20. The exact list of frames comes from #20 and `docs/PROTOCOL.md`; at a minimum it should cover:

| Sub-case | Frame sent                                                                              |
| -------- | --------------------------------------------------------------------------------------- |
| E8a      | Random bytes that are not a valid frame                                                 |
| E8b      | A length header larger than the protocol's maximum frame size                           |
| E8c      | A truncated frame (header promises more bytes than are sent), then the socket is closed |
| E8d      | A complete frame whose payload is not valid (bad encoding or syntax)                    |
| E8e      | A valid frame with an unknown message type                                              |

- **Initial conditions:** server running; two normal clients (alice, bob) registered and chatting in `general`.
- **Steps:** send each sub-case from the raw-frame tool. After each one, have alice send a message to `general`.
- **Expected:** for each sub-case the server either answers with a protocol error or closes only the offending connection, and logs what happened. It never crashes, never hangs, and does not affect other clients: bob still receives alice's message. Memory use does not grow for E8b (the server does not try to allocate the claimed size).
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
- **Steps:** in alice's client, type `/msg nobody hello`.
- **Expected:** the server answers with an error (for example a "user not found" code) and the client shows it. alice stays connected.
- **Observed:**
- **Evidence:** `E10-pm-unknown-user.png`

### E11: Leave a room you are not in

- **Initial conditions:** alice registered and in no rooms.
- **Steps:** type `/leave general`, then `/leave no-such-room`.
- **Expected:** for each, the server answers with an error (not a member / no such room) and the client shows it. alice stays connected.
- **Observed:**
- **Evidence:** `E11-leave-not-member.png`

### E12: Chat commands before registration

The normal client registers before it lets the user type commands, so this case uses the raw-frame tool (#20) to act as a misbehaving client.

- **Initial conditions:** server running.
- **Steps:** open a connection with the raw-frame tool and, without registering, send valid frames for: join a room, send a room message, send a private message, list users.
- **Expected:** the server rejects each request with a "not registered" error (or closes the connection, as `docs/PROTOCOL.md` specifies) and does not deliver any message to other clients.
- **Observed:**
- **Evidence:** `E12-before-registration.png`, raw-frame tool output

## Evidence files

| File             | Contents                                                        |
| ---------------- | --------------------------------------------------------------- |
| `Exx-<name>.png` | Screenshot for case `Exx`, showing the relevant terminals       |
| `Exx-server.log` | Server log captured during case `Exx`, where the case needs one |

Keep screenshots readable: a large terminal font, and the command and its exit code visible in the same screenshot.
