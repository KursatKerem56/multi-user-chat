# Test evidence

Deliverable 4 of the assignment: _"Measurement tables, relevant screenshots, logs, or packet captures."_ This page is the index (issue #31). Each scenario has its own folder, and its `README.md` holds the record the assignment asks for: initial conditions, steps, expected result, observed result and PASS/FAIL. The raw data (logs, CSV files, captures, screenshots) sits next to it.

## Status at a glance

| Scenario                                                   | Folder                                                | Issue | Cases                      | Result                                             | Run on                                  |
| ---------------------------------------------------------- | ----------------------------------------------------- | ----- | -------------------------- | -------------------------------------------------- | --------------------------------------- |
| Normal operation                                           | [`normal/`](normal/README.md)                         | #21   | N1–N13                     | PASS (13/13)                                       | 2026-12-02, Windows 11, loopback        |
| Multiple users sending simultaneously                      | [`concurrent/`](concurrent/README.md)                 | #22   | 3 runs × 5 senders         | PASS                                               | 2026-11-26, one Linux machine, loopback |
| Long messages and message boundaries                       | [`long/`](long/README.md)                             | #23   | 12 cases × 3 repetitions   | PASS (36/36 checks)                                | 2026-11-26, one Linux machine, loopback |
| Connecting with an existing username                       | [`duplicate-username/`](duplicate-username/README.md) | #24   | D1–D6                      | PASS (6/6)                                         | 2026-11-23, one Linux machine, loopback |
| Sudden termination of a client                             | [`client-kill/`](client-kill/README.md)               | #25   | K1–K5                      | PASS (5/5)                                         | 2026-11-26, Windows PC with WSL2        |
| Error conditions                                           | [`errors/`](errors/README.md)                         | #26   | E1–E14                     | PASS (14/14)                                       | 2026-12-02, Windows 11, loopback        |
| Load and scale variation                                   | [`scale/`](scale/README.md)                           | #27   | 25 configurations × 3 runs | 73/75 clean; 2 runs with slow-consumer disconnects | 2026-11-26, one Linux machine, loopback |
| Several physical machines                                  | [`multi-machine/`](multi-machine/README.md)           | #28   | M1–M3                      | PASS (3/3)                                         | 2026-12-03, Windows PC with WSL2, 2 VMs |
| Packet captures                                            | [`pcap/`](pcap/README.md)                             | #29   | P1–P6                      | PASS (6/6)                                         | 2026-11-27, Windows PC with WSL2        |
| A client whose network adapter is disconnected (heartbeat) | [`heartbeat/`](heartbeat/README.md)                   | #17   | H1–H2                      | PASS (2/2)                                         | 2026-11-25, Windows PC with WSL2        |

Every scenario has been run. If one is run again, its owner updates its row here in the same PR as the new results.

## By assignment requirement

The assignment asks for three groups of scenarios and names four tests explicitly.

| Requirement                                                                                       | Covered by                                                                                                  |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| _Normal operation:_ correct functioning of the expected features                                  | [`normal/`](normal/README.md)                                                                               |
| _Load or scale variation:_ more clients, heavier traffic                                          | [`scale/`](scale/README.md) (#27); the burst of 500,000 deliveries in [`concurrent/`](concurrent/README.md) |
| _Error conditions:_ disconnections, inaccessible servers, corrupted messages, connection failures | [`errors/`](errors/README.md), [`client-kill/`](client-kill/README.md), [`heartbeat/`](heartbeat/README.md) |
| Multiple users sending messages simultaneously                                                    | [`concurrent/`](concurrent/README.md)                                                                       |
| Long messages                                                                                     | [`long/`](long/README.md), and P4 in [`pcap/`](pcap/README.md) on the wire                                  |
| Connecting with an existing username                                                              | [`duplicate-username/`](duplicate-username/README.md)                                                       |
| Sudden termination of a client                                                                    | [`client-kill/`](client-kill/README.md), and P2, P3 in [`pcap/`](pcap/README.md) on the wire                |

The packet captures in [`pcap/`](pcap/README.md) back up several of these at the TCP level: the handshake and clean close, a killed client's FIN or RST, one long message split over many segments, and several small messages merged into one.

## Automated tests

Besides these manual and scripted runs, the unit and integration tests in [`tests/`](../tests/) run on every pull request in CI (Node 22 and 24, [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)). They are not repeated here. Run them with `npm test`. Of particular interest for the report:

- [`tests/scenario.test.js`](../tests/scenario.test.js): a scripted session through every request type, and a seeded random walk of requests and abrupt disconnects, with the server state checked after every step (#18).
- [`tests/disconnect.test.js`](../tests/disconnect.test.js): every kind of sudden disconnect, slow clients and 20 clients killed at once (#12).
- [`tests/framing.test.js`](../tests/framing.test.js): the decoder fed every possible split point and random chunk sizes (#5).

## How a scenario folder is laid out

New scenario folders use this layout, so the report and the reader can find things in the same place. The folders made before it was written all have a results summary, the test environment and the per-case record, but not all of them have the last two sections yet.

| Section in `README.md` | Contents                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| Results summary        | One line per case, with `PASS`, `FAIL` (linking the bug issue) or `–` (not run yet)                     |
| Test environment       | Date, tester, commit, Node.js version, OS and machines, server address                                  |
| Per case               | **Initial conditions**, **steps**, **expected result**, **observed result**, and the files that show it |
| Limitations            | What the run does not show (for example: loopback only, no real network delay)                          |
| Evidence files         | Every file in the folder and what it is                                                                 |

Raw data stays next to the README that uses it: server logs (`*.log`), client transcripts (`*.txt`), measurements (`*.csv`), captures (`*.pcap`, `*.pcapng`) and screenshots (`*.png`). In new folders, files from a dated run start with the date, for example `2026-11-26-server.log`; some earlier folders use plain names such as `server.log` and `run.txt`. A script that produced the results (`run.sh`, a runner in [`tools/`](../tools/)) is linked from the README, so the run can be repeated.

To add a scenario, copy the layout of a folder that has every section, such as [`concurrent/`](concurrent/README.md) or [`long/`](long/README.md), and add a row to both tables above.
