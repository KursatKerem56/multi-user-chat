# Test scenario: sudden termination of a client

Issue #25. Required scenario from the assignment: _"the sudden termination of a client."_ The server must keep running.

For every case we record the **initial conditions, steps, expected result and observed result**. Expected behaviour follows [`docs/DESIGN.md`](../../docs/DESIGN.md) sections 6.2 (cleanup) and 6.3 (disconnect scenarios).

Cases K1 to K4 are scripted with [`tools/client-kill/`](../../tools/client-kill/), because two of them cannot be done reliably by hand: K3 needs a client to die with half a message sent (on one machine a 60 KB message is sent in microseconds), and K4 needs five clients to die at the same moment while two others chat. The victims are real chat client processes (`client/index.js`); the runner kills them with real signals and checks the server's side through a watcher connection in the same room. K5 is run by hand.

## Results summary

| ID  | Case                                                   | Runner case   | Result                      |
| --- | ------------------------------------------------------ | ------------- | --------------------------- |
| K1  | An idle client is killed (`kill -9`; Task Manager)     | `kill9`       | PASS                        |
| K2  | The terminal of an idle client is closed               | `hangup`      | PASS                        |
| K3  | A client is killed in the middle of a long message     | `mid-message` | PASS                        |
| K4  | Five clients are killed at once while two others chat  | `several`     | PASS                        |
| K5  | The network adapter is disconnected (no FIN or RST)    | by hand       | PASS                        |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

| Item            | Value                                                                                   |
| --------------- | --------------------------------------------------------------------------------------- |
| Date            | 2026-11-26: K1 to K4 at 00:29 +03, K5 at 00:44 +03 (the logs' UTC times read 2026-11-25 21:29 and 21:44) |
| Tester(s)       | @mustafacocgun                                                                          |
| Commit          | K1 to K4: `81328f5`. K5: `288827e`, this branch with `main` at `f38863c` (#17's heartbeat) merged in |
| Node.js version | v22.22.1                                                                                |
| OS / machines   | One Windows PC, WSL2 (Linux 6.18.33.2-microsoft-standard-WSL2), single machine; in K5 bob ran in a separate network namespace |
| Server address  | `127.0.0.1:5050`; in K5 bob connected to `10.17.0.1:5050`                               |

## Setup

```sh
# Terminal 0: server, logging to the evidence file; stopped with Ctrl+C afterwards
node server/index.js --port 5050 --log-file evidence/client-kill/2026-11-26-server.log

# Terminal 1: cases K1-K4
node tools/client-kill/index.js --all > evidence/client-kill/2026-11-26-run.txt 2>&1
```

For every case the runner checks the four things the issue asks for, plus how the victim died:

- the victim was still running at the kill and died by the signal it was sent;
- **rooms notified:** a `left { user, reason: "disconnect" }` reaches the watcher after the kill;
- **username freed:** a new connection registers the victim's name;
- **server still up, other clients unaffected:** the watcher stays connected, and its `ping` gets `pong`. In K4 two more clients keep chatting.

The server log shows how each connection ended: `eof` means the server received FIN, `reset` that it received RST.

## Steps

### K1: An idle client is killed (`kill -9`)

- **Initial conditions:** server running; a watcher, `watch-killed`, in room `lab`.
- **Steps:** the runner starts a real client, `killed`, which joins `lab` and sits idle for 500 ms. Then it sends SIGKILL, which is what `kill -9` sends; on Windows, Task Manager's "End task" ends the process the same way, without warning.
- **Expected:** the dead client's operating system closes its socket, with FIN since nothing was left unread. On Windows itself (Node for Windows, not WSL2) it was RST instead: in @KursatKerem56's re-run of the runner at `8678f66`, reported in the PR #73 review, K1 and K3 logged `reset (abrupt)`, not `eof`. The server treats both the same way (see K4). The server cleans up as for any disconnect: `left` with reason `disconnect` to the room, the name freed, and it keeps running (DESIGN.md section 6.3, "Client process exits or is killed").
- **Observed:** as expected. From `2026-11-26-run.txt`:

  ```
  ok   SIGKILL to pid 155965 (killed): it exited by SIGKILL
  ok   the room was told: left { user: killed, reason: disconnect } (5 ms after the kill)
  ok   the name killed registers again
  ok   the server still answers: ping gets pong
  ```

  From `2026-11-26-server.log`:

  ```
  2026-11-25T21:29:38.039Z INFO  #2 killed (127.0.0.1:56288) disconnected: eof (abrupt) after 0.5 s (1 clients)
  ```

- **Evidence:** `2026-11-26-run.txt` (case `kill9`), `2026-11-26-server.log`

### K2: The terminal of an idle client is closed

- **Initial conditions:** server running; a watcher, `watch-hungup`, in `lab`.
- **Steps:** the runner starts a real client, `hungup`, which joins `lab` and sits idle for 500 ms. Then it sends SIGHUP, the signal a terminal sends to its programs when its window is closed. The chat client does not catch SIGHUP, so it dies at once. (Windows has no SIGHUP; there the runner reports this case as `SKIP`.)
- **Expected:** the same as K1.
- **Observed:** as expected:

  ```
  ok   SIGHUP to pid 155973 (hungup): it exited by SIGHUP
  ok   the room was told: left { user: hungup, reason: disconnect } (3 ms after the kill)
  ok   the name hungup registers again
  ok   the server still answers: ping gets pong
  ```

  ```
  2026-11-25T21:29:38.764Z INFO  #5 hungup (127.0.0.1:56320) disconnected: eof (abrupt) after 0.5 s (1 clients)
  ```

- **Evidence:** `2026-11-26-run.txt` (case `hangup`), `2026-11-26-server.log`

### K3: A client is killed in the middle of a long message

- **Initial conditions:** server running; a watcher, `watch-halfway`, in `lab`.
- **Steps:** `tools/client-kill/half-frame.js` registers `halfway`, joins `lab` and sends the first half of a `say` frame that carries 60 000 characters: 30 024 of its 60 048 bytes. Once those bytes are handed to the operating system it prints `ready`, and the runner sends SIGKILL.
- **Expected:** the server keeps the half frame in the session's decoder. When the connection closes, it discards the incomplete frame without processing it (DESIGN.md section 6.2), so no part of the message reaches the room. Then the usual cleanup.
- **Observed:** as expected:

  ```
  halfway: ready: sent 30024 of 60048 bytes
  ok   SIGKILL to pid 156030 (halfway): it exited by SIGKILL
  ok   the room was told: left { user: halfway, reason: disconnect } (3 ms after the kill)
  ok   the name halfway registers again
  ok   the server still answers: ping gets pong
  ok   the half message never reached the room
  ```

  ```
  2026-11-25T21:29:38.974Z INFO  #8 halfway (127.0.0.1:56348) discarded 30024 bytes of an incomplete frame
  2026-11-25T21:29:38.974Z INFO  #8 halfway (127.0.0.1:56348) disconnected: eof (abrupt) after 0.0 s (1 clients)
  ```

  The "never reached the room" check runs after the watcher's `ping` has been answered. The server sends in order, so anything it had relayed from `halfway` would have arrived before that `pong`.

- **Evidence:** `2026-11-26-run.txt` (case `mid-message`), `2026-11-26-server.log`

### K4: Five clients are killed at once while two others chat

- **Initial conditions:** server running; a watcher, `watch-several`, and two chatters, `chat1` and `chat2`, in `lab`.
- **Steps:** five real clients, `gone1` to `gone5`, join `lab`. `chat1` and `chat2` each send a message every 100 ms. After 300 ms of chat the runner sends SIGKILL to all five in one loop.
- **Expected:** each of the five is cleaned up on its own: five `left` notices to the room and five names freed. The chat between `chat1` and `chat2` goes on without a break.
- **Observed:** as expected. All five `exited by SIGKILL`, and the room was told about each of them 4 to 6 ms after the kill. Then:

  ```
  ok   chat1's messages still reach the room (10 in the 1000 ms after the room was told)
  ok   chat1's messages are accepted (10 ok, 0 error)
  ok   chat2's messages still reach the room (10 in the 1000 ms after the room was told)
  ok   chat2's messages are accepted (10 ok, 0 error)
  ok   neither chatter was disconnected
  ```

  All five names registered again, and the watcher's `ping` got `pong`. The server log:

  ```
  2026-11-25T21:29:39.588Z INFO  #17 gone5 (127.0.0.1:56428) disconnected: reset (abrupt) after 0.3 s (7 clients)
  2026-11-25T21:29:39.589Z INFO  #16 gone2 (127.0.0.1:56416) disconnected: reset (abrupt) after 0.3 s (6 clients)
  2026-11-25T21:29:39.590Z INFO  #15 gone4 (127.0.0.1:56402) disconnected: reset (abrupt) after 0.3 s (5 clients)
  2026-11-25T21:29:39.590Z INFO  #14 gone1 (127.0.0.1:56392) disconnected: reset (abrupt) after 0.3 s (4 clients)
  2026-11-25T21:29:39.590Z INFO  #13 gone3 (127.0.0.1:56382) disconnected: reset (abrupt) after 0.3 s (3 clients)
  ```

  **FIN or RST.** Here the server saw `reset` (RST), where K1 to K3 had `eof` (FIN). The five were killed while the chat was running, so each still had chat messages it had not read. A socket closed with unread data is ended with RST instead of FIN (DESIGN.md section 6.3: "FIN (or RST if unread data remained)"). Which of the two a run shows depends on whether a chat message had just arrived when the kill came; the server treats both the same way.

- **Evidence:** `2026-11-26-run.txt` (case `several`), `2026-11-26-server.log`

### K5: The network adapter is disconnected

A pulled cable sends neither FIN nor RST, so only the heartbeat of #17 can notice it. No VM was used: as in [`evidence/heartbeat/`](../heartbeat/README.md), which has the setup commands, bob's client ran in a separate Linux network namespace inside WSL2, `chatvm`, with its own virtual network adapter (`veth-vm`, 10.17.0.2). Taking that adapter down is the namespace's version of pulling a VM's cable. This run adds what the #17 run could not show: another member in the room when bob is dropped.

- **Initial conditions:** server at `288827e` with debug logging to `2026-11-26-k5-server.log`. alice, a real client kept running in the background with its output saved to `2026-11-26-k5-alice.txt`, in `lab`. bob, a real client in the namespace, in `lab`.
- **Steps:** bob sent `hello from behind the adapter`, which alice received. Then bob's adapter was taken down at 21:44:48 UTC (`sudo ip netns exec chatvm ip link set veth-vm down`), and nothing was typed afterwards. At 21:47:24 a new connection registered `bob`.
- **Expected:** no FIN or RST reaches the server. 15 s after bob's last data the server sends him a `ping`, and another one 15 s later; neither is answered, so 45 to 48 s after his last data it drops him with reason `heartbeat-timeout` (PROTOCOL.md section 5.3). alice is told that bob left, the name is free again, and bob's own client gives up after about 20 s.
- **Observed:** as expected. From `2026-11-26-k5-server.log`:

  ```
  2026-11-25T21:44:35.032Z DEBUG #2 bob (10.17.0.2:35126) <- say 77 B
  2026-11-25T21:44:50.598Z DEBUG #2 bob (10.17.0.2:35126) -> ping 19 B
  2026-11-25T21:45:05.620Z DEBUG #2 bob (10.17.0.2:35126) -> ping 19 B
  2026-11-25T21:45:20.639Z WARN  #2 bob (10.17.0.2:35126) sent nothing for 45.6 s and did not answer 2 pings, disconnecting
  2026-11-25T21:45:20.642Z DEBUG #1 alice (127.0.0.1:56792) -> left 67 B
  2026-11-25T21:45:20.642Z INFO  #2 bob (10.17.0.2:35126) disconnected: heartbeat-timeout (by the server) after 73.1 s (1 clients)
  2026-11-25T21:47:24.985Z INFO  #3 bob (127.0.0.1:52488) registered
  ```

  alice's view, from `2026-11-26-k5-alice.txt`:

  ```
  [00:44:35] [#lab] bob: hello from behind the adapter
  *** bob left #lab (disconnected)
  ```

  bob's terminal, from `2026-11-26-k5-bob.txt`:

  ```
  Connection lost: the server has not answered for 20.6 s (the network is down, or the server has frozen or lost power).
  ```

  bob's last data reached the server at 21:44:35, 13 s before the cable was pulled, and the server dropped him 45.6 s after that, about 32 s after the unplug. Each side gave up on its own: bob's client after 20.6 s without hearing from the server, the server after 45.6 s without hearing from bob. The server's last line reads `final stats: {..., "disconnects":{"heartbeat-timeout":1,"quit":2}}`.

  Clock check: the kernel's uptime was 15877.41 s at the server's start (21:41:30 UTC), 16075.73 s at the unplug (21:44:48) and 16231.98 s at the stop (21:47:25), the same steps as the wall clock (198 s and 355 s), so no clock step affected the timing.

- **Evidence:** `2026-11-26-k5-server.log`, `2026-11-26-k5-alice.txt`, `2026-11-26-k5-bob.txt` (bob's terminal as pasted by the tester, with the shell prompt lines left out)

## The same behaviour in the automated tests

- `tests/disconnect.test.js` (#12) pins it at the socket level: a client that closes without `quit` (FIN), one that resets (RST), one that dies in the middle of a frame, a client process killed mid-frame, and 20 clients killed at once.
- `tests/client-kill.test.js` runs this runner against a test server whenever the test suite runs, and checks that it reports FAIL when the room is never told, when the victim is gone before the kill, and when the chat stops after a mass kill.
- `tests/heartbeat.test.js` (#17) pins K5: "a client that stops answering gets 2 pings, then is dropped like any other disconnect".
