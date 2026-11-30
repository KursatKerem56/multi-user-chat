# Test scenario: multiple users sending simultaneously

Issue #22. Required scenario from the assignment: _"multiple users sending messages simultaneously"_.

## Results summary

**PASS.** In all 3 runs, 5 clients in one room sent 100,000 messages with no delay between them. All 500,000 expected deliveries per run arrived, with none lost, corrupted or duplicated, and each sender's messages arrived in order.

## Test environment

| Item    | Value                                                                    |
| ------- | ------------------------------------------------------------------------ |
| Date    | 2026-11-26, 12:34 (UTC+03:00)                                            |
| Tester  | Ammar (@Ammarito9)                                                       |
| Commit  | `0436b8804ddf7b106ac2da9df039b7e40688df20` (no uncommitted code changes) |
| Node.js | v24.22.3                                                                 |
| OS      | Linux 7.0.0-44-generic, x86_64                                           |
| Machine | 12th Gen Intel Core i7-12700H (20 threads), 15.2 GiB memory              |
| Network | Loopback: server and all bots on one machine                             |

The commit is the code that was tested. `run.sh` was committed later (in `12708d7`, about 3 minutes after the last run), so that commit does not contain the script. Its output matches the committed script, but the version that ran was not recorded. New runs record the script's SHA-256 in `environment.txt`.

## Initial conditions

- No chat server is running on port 5050. The script starts a new one on `127.0.0.1`.
- The clients are bots from the load generator (`tools/load`, #19). Each has its own TCP connection.

## Steps

From the project folder, run `bash evidence/concurrent/run.sh` (Linux only, because the generator reads `/proc`). A new run writes into a new folder, `evidence/concurrent/runs/<UTC date and time>/`, so the committed results are kept; that folder is ignored by Git. The script does the following:

1. Starts the server with the log level `info`.
2. Runs the load generator 3 times against that **same** server: 5 clients, 1 room, 20,000 messages per client, 100 bytes of text per message, no send delay. All clients register and join before any of them sends. The exact commands are in [`runs.txt`](runs.txt).
3. Stops the server.
4. Starts a new server with the log level `debug` and does one short run (5 clients, 200 messages each) to record the order in which the server receives the messages. It is separate because logging every frame adds work for the server.

## How the checks work

Each message carries its sender, a sequence number and its send time. For every delivery, the generator compares the text, sender and room with what was sent.

| Requirement           | Check                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------- |
| No lost messages      | Every room member, the sender included, receives every message (`lost`).                    |
| No duplicates         | No member receives the same message twice (`duplicated`).                                   |
| No corrupted content  | The whole text must match exactly, so mixed-up message contents are detected (`corrupted`). |
| No interleaved frames | Mixed bytes would make a frame undecodable or its text wrong (`disconnects`, `corrupted`).  |
| Per-sender order      | No message arrives after a later one from the same sender (`out_of_order`).                 |

## Expected results

In every run: 100,000 messages sent, 500,000 deliveries received, and 0 for `lost`, `corrupted`, `duplicated`, `out_of_order`, `error_replies` and `disconnects`. The generator reports `clean run` and exits with status 0. In the traced run, the server receives requests from different senders mixed together.

## Observed results

### Delivery checks

| Run | Sent    | Expected | Received | Lost | Corrupted | Duplicated | Out of order | Errors | Disconnects | Result |
| --- | ------- | -------- | -------- | ---- | --------- | ---------- | ------------ | ------ | ----------- | ------ |
| 1   | 100,000 | 500,000  | 500,000  | 0    | 0         | 0          | 0            | 0      | 0           | PASS   |
| 2   | 100,000 | 500,000  | 500,000  | 0    | 0         | 0          | 0            | 0      | 0           | PASS   |
| 3   | 100,000 | 500,000  | 500,000  | 0    | 0         | 0          | 0            | 0      | 0           | PASS   |

### Performance

| Run  | Duration (s) | Deliveries/s | Latency avg (ms) | Latency p95 (ms) | Latency max (ms) | Generator CPU (%) | Server CPU (%) | Server max memory (MB) |
| ---- | ------------ | ------------ | ---------------- | ---------------- | ---------------- | ----------------- | -------------- | ---------------------- |
| 1    | 1.563        | 319,800      | 4.4              | 10.9             | 17.3             | 90.9              | 87.1           | 65.6                   |
| 2    | 1.559        | 320,708      | 11.6             | 41.1             | 65.3             | 91.2              | 84.7           | 70.6                   |
| 3    | 1.574        | 317,581      | 11.0             | 41.2             | 63.4             | 91.1              | 83.9           | 77.9                   |
| Mean | 1.565        | 319,363      | 9.0              | 31.0             | –                | 91.1              | 85.2           | –                      |

CPU is in percent of one core. The memory unit is as reported by the generator (1 MB = 1,024 kB in `/proc`). All values are in [`results.csv`](results.csv).

- Throughput was similar in the 3 runs (within about 1%), but latency was not: the average in run 1 was less than half of that in runs 2 and 3. The 3 runs share one server, whose memory grew from 65.6 to 70.6 to 77.9 MB, so runs 2 and 3 started on a server that had already been used. This may explain the difference, but the test does not show it.
- The CPU figures are read at the start of a run and again 300 ms after the last delivery (`SETTLE_MS` in `tools/load/run.js`). For runs of about 1.56 s, this idle time makes them about 16% lower than the load while sending.
- The generator used about 91% of a core over the run, so it may have limited the throughput and added to the latency. These figures may not be the server's maximum capacity.
- Each run lasted only about 1.6 s. Load and scale measurements are covered by #27.

### Overlap of the senders

In the traced run the server received 1,000 `say` requests, 200 from each of the 5 clients, in **24 blocks** of consecutive requests from one sender ([`trace.txt`](trace.txt)). Clients sending one after another would give 5 blocks, so their messages reached the server mixed together. This was measured in the traced run only, not in the 3 runs above.

### Server log

- [`server.log`](server.log) has only `INFO` lines. Its final counters show 300,000 relayed messages (3 × 100,000) and a peak of 5 clients.
- Each bot appears as `disconnected: eof (abrupt)` at the end of a run. This is expected: the generator closes its connections without sending `quit` once the run is over. The `disconnects` column counts only connections lost during a run.

## Limitations

- The test checks the order of each sender's messages. It does not compare whether all members of the room received the messages in the same overall order.
- It ran over loopback on one machine, so it does not include a real network. Runs across machines are covered by #28.
- The 3 runs share one server, so they are not fully independent.
- Each run lasted about 1.56 s, less than the 2 s grace period of the slow-consumer rule (`SLOW_CONSUMER_GRACE_MS` in `server/server.js`, `docs/DESIGN.md` section 5). So "0 disconnects" shows that no queue passed the 4 MiB hard limit; it does not test the 1 MiB rule.

## Evidence files

| File                                   | Contents                                               |
| -------------------------------------- | ------------------------------------------------------ |
| [`run.sh`](run.sh)                     | Repeats the whole test into a new folder under `runs/` |
| [`environment.txt`](environment.txt)   | Machine, versions and commit                           |
| [`runs.txt`](runs.txt)                 | Commands, terminal output and exit statuses            |
| [`results.csv`](results.csv)           | One row per run                                        |
| [`server.log`](server.log)             | Server log of the 3 runs                               |
| [`trace-server.log`](trace-server.log) | Debug log of the traced run                            |
| [`trace.txt`](trace.txt)               | Overlap summary of the traced run                      |
