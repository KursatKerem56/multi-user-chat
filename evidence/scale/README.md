# Test scenario: load and scale variation

Issue #27. Required scenario from the assignment: _"Load or scale variation: increased number of clients…, heavier traffic."_

## Results summary

- **75 runs:** 5 to 100 clients in one room, 5 loads, 3 repetitions each.
- **Fixed send rates:** all 60 runs were clean.
- **No send delay:** 13 of 15 runs were clean. In the other 2, both with 10 clients, the server disconnected 9 bots in total as slow consumers, and 471,861 expected deliveries were not delivered (see [Problem runs](#problem-runs)).
- **All runs together:** 35,818,519 of 36,290,380 expected deliveries arrived. None was corrupted, duplicated or out of order.

## Test environment

| Item         | Value                                                                    |
| ------------ | ------------------------------------------------------------------------ |
| Date         | 2026-11-26, started 13:26 (UTC+03:00)                                    |
| Tester       | Ammar (@Ammarito9)                                                       |
| Commit       | `62d08bf175e2bdc5989673d063725cfee322ec3a` (no uncommitted code changes) |
| Node.js      | v24.22.3                                                                 |
| OS           | Linux 7.0.0-44-generic, x86_64                                           |
| Machine      | 12th Gen Intel Core i7-12700H (20 threads), 15.2 GiB memory              |
| CPU governor | `powersave` (as reported for CPU 0)                                      |
| Network      | Loopback: server and all bots on one machine                             |

## Method

Run `bash evidence/scale/run.sh` from the project folder (Linux only, because it reads `/proc`). It writes into a new folder, `evidence/scale/runs/<UTC date and time>/`, so the committed results are kept; that folder is ignored by Git. Every run uses a newly started server and the load generator (`tools/load`, #19). All bots join one room before any of them sends. The 3 repetitions form the outer loop, so repeats of a configuration are spread over the session. Exact commands are in [`runs.txt`](runs.txt).

| Load            | Message text | Send rate per client | Messages per client  |
| --------------- | ------------ | -------------------- | -------------------- |
| Normal          | 100 B        | 2 msg/s              | 20                   |
| Heavier traffic | 100 B        | 10 msg/s             | 100                  |
| Larger messages | 1,024 B      | 2 msg/s              | 20                   |
| Larger messages | 8,192 B      | 2 msg/s              | 20                   |
| No delay        | 100 B        | no limit             | 2,000,000 / clients² |

Each load ran with 5, 10, 25, 50 and 100 clients. A room with _n_ clients turns every message into _n_ deliveries. In a no-delay run the planned total is therefore 2,000,000 deliveries for every client count.

| Measure          | How it is measured                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Latency          | From just before a bot writes a `say` to a room member decoding the `message`. One monotonic clock in the generator times both.                                            |
| Throughput       | Deliveries received divided by the time from the start of sending to the last delivery. Data throughput counts frame bytes.                                                |
| Loss and errors  | Every delivery is checked for loss, content, duplicates and per-sender order. Error replies and disconnects are counted.                                                   |
| Server CPU       | CPU time of the server process from `/proc`, read at the start and the end, in percent of one core. See the note below.                                                    |
| Server memory    | Largest resident memory seen, sampled every 200 ms. The unit shown as MB is 1,024 kB.                                                                                      |
| Generator CPU    | CPU time of the load generator over the same interval, in percent of one core.                                                                                             |
| Mean and spread  | Mean ± sample standard deviation in the tables; mean with minimum and maximum in the graphs.                                                                               |
| Runs with errors | Left out of latency, throughput, CPU and memory statistics. Their losses, disconnects and peak memory are in [Problem runs](#problem-runs). Raw rows are kept as they are. |

The CPU interval ends 300 ms after the last delivery (`SETTLE_MS` in `tools/load/run.js`), or after the 30 s idle timeout when deliveries are missing. So every CPU figure is an average that includes some idle time, and understates the load while messages were being sent.

## Expected results

Expected behaviour comes from `docs/PROTOCOL.md` and `docs/DESIGN.md`. No target values were set for latency, throughput, CPU or memory: they are measured to show how they change with load.

| Check                     | Expected                                                                                                                                                                                   | Observed                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Delivery, every run       | Every expected delivery arrives once, intact and in per-sender order; no error replies; no disconnects                                                                                     | 73 of 75 runs                                                        |
| Fixed rates               | The system keeps up: throughput matches the offered load (clients² × rate) and nothing is lost                                                                                             | All 60 runs                                                          |
| No delay                  | Bots send faster than messages can be delivered, so queues grow. A client whose queue passes 4 MiB, or stays over 1 MiB for 2 s, is disconnected (DESIGN.md section 5) and misses messages | 2 of 15 runs had such disconnects; see [Problem runs](#problem-runs) |
| Server after a disconnect | It keeps serving the remaining clients                                                                                                                                                     | Yes, in both problem runs                                            |

## Results

Full tables: [`tables.md`](tables.md). All statistics: [`summary.csv`](summary.csv). One row per run: [`results.csv`](results.csv).

### Latency

![p95 latency by send rate](latency-by-rate.svg)

![p95 latency by message size](latency-by-size.svg)

![Latency with no send delay](latency-no-delay.svg)

### Throughput

![Throughput by send rate](throughput-by-rate.svg)

![Data throughput by message size](throughput-by-size.svg)

![Throughput with no send delay](throughput-no-delay.svg)

### Server and generator resources

![CPU with no send delay](cpu-no-delay.svg)

![Server CPU by message size](cpu-by-size.svg)

![Server memory by message size](memory-by-size.svg)

## Problem runs

| Run (of 75) | Clients | Load     | Messages sent     | Relayed by the server | Deliveries not delivered / expected | Bots disconnected | Peak server memory |
| ----------- | ------- | -------- | ----------------- | --------------------- | ----------------------------------- | ----------------- | ------------------ |
| 22          | 10      | no delay | 200,000 / 200,000 | 184,142               | 386,392 / 2,000,000                 | 8                 | 112.0 MB           |
| 47          | 10      | no delay | 193,038 / 200,000 | 193,036               | 85,469 / 1,930,380                  | 1                 | 123.0 MB           |

"Relayed" is the server's own count in its final stats line in [`server.log`](server.log). The clean 10-client run peaked at 77.6 MB, and these two peaks are the only memory growth in the data.

- [`server.log`](server.log) shows 9 warnings of the form `is not reading: … bytes queued (limit 4194304), disconnecting`. The server's queue for that client had passed the 4 MiB hard limit, so it dropped the client at once (`docs/DESIGN.md`, section 5). The drops came about 3.8 to 3.9 s after connecting in run 22 and 2.7 s after connecting in run 47.
- **Clients that stayed connected missed messages too.** When the server dropped a client, it also discarded the `say` data that client had sent but the server had not read yet (`discarded … bytes of an incomplete frame` in `server.log`). Those messages were never relayed to anyone. In run 22, 15,858 of the 200,000 messages were never relayed, so even `lge5ce-7` and `lge5ce-8`, which stayed to the end, missed 15,858 messages each. In run 47 it was 2 messages.
- A queue grows when the server writes to a client faster than the data leaves. These bots were still running, and all bots share one generator thread. A likely explanation is that the generator did not read their data fast enough during the burst. These runs do not prove it, and they do not show why only the 10-client runs were affected.
- The third 10-client run was clean, so its latency, throughput, CPU and memory figures come from **1 run** and have no spread.
- The raw CPU figures of the two problem rows are much too low (about 12–15%). After a loss, the generator waits 30 s (`--timeout`) for the missing deliveries, and that idle time is included in the CPU averages. This is a limitation of the load generator.

## Notes for reading the results

- **Sends are synchronized.** At a fixed rate, all bots start on the same schedule, so they send at about the same moments. With 100 clients, each such moment causes about 10,000 deliveries. Latency at fixed rates describes these bursts, not users typing at random times.
- **Fixed-rate throughput is set by the offered load.** It shows whether the system kept up, not its maximum. A run's duration ends at the last delivery, about one send interval short of 10 s, so the figure is above clients² × rate (about 5% at 2 msg/s and 1% at 10 msg/s).
- **No-delay latency is mostly waiting in a backlog.** Messages are produced faster than they are delivered, so the latency also depends on how long the burst is.
- **The generator can be a bottleneck.** In the clean no-delay runs it used about 98–99% of a core and the server about 95%. Because the CPU interval includes idle time at the end, the server was close to saturated while sending. The no-delay figures are not the server's proven maximum.
- **No-delay client counts are not directly comparable.** Every no-delay run plans 2,000,000 deliveries, so each receiver gets 2,000,000 / _n_. With 100 clients that is about 3.6 MiB per receiver for the whole run, below the 4 MiB hard limit, so a hard-limit drop could not happen there however slowly a bot read. With 10 clients it is about 37 MiB per receiver.
- **Server log:** `EPIPE` warnings and `eof` or `reset` disconnects also occur when the generator closes all its connections at the end of a clean run, without sending `quit`. Slow-consumer drops are different: they are logged as `slow-consumer`.

## Limitations

- One machine over loopback: there is no real network delay, loss or bandwidth limit, and the server and generator share the CPU. Runs across machines are covered by #28.
- One room only, and at most 100 clients.
- 3 repetitions per configuration, which gives only a rough idea of the spread.
- Fixed-rate runs send for only about 10 s.

## Where the concurrency model starts to struggle, and why

**At fixed send rates, no limit was reached.** All 60 runs were clean. For 100 B messages, p95 latency rose from about 1.5 ms with 5 clients to about 26 ms with 100 clients. With 100 clients at 10 msg/s each, the system delivered about 100,000 messages per second, and the server used about 28% of one core. Larger messages increased latency: with 100 clients at 2 msg/s, p95 was about 97 ms for 8,192 B, compared with 26 ms for 100 B.

**With no send delay, the system struggles.** Throughput rose from about 326,000 deliveries per second with 5 clients to 423,000 with 25. After that it almost levelled off, reaching 436,000 with 100 clients. p95 latency grew from about 0.19 s with 5 clients to 3.2 s with 25 and 3.8 s with 100. When messages are produced faster than they can be delivered, they wait in queues. In two 10-client runs, the data waiting for some clients passed the 4 MiB limit, and the server disconnected them. This protects the server's memory, but messages were lost, also for clients that stayed connected (see [Problem runs](#problem-runs)). These runs cannot show a client count at which this starts: each no-delay run has the same total of deliveries, so with more clients each receiver gets less data. With 100 clients, a receiver gets only about 3.6 MiB in the whole run, under the 4 MiB limit. Because the total work is fixed, the rise in latency is best read as a fixed backlog draining, not as a threshold in the number of clients.

**Why:** the server runs its JavaScript on one event loop. A message sent to a room with _n_ clients must be written to _n_ connections, so if every client sends at the same rate, the number of deliveries grows with _n_². The server cannot spread this work over the other CPU cores. In the clean no-delay runs it used about 95% of one core, although the machine has 20 threads.

**At fixed rates, bursts probably explain the rising latency.** All bots send at about the same time. With 100 clients, one such moment creates 10,000 deliveries. At about 436,000 deliveries per second, these take about 23 ms, which is close to the measured p95 of 26 ms for 100 B messages. This could also explain why 2 and 10 msg/s gave similar latency: the bursts are the same size, only more frequent. This is a rough estimate that we did not test separately.

**What we cannot conclude:** in the no-delay runs, the load generator also used about 98–99% of one core. So about 436,000 deliveries per second is the limit measured for this whole test setup, not a proven server limit. To separate the two, the bots could run in several processes or on another machine.

## Evidence files

| File                                 | Contents                                                           |
| ------------------------------------ | ------------------------------------------------------------------ |
| [`run.sh`](run.sh)                   | Runs all measurements into a new folder under `runs/` (Linux only) |
| [`analyze.js`](analyze.js)           | Builds the summary, tables and graphs                              |
| [`environment.txt`](environment.txt) | Machine, versions, commit and settings                             |
| [`runs.txt`](runs.txt)               | Commands, output and exit statuses                                 |
| [`results.csv`](results.csv)         | One raw row per run                                                |
| [`summary.csv`](summary.csv)         | Statistics per configuration                                       |
| [`tables.md`](tables.md)             | Result tables                                                      |
| `*.svg`                              | Graphs                                                             |
| [`server.log`](server.log)           | Server log of all runs                                             |
