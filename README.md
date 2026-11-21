# multi-user-chat

Computer Networks course project 4: a multi-user chat over TCP with rooms, private messages and a custom application-level protocol, written in Node.js.

> **Status: work in progress.** Sections marked _TBD_ are filled in as the features they describe are merged (tracking issue #30). The wire protocol is specified in [`docs/PROTOCOL.md`](docs/PROTOCOL.md), and the server's concurrency model and state in [`docs/DESIGN.md`](docs/DESIGN.md).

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

| Option              | Default   | Description                                                                    |
| ------------------- | --------- | ------------------------------------------------------------------------------ |
| `--host <addr>`     | `0.0.0.0` | Interface to listen on. `0.0.0.0` accepts connections from other machines too. |
| `--port <n>`        | `5050`    | TCP port to listen on. `0` picks a free port.                                  |
| `--max-clients <n>` | `100`     | Connections accepted at once. Further clients are refused with `SERVER_FULL`.  |
| `--help`            |           | Show the options and exit.                                                     |

Examples:

```sh
# Listen on every interface, default port
npm run server

# Only accept connections from this machine, on port 6000
npm run server -- --host 127.0.0.1 --port 6000
```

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

Exit codes: `0` left normally (`/quit`, `Ctrl+C` or end of input), `1` could not connect or lost the connection, `2` invalid options.

The client also reads from a pipe, which is handy for scripted tests:

```sh
printf '/quit\n' | node client/index.js --username alice
```

### Chat commands

_TBD (#15): final list and exact syntax._ Planned commands:

| Command              | Description                                 |
| -------------------- | ------------------------------------------- |
| `<text>`             | Send `text` to the current room             |
| `/join <room>`       | Join (or create) a room and make it current |
| `/leave <room>`      | Leave a room                                |
| `/msg <user> <text>` | Send a private message                      |
| `/rooms`             | List rooms                                  |
| `/users`             | List online users                           |
| `/who <room>`        | List the members of a room                  |
| `/help`              | Show every command                          |
| `/quit`              | Leave the chat and close the connection     |

## Sample session

_TBD (#15): a real transcript of two clients chatting, copied from an actual run._

## Running the tests

```sh
npm test              # all unit and integration tests (node:test)
npm run lint          # ESLint
npm run format:check  # Prettier, without changing files
npm run check         # all three, exactly what CI runs on every PR
```

Test files live in `tests/` and are named `*.test.js`. To run a single file: `node --test tests/smoke.test.js`.

Manual test scenarios, with their initial conditions, steps, expected and observed results, are documented in `evidence/` (one folder per scenario).

## Helper tools

| Tool                 | Issue | Usage                                                                                                                       |
| -------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------- |
| Load generator       | #19   | _TBD_                                                                                                                       |
| Malformed-frame tool | #20   | `node tools/raw-frame/index.js --list` shows the cases; run them with `--case <ids>` or `--all` (`--help` for every option) |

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

_TBD (#28): results and notes from our multi-machine runs._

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
