# 4. Test methodology

Test records are kept under `evidence/`, each scenario with its initial conditions, steps, and expected and observed results. Automated tests (`node:test`) run locally and in CI: per-feature tests and integration tests on a real server (#79), including a scripted session through every request type and a seeded random walk of requests and abrupt disconnects.

## 4.1 Environment

Most tests ran on one machine over loopback: the simultaneous-sender, long-message and load tests (#22, #23, #27) on Linux with Node.js 24, the existing-username test (#24) on Linux with Node.js 22, and the normal-operation and error tests (#21, #26) on Windows 11 with Node.js 22. The dead-connection test, client termination and the packet captures (#17, #25, #29) ran in WSL2, using network namespaces where a link had to be cut or shaped. The run across machines (#28) used the machines of §2.1. Table B.2 gives each environment in full.

## 4.2 Scenarios

The scenarios cover the three required groups: **normal operation** (all chat commands with five real clients, #21; five simultaneous senders, #22; long and oversize messages, #23), **load and scale** (5–100 clients at several message sizes and rates, #27) and **error conditions** (an existing username, #24; a dead connection, #17; clients killed suddenly, #25; 14 error cases from an unreachable server to malformed frames, #26). The run across machines (#28) repeated the normal and malformed-frame cases. Table B.3 lists all scenarios and Table 5.1 their results.

## 4.3 Tools

- **Normal-run and error-run runners** start real clients, type each step into them as a user would, and check what every client printed and its exit code. The error runner also starts, stops (with a real Ctrl+C) and kills servers.
- The **load generator**'s bots join their room, then send; it checks loss, corruption, duplicates and per-sender order, and counts error replies and disconnects. The **long-message test** compares SHA-256 hashes of sent and received text.
- A **raw-frame tool**, a **duplicate-name runner** and a **client-kill runner** produce malformed or out-of-order input, simultaneous registrations and clients killed by a signal. **Server logs** give disconnect reasons and, at debug level, every frame.
- **Packet captures** (#29): `tcpdump` on a virtual link with the normal 1,500-byte MTU (loopback's 65,536 bytes would not split long messages), annotated with `tshark` to show which chat frames each segment carries.

## 4.4 Measurements

- **Latency:** from just before a bot writes a message until a room member (including the sender) decodes it, timed on one monotonic clock (`performance.now()`), so no clock synchronisation is needed. We report the average and 95th percentile.
- **Throughput:** correct deliveries per second, from first send to last delivery; one message to _n_ members counts as _n_ deliveries.
- **CPU and memory:** process CPU time read at the start and the end, as a percentage of one core, and the server's largest resident memory, sampled every 200 ms. The CPU interval ends after a short wait following the last delivery, so it understates the load while sending (for #22, by about 16%).
- **Load runs:** fixed-rate runs send for about 10 s with all bots on the same schedule; no-delay runs plan 2,000,000 deliveries each. Each of the 25 load configurations (#27) runs 3 times on a new server, and we report the mean (with sample standard deviation) of clean runs; runs with losses or disconnects are reported separately. #22's three runs share one server.
- **Limits:** loopback has no real network delay, loss or bandwidth limit, and in the run across machines (#28) the PC's traffic to the server VM never left the PC, so no run shows the chat over a real network. All bots share one thread, so near 100% generator CPU the results do not prove the server's limit.
