# Chat Protocol Specification (version 1)

This document defines everything that travels over the TCP connection between the chat client and the chat server. Client and server must be implementable from this document alone. Constants (message types, error codes, limits) are mirrored in [`common/protocol.js`](../common/protocol.js); if the two disagree, fix whichever one is wrong in the same PR.

## 1. Transport

- **TCP**, one long-lived connection per client. Default server port **5050** (configurable).
- Either side may send at any time (full duplex): the client sends requests, the server sends replies **and** unsolicited events (room messages, private messages, join/leave notices) on the same connection.
- TCP delivers a reliable, ordered **byte stream** with no message boundaries. One `send()` on one side can arrive as several `recv()` calls on the other (segmentation), and several `send()`s can arrive in one `recv()` (coalescing, Nagle's algorithm). Section 2 is how we put message boundaries back.

## 2. Framing

Every message is sent as one **frame**:

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                  Payload length (uint32, big-endian)          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                 Payload: UTF-8 encoded JSON object            :
:                       (length bytes)                          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field   | Size           | Description                                                                   |
| ------- | -------------- | ----------------------------------------------------------------------------- |
| Length  | 4 bytes        | Number of payload bytes that follow, unsigned 32-bit, **network byte order**. |
| Payload | `length` bytes | One JSON object encoded as UTF-8 (no BOM). See section 3.                     |

Rules:

- `1 ≤ length ≤ MAX_FRAME_SIZE` where **`MAX_FRAME_SIZE = 65 536` bytes (64 KiB)**. The 4-byte header is not counted.
- A frame is written to the socket with **a single write call** (header and payload in one buffer), so frames from concurrent broadcasts can never interleave on the wire.
- The receiver keeps a per-connection buffer: append every chunk from `recv()`, then repeatedly
  1. if fewer than 4 bytes are buffered, wait for more;
  2. read `length`; if `length = 0` or `length > MAX_FRAME_SIZE`, it is a **framing error** (section 6.1);
  3. if fewer than `4 + length` bytes are buffered, wait for more;
  4. cut out the payload, decode it, and loop (the buffer may already hold the next frame).
- A connection that closes in the middle of a frame leaves an incomplete frame; it is discarded and never processed.

### Why a length prefix (and not newline-delimited text)

| Option                     | Boundary detection                        | Problem                                                                                                 |
| -------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Length prefix (chosen)** | Read 4 bytes, then exactly `length` bytes | Not human-typeable with `netcat` (we provide a test tool instead).                                      |
| Delimiter (`\n`)           | Scan every byte for `\n`                  | Message text containing `\n` must be escaped; size of a message is unknown until the delimiter arrives. |
| Fixed-size messages        | Every message is N bytes                  | Wastes bandwidth on short messages and caps long ones.                                                  |

The length prefix lets the receiver (a) know exactly how many bytes to wait for, (b) reject an oversized message **from its header alone**, before buffering it, and (c) carry any text (newlines, emoji, any language) without escaping. 64 KiB is large enough for the "long message" tests (a 64 KiB frame spans about 45 TCP segments at a 1460-byte MSS) while bounding the memory a single client can make the server hold.

### Why JSON payloads

JSON keeps messages self-describing and readable in Wireshark and in logs, is built into Node.js, and lets fields be added without breaking older peers (unknown fields are ignored). The cost is a few dozen bytes of overhead per message, which is negligible for chat.

## 3. Message structure

Every payload is a JSON **object** with a string field `type`. All other fields depend on the type.

```json
{ "type": "join", "id": 2, "room": "networks" }
```

| Field  | Present in                   | Meaning                                                                                                                                                                                                     |
| ------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type` | every message                | Message type, lowercase (sections 4 and 5).                                                                                                                                                                 |
| `id`   | requests (optional), replies | Request ID chosen by the client (non-negative integer). The server copies it into the `ok`/`error` reply so the client can match replies to requests. If a request has no `id`, the reply has `"id": null`. |

General rules:

- **Every request gets exactly one reply**: either `ok` or `error` (or `pong` for `ping`). Replies to requests on one connection are sent in the order the requests arrived.
- Events (`message`, `private`, `joined`, `left`, `shutdown`, …) are unsolicited and have no `id`.
- Unknown extra fields are ignored. A missing or wrongly-typed required field is a `BAD_REQUEST` error.
- Timestamps (`ts`) are **milliseconds since the Unix epoch, taken from the server clock**, so all clients see one consistent time line.
- Usernames and room names are **case-insensitive** for uniqueness and lookup (`Alice` and `alice` are the same user) but are displayed with the case used when they were registered/created.

## 4. Client → server requests

| Type       | Fields         | Allowed before `register`? | Success reply                                                      |
| ---------- | -------------- | -------------------------- | ------------------------------------------------------------------ |
| `register` | `username`     | yes (only then)            | `ok` + `username`                                                  |
| `join`     | `room`         | no                         | `ok` + `room`, `members` (array of usernames, including you)       |
| `leave`    | `room`         | no                         | `ok` + `room`                                                      |
| `say`      | `room`, `text` | no                         | `ok` + `ts` (and a `message` event to every member, including you) |
| `pm`       | `to`, `text`   | no                         | `ok` + `ts` (and a `private` event to the target)                  |
| `rooms`    | –              | no                         | `ok` + `rooms`: array of `{ "name", "members" }` (member count)    |
| `users`    | –              | no                         | `ok` + `users`: array of online usernames                          |
| `members`  | `room`         | no                         | `ok` + `room`, `members`: array of usernames                       |
| `ping`     | –              | yes                        | `pong`                                                             |
| `quit`     | –              | yes                        | `ok`, then the server closes the connection                        |

Request details:

- **`register`** must be the first request (only `ping` and `quit` are also allowed before it). A username cannot be changed after registration (`ALREADY_REGISTERED`). On `USERNAME_TAKEN` or `INVALID_USERNAME` the connection stays open and the client may try another name.
- **`join`** creates the room if it does not exist. A user may be in up to `MAX_ROOMS_PER_USER = 10` rooms at once. Other members receive a `joined` event.
- **`leave`** removes the user from the room. Other members receive a `left` event with `reason: "leave"`. A room is deleted when its last member leaves.
- **`say`** sends `text` to a room the sender is a member of. The server broadcasts a `message` event to **every member including the sender**, so all members see the room's messages in the same order; the sender's own echo also serves as a delivery confirmation (and lets the load generator measure round-trip latency).
- **`pm`** sends `text` to one online user. Messaging yourself is rejected (`INVALID_TARGET`).
- **`text`** must contain at least one non-whitespace character (`EMPTY_MESSAGE`). Its maximum length is whatever keeps the **event** the server sends for it within `MAX_FRAME_SIZE`. The `message` or `private` event is a few dozen bytes larger than the request: its `type` is longer, and it adds `from` and `ts`. So a request can fit while its event does not. The server then answers with an ordinary `FRAME_TOO_LARGE` error reply (step 8 of section 6.3), delivers nothing, and keeps the connection open. Clients should check the length before sending, leaving room for the event's extra fields, and show an error instead.

## 5. Server → client messages

### 5.1 Replies

| Type    | Fields                                  | Meaning                                                                                                                                              |
| ------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`    | `id`, plus result fields from section 4 | The request succeeded.                                                                                                                               |
| `error` | `id`, `code`, `message`                 | The request failed. `code` is from section 6; `message` is human-readable text for display only (clients must branch on `code`, never on `message`). |
| `pong`  | `id`                                    | Reply to `ping`.                                                                                                                                     |

### 5.2 Events (unsolicited)

| Type       | Fields                              | Sent to                                       | When                                                                                                                           |
| ---------- | ----------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `welcome`  | `server`, `version`, `maxFrameSize` | the new client                                | immediately after the TCP connection is accepted                                                                               |
| `message`  | `room`, `from`, `text`, `ts`        | every member of `room` (including the sender) | someone sent `say`                                                                                                             |
| `private`  | `from`, `to`, `text`, `ts`          | the target user                               | someone sent `pm`                                                                                                              |
| `joined`   | `room`, `user`                      | other members of `room`                       | `user` joined                                                                                                                  |
| `left`     | `room`, `user`, `reason`            | remaining members of `room`                   | `user` left; `reason` is `"leave"` or `"disconnect"`                                                                           |
| `error`    | `id: null`, `code`, `message`       | one client                                    | a problem not tied to a request (e.g. `FRAME_TOO_LARGE`, `SERVER_FULL`), usually right before the server closes the connection |
| `shutdown` | `reason`                            | every client                                  | the server is stopping; the connection will close                                                                              |

The server may also send `ping` to a client to check it is alive; the client must answer with `pong` (section 5.3).

### 5.3 Heartbeat

A client that vanishes without FIN or RST (cable pulled, VM paused) leaves its connection open, and TCP may tell the server nothing for a long time. So the server checks registered clients with `ping`:

- A registered client that has sent nothing for `PING_INTERVAL = 15 s` gets `{ "type": "ping" }`. If it still sends nothing, another `ping` follows 15 s later.
- The client must answer with `{ "type": "pong" }`; the server ignores any `id` in it. Anything the client sends counts as an answer, so an active client is never pinged.
- A client that leaves `MAX_MISSED_PINGS = 2` pings in a row unanswered is disconnected, about 45 s after the last data it sent. Its rooms get `left` with reason `"disconnect"`, as for any other disconnect.
- The server never replies to a `pong`, in any state, whatever its `id`.
- Unregistered connections get no `ping`: the register timeout (section 8) closes them.

The reasons for these values are in [DESIGN.md](DESIGN.md), section 6.4.

## 6. Errors

### 6.1 Two classes of errors

| Class                        | Examples                                                                         | What the server does                                                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Framing errors**           | `length = 0`, `length > MAX_FRAME_SIZE`                                          | Sends an `error` event (`id: null`) and **closes the connection**. The byte stream cannot be trusted any more, and skipping a huge declared length would mean reading data we already refused to buffer. |
| **Payload / request errors** | invalid UTF-8 or JSON, missing `type`, unknown type, bad fields, rule violations | Sends an `error` reply and **keeps the connection**. Framing is intact, so the next frame can still be read correctly.                                                                                   |

A misbehaving client therefore never affects other clients, and the server never stops because of client input.

`FRAME_TOO_LARGE` belongs to both classes. Sent with `id: null` for a bad length prefix, it is a framing error and the connection closes. Sent as the reply to a `say` or `pm` whose event would not fit in one frame (step 8 of section 6.3), it is a request error: framing is intact and the connection stays open. A request that carried an `id` gets it back in the reply, which tells the two cases apart; without one, only the framing error is followed by the connection closing.

### 6.2 Error codes

| Code                 | Class   | Meaning                                                                                                                    |
| -------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `FRAME_TOO_LARGE`    | framing | Declared length is 0 or larger than `MAX_FRAME_SIZE`. Connection closed.                                                   |
| `FRAME_TOO_LARGE`    | request | `say` or `pm` whose `message`/`private` event would be over `MAX_FRAME_SIZE`. Connection stays open; nothing is delivered. |
| `SERVER_FULL`        | –       | The server is at its client limit. Sent instead of `welcome`; connection closed.                                           |
| `MALFORMED`          | payload | Payload is not valid UTF-8, not valid JSON, not an object, or has no string `type`.                                        |
| `UNKNOWN_TYPE`       | request | `type` is not a request type from section 4.                                                                               |
| `BAD_REQUEST`        | request | A required field is missing or has the wrong type.                                                                         |
| `NOT_REGISTERED`     | request | Known request other than `register`/`ping`/`quit` sent before registering.                                                 |
| `ALREADY_REGISTERED` | request | `register` sent on a connection that already has a username.                                                               |
| `INVALID_USERNAME`   | request | Username breaks the rules in section 7.                                                                                    |
| `USERNAME_TAKEN`     | request | Another connected user already has this username (case-insensitive).                                                       |
| `INVALID_ROOM`       | request | Room name breaks the rules in section 7.                                                                                   |
| `ALREADY_IN_ROOM`    | request | `join` for a room the user is already in.                                                                                  |
| `NOT_IN_ROOM`        | request | `leave` or `say` for a room the user is not in.                                                                            |
| `ROOM_LIMIT`         | request | `join` would exceed `MAX_ROOMS_PER_USER`.                                                                                  |
| `NO_SUCH_ROOM`       | request | `members` for a room that does not exist.                                                                                  |
| `NO_SUCH_USER`       | request | `pm` to a username that is not online.                                                                                     |
| `INVALID_TARGET`     | request | `pm` to yourself.                                                                                                          |
| `EMPTY_MESSAGE`      | request | `text` is empty or only whitespace.                                                                                        |
| `INTERNAL_ERROR`     | server  | The server failed unexpectedly while handling this request. The connection stays open.                                     |

### 6.3 Order of checks

A request can break several rules at once (for example an unknown `type` sent before registering). The server checks in this fixed order and replies with **only the first error it finds**, so every request has exactly one well-defined reply:

1. **Framing:** length prefix is 0 or larger than `MAX_FRAME_SIZE` → `FRAME_TOO_LARGE`, connection closed. Checked by the decoder before the payload is read.
2. **Payload:** not valid UTF-8, not valid JSON, not an object, or no string `type` → `MALFORMED`.
3. **Type:** `type` is not one of the requests in section 4 → `UNKNOWN_TYPE`. A `pong` is not a request: it answers the server's `ping` (section 5.3), so it is accepted in any state and gets no reply.
4. **Session state** (section 8): a known request other than `register`/`ping`/`quit` before registering → `NOT_REGISTERED`; `register` after registering → `ALREADY_REGISTERED`.
5. **Fields:** a required field is missing or has the wrong JSON type, or `id` is present but not a non-negative integer → `BAD_REQUEST`.
6. **Field values:** `INVALID_USERNAME`, `INVALID_ROOM`, `EMPTY_MESSAGE`. These only look at the request itself.
7. **Server state:** `USERNAME_TAKEN`, `ALREADY_IN_ROOM`, `NOT_IN_ROOM`, `ROOM_LIMIT`, `NO_SUCH_ROOM`, `NO_SUCH_USER`, `INVALID_TARGET`. These depend on users and rooms at that moment. The order within this step depends on the request; for example, `pm` checks `INVALID_TARGET` before `NO_SUCH_USER`, so your own name is never reported as offline.
8. **Event size** (`say` and `pm` only): the `message` or `private` event would be larger than `MAX_FRAME_SIZE` → `FRAME_TOO_LARGE`. The event is built before anything is sent, so the request gets this one reply, nothing is delivered to anyone, and the connection stays open.

Examples:

| Request                                                                                         | Sent when          | Reply             | Decided at step |
| ----------------------------------------------------------------------------------------------- | ------------------ | ----------------- | --------------- |
| `{"type":"dance"}`                                                                              | before registering | `UNKNOWN_TYPE`    | 3               |
| `{"type":"join"}`                                                                               | before registering | `NOT_REGISTERED`  | 4               |
| `{"type":"join"}`                                                                               | after registering  | `BAD_REQUEST`     | 5               |
| `{"type":"say","room":"a b","text":" "}`                                                        | after registering  | `INVALID_ROOM`    | 6               |
| `{"type":"say","room":"lab","text":" "}`                                                        | not a member       | `EMPTY_MESSAGE`   | 6               |
| `{"type":"say","room":"lab","text":"hi"}`                                                       | not a member       | `NOT_IN_ROOM`     | 7               |
| `{"type":"register","username":"ALICE"}`                                                        | `alice` is online  | `USERNAME_TAKEN`  | 7               |
| `say` from `alice` to `lab` with 65,480 characters of text (request 65,524 bytes, event 65,555) | a member of `lab`  | `FRAME_TOO_LARGE` | 8               |

If handling a request that passed every check still fails unexpectedly (a bug in the server), the reply is `INTERNAL_ERROR` and the connection stays open, so one faulty handler cannot disconnect or crash anyone.

If the request has a usable `id`, the error reply carries it; if the payload could not be parsed (step 2) or `id` itself is invalid (step 5), the reply has `"id": null`.

After a framing error the server ignores anything more the client sends while the connection closes: no further replies, and the error is logged once.

## 7. Names

| Name     | Allowed characters                                | Length     | Comparison       |
| -------- | ------------------------------------------------- | ---------- | ---------------- |
| Username | `A–Z a–z 0–9 _ -` (regex `^[A-Za-z0-9_-]{1,20}$`) | 1–20 chars | case-insensitive |
| Room     | `A–Z a–z 0–9 _ -` (regex `^[A-Za-z0-9_-]{1,32}$`) | 1–32 chars | case-insensitive |

Clients may display rooms with a leading `#` (`#networks`), but the `#` is not part of the name on the wire. Restricting names to ASCII avoids look-alike Unicode names and keeps them safe to print in logs.

## 8. Session state machine

```mermaid
stateDiagram-v2
    [*] --> Connected: TCP accepted, server sends welcome
    Connected --> Connected: register fails (USERNAME_TAKEN / INVALID_USERNAME)
    Connected --> Registered: register ok
    Registered --> Registered: join / leave / say / pm / rooms / users / members
    Connected --> Closed: quit, framing error, registration timeout, disconnect
    Registered --> Closed: quit, framing error, heartbeat timeout, disconnect
    Closed --> [*]: server frees username and leaves all rooms
```

| State        | Accepted requests            | Anything else                     |
| ------------ | ---------------------------- | --------------------------------- |
| `Connected`  | `register`, `ping`, `quit`   | `error` `NOT_REGISTERED`          |
| `Registered` | everything except `register` | `register` → `ALREADY_REGISTERED` |
| `Closed`     | –                            | –                                 |

"Anything else" means any other request type from section 4. A frame that is malformed or has an unknown `type` gets `MALFORMED` or `UNKNOWN_TYPE` in every state, because those checks come first (section 6.3).

A client that does not register within `REGISTER_TIMEOUT = 30 s` is disconnected, so idle half-open connections cannot hold server resources forever.

## 9. Example session

```mermaid
sequenceDiagram
    participant A as alice (client)
    participant S as server
    participant B as bob (client)
    A->>S: TCP connect
    S-->>A: welcome {version: 1, maxFrameSize: 65536}
    A->>S: register {id: 1, username: "alice"}
    S-->>A: ok {id: 1, username: "alice"}
    Note over B,S: bob is already registered and in #networks
    A->>S: join {id: 2, room: "networks"}
    S-->>B: joined {room: "networks", user: "alice"}
    S-->>A: ok {id: 2, room: "networks", members: ["bob", "alice"]}
    A->>S: say {id: 3, room: "networks", text: "hi"}
    S-->>A: message {room: "networks", from: "alice", text: "hi", ts}
    S-->>B: message {room: "networks", from: "alice", text: "hi", ts}
    S-->>A: ok {id: 3, ts}
    B->>S: pm {id: 7, to: "alice", text: "welcome!"}
    S-->>A: private {from: "bob", to: "alice", text: "welcome!", ts}
    S-->>B: ok {id: 7, ts}
    Note over A: alice's process is killed
    S-->>B: left {room: "networks", user: "alice", reason: "disconnect"}
```

## 10. Byte-level examples

Hex dumps exactly as they appear in the TCP payload (and in Wireshark's "Follow TCP Stream → Hex Dump"). The first 4 bytes are the length prefix.

**`register` request** — payload 45 bytes, frame 49 bytes (`0x0000002d` = 45):

```
0000  00 00 00 2d 7b 22 74 79 70 65 22 3a 22 72 65 67   ...-{"type":"reg
0010  69 73 74 65 72 22 2c 22 69 64 22 3a 31 2c 22 75   ister","id":1,"u
0020  73 65 72 6e 61 6d 65 22 3a 22 61 6c 69 63 65 22   sername":"alice"
0030  7d                                                }
```

**`ok` reply** — payload 39 bytes, frame 43 bytes:

```
0000  00 00 00 27 7b 22 74 79 70 65 22 3a 22 6f 6b 22   ...'{"type":"ok"
0010  2c 22 69 64 22 3a 31 2c 22 75 73 65 72 6e 61 6d   ,"id":1,"usernam
0020  65 22 3a 22 61 6c 69 63 65 22 7d                  e":"alice"}
```

**`error` reply for a duplicate username** — payload 96 bytes, frame 100 bytes:

```
0000  00 00 00 60 7b 22 74 79 70 65 22 3a 22 65 72 72   ...`{"type":"err
0010  6f 72 22 2c 22 69 64 22 3a 31 2c 22 63 6f 64 65   or","id":1,"code
0020  22 3a 22 55 53 45 52 4e 41 4d 45 5f 54 41 4b 45   ":"USERNAME_TAKE
0030  4e 22 2c 22 6d 65 73 73 61 67 65 22 3a 22 75 73   N","message":"us
0040  65 72 6e 61 6d 65 20 5c 22 61 6c 69 63 65 5c 22   ername \"alice\"
0050  20 69 73 20 61 6c 72 65 61 64 79 20 69 6e 20 75    is already in u
0060  73 65 22 7d                                       se"}
```

**`say` request** — payload 51 bytes, frame 55 bytes:

```
0000  00 00 00 33 7b 22 74 79 70 65 22 3a 22 73 61 79   ...3{"type":"say
0010  22 2c 22 69 64 22 3a 33 2c 22 72 6f 6f 6d 22 3a   ","id":3,"room":
0020  22 6e 65 74 77 6f 72 6b 73 22 2c 22 74 65 78 74   "networks","text
0030  22 3a 22 68 69 22 7d                              ":"hi"}
```

**`message` event** — payload 82 bytes, frame 86 bytes:

```
0000  00 00 00 52 7b 22 74 79 70 65 22 3a 22 6d 65 73   ...R{"type":"mes
0010  73 61 67 65 22 2c 22 72 6f 6f 6d 22 3a 22 6e 65   sage","room":"ne
0020  74 77 6f 72 6b 73 22 2c 22 66 72 6f 6d 22 3a 22   tworks","from":"
0030  61 6c 69 63 65 22 2c 22 74 65 78 74 22 3a 22 68   alice","text":"h
0040  69 22 2c 22 74 73 22 3a 31 37 36 35 38 39 30 30   i","ts":17658900
0050  30 30 30 30 30 7d                                 00000}
```

Overhead example: the `say` frame above carries 2 bytes of chat text in 55 bytes of application data (4 bytes framing + 51 bytes JSON). On the wire it adds 20 bytes IPv4 + 20 bytes TCP (+ 12 bytes of TCP timestamp options on most systems) + 14 bytes Ethernet. This is useful material for the report's overhead discussion.

## 11. Limits summary

| Constant             | Value        | Where enforced                            |
| -------------------- | ------------ | ----------------------------------------- |
| `MAX_FRAME_SIZE`     | 65 536 bytes | both sides (sender checks before sending) |
| `MAX_ROOMS_PER_USER` | 10           | server                                    |
| `REGISTER_TIMEOUT`   | 30 s         | server                                    |
| `PING_INTERVAL`      | 15 s         | server                                    |
| `MAX_MISSED_PINGS`   | 2            | server                                    |
| Username length      | 1–20         | server (client may pre-check)             |
| Room name length     | 1–32         | server (client may pre-check)             |
| `PROTOCOL_VERSION`   | 1            | sent in `welcome`                         |

Server-side operational limits (maximum clients, outgoing buffer per client) are described in [DESIGN.md](DESIGN.md).
