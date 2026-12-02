# Test scenario: long messages and message boundaries

Issue #23. Required scenario from the assignment: _"long messages"_. The goal is to show that message framing works over TCP, which is a byte stream.

## Results summary

- **36 of 36 checks passed:** 12 cases, 3 repetitions each.
- **165 of 165 received copies were identical** to what was sent (SHA-256 of the message text).
- **Largest delivered text: 65,461 bytes** (ASCII, sender `alice`, room `lab`).
- Messages that were split into many writes, or joined into one write, were separated correctly.
- No oversize message reached any receiver.

## Test environment

| Item    | Value                                                                    |
| ------- | ------------------------------------------------------------------------ |
| Date    | 2026-11-26, 14:14 (UTC+03:00)                                            |
| Tester  | Ammar (@Ammarito9)                                                       |
| Commit  | `62d08bf175e2bdc5989673d063725cfee322ec3a` (no uncommitted code changes) |
| Node.js | v24.22.3                                                                 |
| OS      | Linux 7.0.0-44-generic, x86_64                                           |
| Network | Loopback: server and clients on one machine, interface MTU 65,536        |

## Initial conditions and steps

Run `bash evidence/long/run.sh` from the project folder (Linux). A new run writes into a new folder, `evidence/long/runs/<UTC date and time>/`, so the committed results are kept; that folder is ignored by Git. New runs also record the CPU, memory and a SHA-256 of the three scripts in `environment.txt`. The recorded run did not: its scripts were committed about 3 minutes after it.

1. The script starts a new server on port 5050. The server code is unchanged. `count-reads.js` is loaded in front of it to record the size of every chunk the server receives.
2. Five clients register and join room `lab`: the sender `alice` and the receivers `bob`, `carol`, `dave` and `erin`.
3. `alice` sends each case. For delivered messages, the SHA-256 of the text received by all five members (including the sender's own copy) is compared with that of the sent text.
4. After each case, a short marker message must reach everyone who is connected. It shows that chat still works. It also means that anything caused by the case has arrived before the check.
5. After a case that closes the connection, `alice` connects and joins again.
6. All 12 cases are repeated 3 times.

The ASCII texts are random, so a missing, repeated or moved part would change the hash. The multi-byte text mixes characters of 1 to 4 bytes (Turkish, Arabic, Chinese, symbols and emoji).

## Frame limit

A frame is a 4-byte length followed by a JSON payload of at most 65,536 bytes (`docs/PROTOCOL.md`, section 2). The limit applies to the **whole JSON payload**, not only to the text.

The server turns a `say` request into a `message` event, which adds the sender name and a timestamp and is therefore larger than the request. For `alice` in `lab`, the event is 75 bytes larger than the text, and the request is 44 or 45 bytes larger (depending on the number of digits in the request id). So:

- The largest text that can be delivered is 65,536 − 75 = **65,461 bytes**.
- This number changes with the length of the sender and room names. Characters that JSON must escape, such as quotes or line breaks, take more than their original size.
- 64 KB (65,536 bytes) of text cannot be sent in one message.

## Expected and observed results

The expected results come from `docs/PROTOCOL.md` and the server code. "Text", "request" and "event" are sizes in bytes; request and event are JSON payload sizes without the 4-byte header.

| Case                               | Text    | Request       | Event  | Expected                      | Observed (3 of 3 runs) |
| ---------------------------------- | ------- | ------------- | ------ | ----------------------------- | ---------------------- |
| 100 B                              | 100     | 144–145       | 175    | Delivered                     | As expected            |
| 1 KB                               | 1,024   | 1,068–1,069   | 1,099  | Delivered                     | As expected            |
| 16 KB                              | 16,384  | 16,428–16,429 | 16,459 | Delivered                     | As expected            |
| 16 KB multi-byte UTF-8             | 16,384  | 16,428–16,429 | 16,459 | Delivered                     | As expected            |
| Max                                | 65,461  | 65,506        | 65,536 | Delivered                     | As expected            |
| Max, sent in 1,460 B pieces        | 65,461  | 65,506        | 65,536 | Reassembled and delivered     | As expected            |
| Max + 1                            | 65,462  | 65,507        | 65,537 | Error, sender stays connected | As expected            |
| Request payload = frame limit      | 65,491  | 65,536        | 65,566 | Error, sender stays connected | As expected            |
| Request payload = frame limit + 1  | 65,492  | 65,537        | 65,567 | Error, sender is disconnected | As expected            |
| 64 KB of text                      | 65,536  | 65,580        | 65,611 | Error, sender is disconnected | As expected            |
| 5 messages in 1 write              | 5 × 100 | 5 requests    |        | 5 separate messages, in order | As expected            |
| Project client, request over limit | 65,536  | Not sent      |        | Refused by the client library | As expected            |

For both "error" outcomes the code is `FRAME_TOO_LARGE`:

- **Sender stays connected:** the request fits in a frame, but the event would not. The error reply carries the request's id. Nothing is delivered.
- **Sender is disconnected:** the request itself is over the limit. The server rejects it from the 4-byte header, replies with id `null` and closes the connection. The other members get a `left` notice and can still chat.
- **Project client:** the test used the client's connection library (`client/connection.js`), not typed input. It raised `FRAME_TOO_LARGE` and the same connection could send the next message.

## Reads per message

Each value is the number of Node.js `data` events that carried bytes of the frame, for delivered messages. It was the same in all runs.

| Case                      | Server reads of the request | Each member's reads of the delivered message |
| ------------------------- | --------------------------- | -------------------------------------------- |
| 100 B, 1 KB, 16 KB (both) | 1                           | 1                                            |
| Max (1 write)             | 1                           | 2                                            |
| Max, 45 writes            | 45                          | 2                                            |
| 5 messages in 1 write     | 1 (all five together)       | 1 for each message                           |

The server also needed 2 reads for the rejected request whose payload was exactly 65,536 bytes.

- **One message can take many reads.** With 45 writes, spaced 2 ms apart, the server received the message in 45 chunks and still delivered it intact.
- **One read can hold many messages.** The server got all five requests of the joined case in one chunk and found every boundary.
- So a program cannot assume that one read is one message. The receiver uses the 4-byte length to collect exactly one frame.
- In the max case, the delivered frame is 65,540 bytes with its header, and each member needed 2 reads.

These are **not TCP segment counts**, and they were not traced as `recv()` system calls. Loopback has a large MTU (65,536 here), so its segments also differ from those on a real network. Packet captures belong to #29.

## Findings

1. **The protocol document is incomplete for large messages.** Section 4 of `docs/PROTOCOL.md` says the maximum `text` length is whatever keeps the whole frame within the limit. It does not say that the larger `message` event must also fit. The error table describes `FRAME_TOO_LARGE` only as a framing error that closes the connection. It does not describe the second case seen here, where the request fits, the event does not, and the connection stays open. The server code handles this case on purpose (`encodeEvent` in `server/handlers.js`).
2. **Duplicate warning in the server log.** Each of the 6 connections closed for an oversized frame has the `framing error` warning twice in [`server.log`](server.log). After the first error, the decoder keeps it and throws it again for every further chunk that arrives (`common/framing.js`), and the server logs it each time. So the warning repeats once per further chunk: twice here, but with 1,460-byte segments on a real network it could be many more times. In this test it did not affect delivery to other clients.

Both findings were confirmed by the server and protocol owner, and are being fixed in PR #83. The results above were recorded before that fix.

## Limitations

- One machine over loopback. There is no real network delay, loss or normal Ethernet MTU.
- The pieces of 1,460 bytes are separate writes by the test program. They imitate a typical segment size but do not prove how TCP segmented them.
- Only room messages (`say`) were tested, not private messages (`pm`).
- The interactive client was not tested with typed or pasted long input.
- The number of reads can differ between machines, networks and runs.

## Evidence files

| File                                   | Contents                                                            |
| -------------------------------------- | ------------------------------------------------------------------- |
| [`run.sh`](run.sh)                     | Starts the server and runs the test into a new folder under `runs/` |
| [`long-messages.js`](long-messages.js) | Test clients and checks                                             |
| [`count-reads.js`](count-reads.js)     | Records the chunks the server receives                              |
| [`environment.txt`](environment.txt)   | Versions, commit and settings                                       |
| [`run.txt`](run.txt)                   | Output and exit status                                              |
| [`results.csv`](results.csv)           | One row per case and repetition                                     |
| [`receipts.csv`](receipts.csv)         | One row per received copy, with both hashes                         |
| [`server-reads.csv`](server-reads.csv) | Client port and size of every chunk at the server                   |
| [`server.log`](server.log)             | Server log                                                          |
