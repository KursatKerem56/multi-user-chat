# Appendix A. Protocol reference

This appendix gives the reference material that section 2 summarises: the modules (Figure A.1 and Table A.1), the requests and events (Tables A.2 and A.3), the error codes (Table A.4) and the requests accepted in each session state (Table A.5). The full specification is `docs/PROTOCOL.md`.

```mermaid
flowchart TB
    subgraph Client["Client process (client/)"]
        direction LR
        UI["Command line"] <--> CN["ChatConnection<br/>requests · replies · events"] <--> CC["Codec"]
    end
    subgraph Server["Server process (server/): one thread, one event loop"]
        direction LR
        L["ChatServer<br/>accept · limit · shutdown"] --> SE["Session<br/>one per connection"] --> H["Handlers<br/>one per request"] <--> ST[("State<br/>users · rooms")]
        HB["Heartbeat"] --> SE
        H --> LG["Logger"]
    end
    Client <==>|"TCP :5050"| Server
```

_Figure A.1: Components. Solid arrows are calls within a process; the double arrow is the TCP connection. Both sides use the same codec and protocol constants from `common/`._

| Component | Module                | Responsibility                                                                                                             |
| --------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Protocol  | `common/protocol.js`  | Message types, error codes, limits and name rules, shared so client and server cannot disagree                             |
| Codec     | `common/framing.js`   | `encode()` builds one frame; `FrameDecoder` turns a byte stream back into frames                                           |
| Server    | `server/server.js`    | Accepts connections, enforces the client limit, dispatches requests in the order of checks (§2.3.3), cleans up, shuts down |
| Session   | `server/session.js`   | Per-connection state: username, rooms, decoder, send-queue watch, timers                                                   |
| State     | `server/state.js`     | The `users` and `rooms` tables and their invariants (§3.2)                                                                 |
| Handlers  | `server/handlers.js`  | One function per request type                                                                                              |
| Heartbeat | `server/heartbeat.js` | Pings silent clients and drops those that stop answering                                                                   |
| Logger    | `server/logger.js`    | Timestamped log lines and counters used as test evidence                                                                   |
| Client    | `client/`             | Connects and registers, matches replies to requests, prints events, reads commands such as `/join` and `/msg`              |

_Table A.1: Components and their modules._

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

_Table A.2: Requests._

| Event      | Fields                              | Sent to                             |
| ---------- | ----------------------------------- | ----------------------------------- |
| `welcome`  | `server`, `version`, `maxFrameSize` | a new client, on connect            |
| `message`  | `room`, `from`, `text`, `ts`        | every member of the room            |
| `private`  | `from`, `to`, `text`, `ts`          | the target of a `pm`                |
| `joined`   | `room`, `user`                      | the other members of the room       |
| `left`     | `room`, `user`, `reason`            | the remaining members               |
| `shutdown` | `reason`                            | every client, when the server stops |
| `ping`     | –                                   | a client silent for 15 s            |

_Table A.3: Events._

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
| `FRAME_TOO_LARGE`    | The `message` or `private` event would be above 64 KiB                | open       |
| `INTERNAL_ERROR`     | A bug in the server while handling the request                        | open       |

_Table A.4: Error codes, in the order the server checks them._

| State        | Accepted requests            | Any other request                 |
| ------------ | ---------------------------- | --------------------------------- |
| `Connected`  | `register`, `ping`, `quit`   | `NOT_REGISTERED`                  |
| `Registered` | everything except `register` | `register` → `ALREADY_REGISTERED` |
| `Closed`     | –                            | –                                 |

_Table A.5: Requests accepted in each state._
