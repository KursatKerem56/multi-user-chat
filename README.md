# multi-user-chat

Computer Networks course project 4: a multi-user chat over TCP with rooms, private messages and a custom application-level protocol, written in Node.js.

> **Status:** complete for the finished program. The wire protocol is specified in [`docs/PROTOCOL.md`](docs/PROTOCOL.md), and the server's concurrency model and state in [`docs/DESIGN.md`](docs/DESIGN.md).

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Starting the server](#starting-the-server)
- [Starting the client](#starting-the-client)
- [Sample session](#sample-session)
- [Running the tests](#running-the-tests)
- [Helper tools](#helper-tools)
- [Running across several machines](#running-across-several-machines)
- [Repository layout](#repository-layout)

## Requirements

| Requirement | Notes                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------- |
| Node.js 22+ | Developed on Node 24 LTS; CI tests Node 22 and 24. Check with `node --version`.               |
| npm         | Ships with Node.js. Only needed to install the dev tools (ESLint, Prettier).                  |
| OS          | Windows, macOS and Linux. The chat uses only Node's built-in `node:net`, so no native builds. |
| Network     | TCP port 5050 (default) must be reachable from the clients. See [Firewalls](#firewalls).      |
| Optional    | [Wireshark](https://www.wireshark.org/) to inspect the protocol on the wire (issue #29).      |

The server and client have no runtime dependencies. `npm install` only installs the dev tools used for linting, formatting and CI.

## Installation

```sh
git clone https://github.com/KursatKerem56/multi-user-chat.git
cd multi-user-chat
npm install
```

## Starting the server

```sh
npm run server -- [options]
# or
node server/index.js [options]
```

| Option                 | Default   | Description                                                                                                                           |
| ---------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <addr>`        | `0.0.0.0` | Interface to listen on. `0.0.0.0` accepts connections from other machines too.                                                        |
| `--port <n>`           | `5050`    | TCP port to listen on. `0` picks a free port.                                                                                         |
| `--max-clients <n>`    | `100`     | Connections accepted at once. Further clients are refused with `SERVER_FULL`.                                                         |
| `--log-file <path>`    |           | Also append every log line to this file (created if it does not exist).                                                               |
| `--log-level <level>`  | `info`    | `debug`, `info`, `warn` or `error`. `debug` adds a line for every frame sent and received, with its type and size.                    |
| `--stats-interval <s>` | `0`       | Log the counters (clients, frames, bytes, relayed messages, disconnects) every _s_ seconds. `0` logs them only when the server stops. |
| `--help`               |           | Show the options and exit.                                                                                                            |

Examples:

```sh
# Listen on every interface, default port
npm run server

# Only accept connections from this machine, on port 6000
npm run server -- --host 127.0.0.1 --port 6000

# Keep a log file for test evidence, with a line for every frame
npm run server -- --port 5050 --log-file server.log --log-level debug
```

The log file gets the same lines as the console. It is appended to, so earlier runs stay in it: each run starts with its `listening on` line and, after `Ctrl+C`, ends with `final stats`.

Stop the server with `Ctrl+C`. It sends a `shutdown` notice to every connected client and closes their connections, forcing any that are still open after 2 s. Each client prints the notice and exits.

## Starting the client

```sh
npm run client -- [options]
# or
node client/index.js [options]
```

| Option              | Default     | Description                                                              |
| ------------------- | ----------- | ------------------------------------------------------------------------ |
| `--host <addr>`     | `127.0.0.1` | Server hostname or IP address.                                           |
| `--port <n>`        | `5050`      | Server TCP port.                                                         |
| `--username <name>` | _(prompt)_  | Username to register. The client asks for one if it is missing or taken. |
| `--help`            |             | Show the options and exit.                                               |

Examples:

```sh
# Server on the same machine; the client asks for a username
npm run client

# Server on another machine in the LAN
npm run client -- --host 192.168.1.20 --port 5050 --username alice
```

Usernames are 1–20 letters, digits, `_` or `-`, and are not case-sensitive (`Alice` and `alice` are the same user). If the name is invalid or already taken, the client says why and asks again on the same connection.

If the server cannot be reached, the client prints one line saying why, and exits with code 1:

| Situation                             | Message (abridged)                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| Server not running, or wrong port     | `connection refused (is the server running, and is the port right?)`               |
| Host name does not exist              | `unknown host "…" (check the spelling or use an IP address)`                       |
| No answer within 5 s                  | `timed out after 5 s (host unreachable, or a firewall is dropping the connection)` |
| Server at its `--max-clients` limit   | `refused the connection: the server is full`                                       |
| Something else listening on that port | `no chat server answered within 5 s (is this the right port?)`                     |

Exit codes: `0` left normally (`/quit`, `Ctrl+C` or end of input), `1` could not connect or lost the connection, `2` invalid options, `130` a second `Ctrl+C` while leaving (forced exit).

The client also reads from a pipe, which is handy for scripted tests:

```sh
printf '/quit\n' | node client/index.js --username alice
```

### When the connection is lost

If the connection ends without `/quit`, the client says why and exits with code 1. It never hangs.

| What happened                                      | What the client prints                                                                    | How soon          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------- |
| Server stopped with `Ctrl+C`                       | `*** The server is shutting down: …` then `Disconnected: the server has shut down.`       | at once           |
| Server crashed or was killed                       | `Connection lost: the connection was reset (the server may have crashed or been killed).` | at once           |
| Server closed the connection without a notice      | `Connection lost: the server closed the connection.`                                      | at once           |
| Server frozen, powered off or network cable pulled | `Connection lost: the server has not answered for 20 s (…)`                               | within about 20 s |

The last case sends no TCP packet at all, so the client cannot see it directly (the half-open connection problem, `docs/DESIGN.md` §6.3). Instead, after 15 s with nothing from the server, the client sends a `ping`. If there is no `pong` within 5 s, the connection counts as lost. While messages are flowing, no pings are sent.

The client does not reconnect automatically. Start it again once the server is back.

### Chat commands

| Command              | Description                                                      |
| -------------------- | ---------------------------------------------------------------- |
| `<text>`             | Send `text` to your current room                                 |
| `/join <room>`       | Join a room (created if new) and make it your current room       |
| `/leave [room]`      | Leave a room (default: your current room)                        |
| `/msg <user> <text>` | Send a private message                                           |
| `/rooms`             | List all rooms and how many members they have                    |
| `/users`             | List everyone online                                             |
| `/who [room]`        | List the members of a room (default: your current room)          |
| `/help`              | Show every command                                               |
| `/quit`              | Leave the chat and close the connection (`Ctrl+C` does the same) |

- Room names are 1–32 letters, digits, `_` or `-`, may be written with or without `#`, and are not case-sensitive.
- You can be in several rooms (up to 10). Plain text goes to your **current room**, shown in the prompt (`[#general] > `). `/join` on a room you are already in just makes it current again.
- Start a line with `//` to send text that begins with `/` (`//etc/hosts` sends `/etc/hosts`).
- Incoming messages appear as soon as they arrive, above the line you are typing.
- A message may be several KB long. One over the protocol's 64 KiB limit is refused before it is sent, with an error, and you stay connected.
- Text from other users is made safe to print: control characters (terminal escape codes, carriage returns) and Unicode direction overrides are shown as `?`. A message may span several lines, but its continuation lines are indented, so it can never look like a separate message, PM or notice.

Output looks like this:

```
[14:05:09] [#general] alice: hello                       room message (time from the server's clock)
[14:05:12] [PM from bob] are you coming?                 private message to you
[14:05:15] [PM to bob] yes                               private message you sent
*** carol joined #general                                notices start with ***
error: no user called "nobody" is online (NO_SUCH_USER)  errors go to stderr
```

## Sample session

Two clients against a local server. The output lines are from a real run. alice's part is shown as it looks in a terminal, with her prompts and typed commands added. bob's input was piped in, so his commands are not shown.

alice:

```
$ node client/index.js --username alice
Connected to multi-user-chat at 127.0.0.1:5050 (protocol version 1).
Registered as alice. Type /help for commands, /join <room> to start.
> /join #general
*** You joined #general. Members (2): bob, alice
[#general] > hello bob
[17:58:42] [#general] alice: hello bob
[17:58:42] [PM from bob] hi alice, it's bob
*** bob left #general (disconnected)
[#general] > /rooms
*** Rooms (1): #general (1)
[#general] > /users
*** Online (1): alice
[#general] > /quit
```

bob:

```
Connected to multi-user-chat at 127.0.0.1:5050 (protocol version 1).
Registered as bob. Type /help for commands, /join <room> to start.
*** You joined #general. Members (1): bob
*** alice joined #general
[17:58:42] [#general] alice: hello bob
[17:58:42] [PM to alice] hi alice, it's bob
*** Members of #general (2): bob, alice
```

## Running the tests

```sh
npm test              # all unit and integration tests (node:test)
npm run lint          # ESLint
npm run format:check  # Prettier, without changing files
npm run check         # all three, exactly what CI runs on every PR
```

Test files live in `tests/` and are named `*.test.js`. To run a single file: `node --test tests/smoke.test.js`.

### Test scenarios and evidence

The test scenarios the assignment requires are written up in `evidence/`, one folder per scenario. Each folder's `README.md` gives the initial conditions, steps, expected and observed results of every case, and the logs, transcripts or captures that back them up.

| Folder                         | Scenario                                                                                           | Issue | How it is run                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------- |
| `evidence/normal/`             | Normal operation, five users                                                                       | #21   | `node tools/normal-run/index.js --out evidence/normal`      |
| `evidence/concurrent/`         | Several users sending at the same time                                                             | #22   | `bash evidence/concurrent/run.sh` (Linux)                   |
| `evidence/long/`               | Long messages and message boundaries                                                               | #23   | `bash evidence/long/run.sh` (Linux)                         |
| `evidence/duplicate-username/` | Connecting with a username already in use                                                          | #24   | `node tools/duplicate-name/index.js --all`                  |
| `evidence/client-kill/`        | A client killed without quitting                                                                   | #25   | `node tools/client-kill/index.js --all`                     |
| `evidence/errors/`             | Error conditions: unreachable server, server stopped or killed, corrupted frames, invalid commands | #26   | `node tools/error-run/index.js --out evidence/errors`       |
| `evidence/scale/`              | Load and scale variation: 5 to 100 clients, five loads                                             | #27   | `bash evidence/scale/run.sh` (Linux, about 15 minutes)      |
| `evidence/multi-machine/`      | The chat across machines: server in an Ubuntu VM, clients on Windows, WSL2 and a Kali VM           | #28   | on several machines, see the folder's README                |
| `evidence/heartbeat/`          | A client whose network adapter is turned off                                                       | #17   | by hand, see the folder's README                            |
| `evidence/pcap/`               | Wireshark captures of the protocol                                                                 | #29   | `unshare -rn bash tools/pcap/capture.sh <scenario>` (Linux) |

The three `run.sh` scripts and `tools/error-run` start their own servers. The other runners need one already running (`node server/index.js --port 5050 --log-file <folder>/server.log`). The folder's README gives the exact commands.

## Helper tools

The Node.js tools take `--help`. Unless noted, they need a running server and accept `--host` and `--port` (default `127.0.0.1:5050`).

| Tool                     | Issue | Usage                                                                                                                       |
| ------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------- |
| Load generator           | #19   | `node tools/load/index.js [options]`, see [Load generator](#load-generator)                                                 |
| Malformed-frame tool     | #20   | `node tools/raw-frame/index.js --list` shows the cases; run them with `--case <ids>` or `--all` (`--help` for every option) |
| Normal-operation runner  | #21   | `node tools/normal-run/index.js --out <dir>`: five real clients, steps N1–N13                                               |
| Duplicate-username cases | #24   | `node tools/duplicate-name/index.js --all` (`--list` shows the cases)                                                       |
| Client-kill cases        | #25   | `node tools/client-kill/index.js --all` (`--list` shows the cases)                                                          |
| Error-conditions runner  | #26   | `node tools/error-run/index.js --out <dir>`: cases E1–E14. Starts, stops and kills its own servers, so needs none running   |
| Packet captures          | #29   | `unshare -rn bash tools/pcap/capture.sh <scenario>`. Linux only, no sudo needed; see `evidence/pcap/README.md`              |
| Report builder           | #39   | `npm run report` builds `docs/report.pdf`; needs Chrome or Edge. See [`tools/report/README.md`](tools/report/README.md)     |

### Load generator

Spawns bot clients against a running server. Each bot registers and joins a room; once all have joined, they all send. The generator checks every delivery and prints one CSV row (header and row on stdout, everything else on stderr).

```sh
node server/index.js --port 5050            # terminal 1
node tools/load/index.js --clients 10 --messages 200 --size 100 --out results.csv   # terminal 2
```

| Option             | Default     | Description                                                                               |
| ------------------ | ----------- | ----------------------------------------------------------------------------------------- |
| `--host <addr>`    | `127.0.0.1` | Server address.                                                                           |
| `--port <n>`       | `5050`      | Server port.                                                                              |
| `--clients <n>`    | `5`         | Bot clients. The server's `--max-clients` must allow them.                                |
| `--rooms <n>`      | `1`         | Rooms; bots are dealt to them in turn.                                                    |
| `--messages <n>`   | `100`       | Messages each bot sends.                                                                  |
| `--size <bytes>`   | `100`       | Size of each message text (ASCII), at least 48. The JSON frame around it adds more.       |
| `--rate <n>`       | `0`         | Messages per second for each bot. `0` sends with no delay.                                |
| `--timeout <s>`    | `10`        | Stop waiting after this long with no progress; what has not arrived counts as lost.       |
| `--server-pid <n>` |             | Also record the server's CPU and memory. Linux only, with the server on the same machine. |
| `--out <file>`     |             | Append the row to this file. A new file gets the header first.                            |

To find the server's PID, start it with `node server/index.js` (not `npm run server`) and run `pgrep -f server/index.js`.

Exit status: `0` clean run; `1` the run failed (no row), or something was lost, corrupted, duplicated, reordered, refused or disconnected (the row is still written); `2` bad options; `130` interrupted.

| CSV column              | Meaning                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `sent`                  | `say` requests written.                                                                                  |
| `expected`              | Deliveries those should cause: one per room member, the sender included.                                 |
| `received`              | Expected deliveries that arrived intact, each counted once.                                              |
| `lost`                  | `expected - received`. Includes deliveries that arrived corrupted.                                       |
| `corrupted`             | `message` events whose text, sender or room is not what was sent.                                        |
| `duplicated`            | Extra copies of a delivery.                                                                              |
| `out_of_order`          | Deliveries that arrived after a later message from the same sender.                                      |
| `error_replies`         | `error` replies to `say`.                                                                                |
| `disconnects`           | Bots whose connection ended during the run.                                                              |
| `duration_s`            | From the start of sending to the last delivery.                                                          |
| `latency_*_ms`          | From just before the sender writes the `say` to a member decoding the `message`: min, mean, p95 and max. |
| `throughput_msg_s`      | `received / duration_s` (deliveries per second, not `say` requests per second).                          |
| `throughput_bytes_s`    | Bytes of those delivered frames (header and JSON, without TCP/IP headers) per second.                    |
| `generator_cpu_percent` | CPU used by the load generator while the run lasted; 100 is one core.                                    |
| `server_cpu_percent`    | Average CPU of `--server-pid` over the same time.                                                        |
| `server_rss_max_mb`     | Largest resident memory of `--server-pid` seen (sampled every 200 ms).                                   |

When reading results:

- Both ends of a latency are timed by one monotonic clock in the generator, so no clock synchronisation is needed. The latency includes time spent in the generator itself.
- All bots share one Node.js thread. If `generator_cpu_percent` is near 100, the generator may be the bottleneck, so the numbers do not show the server's limit.
- A run that lasts well under a second gives noisy throughput and CPU figures. Send more messages for measurements.

## Running across several machines

1. Put every machine on the same network (same Wi-Fi or a phone hotspot). Campus and guest Wi-Fi often block traffic between devices ("client isolation"), so a hotspot is the most reliable choice.
2. On the server machine, find its IPv4 address:
   - Windows: `ipconfig` (look for "IPv4 Address")
   - macOS: `ipconfig getifaddr en0`
   - Linux: `ip -4 addr` or `hostname -I`
3. Start the server listening on all interfaces (the default): `npm run server -- --port 5050`
4. Allow inbound TCP on that port in the server's firewall (see [Firewalls](#firewalls)).
5. From each client machine, check that the port is reachable, then start the client:
   - Windows (PowerShell): `Test-NetConnection 192.168.1.20 -Port 5050`
   - macOS / Linux: `nc -vz 192.168.1.20 5050`
   - Then: `npm run client -- --host 192.168.1.20 --port 5050`

We ran this on 2026-12-03 with the server in an Ubuntu VM and clients on a Windows PC, in WSL2 and in a Kali VM; the PC and both VMs (on bridged adapters) were on one phone hotspot. The normal-operation steps passed from two client machines, the malformed-frame cases passed from the Kali VM while alice's messages kept reaching bob, and the latency runs lost no messages. Both VMs ran on that same PC, and a ping showed the PC's traffic to the server VM never left the PC. Logs, screenshots and the latency table are in [`evidence/multi-machine/`](evidence/multi-machine/README.md).

### Firewalls

- **Windows:** the first time Node listens, Windows Defender Firewall asks whether to allow it. Tick **Private networks**. To add a rule by hand, run this in an administrator PowerShell:
  `New-NetFirewallRule -DisplayName "multi-user-chat 5050" -Direction Inbound -Protocol TCP -LocalPort 5050 -Action Allow`
- **macOS:** if the application firewall is on, allow incoming connections for `node` when prompted (System Settings → Network → Firewall → Options).
- **Linux:** with `ufw`, run `sudo ufw allow 5050/tcp`. With `firewalld`, run `sudo firewall-cmd --permanent --add-port=5050/tcp && sudo firewall-cmd --reload`. Without `--permanent`, the rule is lost at the next reload or reboot.

If the network itself blocks traffic, run the server and all clients on one machine (`--host 127.0.0.1`) or in VMs on a host-only network.

## Repository layout

| Path        | Contents                                                          |
| ----------- | ----------------------------------------------------------------- |
| `server/`   | Chat server (`server/index.js` is the entry point)                |
| `client/`   | Command-line chat client (`client/index.js` is the entry point)   |
| `common/`   | Code shared by server and client: protocol, framing codec, config |
| `tests/`    | Unit and integration tests (`*.test.js`)                          |
| `tools/`    | Load generator, malformed-frame sender and other helper scripts   |
| `docs/`     | `PROTOCOL.md`, `DESIGN.md`, diagrams, the report                  |
| `evidence/` | Test evidence: logs, CSVs, graphs, screenshots, packet captures   |

See [CONTRIBUTING.md](CONTRIBUTING.md) for the branch/PR workflow and code style.
