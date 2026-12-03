# 5. Findings

All results below come from the evidence folders listed in `evidence/README.md`, where each case has its initial conditions, steps, expected and observed results, and the raw logs, CSV files and captures. Section 4 describes the environments and how each value was measured.

## 5.1 Functional and error tests

Every required scenario passed. The table summarises them; the full per-case tables are in the evidence folders.

| Scenario (issue)                      | Cases  | Result | What the run shows                                                                                                                                                                                                                     |
| ------------------------------------- | ------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal operation (#21)                | N1–N13 | 13/13  | Five real clients used every command. Room messages reached exactly the room's members, with the same server timestamp; private messages reached only their target.                                                                    |
| Existing username (#24)               | D1–D6  | 6/6    | A taken name is refused with `USERNAME_TAKEN` and the client can retry on the same connection. When eight connections asked for one name at once, exactly one got it.                                                                  |
| Sudden termination of a client (#25)  | K1–K5  | 5/5    | The room was told and the name was freed every time. An idle killed client closed with FIN; one killed with unread data closed with RST. Half a message (30,024 bytes) was discarded and reached no one.                               |
| Adapter disconnected, heartbeat (#17) | H1–H2  | 2/2    | With no FIN or RST, the server pinged twice and dropped the client 45.2 s after its last data, inside the documented 45–48 s.                                                                                                          |
| Error conditions (#26)                | E1–E14 | 14/14  | Unreachable servers gave one clear message and exit code 1 (a dropped connection attempt timed out after about 5 s). On Ctrl+C every client got a shutdown notice and exited within 33 ms. Malformed frames got the documented errors. |

Two results show the single event loop at work. In D3 the eight registrations were decided within two milliseconds, the first one accepted: each handler runs to the end before the next starts, so checking and taking a name cannot be interleaved. And in E8, payload errors kept the connection open and in sync, while framing errors closed it, as the protocol specifies.

## 5.2 Multiple users sending simultaneously (#22)

Five clients each sent 20,000 messages of 100 bytes to one room with no delay, in 3 runs. Every run delivered all 500,000 expected deliveries (each message to all five members, the sender included), with none lost, corrupted, duplicated or out of order per sender. Throughput was about 318,000–321,000 deliveries per second; average latency was 4.4, 11.6 and 11.0 ms. Run 1 was faster probably because the three runs share one server, which had already been used in runs 2 and 3.

A debug-logged run checked that the senders really overlapped: the server received the 1,000 requests in 24 blocks of consecutive requests from one sender. Clients sending one after another would give 5 blocks. Even so, no delivery was corrupted, so frames from different senders never mixed.

## 5.3 Long messages and message boundaries (#23, #29)

All 36 checks (12 cases, 3 repetitions) passed, and all 165 received copies matched the sent text by SHA-256.

- **Largest message.** The frame limit of 65,536 bytes applies to the whole JSON payload. The server adds the sender name and a timestamp to a `say` request when it relays it, so for user `alice` in room `lab` the largest deliverable text is **65,461 bytes**. 64 KB of text cannot be sent in one message.
- **Two kinds of rejection.** One byte more is refused with `FRAME_TOO_LARGE` and the sender stays connected, because the request fits but the relayed message would not. A request that is itself over the limit is rejected from its 4-byte header and the connection is closed. The second case was missing from the protocol document; it was added in #83.
- **Boundaries.** A maximum-size message written in 45 pieces reached the server as 45 chunks and was delivered intact; five messages written at once reached the server in one chunk and were delivered as five separate messages, in order. One read is therefore not one message: the receiver relies on the length prefix.

The packet captures show the same on a link with a normal MTU of 1,500 bytes (P4, P5 in `evidence/pcap/`):

![P4: one 60,048-byte chat frame in 42 TCP segments](../../evidence/pcap/2026-11-27-long-message-1.png)

_Figure 5.1._ One chat frame of 60,048 bytes from alice to the server. TCP split it into 42 segments: 41 of 1,448 bytes (1,500 minus IP, TCP and timestamp headers) and one of 680. The Comment column shows which part of the frame each segment carries. The server joined them into one message using the length prefix.

![P5: 17 complete chat frames in one TCP segment](../../evidence/pcap/2026-11-27-coalesce-1.png)

_Figure 5.2._ The opposite case: carol sent 30 short messages, which the server relayed to bob behind a 50 ms round trip. While acknowledgements were on their way, frames queued in the server's kernel, and packet 25 carried 17 complete frames in one 1,394-byte segment. bob's client separated them by their length prefixes and printed all 30 in order.

## 5.4 Load and scale (#27)

75 runs: one room with 5, 10, 25, 50 and 100 clients, 5 loads, each repeated 3 times on a new server. Values are means of clean runs.

| Load (per client) | p95 latency, 5 clients | p95 latency, 100 clients | Deliveries/s, 100 clients | Server CPU, 100 clients |
| ----------------- | ---------------------- | ------------------------ | ------------------------- | ----------------------- |
| 100 B, 2 msg/s    | 1.6 ms                 | 26.0 ms                  | 20,989                    | 6.3 %                   |
| 100 B, 10 msg/s   | 1.5 ms                 | 25.9 ms                  | 100,716                   | 28.1 %                  |
| 1,024 B, 2 msg/s  | 1.7 ms                 | 32.7 ms                  | 20,981                    | 6.8 %                   |
| 8,192 B, 2 msg/s  | 3.0 ms                 | 97.3 ms                  | 20,835                    | 8.4 %                   |
| 100 B, no delay   | 187.7 ms               | 3,796.2 ms               | 435,952                   | 94.9 %                  |

**At fixed rates the server kept up.** All 60 fixed-rate runs delivered every message. Latency grew with the number of clients because all bots send on the same schedule: with 100 clients one burst means 10,000 deliveries, which take a few tens of milliseconds to send out. Larger messages made this slower (97.3 ms at 8 KB).

![Throughput with no send delay](../../evidence/scale/throughput-no-delay.svg)

_Figure 5.3._ Throughput with no send delay. It rose from about 326,000 deliveries/s with 5 clients to about 423,000 with 25, and then levelled off (436,000 with 100). Here the server used about 95 % of one core and the load generator about 98–99 %, so this is the limit of the whole test setup, not a proven limit of the server.

**Where the design starts to struggle.** The server runs on one event loop, so it cannot use the machine's other 19 threads, and a message to a room of _n_ clients means _n_ writes. With no delay, messages were produced faster than they could be delivered, so they waited in queues and p95 latency reached 3.8 s. In 2 of the 15 no-delay runs (both with 10 clients), some bots' queues passed the 4 MiB slow-consumer limit and the server disconnected 9 bots. This protected its memory, which peaked at 112 and 123 MB against 78 MB in the clean 10-client run, but 471,861 deliveries were not made. Clients that stayed connected also missed messages: the dropped bots' unread requests were discarded, so in one run 15,858 messages were never relayed to anyone.

## 5.5 What the results do not show

All measurements ran on one machine at a time, over loopback or a virtual link; runs across physical machines (#28) are still open. The load generator runs all bots in one thread, so the no-delay figures are limited by it as well as by the server. Section 6 discusses these limits.
