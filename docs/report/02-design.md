# 2. Design

The system is a classic client–server chat: one server process holds all state, and each user runs a command-line client that keeps one TCP connection to it. Clients never talk to each other directly; every room message and private message is relayed by the server. This section describes the setup, the components, the application-level protocol and the life of a session. The reasons behind the main choices are in §3.

## 2.1 Topology and setup

```mermaid
flowchart LR
    subgraph A["Machine A: server"]
        S["node server/index.js<br/>listens on 0.0.0.0:5050"]
        W["Wireshark<br/>(capture on the LAN interface)"]
    end
    subgraph B["Machine B: clients"]
        C1["client alice<br/>ephemeral port"]
        C2["client bob<br/>ephemeral port"]
    end
    subgraph C["Machine C: client"]
        C3["client carol<br/>ephemeral port"]
    end
    C1 -- "TCP" --- S
    C2 -- "TCP" --- S
    C3 -- "TCP" --- S
```

_Figure 2.1: Test and demo topology. All machines are on one local network (a phone hotspot we control); the load generator (`tools/load/`) runs on B or C in place of the interactive clients._

| Machine | Role                                   | IP address | Port                        |
| ------- | -------------------------------------- | ---------- | --------------------------- |
| A       | Server, Wireshark                      | _(#28)_    | TCP 5050 (listening)        |
| B       | Clients `alice`, `bob`; load generator | _(#28)_    | ephemeral, chosen by the OS |
| C       | Client `carol`; malformed-frame tool   | _(#28)_    | ephemeral, chosen by the OS |

The server listens on every interface (`0.0.0.0`) on TCP port **5050** by default (`--host`, `--port`), and accepts up to 100 clients at once (`--max-clients`, at most 2 000). Each client opens a connection with `--host <A> --port 5050`, so a session is identified on the wire by the 4-tuple _(client IP, ephemeral port, server IP, 5050)_. Several clients on one machine are distinguished by their ephemeral ports alone.

The scenarios that need no second machine — duplicate usernames, malformed frames, unit and integration tests — were also run on a single machine over loopback (`127.0.0.1`). The dead-connection test (#17) needed a link that could disappear without a FIN or RST, so it used a separate network namespace inside WSL2 whose virtual adapter (`10.17.0.2`) was taken down (`evidence/heartbeat/`).

## 2.2 Components

```mermaid
flowchart LR
    subgraph Client["Client process (client/)"]
        UI["Command line<br/>readline + printer"]
        CN["ChatConnection<br/>requests · replies · events"]
        CC1["Codec<br/>common/framing.js"]
        UI <--> CN <--> CC1
    end
    subgraph Common["Shared (common/)"]
        P["protocol.js<br/>types · error codes · limits · name rules"]
        F["framing.js<br/>encode() · FrameDecoder"]
    end
    subgraph Server["Server process (server/): one thread, one event loop"]
        L["ChatServer<br/>accept · client limit · shutdown"]
        SE["Session (one per connection)<br/>decoder · send queue · timers"]
        H["Request handlers<br/>register · join · leave · say · pm · …"]
        ST[("State<br/>sessions · users · rooms")]
        HB["Heartbeat"]
        LG["Logger + counters"]
        L --> SE --> H <--> ST
        HB --> SE
        H --> LG
    end
    CC1 <==>|TCP :5050| L
    Common -.- Client
    Common -.- Server
```

_Figure 2.2: Components. Solid arrows are calls within a process; the double arrow is the TCP connection._

| Component | Module                | Responsibility                                                                                                             |
| --------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Protocol  | `common/protocol.js`  | Message types, error codes, limits and name rules, shared so client and server cannot disagree                             |
| Codec     | `common/framing.js`   | `encode()` builds one frame; `FrameDecoder` turns a byte stream back into frames                                           |
| Server    | `server/server.js`    | Accepts connections, enforces the client limit, dispatches requests in the order of checks (§2.3.4), cleans up, shuts down |
| Session   | `server/session.js`   | Per-connection state: username, rooms, decoder, send-queue watch, timers                                                   |
| State     | `server/state.js`     | The `users` and `rooms` tables and their invariants (§3.2)                                                                 |
| Handlers  | `server/handlers.js`  | One function per request type                                                                                              |
| Heartbeat | `server/heartbeat.js` | Pings silent clients and drops those that stop answering                                                                   |
| Logger    | `server/logger.js`    | Timestamped log lines and counters used as test evidence                                                                   |
| Client    | `client/`             | Connects and registers, matches replies to requests, prints events, reads commands such as `/join` and `/msg`              |

The same codec is used on both sides, so a frame is built and parsed by one piece of code.

## 2.3 Application-level protocol

The full specification is `docs/PROTOCOL.md`; this section summarises it.

### 2.3.1 Framing

TCP carries a byte stream with no message boundaries, so every message is sent as a **frame**: a 4-byte unsigned length in network byte order, followed by that many bytes of UTF-8 JSON.

```
 0               1               2               3
+---------------+---------------+---------------+---------------+
|            Payload length (uint32, big-endian, 1..65 536)     |
+---------------+---------------+---------------+---------------+
|               Payload: one UTF-8 JSON object (length bytes)   :
+---------------+---------------+---------------+---------------+
```

_Figure 2.3: Frame format._

A frame is written with a single `write()` call, header included, and a length of 0 or above 65 536 bytes (64 KiB) is a framing error. Why a length prefix was chosen over newline-delimited or fixed-size messages, and how the receiver reassembles frames, is in §3.3. As an example, the request `{"type":"say","id":3,"room":"networks","text":"hi"}` is 51 bytes of JSON, so it travels as the 55-byte frame `00 00 00 33 7b 22 74 79 …`.

### 2.3.2 Messages

Every payload is a JSON object with a `type`. There are three kinds of message:

- **Requests** (client → server) may carry an `id`, a non-negative integer chosen by the client.
- **Replies** (`ok`, `error`, `pong`) copy that `id`, so the client can match them to requests. Every request gets exactly one reply, and replies on one connection come in request order.
- **Events** (server → client) are unsolicited and have no `id`: a room message, a private message, a join or leave notice.

| Request    | Fields         | Before `register`? | Success reply and side effects                                 |
| ---------- | -------------- | ------------------ | -------------------------------------------------------------- |
| `register` | `username`     | only then          | `ok {username}`                                                |
| `join`     | `room`         | no                 | `ok {room, members}`; `joined` to the other members            |
| `leave`    | `room`         | no                 | `ok {room}`; `left {reason: "leave"}` to the remaining members |
| `say`      | `room`, `text` | no                 | `message` to every member including the sender, then `ok {ts}` |
| `pm`       | `to`, `text`   | no                 | `private` to the target, then `ok {ts}`                        |
| `rooms`    | –              | no                 | `ok {rooms: [{name, members}]}`                                |
| `members`  | `room`         | no                 | `ok {room, members}`                                           |
| `users`    | –              | no                 | `ok {users}`                                                   |
| `ping`     | –              | yes                | `pong`                                                         |
| `quit`     | –              | yes                | `ok`, then the server closes the connection                    |

_Table 2.1: Requests._

| Event      | Fields                              | Sent to                             |
| ---------- | ----------------------------------- | ----------------------------------- |
| `welcome`  | `server`, `version`, `maxFrameSize` | a new client, on connect            |
| `message`  | `room`, `from`, `text`, `ts`        | every member of the room            |
| `private`  | `from`, `to`, `text`, `ts`          | the target of a `pm`                |
| `joined`   | `room`, `user`                      | the other members of the room       |
| `left`     | `room`, `user`, `reason`            | the remaining members               |
| `shutdown` | `reason`                            | every client, when the server stops |
| `ping`     | –                                   | a client silent for 15 s            |

_Table 2.2: Events._

Usernames (1–20 characters) and room names (1–32) use only `A–Z a–z 0–9 _ -`, compare case-insensitively and are displayed in the spelling first used. Timestamps `ts` are milliseconds from the server clock, so every member sees one time line, and the `say` echo to the sender doubles as a delivery confirmation. Unknown extra fields are ignored, so fields can be added without breaking older peers.

A short exchange, as captured from the server (alice joins a room bob is already in, then speaks):

```
alice → server  {"type":"join","id":2,"room":"networks"}
server → alice  {"type":"ok","id":2,"room":"networks","members":["bob","alice"]}
server → bob    {"type":"joined","room":"networks","user":"alice"}
alice → server  {"type":"say","id":3,"room":"networks","text":"hi"}
server → alice  {"type":"message","room":"networks","from":"alice","text":"hi","ts":1795788633114}
server → bob    {"type":"message","room":"networks","from":"alice","text":"hi","ts":1795788633114}
server → alice  {"type":"ok","id":3,"ts":1795788633114}
alice → server  {"type":"say","id":4,"room":"lab","text":"hi"}
server → alice  {"type":"error","id":4,"code":"NOT_IN_ROOM","message":"not in \"lab\""}
                 (alice's process is killed)
server → bob    {"type":"left","room":"networks","user":"alice","reason":"disconnect"}
```

### 2.3.3 Error codes

An `error` carries a machine-readable `code` and a human-readable `message`; clients act on the code only. A **framing** error closes the connection, because the stream can no longer be trusted. Every other error leaves it open (§3.4).

| Code                 | Cause                                                                 | Connection |
| -------------------- | --------------------------------------------------------------------- | ---------- |
| `FRAME_TOO_LARGE`    | Declared length is 0 or above 64 KiB                                  | closed     |
| `SERVER_FULL`        | Client limit reached; sent instead of `welcome`                       | closed     |
| `MALFORMED`          | Not UTF-8, not JSON, not an object, or no string `type`               | open       |
| `UNKNOWN_TYPE`       | `type` is not a request                                               | open       |
| `NOT_REGISTERED`     | A request other than `register`, `ping`, `quit` before registering    | open       |
| `ALREADY_REGISTERED` | A second `register`                                                   | open       |
| `BAD_REQUEST`        | A required field is missing or has the wrong type, or `id` is invalid | open       |
| `INVALID_USERNAME`   | Username breaks the name rules                                        | open       |
| `INVALID_ROOM`       | Room name breaks the name rules                                       | open       |
| `EMPTY_MESSAGE`      | `text` is empty or only whitespace                                    | open       |
| `USERNAME_TAKEN`     | The name is in use, in any spelling                                   | open       |
| `ALREADY_IN_ROOM`    | `join` for a room the user is in                                      | open       |
| `NOT_IN_ROOM`        | `leave` or `say` for a room the user is not in                        | open       |
| `ROOM_LIMIT`         | `join` beyond 10 rooms                                                | open       |
| `NO_SUCH_ROOM`       | `members` for a room that does not exist                              | open       |
| `NO_SUCH_USER`       | `pm` to a user who is not online                                      | open       |
| `INVALID_TARGET`     | `pm` to yourself                                                      | open       |
| `INTERNAL_ERROR`     | A bug in the server while handling the request                        | open       |

_Table 2.3: Error codes, in the order the server checks them._

### 2.3.4 Order of checks

A request can break several rules at once, so the server checks them in the order of Table 2.3 — framing, payload, type, session state, fields, field values, server state — and reports only the first. Every request therefore has one well-defined reply: `{"type":"join"}` is `NOT_REGISTERED` before registering and `BAD_REQUEST` after, and a `say` with blank text to a room the sender is not in is `EMPTY_MESSAGE`, not `NOT_IN_ROOM`.

## 2.4 Session state machine

```mermaid
stateDiagram-v2
    [*] --> Connected: TCP accepted, welcome sent
    Connected --> Connected: register fails (USERNAME_TAKEN / INVALID_USERNAME)
    Connected --> Registered: register ok
    Registered --> Registered: join / leave / say / pm / rooms / users / members
    Connected --> Closed: quit, framing error, 30 s register timeout, disconnect
    Registered --> Closed: quit, framing error, heartbeat timeout, slow consumer, disconnect
    Closed --> [*]: leave every room (left to members), free the username
```

_Figure 2.4: Session state machine._

| State        | Accepted requests            | Any other request                 |
| ------------ | ---------------------------- | --------------------------------- |
| `Connected`  | `register`, `ping`, `quit`   | `NOT_REGISTERED`                  |
| `Registered` | everything except `register` | `register` → `ALREADY_REGISTERED` |
| `Closed`     | –                            | –                                 |

_Table 2.4: Requests accepted in each state._

A connection starts in `Connected`, where the only useful request is `register`. A rejected name keeps the connection, so the user can simply try another. A client that has not registered within 30 s is disconnected, so idle connections cannot hold server resources. In `Registered` the user can join rooms and send messages; the name cannot be changed.

Every way out leads to `Closed`: a `quit`, the peer closing or resetting the connection, a framing error, the register timeout, two unanswered heartbeat pings (about 45 s of silence, which catches a link that vanished without FIN or RST), or a send queue that stays over 1 MiB (a client that stopped reading). The server then runs one cleanup: it removes the user from every room, sends `left` with `reason: "disconnect"` to the remaining members, deletes rooms left empty, and frees the username at once, so it can be registered again immediately.
