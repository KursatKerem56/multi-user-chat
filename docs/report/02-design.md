# 2. Design

The system is a classic client–server chat: one server process holds all state, and each user runs a command-line client that keeps one TCP connection to it. Clients never talk to each other directly; every room message and private message is relayed by the server. This section describes the setup, the components, the application-level protocol and the life of a session; the reasons behind the main choices are in §3, and the full reference tables are in Appendix A.

## 2.1 Topology and setup

```mermaid
flowchart TB
    PC["Windows 11 PC: clients<br/>192.168.136.101"]
    WSL["WSL2 on the PC: clients<br/>NAT, seen as .101"]
    K["Kali VM: clients, raw frames<br/>192.168.136.204"]
    S["Ubuntu VM: server, TCP 5050<br/>192.168.136.210"]
    PC -- TCP --> S
    WSL -- TCP --> S
    K -- TCP --> S
```

_Figure 2.1: Topology of the run across machines, on a phone hotspot (192.168.136.0/24). Every client opens one TCP connection to the server._

The server listens on every interface (`0.0.0.0`) on TCP port **5050** by default (`--host`, `--port`). Each client connects with `--host <server> --port 5050`, so a session is identified on the wire by the 4-tuple _(client IP, ephemeral port, server IP, 5050)_, and several clients on one machine differ only in their ephemeral ports.

Figure 2.1 shows the setup of the run across machines (#28), and Table B.1 lists its machines. The server ran in an Ubuntu VM; the clients ran on the Windows PC hosting it, in WSL2 on that PC and in a Kali VM. Both VMs were bridged to the PC's Wi-Fi adapter, so the phone hotspot gave each its own address. WSL2 sits behind NAT, so the server saw its connections coming from the PC's address and told them apart by port alone. The other scenarios ran on one machine (§4.1).

## 2.2 Components

The client has three layers: the command line, a `ChatConnection` that matches replies to requests and passes events up, and the codec. The server is one process with one thread and one event loop: `ChatServer` accepts connections and enforces the client limit, a `Session` per connection holds that connection's state, one handler per request type changes the shared `users` and `rooms` tables, a heartbeat pings silent clients, and a logger records events and counters. Both sides use the same codec and protocol constants from `common/`, so a frame is built and parsed by one piece of code. Figure A.1 and Table A.1 show the modules and what each is responsible for.

## 2.3 Application-level protocol

The full specification is `docs/PROTOCOL.md`; this section summarises it.

### 2.3.1 Framing

TCP carries a byte stream with no message boundaries, so every message is sent as a **frame** (Figure 2.2): a 4-byte unsigned length in network byte order, followed by that many bytes of UTF-8 JSON.

```
 0               1               2               3
+---------------+---------------+---------------+---------------+
|            Payload length (uint32, big-endian, 1..65 536)     |
+---------------+---------------+---------------+---------------+
|               Payload: one UTF-8 JSON object (length bytes)   :
+---------------+---------------+---------------+---------------+
```

_Figure 2.2: Frame format._

A frame is written with a single `write()` call, header included, and a length of 0 or above 65 536 bytes (64 KiB) is a framing error. Why a length prefix was chosen over newline-delimited or fixed-size messages, and how the receiver reassembles frames, is in §3.3. As an example, the request `{"type":"say","id":3,"room":"networks","text":"hi"}` is 51 bytes of JSON, so it travels as the 55-byte frame `00 00 00 33 7b 22 74 79 …`.

### 2.3.2 Messages

Every payload is a JSON object with a `type`. There are three kinds of message:

- **Requests** (client → server) may carry an `id`, a non-negative integer chosen by the client.
- **Replies** (`ok`, `error`, `pong`) copy that `id`, so the client can match them to requests. Every request gets exactly one reply, and replies on one connection come in request order.
- **Events** (server → client) are unsolicited and have no `id`: a room message, a private message, a join or leave notice.

There are ten requests (`register`, `join`, `leave`, `say`, `pm`, `rooms`, `members`, `users`, `ping`, `quit`) and seven events (`welcome`, `message`, `private`, `joined`, `left`, `shutdown`, `ping`); Tables A.2 and A.3 give their fields, replies and recipients.

Usernames (1–20 characters) and room names (1–32) use only `A–Z a–z 0–9 _ -`, compare case-insensitively and are displayed in the spelling first used. Timestamps `ts` come from the server clock, so every member sees one time line. Unknown extra fields are ignored, so fields can be added without breaking older peers.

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

### 2.3.3 Errors and order of checks

An `error` carries a machine-readable `code` and a human-readable `message`; clients act on the code only. Table A.4 lists the 18 codes. A **framing** error (`FRAME_TOO_LARGE`, a declared length of 0 or above 64 KiB) closes the connection, because the stream can no longer be trusted, and `SERVER_FULL` is sent instead of `welcome` and also closes it. Every other error leaves the connection open (§3.4): a malformed payload, an unknown type, a missing or invalid field, a request before `register`, a taken name, a room the user is not in, a user who is not online, and a `say` or `pm` whose event would not fit in one frame.

A request can break several rules at once, so the server checks them in a fixed order — framing, payload, type, session state, fields, field values, server state and, for `say` and `pm`, the size of the event — and reports only the first. Every request therefore has one well-defined reply: `{"type":"join"}` is `NOT_REGISTERED` before registering and `BAD_REQUEST` after, and a `say` with blank text to a room the sender is not in is `EMPTY_MESSAGE`, not `NOT_IN_ROOM`.

## 2.4 Session state machine

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Connected: TCP accepted, welcome sent
    Connected --> Connected: register fails (USERNAME_TAKEN / INVALID_USERNAME)
    Connected --> Registered: register ok
    Registered --> Registered: join / leave / say / pm / rooms / users / members
    Connected --> Closed: quit, framing error, 30 s register timeout, disconnect
    Registered --> Closed: quit, framing error, heartbeat timeout, slow consumer, disconnect
    Closed --> [*]: leave every room (left to members), free the username
```

_Figure 2.3: Session state machine._

Figure 2.3 shows the states of a session, and Table A.5 the requests each accepts. A connection starts in `Connected`, where only `register`, `ping` and `quit` are accepted. A rejected name keeps the connection, so the user can simply try another, and a client that has not registered within 30 s is disconnected. In `Registered` the user can join rooms and send messages; the name cannot be changed. Every way out leads to `Closed`: a `quit`, the peer closing or resetting the connection, a framing error, the register timeout, two unanswered heartbeat pings (about 45 s of silence) or a send queue that stays over 1 MiB. The server then runs one cleanup (§3.4) and frees the username at once.
