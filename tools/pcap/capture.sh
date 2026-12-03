#!/usr/bin/env bash
# Records one capture scenario of issue #29 without sudo. Linux only:
#
#   unshare -rn bash tools/pcap/capture.sh <scenario> [<out-dir>]
#
# Inside the new user + network namespace (A) it starts the chat server and
# puts the captured client in a nested namespace (B), joined to A by a veth
# pair: MTU 1500, segmentation offloads off, 25 ms delay each way. tcpdump
# records `tcp port 5050` on A's end while tools/pcap/scenario.js plays the
# scenario. Writes <out-dir>/<UTC date and time>-<scenario>.{pcap,server.log,
# steps.txt,tcpdump.txt,meta.txt} (default out-dir: evidence/pcap) and never
# overwrites.
# Exit status: 0 captured, 1 refused or failed, 2 not in a namespace.
set -euo pipefail

scenario=${1:?usage: unshare -rn bash tools/pcap/capture.sh <scenario> [<out-dir>]}
out_dir=${2:-evidence/pcap}
cd "$(dirname "$0")/../.."

# uid 0 with a one-line uid map means an unprivileged namespace from unshare -r;
# anywhere else this script would change the host's network.
if [[ "$(id -u)" != 0 ]] || [[ "$(wc -l < /proc/self/uid_map)" != 1 ]] ||
  grep -qE '^ *0 +0 +4294967295' /proc/self/uid_map; then
  echo "run me in an unprivileged namespace: unshare -rn bash $0 $*" >&2
  exit 2
fi

# UTC date and time, as in .meta.txt, so a re-run never meets an earlier name.
base="$out_dir/$(date -u +%Y-%m-%dT%H%M%SZ)-$scenario"
for ext in pcap server.log steps.txt tcpdump.txt meta.txt; do
  if [[ -e "$base.$ext" ]]; then
    echo "$base.$ext already exists: evidence is never overwritten" >&2
    exit 1
  fi
done
mkdir -p "$out_dir"

pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2> /dev/null || true; done; }
trap cleanup EXIT

# Wait until `$@` succeeds, checking every 50 ms; give up after 5 s.
wait_for() {
  for _ in $(seq 100); do "$@" && return 0; sleep 0.05; done
  echo "gave up waiting for: $*" >&2
  return 1
}

# Namespace B: a process that only holds it.
unshare -n sleep infinity &
ns_b=$!
pids+=("$ns_b")
# A function, so that each check reads both links again.
ns_ready() {
  local b
  b=$(readlink "/proc/$ns_b/ns/net" 2> /dev/null) || return 1
  [[ -n $b && $b != "$(readlink /proc/self/ns/net)" ]]
}
wait_for ns_ready
in_b() { nsenter -t "$ns_b" -n "$@"; }

ip link set lo up
ip link add v0 type veth peer name v1
ip link set v1 netns "$ns_b"
ip addr add 10.29.0.1/24 dev v0
ip link set v0 up
in_b ip link set lo up
in_b ip addr add 10.29.0.2/24 dev v1
in_b ip link set v1 up
# Permanent neighbour entries, so no ARP: after a cut, a failed ARP lookup
# would make the kernel drop the server's retransmissions before tcpdump sees
# them. This puts the cut beyond the server's next hop, as with a router in
# between; on a shared LAN segment the server would stop sending once ARP fails.
mac() { "$@" | grep -oE 'link/ether [0-9a-f:]+' | cut -d' ' -f2; }
ip neigh replace 10.29.0.2 lladdr "$(mac in_b ip -o link show dev v1)" dev v0 nud permanent
in_b ip neigh replace 10.29.0.1 lladdr "$(mac ip -o link show dev v0)" dev v1 nud permanent
# Offloads would hand tcpdump one buffer of up to 64 KB instead of the real segments.
ethtool -K v0 tso off gso off gro off
in_b ethtool -K v1 tso off gso off gro off
tc qdisc add dev v0 root netem delay 25ms
in_b tc qdisc add dev v1 root netem delay 25ms

node server/index.js --port 5050 --log-file "$base.server.log" > /dev/null 2>&1 &
server=$!
pids+=("$server")
wait_for grep -qs 'listening on' "$base.server.log"

# --immediate-mode: a short capture is written at once; -B 32768: a burst of
# small packets fits the buffer (with the default size it dropped some).
tcpdump -Z root --immediate-mode -B 32768 -U -i v0 -w "$base.pcap" 'tcp port 5050' 2> "$base.tcpdump.txt" &
tcpdump=$!
pids+=("$tcpdump")
wait_for grep -qs 'listening on v0' "$base.tcpdump.txt"

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
status=0
node tools/pcap/scenario.js "$scenario" --host 10.29.0.1 --port 5050 --ns-pid "$ns_b" \
  > "$base.steps.txt" 2>&1 || status=$?
# The tail: the last ACKs and FINs. After a cut link the server's kernel keeps
# retransmitting the unacknowledged ping even after the server has dropped the
# client (its FIN waits behind it); the next retransmission came 4.3 s after
# the drop in the 2026-11-27 dry run, so adapter-down records 20 s more.
if [[ "$scenario" == adapter-down ]]; then sleep 20; else sleep 1; fi
kill -INT "$tcpdump"
wait "$tcpdump" || true
kill -INT "$server" # it logs its final stats
wait "$server" || true
ended=$(date -u +%Y-%m-%dT%H:%M:%SZ)

{
  echo "scenario: $scenario (tools/pcap/scenario.js)"
  echo "command: unshare -rn bash tools/pcap/capture.sh $scenario $out_dir"
  echo "commit: $(git rev-parse --short HEAD), $(git status --porcelain -- server client common tools | wc -l) uncommitted files in server, client, common, tools"
  echo "time: $started to $ended (UTC)"
  echo "machine: $(uname -sr), node $(node -v)"
  echo "network: server in namespace A (10.29.0.1), captured client in B (10.29.0.2), veth MTU $(ip -o link show dev v0 | grep -oE 'mtu [0-9]+' | cut -d' ' -f2), netem delay 25 ms each way"
  echo "offloads on v0: $(ethtool -k v0 | grep -E '^(tcp|generic)-(segmentation|receive)-offload:' | tr '\n' ' ')"
  echo "neighbours: $(ip neigh show dev v0 | tr '\n' ' ')(permanent, so no ARP)"
  echo "capture filter: tcp port 5050 (tcpdump on v0, A's end of the link)"
  echo "tcpdump: $(grep -E 'packets (captured|received by filter|dropped by kernel)' "$base.tcpdump.txt" | tr '\n' ' ')"
} > "$base.meta.txt"

dropped=$(sed -nE 's/^([0-9]+) packets dropped by kernel$/\1/p' "$base.tcpdump.txt")
if [[ "$dropped" != 0 ]]; then
  echo "tcpdump dropped ${dropped:-an unknown number of} packets: $base.pcap is incomplete" >&2
  exit 1
fi
if ((status != 0)); then
  echo "the scenario failed (exit $status): see $base.steps.txt" >&2
  exit 1
fi
echo "captured: $base.pcap ($(cat "$base.tcpdump.txt" | grep -E 'packets captured'))"
