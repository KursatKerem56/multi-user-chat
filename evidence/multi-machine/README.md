# Test scenario: run across machines

Issue #28. Required by the assignment: _"…the project must also be demonstrated to function across different physical computers or virtual machines."_

For every step we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Logs, CSV files and screenshots are in this folder and are named after the step ID (see [Evidence files](#evidence-files)).

> Run on 2026-12-03. All three steps passed. All four machines were on one PC; [Limitations](#limitations) says what that leaves out.

## Results summary

| ID  | Step                                       | Result |
| --- | ------------------------------------------ | ------ |
| M1  | Normal operation across machines (N1–N13)  | PASS   |
| M2  | Malformed frames from another machine (E8) | PASS   |
| M3  | Latency across the network vs localhost    | PASS   |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

| Item           | Value                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date           | 2026-12-03, 19:42 to 20:08 (UTC+03:00); the logs' UTC times read 16:42 to 17:08                                                                                                                                                                                                                                                                                                               |
| Tester(s)      | @mustafacocgun                                                                                                                                                                                                                                                                                                                                                                                |
| Commit         | `eab99a7` (`main`). The Ubuntu VM checked it out. The Kali VM unpacked `git archive eab99a7` made on the Ubuntu VM: `git get-tar-commit-id` printed `eab99a7f6549fdd6cd663c8ebdc4b23bb31d2c6c`, and the archive had the same SHA-256 on both VMs. The Windows PC and WSL2 ran this branch at `b728559`, whose code is that of `eab99a7`: `git diff eab99a7 b728559` changes only this README. |
| Network        | A phone hotspot (Wi-Fi), 192.168.136.0/24, gateway 192.168.136.186                                                                                                                                                                                                                                                                                                                            |
| Server address | 192.168.136.210, TCP port 5050                                                                                                                                                                                                                                                                                                                                                                |

## Machines

The server ran in an Ubuntu VM. The clients ran on the Windows PC that hosts the VMs, in WSL2 on that PC, and in a Kali VM. Both VMs use VirtualBox's bridged networking on the PC's Wi-Fi adapter, so the hotspot gave each its own address. The assignment accepts virtual machines.

| Machine            | OS                           | Node.js  | IPv4 address          | Role                    | Firewall change       |
| ------------------ | ---------------------------- | -------- | --------------------- | ----------------------- | --------------------- |
| Ubuntu VM, bridged | Ubuntu 24.04.4 LTS           | v22.23.2 | 192.168.136.210       | server                  | none (`ufw` inactive) |
| Windows PC         | Windows 11 (10.0.26200.9457) | v24.19.0 | 192.168.136.101       | clients                 | none                  |
| WSL2 on the PC     | Ubuntu 26.04.1 LTS           | v22.22.1 | 192.168.160.224 (NAT) | clients                 | none                  |
| Kali VM, bridged   | Kali GNU/Linux Rolling       | v24.18.0 | 192.168.136.204       | clients, raw-frame tool | none                  |

The values come from `grep PRETTY_NAME /etc/os-release` and `cmd /c ver`, `node --version`, `hostname -I`, `ip -4 addr` and `ipconfig`, and `sudo ufw status` on the Ubuntu VM. Only the server accepts connections, and its firewall was off, so no rule was added. The clients only make outgoing connections.

WSL2 uses NAT here, so the server sees WSL's connections coming from the Windows PC's address: WSL adds an operating system, not a network address. Both VMs also run on the Windows PC, so traffic between these machines may never reach the Wi-Fi. M3's ping from the PC shows that the PC's traffic to the server VM did not; the path between the two VMs was not pinged.

## Steps

These are the commands we ran; the server was at 192.168.136.210. Before each step the server was started on the Ubuntu VM with that step's log file, for M1:

```sh
node server/index.js --port 5050 --log-file evidence/multi-machine/M1-server.log
```

Afterwards the files made on the VMs were copied to the PC over HTTP (`python3 -m http.server` on each VM) and checked with `sha256sum` on both ends.

To run a step again, give its files new names first. The server's `--log-file` and `tee -a` append, `tools/load --out` adds a row, and `tools/normal-run --out` overwrites its folder, so the exact commands below would change the files recorded here.

### M1: Normal operation across machines

- **Initial conditions:** server running on the Ubuntu VM; nobody connected.
- **Steps:**
  1. Run N1 to N13 of the [normal-operation scenario](../normal/README.md#steps) with its runner, `tools/normal-run`, which #21 was recorded with. It starts the five clients on the machine it runs on and checks every reply. We ran it on the Kali VM:

     ```sh
     node tools/normal-run/index.js --host 192.168.136.210 --port 5050 --out evidence/multi-machine/M1-kali
     ```

     Then the same on the Windows PC with Windows' own Node.js (`node.exe`, started from this repository's folder in WSL) and `--out evidence/multi-machine/M1-windows`.

  2. A short chat by hand, one user per machine: alice on the Windows PC (PowerShell), bob in WSL2 and carol on the Kali VM, each started with `node client/index.js --host 192.168.136.210 --port 5050 --username alice` (bob and carol with their own names). All three type `/join general` and send one line, alice sends `/msg carol only you can see this`, and carol types `/quit`.

- **Expected:** both runs print `all 13 steps passed`. In the chat each line reaches all three windows with the same timestamp, the private message reaches carol and nobody else, and alice and bob see carol leave. The server log shows alice and bob at the Windows PC's address and carol at the Kali VM's.
- **Observed:**
  - Kali VM, 19:42:28 (`run.txt`: Node.js v24.18.0, linux): `all 13 steps passed`, exit status 0. The server logged all five clients from 192.168.136.204.
  - Windows PC, 19:43:48 (`run.txt`: Node.js v24.19.0, win32): `all 13 steps passed`, exit status 0, all five clients from 192.168.136.101.
  - The chat: the three lines show in all three windows, stamped 19:46:03 (alice), 19:46:11 (bob) and 19:46:25 (carol). The private message, 19:46:43, shows in carol's window as `[PM from alice]` and in alice's as `[PM to carol]`; bob's window does not have it. After carol's `/quit`, alice and bob both show `*** carol left #general (disconnected)`. The server log has alice at 192.168.136.101:60525, bob at 192.168.136.101:54172 and carol at 192.168.136.204:54368.
- **Evidence:** `M1-server.log`, `M1-kali/`, `M1-windows/`, `M1-chat-windows.png`, `M1-chat-wsl.png`, `M1-chat-kali.png`, `M1-chat-server.png`

### M2: Malformed frames from another machine

Case E8 of the [error scenario](../errors/README.md#e8-malformed-and-corrupted-frames), sent from the Kali VM with the raw-frame tool (#20).

- **Initial conditions:** server running on the Ubuntu VM with `--log-file evidence/multi-machine/M2-server-2.log`; alice (Windows PC) and bob (WSL2) registered and in room `general`.
- **Steps:** on the Kali VM, run the E8 cases one group at a time. After each command, alice sends a line to `general`.

  ```sh
  node tools/raw-frame/index.js --host 192.168.136.210 --port 5050 --case zero-length | tee -a evidence/multi-machine/M2-raw-frame-2.txt
  node tools/raw-frame/index.js --host 192.168.136.210 --port 5050 --case huge-length | tee -a evidence/multi-machine/M2-raw-frame-2.txt
  node tools/raw-frame/index.js --host 192.168.136.210 --port 5050 --case truncated | tee -a evidence/multi-machine/M2-raw-frame-2.txt
  node tools/raw-frame/index.js --host 192.168.136.210 --port 5050 --case e8-sequence | tee -a evidence/multi-machine/M2-raw-frame-2.txt
  ```

- **Expected:** each case gets the replies in E8's table, and the tool prints `PASS`. The server logs every error with the Kali VM's address and keeps running, and bob receives each line alice sends.
- **Observed:** all four commands print `PASS` (E8a to E8i).
  - E8a (length 0) and E8b (length 1 MiB): `FRAME_TOO_LARGE` with `id` null, then the server closed the connection with FIN, after 7 ms and 3 ms.
  - E8c (10 of 100 payload bytes, then the tool hangs up): no reply. The server logged `discarded 14 bytes of an incomplete frame`.
  - E8d to E8i on one connection: three `MALFORMED`, one `UNKNOWN_TYPE`, `ok` for the register and `BAD_REQUEST` for the join without a room. The connection stayed open until the tool closed it.
  - After every case the tool's bystander connection got its `pong`, in 4 to 93 ms. Every error in the server log comes from 192.168.136.204. alice and bob, at 192.168.136.101, stayed connected, and bob received all four of alice's lines (19:57:42 to 19:59:10).
  - This was the second try. The first (`M2-server.log`, `M2-raw-frame.txt`) was stopped by mistake after E8a, before alice and bob had joined `general`, so it does not count.
- **Evidence:** `M2-raw-frame-2.txt`, `M2-server-2.log`, `M2-alice-2.png`, `M2-bob-2.png`; the first try: `M2-server.log`, `M2-raw-frame.txt`

### M3: Latency across the network vs localhost

The load generator (#19) puts the same load on the server from each place: 5 bots in one room, each sending 100 messages of 100 bytes at 10 messages per second.

- **Initial conditions:** server running on the Ubuntu VM with `--log-file evidence/multi-machine/M3-server.log`; no other clients connected. The PC was on mains power and had been up since 19:15. At 20:00 the VMs had been up 30 and 31 minutes, with load averages under 0.4.
- **Steps:**
  1. On the Windows PC, ping the server and the hotspot's gateway 10 times each. We started `ping` from WSL through `cmd.exe`; with code page 65001 its output is plain ASCII:

     ```sh
     cmd.exe /c "chcp 65001 >nul & ping -n 10 192.168.136.210" > evidence/multi-machine/M3-ping.txt
     cmd.exe /c "chcp 65001 >nul & ping -n 10 192.168.136.186" >> evidence/multi-machine/M3-ping.txt
     ```

  2. Make five load runs from each place, in this order: the Ubuntu VM itself (the localhost baseline), WSL2, the Windows PC, the Kali VM. Each place started only after the previous one had finished all five runs: two places at once would double the server's load and spoil both sets.

     ```sh
     # On the Ubuntu VM, the localhost baseline
     for r in 1 2 3 4 5; do node tools/load/index.js --host 127.0.0.1 --port 5050 --clients 5 --rooms 1 --messages 100 --size 100 --rate 10 --out evidence/multi-machine/M3-localhost.csv; done
     # In WSL2, on the Windows PC (node.exe) and on the Kali VM: the same with --host 192.168.136.210 and M3-wsl.csv, M3-windows.csv or M3-kali.csv
     ```

- **Expected:** every run ends with `clean run`. Latency from the other machines is higher than on localhost. Each CSV row's `timestamp` is the time that run finished, so the four files show whether two sets overlapped. If the VMs answer the ping in under 1 ms and the gateway takes several ms, the traffic stayed inside the PC, and M3 compares localhost with VirtualBox's virtual network, not with Wi-Fi.
- **Observed:** all 20 runs end with `clean run`, and each place delivered 12,500 of 12,500 messages. The sets did not overlap: the rows' times (UTC, as in the CSV files) run from 17:03:42 to 17:04:24 for localhost, 17:05:01 to 17:05:42 for WSL2, 17:05:53 to 17:06:35 for the Windows PC and 17:07:48 to 17:08:30 for the Kali VM. Those times come from four machines' clocks; the server's own count agrees, since its final stats show at most 5 clients at once (`"peak":5`). Per place, the median of the five runs' mean and p95 latency, the largest maximum, and the messages lost:

  | Place                 | Mean (ms) | p95 (ms) | Max (ms) | Lost |
  | --------------------- | --------- | -------- | -------- | ---- |
  | localhost (Ubuntu VM) | 2.359     | 4.753    | 24.639   | 0    |
  | WSL2                  | 8.678     | 18.364   | 27.508   | 0    |
  | Windows PC            | 4.548     | 8.100    | 32.043   | 0    |
  | Kali VM               | 9.639     | 23.746   | 152.941  | 0    |

  Every other place was slower than localhost: the median mean was 1.9 times localhost's from the Windows PC, 3.7 times from WSL2 and 4.1 times from the Kali VM (p95: 1.7, 3.9 and 5.0 times).

  The server VM answered all 10 pings from the PC in under 1 ms (`time<1ms`); the hotspot's gateway took 2 to 6 ms, 3 ms on average. So the PC's traffic to the server VM never crossed the Wi-Fi, and the WSL2 and Windows PC rows compare localhost with VirtualBox's virtual network. The Kali VM's path to the server VM was not pinged.

  The server log ends 8 of the 100 bot connections with `reset` instead of `eof`: 5 in the last two localhost runs and 3 in the second WSL2 run, each at the end of its run and each after a `socket error: EPIPE` warning for that connection. At the end of a run the load generator waits 300 ms, then closes all five bots at once with `socket.destroy()` and no `quit` (`tools/load/run.js` and `bot.js`). A write from the server to a bot that had already closed, most likely the notice that another bot left, then failed with EPIPE, which the server logs as `reset` (DESIGN.md section 6.3: "Write fails (peer already gone)"). The load runs in [`scale/`](../scale/README.md) show the same. No run lost a connection while it was measuring: `disconnects` is 0 in every CSV row.

- **Evidence:** `M3-ping.txt`, `M3-localhost.csv`, `M3-wsl.csv`, `M3-windows.csv`, `M3-kali.csv`, `M3-server.log`

## Limitations

- All four machines ran on one PC: two VMs, WSL2 and Windows itself. The PC's traffic to the server VM stayed inside the PC (M3's ping), and the path between the two VMs was not measured. So this run shows the chat working between separate operating systems and network stacks; it does not show a measured Wi-Fi hop. We had no second physical computer for one.
- WSL2 runs behind NAT, so the server sees the Windows PC's address for both, and its logs cannot tell them apart. The screenshots can (PowerShell's `PS C:\…` prompt on Windows, `thegg@DESKTOP-…` in WSL2), and in M3 so can the CSV file each run wrote.
- The M1 runner starts all five of its clients on one machine. Each scripted run has the server on another machine, but its clients never talk to clients elsewhere; the chat by hand covers that, in a few steps rather than all thirteen.
- M3 is five runs per place in one session, and the runs vary: the Kali VM's means range from 6.506 to 12.551 ms.
- No packet capture was made here; the issue asks for screenshots and logs. Captures of the protocol are in [`pcap/`](../pcap/README.md).

## How to run it for the demo

The general steps are in the main README, under [Running across several machines](../../README.md#running-across-several-machines). For the demo:

1. Put every machine on one phone hotspot. Campus Wi-Fi often blocks traffic between devices.
2. Give a VM a bridged network adapter on the Wi-Fi card while the VM is off (VirtualBox: Settings → Network → Attached to: Bridged Adapter). Other machines cannot connect to a VM behind VirtualBox's default NAT adapter.
3. On the server machine, note its IPv4 address and start the server. If the machine has a firewall, open TCP port 5050 (see [Firewalls](../../README.md#firewalls)).
4. On each client machine, check that the port answers (`Test-NetConnection 192.168.1.20 -Port 5050` in PowerShell, `nc -vz 192.168.1.20 5050` on Linux), then start the client with `--host 192.168.1.20`.
5. Show the server's terminal: each log line names the client and its address, for example `#2 alice (192.168.1.31:52144) registered`.

Do not run the server inside WSL2 in its default NAT mode: other machines cannot connect to it.

## Evidence files

| File                                                         | Contents                                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `M1-server.log`                                              | Server log of M1: both runner runs and the chat                             |
| `M1-kali/`, `M1-windows/`                                    | The runner's `run.txt` and the five clients' transcripts, from each machine |
| `M1-chat-windows.png`, `M1-chat-wsl.png`, `M1-chat-kali.png` | alice's, bob's and carol's windows after carol left                         |
| `M1-chat-server.png`                                         | The server's terminal after the chat                                        |
| `M2-raw-frame-2.txt`                                         | Output of the raw-frame tool                                                |
| `M2-server-2.log`                                            | Server log of M2                                                            |
| `M2-alice-2.png`, `M2-bob-2.png`                             | alice's and bob's windows after the last case                               |
| `M2-server.log`, `M2-raw-frame.txt`                          | The first try of M2, stopped after E8a; not counted                         |
| `M3-ping.txt`                                                | Pings from the Windows PC to the server and to the hotspot's gateway        |
| `M3-<place>.csv`                                             | Five load runs from one place, one row per run                              |
| `M3-server.log`                                              | Server log of M3                                                            |
