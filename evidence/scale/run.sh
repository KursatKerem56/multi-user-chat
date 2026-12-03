#!/usr/bin/env bash
# Issue #27: load and scale measurements. Runs every configuration REPS times,
# each against a freshly started server, then builds the tables and graphs.
#   bash evidence/scale/run.sh            (about 15 minutes, Linux only)
# Each run writes into a new folder, evidence/scale/runs/<UTC date and time>/,
# so the committed results are never touched. OUT=<folder> picks another one.
# Settings can be changed with environment variables, for example PORT=5060.
set -euo pipefail

PORT=${PORT:-5050}
REPS=${REPS:-3}
CLIENT_COUNTS=${CLIENT_COUNTS:-"5 10 25 50 100"}
DURATION=${DURATION:-10}                  # seconds of sending in a fixed-rate run
MAX_DELIVERIES=${MAX_DELIVERIES:-2000000} # deliveries in each no-delay run

# "size rate": message text in bytes, messages per second for each client.
# Rate 0 means no delay.
LOADS=(
  "100 2"
  "100 10"
  "1024 2"
  "8192 2"
  "100 0"
)

HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/../.."

# The generator reads the server's CPU and memory from /proc.
if [[ ! -r /proc/self/stat ]]; then
  echo "this script needs Linux: it reads CPU and memory from /proc" >&2
  exit 1
fi

OUT=${OUT:-"$HERE/runs/$(date -u +%Y-%m-%dT%H%M%SZ)"}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

for file in results.csv runs.txt server.log environment.txt; do
  if [[ -e "$OUT/$file" ]]; then
    echo "$OUT/$file already exists: move or delete the old results first" >&2
    exit 1
  fi
done

SERVER_PID=
stop_server() {
  if [[ -n "$SERVER_PID" ]]; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=
  fi
}
trap stop_server EXIT

{
  echo "date:     $(date -Iseconds)"
  echo "commit:   $(git rev-parse HEAD)"
  echo "changes:  $(git status --porcelain -- server client common tools | wc -l) uncommitted files in server, client, common, tools"
  echo "node:     $(node --version)"
  echo "os:       $(uname -srm)"
  echo "cpu:      $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | xargs) ($(nproc) threads)"
  echo "memory:   $(awk '/MemTotal/ {printf "%.1f GiB", $2 / 1048576}' /proc/meminfo)"
  echo "governor: $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo unknown)"
  echo "network:  loopback (server and bots on one machine)"
  echo "settings: reps=$REPS clients=($CLIENT_COUNTS) duration=${DURATION}s max_deliveries=$MAX_DELIVERIES"
} >"$OUT/environment.txt"

total=$((REPS * ${#LOADS[@]} * $(wc -w <<<"$CLIENT_COUNTS")))
number=0
problems=0

# Repetitions are the outer loop, so the repeats of one configuration are spread
# over the whole session instead of all running back to back.
for ((rep = 1; rep <= REPS; rep++)); do
  for load in "${LOADS[@]}"; do
    read -r size rate <<<"$load"
    for clients in $CLIENT_COUNTS; do
      number=$((number + 1))
      if ((rate > 0)); then
        messages=$((rate * DURATION))
      else
        messages=$((MAX_DELIVERIES / (clients * clients)))
      fi

      node server/index.js --host 127.0.0.1 --port "$PORT" --max-clients 100 \
        --log-file "$OUT/server.log" >/dev/null &
      SERVER_PID=$!
      sleep 1
      if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        echo "the server did not start (is port $PORT in use? try PORT=5060)" >&2
        exit 1
      fi

      command="node tools/load/index.js --port $PORT --clients $clients --messages $messages --size $size --rate $rate --timeout 30 --server-pid $SERVER_PID --out $OUT/results.csv"
      printf '\n=== %s/%s (repetition %s)\n$ %s\n' "$number" "$total" "$rep" "$command" >>"$OUT/runs.txt"
      printf '[%s/%s] clients=%s size=%s rate=%s ... ' "$number" "$total" "$clients" "$size" "$rate"
      status=0
      $command >>"$OUT/runs.txt" 2>&1 || status=$?
      echo "exit status: $status" >>"$OUT/runs.txt"
      if ((status == 0)); then
        echo ok
      else
        echo "PROBLEMS (exit $status)"
        problems=$((problems + 1))
      fi
      stop_server
      sleep 1
    done
  done
done

node evidence/scale/analyze.js "$OUT"
echo
echo "FINISHED: $total runs, $problems with problems. Evidence is in $OUT"
