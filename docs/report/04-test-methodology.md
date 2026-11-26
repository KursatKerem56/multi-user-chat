# 4. Test methodology

Manual and measurement tests are documented under `evidence/` with initial conditions, steps, expected and observed results. Automated tests (`node:test`) run separately, locally and in CI.

## 4.1 Environment

| Tests                   | Environment                                                                      | Node.js  |
| ----------------------- | -------------------------------------------------------------------------------- | -------- |
| #22, #23, #27           | Linux laptop, i7-12700H (20 threads), 15.2 GiB; loopback                         | v24.22.3 |
| Existing username (#24) | One Linux machine; loopback                                                      | v22.23.5 |
| Dead connection (#17)   | WSL2 on Windows; one client in a network namespace with a virtual adapter, no VM | v22.22.1 |

## 4.2 Scenarios

| Test                                                                              | Issue | Status, 26 Nov |
| --------------------------------------------------------------------------------- | ----- | -------------- |
| **Normal:** 13 manual steps with five clients covering the chat commands          | #21   | Planned        |
| **Normal:** five clients each send 20,000 messages of 100 B at once; 3 runs       | #22   | In review      |
| **Normal:** long and oversize messages, split and joined writes; 12 cases × 3     | #23   | In review      |
| **Load:** 5–100 clients; 100 B, 1,024 B and 8,192 B; fixed rates and no delay     | #27   | In review      |
| **Error:** existing username, including simultaneous registration                 | #24   | Done           |
| **Error:** adapter disabled without FIN or RST; heartbeat must detect it          | #17   | Done           |
| **Error:** sudden client termination                                              | #25   | Planned        |
| **Error:** 14 cases, including unreachable or stopped server and malformed frames | #26   | Planned        |

Testing across physical machines or VMs (#28) is also planned.

## 4.3 Tools

- **Load generator:** bots join their room, then send. It checks loss, corruption, duplicates and per-sender order (not whether all members see the same order), and counts error replies and disconnects.
- **Long-message test:** compares SHA-256 hashes of sent and received text and counts data chunks per delivered message.
- **Raw-frame tool** and **duplicate-name runner:** produce malformed or out-of-order input and simultaneous registrations.
- **Server logs** give disconnect reasons and, at debug level, every frame. #22 uses them to check that senders' requests interleave.
- **Wireshark** captures and TCP segment analysis are planned (#29).

## 4.4 Measurements

- **Latency:** from just before a bot writes a message until a room member (including the sender) decodes it. One monotonic clock (`performance.now()`) times both ends, so no clock synchronisation is needed; delay inside the generator is included. We report the average and 95th percentile.
- **Throughput:** correct deliveries divided by the time from first send to last delivery. One message to _n_ members counts as _n_ deliveries. Byte throughput excludes TCP/IP headers.
- **CPU and memory:** server CPU time (from Linux `/proc`) as an average percentage of one core, and its largest resident memory, sampled every 200 ms. The generator measures its own CPU.
- **Load runs:** fixed-rate runs send for about 10 s, with all bots on the same schedule, causing bursts. No-delay runs plan 2,000,000 deliveries each.
- **Repetitions:** each of 25 load configurations runs 3 times on a new server. Latency, throughput, CPU and memory show the mean (with sample standard deviation) of clean runs. Runs with losses or disconnects are reported separately and kept in the raw data; their CPU averages include idle waiting.
- **Limits:** loopback has no real network delay, loss or bandwidth limit. All bots share one thread, so near 100% generator CPU the results do not prove the server's limit.
