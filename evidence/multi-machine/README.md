# Test scenario: run across machines

Issue #28. Required by the assignment: _"…the project must also be demonstrated to function across different physical computers or virtual machines."_

For every step we record the **initial conditions, steps, expected result and observed result**, as the assignment requires. Logs, CSV files and screenshots go in this folder and are named after the step ID (see [Evidence files](#evidence-files)).

> **Status: plan.** M1 repeats the normal-operation steps of #21 across machines, so it runs after #21. M2 and M3 need only what is on `main` already. The "Observed" fields are filled in during the run.

## Results summary

| ID  | Step                                       | Result |
| --- | ------------------------------------------ | ------ |
| M1  | Normal operation across machines (N1–N13)  | –      |
| M2  | Malformed frames from another machine (E8) | –      |
| M3  | Latency across the network vs localhost    | –      |

Result is `PASS`, `FAIL` (link the bug issue) or `–` (not run yet).

## Test environment

Fill in on the day of the run.

| Item            | Value |
| --------------- | ----- |
| Date            |       |
| Tester(s)       |       |
| Commit (`main`) |       |
| Network         |       |
| Server address  |       |

Every machine runs the same commit (`git rev-parse --short HEAD`) with Node.js 22 or newer.

## Machines

The server runs in an Ubuntu VM. The clients run on the Windows PC that hosts the VM, in WSL2 on that PC, and in a Kali VM. Both VMs use VirtualBox's bridged networking, so each gets its own address on the Wi-Fi network. The assignment accepts virtual machines.

| Machine            | OS  | Node.js | IPv4 address | Role          | Firewall change |
| ------------------ | --- | ------- | ------------ | ------------- | --------------- |
| Ubuntu VM, bridged |     |         |              | server        |                 |
| Windows PC         |     |         |              | clients       |                 |
| WSL2 on the PC     |     |         |              | client, tools |                 |
| Kali VM, bridged   |     |         |              | clients       |                 |

To fill it in:

- OS: `grep PRETTY_NAME /etc/os-release` on Linux, `cmd /c ver` on Windows.
- Node.js: `node --version`.
- IPv4 address: `ip -4 addr` on Linux, `ipconfig` on Windows.
- Firewall: only the server accepts connections. On the Ubuntu VM, run `sudo ufw status`; if it is active, run `sudo ufw allow 5050/tcp` and note the rule. The clients only make outgoing connections and normally need no rule; write "none" if you added none.

WSL2 uses NAT here, so the server sees WSL's connections coming from the Windows PC's address: WSL adds an operating system, not a network address. Both VMs also run on the Windows PC, so traffic between these machines may never reach the Wi-Fi. M3 checks this first.

## Steps

The commands use 192.168.1.20 for the server, as the main README does; use the Ubuntu VM's address instead. Before each step, start the server on the Ubuntu VM with that step's log file, for M1:

```sh
node server/index.js --port 5050 --log-file evidence/multi-machine/M1-server.log
```

Afterwards, copy every file made on another machine to the one you commit from.

### M1: Normal operation across machines

- **Initial conditions:** server running on the Ubuntu VM; nobody connected.
- **Steps:** run N1 to N13 of the [normal-operation scenario](../normal/README.md#steps), with each user on this machine:

  | User  | Machine    |
  | ----- | ---------- |
  | alice | Windows PC |
  | bob   | WSL2       |
  | carol | Kali VM    |
  | dave  | Windows PC |
  | eve   | Kali VM    |

  For example, bob in WSL2: `node client/index.js --host 192.168.1.20 --port 5050 --username bob`.

- **Expected:** every step gives the result the normal-operation scenario expects. Room `general` (alice, bob, carol) spans the three client machines. The server log shows clients from two addresses: the Windows PC's (alice, bob and dave) and the Kali VM's (carol and eve).
- **Observed:**
- **Evidence:** `M1-server.log`, `M1-Nxx-<machine>.png`

### M2: Malformed frames from another machine

Case E8 of the [error scenario](../errors/README.md#e8-malformed-and-corrupted-frames), sent from WSL2 with the raw-frame tool (#20).

- **Initial conditions:** server running on the Ubuntu VM with `--log-file evidence/multi-machine/M2-server.log`; alice (Windows PC) and bob (Kali VM) registered and in room `general`.
- **Steps:** in WSL2, run the E8 cases one at a time. After each command, alice sends a message to `general`.

  ```sh
  node tools/raw-frame/index.js --host 192.168.1.20 --port 5050 --case zero-length | tee -a evidence/multi-machine/M2-raw-frame.txt
  node tools/raw-frame/index.js --host 192.168.1.20 --port 5050 --case huge-length | tee -a evidence/multi-machine/M2-raw-frame.txt
  node tools/raw-frame/index.js --host 192.168.1.20 --port 5050 --case truncated | tee -a evidence/multi-machine/M2-raw-frame.txt
  node tools/raw-frame/index.js --host 192.168.1.20 --port 5050 --case e8-sequence | tee -a evidence/multi-machine/M2-raw-frame.txt
  ```

- **Expected:** each case gets the replies in E8's table, and the tool prints `PASS`. The server log shows every error with the Windows PC's address, because WSL's connections leave through it. The server keeps running, and bob receives each message alice sends.
- **Observed:**
- **Evidence:** `M2-raw-frame.txt`, `M2-server.log`, `M2-alice.png`, `M2-bob.png`

### M3: Latency across the network vs localhost

The load generator (#19) puts the same load on the server from each place: 5 bots in one room, each sending 100 messages of 100 bytes at 10 messages per second.

- **Initial conditions:** server running on the Ubuntu VM with `--log-file evidence/multi-machine/M3-server.log`; no other clients connected.
- **Steps:**
  1. On Windows, in Command Prompt, ping the server and the Wi-Fi router. Here 192.168.1.1 stands for the router: `ipconfig` lists it as "Default Gateway".

     ```bat
     ping -n 10 192.168.1.20 > evidence\multi-machine\M3-ping.txt
     ping -n 10 192.168.1.1 >> evidence\multi-machine\M3-ping.txt
     ```

  2. Make five load runs from each place, in this order: the Ubuntu VM itself (the localhost baseline), WSL2, the Windows PC, the Kali VM. Start a place only after the previous one has finished all five runs: two places at once double the server's load and spoil both sets.

     ```sh
     # On the Ubuntu VM, the localhost baseline
     for r in 1 2 3 4 5; do node tools/load/index.js --host 127.0.0.1 --port 5050 --clients 5 --rooms 1 --messages 100 --size 100 --rate 10 --out evidence/multi-machine/M3-localhost.csv; done
     # In WSL2, then in the Kali VM: the same with --host 192.168.1.20 and M3-wsl.csv or M3-kali.csv
     ```

     ```powershell
     # On the Windows PC, in PowerShell
     1..5 | ForEach-Object { node tools\load\index.js --host 192.168.1.20 --port 5050 --clients 5 --rooms 1 --messages 100 --size 100 --rate 10 --out evidence\multi-machine\M3-windows.csv }
     ```

- **Expected:** every run ends with `clean run`. Latency from the other machines is higher than on localhost. Each CSV row's `timestamp` is the time that run finished, so the four files show whether two sets overlapped. If the VMs answer the ping in under 1 ms and the router takes several ms, the traffic stayed inside the PC, and M3 compares localhost with VirtualBox's virtual network, not with Wi-Fi.
- **Observed:** per place, the median of the five runs' mean and p95 latency, the largest maximum, and the messages lost:

  | Place                 | Mean (ms) | p95 (ms) | Max (ms) | Lost |
  | --------------------- | --------- | -------- | -------- | ---- |
  | localhost (Ubuntu VM) |           |          |          |      |
  | WSL2                  |           |          |          |      |
  | Windows PC            |           |          |          |      |
  | Kali VM               |           |          |          |      |

- **Evidence:** `M3-ping.txt`, `M3-localhost.csv`, `M3-wsl.csv`, `M3-windows.csv`, `M3-kali.csv`, `M3-server.log`

## How to run it for the demo

The general steps are in the main README, under [Running across several machines](../../README.md#running-across-several-machines). For the demo:

1. Put every machine on one phone hotspot. Campus Wi-Fi often blocks traffic between devices.
2. Give a VM a bridged network adapter on the Wi-Fi card while the VM is off (VirtualBox: Settings → Network → Attached to: Bridged Adapter). Other machines cannot connect to a VM behind VirtualBox's default NAT adapter.
3. On the server machine, note its IPv4 address and start the server. If the machine has a firewall, open TCP port 5050 (see [Firewalls](../../README.md#firewalls)).
4. On each client machine, check that the port answers (`Test-NetConnection 192.168.1.20 -Port 5050` in PowerShell, `nc -vz 192.168.1.20 5050` on Linux), then start the client with `--host 192.168.1.20`.
5. Show the server's terminal: each log line names the client and its address, for example `#2 alice (192.168.1.31:52144) registered`.

Do not run the server inside WSL2 in its default NAT mode: other machines cannot connect to it.

## Evidence files

| File                         | Contents                                           |
| ---------------------------- | -------------------------------------------------- |
| `M1-server.log`              | Server log of M1                                   |
| `M1-Nxx-<machine>.png`       | Screenshot of step `Nxx` on one machine            |
| `M2-raw-frame.txt`           | Output of the raw-frame tool                       |
| `M2-server.log`              | Server log of M2                                   |
| `M2-alice.png`, `M2-bob.png` | alice's and bob's terminals after the last case    |
| `M3-ping.txt`                | Pings from Windows to the server and to the router |
| `M3-<place>.csv`             | Five load runs from one place, one row per run     |
| `M3-server.log`              | Server log of M3                                   |
