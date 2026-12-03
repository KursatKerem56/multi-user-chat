# 1. Objective and scope

The objective is a **multi-user chat system over TCP** in which one server serves many clients at the same time, with an **application-level protocol of our own design** on top of the connection. TCP delivers an ordered byte stream with no message boundaries, so the protocol has to define where each message begins and ends. The server has to keep consistent state while clients join, talk and leave concurrently, and it must keep running when a client disconnects suddenly or sends malformed data.

The server and a command-line client are written in JavaScript on Node.js, using only its built-in `net` module; no chat or messaging framework is used.

**Implemented.** Every required feature works and is tested:

- concurrent clients: at least 5 required, 100 by default and up to 2 000;
- usernames that are unique regardless of case, with duplicates rejected and the user asked again;
- rooms: join, leave, messages to every member;
- private messages between two users;
- a length-prefixed framing protocol with JSON messages and defined error codes;
- recovery from sudden disconnects: the server frees the user's name and rooms and tells the other members.

Beyond the requirements, the system can also:

- list rooms, room members and online users;
- detect dead connections with heartbeat pings (the one stretch goal);
- disconnect clients that stop reading (slow consumers);
- write structured logs and counters for the test evidence.

We also built a load generator and a malformed-frame sender for the measurements and the error tests.

**Assumptions and limits.** The chat runs on a trusted local network for a few tens of users. Within that scope:

- **No security.** Traffic is plain text with no encryption (TLS) and no passwords; whoever connects first gets a name.
- **No persistence.** All state is in memory, so stopping the server loses every user and room, and there is no message history: a user sees only what is sent while they are in the room.
- **No offline delivery.** A private message to a user who is not online is refused.
- **One server process.** It runs on one CPU core, with no replication or failover.
- **Text only.** No file transfer and no graphical interface.
- **No rate limiting** beyond the frame-size and send-queue limits.
