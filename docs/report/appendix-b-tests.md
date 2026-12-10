# Appendix B. Test environments and scenarios

This appendix lists the machines of the run across machines (Table B.1), where each test ran (Table B.2) and the test scenarios (Table B.3), and Figure B.1 shows one of the packet captures. Each scenario's cases, raw logs and captures are in the evidence folders listed in `evidence/README.md`.

| Machine            | OS                     | IPv4 address                | Role                          |
| ------------------ | ---------------------- | --------------------------- | ----------------------------- |
| Ubuntu VM, bridged | Ubuntu 24.04.4 LTS     | 192.168.136.210             | server, listening on TCP 5050 |
| Windows PC         | Windows 11             | 192.168.136.101             | clients                       |
| WSL2 on the PC     | Ubuntu 26.04.1 LTS     | 192.168.160.224, behind NAT | clients                       |
| Kali VM, bridged   | Kali GNU/Linux Rolling | 192.168.136.204             | clients, malformed-frame tool |

_Table B.1: Machines of the run across machines, 3 December 2026 (`evidence/multi-machine/`)._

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

_Table B.2: Test environments._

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

_Table B.3: Test scenarios and their status on 4 December._

![P4: one 60,048-byte chat frame in 42 TCP segments](../../evidence/pcap/2026-11-27-long-message-1.png)

_Figure B.1: One 60,048-byte chat frame split into 42 TCP segments (capture P4). The Comment column shows which part of the frame each segment carries._
