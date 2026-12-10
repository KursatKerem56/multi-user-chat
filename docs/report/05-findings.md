# 5. Findings

All results come from the evidence folders listed in `evidence/README.md`, where each case has its initial conditions, steps, expected and observed results, and the raw logs, CSV files and captures. Section 4 describes the environments and how each value was measured.

## 5.1 Functional and error tests

Every required scenario passed, as Table 5.1 summarises; the per-case tables are in the evidence folders.

| Scenario (issue)                      | Cases  | Result | What the run shows                                                                                                                                               |
| ------------------------------------- | ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal operation (#21)                | N1–N13 | 13/13  | Five real clients used every command. Room messages reached exactly the room's members; private messages reached only their target.                              |
| Existing username (#24)               | D1–D6  | 6/6    | A taken name is refused with `USERNAME_TAKEN` and the client can retry. Of eight simultaneous requests for one name, exactly one succeeded.                      |
| Sudden termination of a client (#25)  | K1–K5  | 5/5    | The room was told and the name freed every time. An idle killed client closed with FIN, one with unread data with RST.                                           |
| Adapter disconnected, heartbeat (#17) | H1–H2  | 2/2    | With no FIN or RST, the server dropped the client 45.2 s after its last data, within the designed 45–48 s.                                                       |
| Error conditions (#26)                | E1–E14 | 14/14  | Unreachable servers gave one clear message and exit code 1. On Ctrl+C every client got a notice and exited in 33 ms.                                             |
| Across machines (#28)                 | M1–M3  | 3/3    | N1–N13 and every E8 case passed from other machines, and 20 load runs lost no message. Median mean latency: 2.4 ms on localhost, 4.5–9.6 ms from other machines. |

_Table 5.1: Functional and error test results._

In E8, payload errors kept the connection open and in sync, while framing errors closed it, as the protocol specifies. D3 shows the single event loop at work: the eight registrations were decided within two milliseconds and only the first was accepted (§3.1).

## 5.2 Multiple users sending simultaneously (#22)

Five clients each sent 20,000 messages of 100 bytes to one room with no delay, in 3 runs. Every run delivered all 500,000 expected deliveries (each message to all five members, the sender included), with none lost, corrupted, duplicated or out of order per sender. Throughput was about 318,000–321,000 deliveries per second. Average latency was 4.4 ms in run 1 and 11.6 and 11.0 ms in runs 2 and 3, which started on a server that had already been used.

A debug-logged run checked that the senders really overlapped: the server received the 1,000 requests in 24 blocks of consecutive requests from one sender, where clients sending one after another would give 5; still no delivery was corrupted, so frames from different senders never mixed.

## 5.3 Long messages and message boundaries (#23, #29)

All 36 checks (12 cases, 3 repetitions) passed, and all 165 received copies matched the sent text by SHA-256.

- **Largest message.** The 65,536-byte frame limit applies to the whole JSON payload, and the server adds the sender name and a timestamp when it relays a `say`. So for user `alice` in room `lab` the largest deliverable text is **65,461 bytes**, and 64 KB of text cannot be sent in one message.
- **Two kinds of rejection.** One byte more is refused with `FRAME_TOO_LARGE` while the sender stays connected, because the request fits but the relayed message would not. A request that is itself over the limit is rejected from its 4-byte header and the connection is closed, as the protocol always specified.
- **Boundaries.** A maximum-size message written in 45 pieces reached the server as 45 chunks and was delivered intact; five messages written at once reached the server in one chunk and were delivered as five messages, in order. One read is therefore not one message: the receiver relies on the length prefix.

The packet captures show the same on a link with a normal MTU of 1,500 bytes. In capture P4 (Figure B.1), TCP sent one 60,048-byte frame as 41 segments of 1,448 bytes (1,500 minus IP, TCP and timestamp headers) and one of 680, and the server joined them into one message using the length prefix. Capture P5 shows the opposite case: 17 complete short frames carried in one 1,394-byte segment, which the client separated by their length prefixes.

## 5.4 Load and scale (#27)

75 runs: one room with 5, 10, 25, 50 and 100 clients, 5 loads, each repeated 3 times on a new server. Table 5.2 gives the means of clean runs.

| Load (per client) | p95 latency, 5 clients | p95 latency, 100 clients | Deliveries/s, 100 clients | Server CPU, 100 clients |
| ----------------- | ---------------------- | ------------------------ | ------------------------- | ----------------------- |
| 100 B, 2 msg/s    | 1.6 ms                 | 26.0 ms                  | 20,989                    | 6.3 %                   |
| 100 B, 10 msg/s   | 1.5 ms                 | 25.9 ms                  | 100,716                   | 28.1 %                  |
| 1,024 B, 2 msg/s  | 1.7 ms                 | 32.7 ms                  | 20,981                    | 6.8 %                   |
| 8,192 B, 2 msg/s  | 3.0 ms                 | 97.3 ms                  | 20,835                    | 8.4 %                   |
| 100 B, no delay   | 187.7 ms               | 3,796.2 ms               | 435,952                   | 94.9 %                  |

_Table 5.2: Latency, throughput and server CPU with 5 and 100 clients._

**At fixed rates the server kept up.** All 60 fixed-rate runs delivered every message. Latency grew with the number of clients because all bots send on the same schedule: with 100 clients one burst means 10,000 deliveries, which take a few tens of milliseconds to send out. Larger messages made this slower (97.3 ms at 8 KB).

![Throughput with no send delay](../../evidence/scale/throughput-no-delay.svg)

_Figure 5.1: Throughput with no send delay, by number of clients._

As Figure 5.1 shows, throughput with no delay rose from about 326,000 deliveries/s with 5 clients to about 423,000 with 25, and then levelled off (436,000 with 100). The server used about 95 % of one core and the load generator about 98–99 %, so this is the limit of the whole test setup, not a proven limit of the server.

**Where the design starts to struggle.** One event loop cannot use the machine's other 19 threads, and a message to a room of _n_ clients means _n_ writes. With no delay, messages were produced faster than they could be delivered, so they waited in queues and p95 latency reached 3.8 s. In 2 of the 15 no-delay runs (both with 10 clients), some bots' queues passed the 4 MiB slow-consumer limit and the server disconnected 9 bots. This protected its memory, which peaked at 112 and 123 MB against 78 MB in the clean 10-client run, but 471,861 deliveries were not made, and because the dropped bots' unread requests were discarded, in one run 15,858 messages were never relayed to anyone.
