# Live demo plan

Issue #41. The assignment says screenshots taken in advance are not enough: the application must run live during the presentation. This file is the demo script, the pre-flight checklist, the rehearsal log and the mock Q&A question bank.

> **Status: draft.** Commands and expected output are written against the planned client commands (#15) and the protocol in [`PROTOCOL.md`](PROTOCOL.md), and must be re-checked once the server and client are merged. Timings are filled in at the rehearsals. The slot split depends on the slides (#40).

## Time budget

The whole slot is 10–15 minutes including Q&A.

| Part                    | Target  |
| ----------------------- | ------- |
| Slides (#40)            | 4–5 min |
| Live demo (this script) | 5–6 min |
| Q&A                     | 3–4 min |

## Setup

At least two physical machines (see #28), all on the same network, ideally a phone hotspot we control.

| Machine | Runs                                      | Operator | IP address |
| ------- | ----------------------------------------- | -------- | ---------- |
| A       | Server, Wireshark, projector              |          |            |
| B       | Clients `alice` and `bob` (two terminals) |          |            |
| C       | Client `carol`                            |          |            |

One person narrates; the operators type. Every terminal uses a large font (at least 18 pt) and has its username in the window title.

Below, `<A>` stands for machine A's IP address.

## Demo script

### D1: Start the server (≈30 s)

- **Machine A:** `npm run server -- --port 5050`
- **Say:** "The server listens on every interface on TCP port 5050. These two laptops are separate machines on the same network."
- **Show:** the server log line that it is listening.

### D2: Connect and register (≈60 s)

- **Machine B, terminal 1:** `npm run client -- --host <A> --port 5050 --username alice`
- **Machine B, terminal 2:** `npm run client -- --host <A> --port 5050 --username bob`
- **Machine C:** `npm run client -- --host <A> --port 5050`, then enter `alice` at the prompt.
- **Show:** the username is rejected as taken (#24); enter `carol` instead and it is accepted.
- **Say:** "Usernames are unique. The server answers with an error code, and the client asks again without reconnecting."

### D3: Rooms, broadcast and private messages (≈90 s)

| Who   | Types                         | Everyone should see                                                |
| ----- | ----------------------------- | ------------------------------------------------------------------ |
| alice | `/join general`               | alice joins `general`                                              |
| bob   | `/join general`               | bob joins `general`                                                |
| carol | `/join general`               | carol joins `general`                                              |
| alice | `hello everyone`              | bob and carol: `[#general] alice: hello everyone`                  |
| carol | `/rooms`, then `/who general` | `general` with alice, bob and carol                                |
| bob   | `/join networks`              | bob is now in two rooms                                            |
| carol | `/msg bob see you in the lab` | only bob: `[PM from carol] see you in the lab`; alice sees nothing |

- **Say:** "Room messages go to every member of that room; private messages go only to the recipient. Incoming messages appear while you are typing because receiving runs separately from reading the keyboard."

### D4: Long message (≈45 s)

- **alice:** paste the contents of `docs/demo-long-message.txt`: one 4 KB line of 80 numbered chunks between `START` and `END`.
- **Show:** bob and carol receive it as one message, from `START` through `[80/80]` to `END`.
- **Say:** "TCP is a byte stream, so one `read` can contain part of a message or several messages. Our framing (#5) rebuilds exact message boundaries."

### D5: A client dies suddenly (≈45 s)

- **Machine B:** close bob's terminal window (do not type `/quit`).
- **Show:** the server log notes the disconnect. alice and carol see a leave notice for bob with reason "disconnect". `/users` in carol's client no longer lists bob, and alice and carol can still chat.
- **Say:** "The server notices the closed connection, removes bob from every room, tells the remaining members, and keeps serving everyone else."

### D6: The protocol on the wire (≈45 s)

- **Machine A:** in Wireshark, capture on the network interface with the display filter `tcp.port == 5050` (started before D2).
- **Show:** the three-way handshake of a client connecting, then one `say` frame in the packet bytes: the first 4 bytes (for example `00 00 00 33` = 51) followed by the JSON payload.
- **Say:** "Every message is a 4-byte big-endian length followed by that many bytes of UTF-8 JSON, up to 64 KiB. The receiver reads the length first, so it always knows where a message ends, and it can reject an oversized message from the header alone."

### D7: Server shutdown (≈30 s)

- **Machine A:** `Ctrl+C` in the server terminal.
- **Show:** every client prints the shutdown or "connection lost" message and exits within a few seconds (#16).
- **Say:** "Clients never hang when the server goes away."

## Pre-flight checklist

### The day before

- [ ] Every demo machine has the latest `main` checked out and `npm install` run; `npm run check` passes.
- [ ] Node.js 22+ on every machine (`node --version`).
- [ ] Firewall rule for TCP 5050 on machine A (see the README, "Firewalls"), tested from B and C.
- [ ] Wireshark installed on machine A. On Windows, Npcap installed (with loopback support, for the fallback).
- [ ] `docs/demo-long-message.txt` open in an editor on machine B, ready to copy.
- [ ] Phone hotspot tested with all machines connected; data plan has enough allowance.
- [ ] Laptops and phone fully charged; chargers and a USB-C/HDMI adapter for the projector packed.
- [ ] Full rehearsal done and logged below.

### At the venue (30 minutes before)

- [ ] All machines joined to the hotspot; write the IPs in the [Setup](#setup) table.
- [ ] From B and C, the port is reachable: `Test-NetConnection <A> -Port 5050` (Windows) or `nc -vz <A> 5050`.
- [ ] Projector shows machine A; terminal font is readable from the back of the room.
- [ ] Notifications off, sleep/screen-lock disabled, unrelated windows closed.
- [ ] Quick dry run of D1–D3, then stop everything.

### Just before (5 minutes)

- [ ] Server not running; Wireshark open with the filter typed but not started.
- [ ] Client commands typed into terminal history (press ↑ to run them) so nobody mistypes on stage.

## Fallback plan

Use the first option that works; say briefly which one we are on.

1. **Hotspot fails:** connect all machines to the room Wi-Fi. If devices cannot reach each other (client isolation), go to 2.
2. **No working network between machines:** run the server and all clients on machine A with `--host 127.0.0.1`, in separate terminals side by side. In Wireshark, capture on the loopback adapter.
3. **Machine A fails:** machine B becomes the server. B's operator already has the repository ready.

## Rehearsal log

| #   | Date | Attendees | Network used | Demo time | Total time | Problems found | Fixed? |
| --- | ---- | --------- | ------------ | --------- | ---------- | -------------- | ------ |
| 1   |      |           |              |           |            |                |        |
| 2   |      |           |              |           |            |                |        |

## Mock Q&A

Every member must be able to answer questions about any part of the code. In the mock round, each person answers questions from an area they did **not** build. The last column says where to read up.

### Protocol and framing

| Question                                                                           | Read up in              |
| ---------------------------------------------------------------------------------- | ----------------------- |
| Why does a chat over TCP need its own message framing?                             | `docs/PROTOCOL.md`, #5  |
| How does our frame format mark where a message ends?                               | `docs/PROTOCOL.md`      |
| What happens if one `data` event contains half a message, or three messages?       | `common/` codec, #5     |
| What is the maximum message size, why, and what happens if a client exceeds it?    | `docs/PROTOCOL.md`, #20 |
| Why this payload encoding (text/JSON vs binary)?                                   | `docs/PROTOCOL.md`      |
| Walk through every message exchanged when a user joins a room and sends a message. | `docs/PROTOCOL.md`      |

### Server and concurrency

| Question                                                                               | Read up in           |
| -------------------------------------------------------------------------------------- | -------------------- |
| How does one Node.js process serve many clients at once without threads?               | `docs/DESIGN.md`, #4 |
| Can two clients modify the room list at the same time? Why is there no race condition? | `docs/DESIGN.md`     |
| What happens when one client reads very slowly while others send a lot (backpressure)? | `docs/DESIGN.md`, #6 |
| How are rooms and users stored? What happens to a room when its last member leaves?    | `server/`, #8        |
| How does the server clean up after a client that disappears without saying goodbye?    | #12, #17             |
| How does the heartbeat / idle timeout work, and why is it needed if TCP is reliable?   | #17                  |

### Client

| Question                                                                         | Read up in     |
| -------------------------------------------------------------------------------- | -------------- |
| How does the client show incoming messages while the user is typing?             | `client/`, #15 |
| How does the client tell "connection refused" from "unknown host" and "timeout"? | `client/`, #14 |
| What does the client do when the server closes or resets the connection?         | `client/`, #16 |

### Networking concepts

| Question                                                                            | Read up in       |
| ----------------------------------------------------------------------------------- | ---------------- |
| Why TCP and not UDP for a chat?                                                     | Report §6, #37   |
| Show the three-way handshake and a connection close in the capture. FIN vs RST?     | `evidence/`, #29 |
| What is the difference between listening on `0.0.0.0` and `127.0.0.1`?              | README           |
| What would change to run this over the internet (NAT, firewalls, encryption)?       | Report §6, #37   |
| Which IP addresses and ports appear in the capture, and which side chose each port? | #29              |

### Testing and results

| Question                                                                     | Read up in              |
| ---------------------------------------------------------------------------- | ----------------------- |
| How did you measure performance, and how many clients did the server handle? | Report §5, #27          |
| Which error conditions did you test, and what did you observe?               | `evidence/errors/`, #26 |
| What are the main limitations, and what would you improve next?              | Report §6, #37          |
| Who did what, and which AI tools or libraries did you use?                   | Report §7, #38          |
