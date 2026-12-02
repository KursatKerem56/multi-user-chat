# Server Design: Concurrency Model and Server State

This document explains how the server handles many clients at once, what it keeps in memory, and how it deals with slow, misbehaving and disappearing clients. The wire format is in [PROTOCOL.md](PROTOCOL.md). The report's sections 2 and 3 (issues #33, #34) are based on this document.

## 1. Components

```mermaid
flowchart LR
    subgraph Client["Client process (client/)"]
        UI["CLI: readline input<br/>+ output printer"]
        CC["Codec<br/>(common/framing.js)"]
        CS["net.Socket"]
        UI <--> CC <--> CS
    end

    subgraph Server["Server process (server/), one thread, one event loop"]
        L["net.Server<br/>accept loop"]
        subgraph Sess["One Session per connection"]
            SD["FrameDecoder<br/>(receive buffer)"]
            SW["socket.write queue<br/>(send buffer)"]
        end
        H["Request handlers<br/>register / join / leave / say / pm / …"]
        ST[("Server state<br/>sessions · users · rooms")]
        LOG["Logger + counters"]
        L --> Sess
        SD --> H
        H <--> ST
        H --> SW
        H --> LOG
    end

    CS <==>|TCP :5050| L
```

| Module (planned)     | Responsibility                                            | Issue   |
| -------------------- | --------------------------------------------------------- | ------- |
| `common/protocol.js` | Constants: message types, error codes, limits, name rules | #3      |
| `common/framing.js`  | `encode()` and the streaming `FrameDecoder`               | #5      |
| `server/server.js`   | `ChatServer`: listen, accept, client limit, shutdown      | #6      |
| `server/session.js`  | Per-connection state, socket events, cleanup              | #6, #12 |
| `server/state.js`    | Users and rooms tables with the invariants in section 4   | #7, #8  |
| `server/handlers.js` | One function per request type                             | #7–#11  |
| `server/index.js`    | Command-line options, start the server                    | #6      |

## 2. Concurrency model

### 2.1 Options considered

| Model                                         | How clients are served concurrently                                                                                                                                          | Shared state                                                                     | Fit for this project                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Thread per client (blocking sockets)          | Each client has a thread blocked in `recv()`                                                                                                                                 | Needs locks around users/rooms; deadlock and race risks                          | Classic in Java/C/Python. Node.js has no blocking sockets in JS, so this would fight the platform.                     |
| `select`/`poll` loop (manual)                 | One thread asks the OS which sockets are ready, then services them                                                                                                           | No locks                                                                         | What Node already does internally; writing it by hand in Node is not possible or useful.                               |
| **Event loop with non-blocking I/O (chosen)** | Node's libuv waits on all sockets with the OS readiness API (epoll on Linux, kqueue on macOS, IOCP on Windows) and calls our `'data'` handler for whichever socket has bytes | **No locks**: all JavaScript runs on one thread, each handler runs to completion | Native to Node.js. Thousands of idle connections cost only memory, not threads.                                        |
| Worker threads / cluster                      | Several event loops on several cores                                                                                                                                         | State must be shared through messages or an external store                       | Unnecessary for a chat of tens of users; it would complicate username uniqueness and room membership across processes. |

### 2.2 How the chosen model works

1. `net.createServer()` registers the listening socket with the event loop. Each accepted connection becomes a `net.Socket` and gets a `Session` object.
2. When the OS reports bytes on a socket, Node calls that session's `'data'` handler with whatever arrived (anything from 1 byte to many frames).
3. The handler feeds the bytes to the session's `FrameDecoder`, gets 0..n complete messages, and runs the request handler for each, **synchronously and to completion**.
4. Replies and broadcasts are written with `socket.write()`, which never blocks: the bytes go to the kernel send buffer, or into Node's user-space queue if the kernel buffer is full (section 5).
5. Control returns to the event loop, which serves the next ready socket.

There is exactly one thread running our code, so concurrency is **interleaving at handler boundaries**, never in the middle of a handler.

### 2.3 Guarantees that follow

| Guarantee                                | Why it holds                                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No races on server state                 | A handler's "check then update" (e.g. _is `alice` free? → take it_) cannot be interrupted by another client's handler. Two clients asking for `alice` in the same instant are served one after the other; exactly one wins. |
| Frames never interleave on a socket      | Each frame is written with one `socket.write()` call (header + payload in one `Buffer`). Node queues whole writes in order, so bytes from two broadcasts cannot mix.                                                        |
| Same message order for every room member | A `say` handler loops over all members and queues the frame to each before any other handler runs. Every member's queue therefore receives room messages in the same order.                                                 |
| Replies in request order per connection  | Frames from one socket are decoded and handled in arrival order, and replies are queued in that order.                                                                                                                      |
| One client cannot crash the server       | Each session's socket has its own `'error'` handler, and request handling is wrapped so an exception becomes an error reply or a disconnect of **that** client only.                                                        |

### 2.4 Costs and limits of the model

- **One CPU core.** All message processing shares one thread. Chat handlers are tiny (parse JSON, look up a map, write to a few sockets), so this is far from a bottleneck at the scale we test (5–100 clients); issue #27 measures where latency starts to grow.
- **Any blocking call stalls everyone.** No synchronous file I/O, `while` loops waiting for data, or heavy computation inside handlers. Logging uses asynchronous streams.
- **Broadcast cost grows with room size.** A `say` to a room with _n_ members does _n_ writes. The frame is encoded **once** and the same `Buffer` is written to every member.

## 3. Socket options

| Option                             | Value                 | Reason                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setNoDelay(true)` (disable Nagle) | server and client     | Chat messages are small and interactive. With Nagle, a small frame can wait for the ACK of the previous one (up to ~40–200 ms with delayed ACKs). Each frame is already a single write, so disabling Nagle costs little. Frames can still arrive coalesced when several are queued, so the decoder must still handle it. |
| `setKeepAlive(true, 60 s)`         | server                | Lets the OS eventually detect peers that vanished without FIN/RST. OS keepalive is slow and coarse; application heartbeats (#17) give a tighter, documented timeout.                                                                                                                                                     |
| `allowHalfOpen: false`             | server (Node default) | When a client sends FIN, the server ends its side as well; a chat session is useless half-open.                                                                                                                                                                                                                          |
| `SO_REUSEADDR`                     | server (Node default) | Restarting the server right after stopping it does not fail with `EADDRINUSE` while old connections sit in `TIME_WAIT`.                                                                                                                                                                                                  |

## 4. Server state

All state lives in memory in the server process. Nothing is persisted: when the server stops, all users and rooms are gone.

### 4.1 Tables

| Table      | Type                   | Key                  | Value                                                                                    |
| ---------- | ---------------------- | -------------------- | ---------------------------------------------------------------------------------------- |
| `sessions` | `Set<Session>`         | –                    | Every open connection, registered or not.                                                |
| `users`    | `Map<string, Session>` | lower-case username  | Registered sessions only. Used for uniqueness checks, `pm` delivery and `users`.         |
| `rooms`    | `Map<string, Room>`    | lower-case room name | `Room { name, members: Set<Session>, createdAt }`, where `name` is the display spelling. |

### 4.2 Per-session data

| Field                     | Meaning                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `id`                      | Increasing connection number, used in logs (`#17 alice`).                              |
| `socket`                  | The `net.Socket`.                                                                      |
| `remote`                  | `address:port` of the client, captured at accept time (it is unavailable after close). |
| `username`                | Display name, or `null` before registration.                                           |
| `rooms`                   | `Set<Room>` the user is a member of.                                                   |
| `decoder`                 | The session's `FrameDecoder`, holding any partial frame received so far.               |
| `registerTimer`           | Timer that disconnects the client if it has not registered within 30 s.                |
| `connectedAt`, `lastSeen` | Connect time for logs (wall clock); last data received, for heartbeats (monotonic).    |
| `lastPingAt`              | When the latest unanswered `ping` was sent, or `null` (section 6.4).                   |
| `missedPings`             | Pings in a row that got no answer (section 6.4).                                       |
| `stats`                   | Frames and bytes in/out for this connection.                                           |
| `closed`                  | Set once cleanup has run, so cleanup is idempotent.                                    |

Global counters: connections accepted, current clients, peak clients, messages relayed, bytes in/out, disconnects by reason. They feed the logs (#13) and the measurements (#27).

### 4.3 Invariants

These must hold after every handler returns. Tests in #18 check them.

1. `users.get(key) === s` ⇔ `s.username !== null`, `nameKey(s.username) === key`, and `s` is open.
2. `room.members.has(s)` ⇔ `s.rooms.has(room)` (membership is stored on both sides and always updated together).
3. Every room in `rooms` has at least one member; a room whose last member leaves is deleted immediately.
4. `s.rooms.size ≤ MAX_ROOMS_PER_USER`.

### 4.4 Room policy

- Rooms are created by the first `join` and deleted when their last member leaves or disconnects. There is no default lobby; the client UI decides which room is "active".
- A user may be in up to 10 rooms at once.
- A `say` is broadcast to every member **including the sender** (see PROTOCOL.md, section 4).

## 5. Sending data and slow receivers

`socket.write()` never blocks the event loop. If the kernel send buffer is full, Node keeps the data in a user-space queue; `socket.writableLength` is the number of bytes waiting there.

A client that stops reading (a suspended process, a very slow link) causes TCP **flow control** to kick in: its receive window drops to zero, the server's kernel send buffer for that socket fills, and our queue for it starts to grow. Without a limit, one stuck client in a busy room could make the server's memory grow without bound.

**Policy:** after every write to a session, the server looks at `socket.writableLength`:

- above **`MAX_OUTBOUND_BUFFER = 1 MiB`**, it starts a **`SLOW_CONSUMER_GRACE_MS = 2 s`** timer. If the queue is _still_ above 1 MiB when the timer fires, the session is a slow consumer and is disconnected. If the client caught up in the meantime, nothing happens;
- above **`HARD_OUTBOUND_BUFFER = 4 MiB`**, the session is disconnected at once, without waiting.

Disconnecting means `socket.destroy()`, reason `slow-consumer` in the log, and `left` with reason `disconnect` to its rooms. Other members are never delayed, because their writes go to their own queues.

**Why not drop at 1 MiB straight away?** A large queue right after a write does not prove the client has stopped reading. On Windows, Node counts a write in `writableLength` until its completion is processed on a later event-loop turn, even when the kernel accepted the bytes at once. A burst of long messages, for example several members each sending a 60 KB message at the same moment, therefore makes the queue of a client that is reading normally look large for a moment. Dropping on the spot disconnected healthy clients on Windows: 5 readers each receiving 40 frames of 60 KB in one turn were all dropped. A client that has really stopped reading is the one whose queue _stays_ large, which is what the grace period tests. The hard limit keeps memory bounded while the timer runs.

1 MiB holds at least 16 maximum-size frames, or thousands of normal chat messages, so a client that is merely busy for a moment is not dropped.

## 6. Connection lifecycle

```mermaid
sequenceDiagram
    participant C as client socket
    participant S as server
    C->>S: TCP SYN / SYN-ACK / ACK (accepted by the OS)
    S->>S: sessions.size >= maxClients?
    alt server full
        S-->>C: error SERVER_FULL, then close
    else accepted
        S->>S: create Session, start 30 s register timer
        S-->>C: welcome
        loop every 'data' event
            C->>S: bytes
            S->>S: decoder.push(bytes) → frames → handlers → replies
        end
        Note over C,S: 'end' (FIN), 'error' (RST, timeout) or server-side destroy
        S->>S: 'close' → cleanup(session) exactly once
    end
```

### 6.1 Socket events

| Event     | Meaning                                     | Server action                                                |
| --------- | ------------------------------------------- | ------------------------------------------------------------ |
| `'data'`  | Bytes arrived                               | Feed the decoder, handle complete frames, update `lastSeen`. |
| `'end'`   | Peer sent FIN (clean close or process exit) | Log it; Node then closes our side (`allowHalfOpen: false`).  |
| `'error'` | `ECONNRESET`, `EPIPE`, `ETIMEDOUT`, …       | Log the code. **Never rethrow.** `'close'` always follows.   |
| `'close'` | Socket fully closed, for any reason         | Run `cleanup(session)`.                                      |

### 6.2 Cleanup

`cleanup(session)` runs from `'close'` only, and does nothing if `session.closed` is already set:

1. Set `session.closed = true`; clear its timers.
2. For each room in `session.rooms`: remove the session from `room.members`, send `left { reason: "disconnect" }` to the remaining members (unless the user sent `leave` before), delete the room if it is now empty.
3. If registered, delete it from `users`, so the username is immediately free again.
4. Remove it from `sessions`, discard its decoder buffer (an incomplete frame is never processed), update counters, log the disconnect with its reason and duration.

Because cleanup only runs on `'close'`, and `'close'` fires exactly once per socket, a disconnect detected from both a failed write and a failed read is still cleaned up once.

### 6.3 Disconnect scenarios

| Scenario                               | What the server sees                                                  | Outcome                                                                                                                         |
| -------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Client sends `quit`                    | `ok`, then server calls `socket.end()` → FIN exchange                 | Clean close; logged as `quit`. No FIN back within 2 s → `socket.destroy()` (section 6.5).                                       |
| Client process exits or is killed      | The client OS closes the socket: FIN (or RST if unread data remained) | `'end'` or `'error' ECONNRESET`, then `'close'` → cleanup. Logged as `eof` or `reset`.                                          |
| Client killed in the middle of a frame | Some bytes of a frame, then FIN/RST                                   | Partial frame discarded, cleanup as above.                                                                                      |
| Network cable pulled / VM paused       | **Nothing**: no FIN or RST is ever sent (a half-open connection)      | Two `ping`s go unanswered, then `socket.destroy()` 45 to 48 s after the last data (section 6.4); logged as `heartbeat-timeout`. |
| Write fails (peer already gone)        | `'error' EPIPE`/`ECONNRESET` on that socket                           | Cleanup of that session only; other members of the broadcast still get the message.                                             |
| Framing error (`FRAME_TOO_LARGE`)      | Bad length prefix                                                     | `error` event, then `socket.end()` (section 6.5); logged as `protocol-error`.                                                   |
| Never registers                        | No `register` within 30 s                                             | `socket.end()` (section 6.5); logged as `register-timeout`.                                                                     |
| Slow consumer                          | `writableLength > 1 MiB` for 2 s, or `> 4 MiB` at any time            | `socket.destroy()`; logged as `slow-consumer`.                                                                                  |

### 6.4 Dead connections (heartbeat)

A client that vanishes without FIN or RST (the cable row in section 6.3) leaves its connection open on our side. While the server has nothing to send to it, only OS keepalive (section 3) can notice, and it sends its first probe after 60 s of silence; the peer's kernel answers that probe even when the chat client itself is frozen. Until something notices, the user looks online and keeps their name and rooms. So the server checks at the application level (PROTOCOL.md section 5.3):

- Once a second, it applies the rule in `server/heartbeat.js` to every registered session. Unregistered sessions are left to the register timer.
- A client that has sent nothing for `PING_INTERVAL = 15 s` (`lastSeen`, set on every `'data'` event) is sent a `ping`. If 15 s more pass with nothing from the client, that ping counts as missed and another one is sent.
- After `MAX_MISSED_PINGS = 2` missed pings, the server calls `socket.destroy()` with reason `heartbeat-timeout`, and cleanup runs as for any other disconnect (section 6.2). Each step can run up to 1 s late, so the drop comes 45 to 48 s after the client's last data.

These times come from `performance.now()`, a monotonic clock, so setting the system clock forward or back (an NTP correction, WSL resyncing after the PC sleeps) cannot move a ping or a drop.

The drop uses `destroy()` because `end()` sends FIN and then waits for the peer's FIN. A vanished peer never sends it, so the session would stay open, and the user online, until TCP gave up on the connection.

**Why these values?** The client checks the other direction after the same 15 s of silence (#16), though it gives up sooner, 5 s after its own unanswered `ping`. A `ping` frame is 19 bytes and the client's `pong` 29, and only a client that has been silent for 15 s gets one, so an active client is never pinged. The second ping adds no information about the network, because TCP retransmits the first one until it arrives or the connection fails. It moves the drop from 30 s to 45 s after the client's last data, so a short outage (Wi-Fi roaming, a cable plugged back in) is less likely to cost the user the session.

### 6.5 Closing with `end()`

The server closes a connection with `socket.end()` when it has something left to deliver: the `ok` to `quit`, the `error` before a framing-error close, the `SERVER_FULL` error, and the `shutdown` event. `end()` flushes the queue, sends FIN and then waits for the client's FIN; only then does the socket close and cleanup run. A client that has vanished, or a raw client that keeps its side open, never sends that FIN, so the session would stay open until TCP gave up: it would count toward `--max-clients` and keep its username, and the heartbeat (section 6.4) skips sessions that are already closing (#72).

So `end()` also starts a timer. If the socket is still open after `CLOSE_GRACE_MS = 2 s`, the server logs `did not close its side within 2000 ms, closing it` and calls `socket.destroy()`. The reason recorded by `end()` (`quit`, `register-timeout`, `protocol-error`) is kept. A normal client answers within milliseconds, so it never hits the timer; 2 s is the same grace the shutdown gives (section 8). A connection refused with `SERVER_FULL` never becomes a session, but it gets the same timer, so it cannot hold a file descriptor either.

## 7. Limits

| Limit                    | Default | Configurable           | Purpose                                                         |
| ------------------------ | ------- | ---------------------- | --------------------------------------------------------------- |
| Maximum clients          | 100     | `--max-clients`        | Bound memory and file descriptors; the assignment requires ≥ 5. |
| `MAX_FRAME_SIZE`         | 64 KiB  | no (protocol constant) | Bound memory per partial frame (PROTOCOL.md).                   |
| `MAX_OUTBOUND_BUFFER`    | 1 MiB   | no                     | Slow-consumer protection (section 5).                           |
| `SLOW_CONSUMER_GRACE_MS` | 2 s     | no                     | How long the queue may stay above 1 MiB (section 5).            |
| `HARD_OUTBOUND_BUFFER`   | 4 MiB   | no                     | Queue size that drops a client at once (section 5).             |
| `REGISTER_TIMEOUT`       | 30 s    | no                     | Drop connections that never register.                           |
| `CLOSE_GRACE_MS`         | 2 s     | no                     | Wait for the client's FIN after `end()` (section 6.5).          |
| `PING_INTERVAL`          | 15 s    | no                     | Ping a registered client that has sent nothing (section 6.4).   |
| `MAX_MISSED_PINGS`       | 2       | no                     | Unanswered pings in a row before the client is dropped.         |
| `MAX_ROOMS_PER_USER`     | 10      | no                     | Bound per-user fan-out.                                         |

Worst-case memory per client is therefore roughly 64 KiB (partial incoming frame) + 4 MiB (outgoing queue, for at most 2 s above 1 MiB) + small bookkeeping.

## 8. Shutdown

On `SIGINT` (Ctrl+C) or `SIGTERM`:

1. Stop accepting new connections (`server.close()`).
2. Send `shutdown { reason: "server stopping" }` to every session and call `socket.end()`.
3. After 2 s, `socket.destroy()` any socket still open, print the final counters and exit. (Each `end()` also starts the 2 s timer of section 6.5; whichever fires first destroys the socket.)

Clients print the shutdown reason and exit cleanly (#16).
