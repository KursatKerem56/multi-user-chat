# 3. Implementation and key design decisions

The system is written in JavaScript on Node.js 22 with no runtime dependencies, using only the standard `net` module. Client and server share the two modules that define the wire format — `common/protocol.js` (constants, limits, name rules) and `common/framing.js` (encoder and streaming decoder) — so the two sides cannot drift apart.

## 3.1 Concurrency model

The server serves every client from **one thread, with non-blocking I/O driven by an event loop**. Node's libuv waits on all sockets at once using the operating system's readiness API — `epoll` on Linux, `kqueue` on macOS, IOCP on Windows — and calls our `'data'` handler for whichever socket has bytes available. Each handler runs to completion before the next one starts.

We considered three alternatives (DESIGN.md §2.1). A **thread per client** blocked in `recv()` is the textbook design and the natural choice in C or Java, but it needs locks around every shared table, and Node offers no blocking socket API. A hand-written **`select`/`poll` loop** is what Node already does internally. **Worker threads** would use several cores, but username uniqueness and room membership would then need coordinating across processes — a large cost for a chat serving tens of users. The event loop fits the workload: handlers are tiny (parse JSON, look up a hash map, write to a few sockets) and connections are mostly idle, so they cost memory rather than threads.

The decisive consequence is that **no locks are needed anywhere in the server**: concurrency interleaves only at handler boundaries, never inside one. Registration is the clearest example — the check and the claim are two ordinary statements:

```js
if (server.users.has(key)) throw new ProtocolError(ErrorCode.USERNAME_TAKEN, …);
server.users.set(key, session);
```

In a threaded server this is a textbook race: two threads can both pass the `has` check before either calls `set`, and both clients end up registered under one name. Here it is safe without a mutex, because no other handler can run between the two lines. We verified this rather than asserting it: in scenario D3 (`evidence/duplicate-username/`) eight connections send `register alice` before any reads a reply, and the log shows one acceptance and seven `USERNAME_TAKEN` replies decided within the same millisecond. The cost is that any blocking call stalls every client, so handlers do no synchronous I/O and no heavy computation.

## 3.2 Information the server maintains

All state is in memory and nothing is persisted, so stopping the server discards all users and rooms. Three tables hold it (DESIGN.md §4.1):

| Table      | Type                   | Key                  | Value                                        |
| ---------- | ---------------------- | -------------------- | -------------------------------------------- |
| `sessions` | `Set<Session>`         | –                    | every open connection, registered or not     |
| `users`    | `Map<string, Session>` | lower-case username  | registered sessions only                     |
| `rooms`    | `Map<string, Room>`    | lower-case room name | `{ name, members: Set<Session>, createdAt }` |

Both maps are keyed by the lower-cased name while the value keeps the spelling the user chose, which is how names are unique case-insensitively yet still displayed as `Alice` and `#NetWorks`.

Keeping this consistent is the part most likely to go wrong, so the invariants are written down (DESIGN.md §4.3) and every change a handler makes goes through `server/state.js` rather than touching the maps directly. Membership is the awkward one: a room knows its members and a session knows its rooms, and both must be updated together or a user is left in a room that no longer lists them. Both directions are written in one place:

```js
room.members.add(session);
session.rooms.add(room);
```

Two decisions follow from the invariant that no room may be empty: both failure cases of `join` are checked _before_ the room is created, so a refused join leaves no empty room behind; and a room is deleted the instant its last member leaves or disconnects. The automated tests assert all four invariants after each operation rather than only checking replies.

## 3.3 Framing: putting message boundaries back

TCP delivers a reliable, ordered byte stream with **no message boundaries**. One `write()` on one side can arrive as several `'data'` events on the other, and several writes can arrive coalesced in one. Any chat protocol must therefore re-impose boundaries itself.

We chose a **4-byte big-endian length prefix** followed by a UTF-8 JSON payload of 1 to 65 536 bytes, over newline delimiting and fixed-size messages (PROTOCOL.md §2). The prefix lets the receiver know exactly how many bytes to wait for, reject an oversized frame from its header alone before buffering it, and carry any text — newlines, emoji, any language — without escaping.

`FrameDecoder` keeps a per-connection list of received chunks and a count of buffered bytes. On each chunk it loops: with fewer than 4 bytes buffered it waits; otherwise it reads the length, waits until that many payload bytes have arrived, cuts the payload out and continues, because the buffer may already hold the next frame. One chunk can therefore yield zero, one or several messages. The decoder never concatenates its whole buffer — a frame lying inside one chunk is returned as a `subarray` with no copy — and `push()` returns a generator, so frames that arrived _before_ a bad header are still handed out, in order, before the framing error is thrown.

On the sending side each frame is built as one `Buffer`, header included, and written with a **single** `socket.write()`, which is what guarantees two concurrent broadcasts can never interleave their bytes on one socket. A broadcast encodes once and writes that same buffer to every member, so a room of _n_ members costs _n_ writes but one encode.

## 3.4 Error handling

Errors fall into two classes with different consequences (PROTOCOL.md §6.1). A **framing error** — a declared length of 0 or above 64 KiB — means the byte stream can no longer be trusted, since we cannot know where the next frame starts, so the server sends an `error` event and closes the connection. A **payload or request error** — invalid UTF-8 or JSON, an unknown type, a missing field, a rule violation — leaves framing intact, so the server replies with an `error` and keeps the connection open. A client that sends nonsense is therefore told what was wrong and carries on, and never affects anyone else.

Because one request can break several rules at once, the server checks them in a fixed order — framing, payload, type, session state, fields, field values, server state (§6.3) — and replies with only the first error found, so every request has exactly one well-defined reply. This is why `{"type":"join"}` before registering is `NOT_REGISTERED`, while the same frame after registering is `BAD_REQUEST`.

**Disconnects** are handled in one place. Cleanup runs from the socket's `'close'` event, which fires exactly once however the connection ended — a clean `quit`, a FIN, an RST from a killed process, a failed write, a framing error, the 30-second registration timeout or server shutdown — and is guarded by a `closed` flag. It removes the session from every room, notifies the remaining members with a `left` event carrying `reason: "disconnect"`, deletes rooms that are now empty, and frees the username immediately. Scenario D5 confirms a name held by a reset client is available again straight away.

**Slow clients** are the case where correct behaviour is least obvious. `socket.write()` never blocks: when the kernel send buffer is full, Node queues the data in user-space memory. A client that stops reading — a suspended process, a saturated link — causes TCP flow control to close its receive window, the server's kernel buffer fills, and that queue grows without bound, so one stuck member of a busy room could exhaust the server's memory. The server watches `socket.writableLength` after every write and disconnects a client whose queue passes 1 MiB, logging the reason as `slow-consumer`. Dropping one unresponsive client is the right trade against degrading service for everyone.

Finally, a bug in a handler must not take the server down. Dispatch is wrapped so a `ProtocolError` becomes the matching error reply and any other exception is logged and answered with `INTERNAL_ERROR`, the connection staying open: a faulty handler affects one request, not one client, and never the server.
