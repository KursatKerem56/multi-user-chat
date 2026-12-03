# 4. Test methodology

Test records are kept under `evidence/`; functional scenarios give initial conditions, steps, expected and observed results. Automated tests (`node:test`) run locally and in CI: per-feature tests (registration, rooms, room and private messages, user lists, disconnects) and integration tests on a real server (#79), including a scripted session through every request type and a seeded random walk of requests and abrupt disconnects.

## 4.1 Environment

Table 4.1 lists where each test ran.

| Tests                    | Environment                                                                                                          | Node.js                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| #22, #27                 | Linux (kernel 7.0), i7-12700H (20 threads), 15.2 GiB; loopback                                                       | v24.22.3                         |
| #23                      | Linux (kernel 7.0); loopback. CPU and memory not recorded                                                            | v24.22.3                         |
| Normal operation (#21)   | Windows 11, one machine; loopback                                                                                    | v22.14.0                         |
| Error conditions (#26)   | Windows 11, one machine; loopback                                                                                    | v22.14.0                         |
| Existing username (#24)  | One Linux machine; loopback                                                                                          | v22.23.5                         |
| Dead connection (#17)    | WSL2 on Windows; one client in a network namespace with a virtual adapter, no VM                                     | v22.22.1                         |
| Client termination (#25) | WSL2 on Windows                                                                                                      | v22.22.1                         |
| Packet captures (#29)    | WSL2 on Windows; two network namespaces joined by a virtual link: MTU 1,500, 25 ms delay each way                    | v22.22.1                         |
| Across machines (#28)    | Ubuntu 24.04 VM as server; clients on the Windows 11 PC, in WSL2 and in a Kali VM; all on one PC, on a phone hotspot | server v22.23.2; clients v22–v24 |

_Table 4.1: Test environments._

## 4.2 Scenarios

Table 4.2 lists the scenarios in the three required groups (normal operation, load and scale, and error conditions) and the run across machines.

| Test                                                                                                                                 | Issue | Status, 4 Dec |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----- | ------------- |
| **Normal:** 13 steps (N1–N13) with five real clients covering every chat command                                                     | #21   | Done          |
| **Normal:** five clients each send 20,000 messages of 100 B at once; 3 runs                                                          | #22   | Done          |
| **Normal:** long and oversize messages, split and joined writes; 12 cases × 3                                                        | #23   | Done          |
| **Load:** 5–100 clients; 100 B, 1,024 B and 8,192 B; fixed rates and no delay                                                        | #27   | Done          |
| **Error:** existing username (D1–D6), e.g. eight simultaneous registrations (D3) and reuse of a name after an abrupt disconnect (D5) | #24   | Done          |
| **Error:** adapter disabled without FIN or RST; heartbeat must detect it                                                             | #17   | Done          |
| **Error:** clients killed while idle, mid-message and five at once, and an adapter disconnected (K1–K5)                              | #25   | Done          |
| **Error:** 14 cases (E1–E14): unreachable server, invalid names, server stopped or killed, malformed frames, invalid commands        | #26   | Done          |
| **Across machines:** normal operation (N1–N13) and malformed frames (E8) from other machines, and latency compared with localhost    | #28   | Done          |

_Table 4.2: Test scenarios and their status on 4 December._

## 4.3 Tools

- **Normal-run and error-run runners:** start real clients, type each step into them as a user would, and check what every client printed and its exit code. The error runner also starts, stops (with a real Ctrl+C) and kills servers itself.
- **Load generator:** bots join their room, then send. It checks loss, corruption, duplicates and per-sender order (not whether all members see the same order), and counts error replies and disconnects.
- **Long-message test:** compares SHA-256 hashes of sent and received text and counts data chunks per delivered message.
- **Raw-frame tool**, **duplicate-name runner** and **client-kill runner:** produce malformed or out-of-order input, simultaneous registrations, and real clients killed by a signal.
- **Server logs** give disconnect reasons and, at debug level, every frame. #22 uses them to check that senders' requests interleave.
- **Packet captures** (#29): `tcpdump` on the virtual link, annotated with `tshark` to show which chat frames each TCP segment carries. The normal MTU makes long messages split into segments as on a real network; loopback's 65,536-byte MTU would not.

## 4.4 Measurements

- **Latency:** from just before a bot writes a message until a room member (including the sender) decodes it. One monotonic clock (`performance.now()`) times both ends, so no clock synchronisation is needed; delay inside the generator is included. We report the average and 95th percentile.
- **Throughput:** correct deliveries divided by the time from first send to last delivery. One message to _n_ members counts as _n_ deliveries. Byte throughput excludes TCP/IP headers.
- **CPU:** process CPU time (server from Linux `/proc`, generator from Node), read once at the start and once at the end, as a percentage of one core. The interval ends after a 300 ms wait following the last delivery, or after the idle timeout when deliveries are missing, so every figure understates the load while sending; for #22's runs of about 1.56 s, by about 16%.
- **Memory:** the server's largest resident memory, sampled every 200 ms.
- **Load runs:** fixed-rate runs send for about 10 s, with all bots on the same schedule, causing bursts. No-delay runs plan 2,000,000 deliveries each, so each receiver gets 2,000,000/_n_ and client counts are not directly comparable.
- **Repetitions:** each of the 25 load configurations (#27) runs 3 times, each on a new server; #22's three runs share one server. #27 reports the mean (with sample standard deviation) of clean runs; runs with losses or disconnects are reported separately and kept in the raw data.
- **Limits:** loopback has no real network delay, loss or bandwidth limit. The run across machines (#28) used virtual machines on one PC. The PC's traffic to the server VM did not leave the PC, and the path between the VMs was not checked, so this run does not show the chat over a real network. All bots share one thread, so near 100% generator CPU the results do not prove the server's limit.
