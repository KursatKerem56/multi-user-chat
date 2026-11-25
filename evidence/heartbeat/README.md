# Test scenario: a client whose network adapter is disconnected

Issue #17. Acceptance criterion: _"Disconnecting a VM's network adapter results in the server removing that user within the documented timeout."_ The documented timeout ([`docs/PROTOCOL.md`](../../docs/PROTOCOL.md) section 5.3, [`docs/DESIGN.md`](../../docs/DESIGN.md) section 6.4): a registered client that sends nothing gets a `ping` after 15 s and another one 15 s later, and is dropped 45 to 48 s after its last data.

For every step we record the **initial conditions, steps, expected result and observed result**.

**No VM was used.** There was no virtual machine on the test PC, so bob's client ran in a separate Linux network namespace inside WSL2: its own network stack with one virtual network adapter (`veth-vm`, 10.17.0.2), cabled to WSL's side (`veth-host`, 10.17.0.1). Taking `veth-vm` down is the namespace's version of pulling a VM's cable: the adapter goes away, the kernel closes no connection, and no FIN or RST is sent. A run on a real VM or a second machine can be added with #28.

## Results summary

| ID  | Case                                                           | Result |
| --- | -------------------------------------------------------------- | ------ |
| H1  | bob's adapter is disconnected: the server removes bob in time  | PASS   |
| H2  | The name `bob` is free again afterwards                        | PASS   |

## Test environment

| Item            | Value                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------- |
| Date            | 2026-11-25                                                                                    |
| Tester(s)       | @mustafacocgun                                                                                |
| Commit          | `49dee9c`                                                                                     |
| Node.js version | v22.22.1                                                                                      |
| OS / machines   | One Windows PC, WSL2 (Linux 6.18.33.2-microsoft-standard-WSL2); bob in network namespace `chatvm` |
| Server address  | `0.0.0.0:5050`; alice connected to `127.0.0.1`, bob to `10.17.0.1`                            |

## Setup

```sh
# Once: a network namespace for bob with its own virtual adapter
sudo ip netns add chatvm
sudo ip link add veth-host type veth peer name veth-vm
sudo ip link set veth-vm netns chatvm
sudo ip addr add 10.17.0.1/24 dev veth-host
sudo ip link set veth-host up
sudo ip netns exec chatvm ip addr add 10.17.0.2/24 dev veth-vm
sudo ip netns exec chatvm ip link set veth-vm up
sudo ip netns exec chatvm ip link set lo up

# Terminal 0: server, with every frame in the log
node server/index.js --port 5050 --log-level debug --log-file evidence/heartbeat/2026-11-25-server.log

# Terminal 1: alice, on WSL itself
node client/index.js --host 127.0.0.1 --port 5050 --username alice

# Terminal 2: bob, inside the namespace, run as yourself
sudo ip netns exec chatvm sudo -u "$USER" node client/index.js --host 10.17.0.1 --port 5050 --username bob

# "Pull the cable", printing the time and the kernel's uptime first
date -u '+%H:%M:%S UTC'; cut -d' ' -f1 /proc/uptime; sudo ip netns exec chatvm ip link set veth-vm down

# Afterwards: remove the namespace (this also removes both adapters)
sudo ip netns del chatvm
```

## Steps

### H1: bob's network adapter is disconnected

- **Initial conditions:** server running at `49dee9c`. alice and bob registered and both in `lab`. bob sent `hello from behind the adapter` and alice received it, so bob's path through the virtual adapter worked.
- **Steps:** alice quit at 18:51:23.9 UTC (her terminal was needed for the next command). bob's adapter was taken down at 18:51:25 UTC. Nothing was typed after that.
- **Expected:** 15 s after bob's last data the server sends him a `ping`, and another one 15 s later. No `pong` comes back, and 45 to 48 s after his last data the server drops him with reason `heartbeat-timeout`. On its side, bob's client gives up about 20 s after the last data it received (the client's own check, #16).
- **Observed:** as expected. From `2026-11-25-server.log`:

  ```
  2026-11-25T18:51:17.185Z DEBUG #2 bob (10.17.0.2:38776) <- ping 26 B
  2026-11-25T18:51:17.185Z DEBUG #2 bob (10.17.0.2:38776) -> pong 26 B
  2026-11-25T18:51:23.908Z DEBUG #2 bob (10.17.0.2:38776) -> left 69 B
  2026-11-25T18:51:23.908Z INFO  #1 alice (127.0.0.1:34820) disconnected: quit (clean) after 144.2 s (1 clients)
  2026-11-25T18:51:32.336Z DEBUG #2 bob (10.17.0.2:38776) -> ping 19 B
  2026-11-25T18:51:47.354Z DEBUG #2 bob (10.17.0.2:38776) -> ping 19 B
  2026-11-25T18:52:02.371Z WARN  #2 bob (10.17.0.2:38776) sent nothing for 45.2 s and did not answer 2 pings, disconnecting
  2026-11-25T18:52:02.372Z INFO  #2 bob (10.17.0.2:38776) disconnected: heartbeat-timeout (by the server) after 140.3 s (0 clients)
  ```

  bob's last data was his own client's `ping` at 18:51:17.185, about 8 s before the cable was pulled. The server dropped him 45.2 s after that, about 37 s after the unplug (the unplug time is only known to the second), and neither `ping` got an answer. bob's terminal showed `Connection lost: the server has not answered for 20.3 s (the network is down, or the server has frozen or lost power).`

  Before the unplug the server never had to ping bob. It sent him nothing, so his client pinged the server every 15 s (18:50:17 to 18:51:17), and anything a client sends counts as an answer. alice was quiet, so the server pinged her every 15 s and she answered each time.

  Not seen in this run: alice had quit just before the unplug, so nobody was left in `lab` to receive bob's `left` notice, and the room was deleted. That notice (`left` with reason `disconnect`) is checked by `tests/heartbeat.test.js`, in "a client that stops answering gets 2 pings, then is dropped like any other disconnect".

  Clock check: server start at 18:43:40 UTC with uptime 5207.22 s, the unplug at 18:51:25 with 5672.34 s, the server's stop at 18:56:02 with 5949.70 s. The wall clock and the uptime advanced by the same amounts (465 s and 465.12 s, then 742 s and 742.48 s), so no clock step affected the timing.

- **Evidence:** `2026-11-25-server.log`

### H2: The name is free again

- **Initial conditions:** bob dropped at 18:52:02 UTC.
- **Steps:** a new client on WSL connects with `--username bob`, then `/quit`.
- **Expected:** `bob` is accepted, because cleanup freed the name (DESIGN.md section 6.2).
- **Observed:** as expected. The client printed `Registered as bob.`; the log has `#3 bob (127.0.0.1:41370) registered` at 18:53:07, and its last line is `final stats: {..., "disconnects":{"quit":2,"heartbeat-timeout":1}}`.
- **Evidence:** `2026-11-25-server.log`
