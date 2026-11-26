#!/usr/bin/env bash
# Issue #22: multiple users sending simultaneously.
# Starts its own server, does 3 load runs and one short traced run, and saves
# the evidence next to this script. Run from anywhere:
#   bash evidence/concurrent/run.sh
# Settings can be changed with: CLIENTS=8 MESSAGES=30000 SIZE=100 PORT=5060
set -euo pipefail

CLIENTS=${CLIENTS:-5}
MESSAGES=${MESSAGES:-20000}
SIZE=${SIZE:-100}
PORT=${PORT:-5050}
RUNS=3
TRACE_MESSAGES=200

OUT=$(cd "$(dirname "$0")" && pwd)
cd "$OUT/../.."

if ((CLIENTS < 5)); then
  echo "CLIENTS must be at least 5 (issue #22)" >&2
  exit 2
fi
for file in results.csv runs.txt server.log trace-server.log trace.txt environment.txt; do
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

start_server() { # arguments: log file, log level
  node server/index.js --host 127.0.0.1 --port "$PORT" --log-file "$1" --log-level "$2" \
    >/dev/null &
  SERVER_PID=$!
  sleep 1
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "the server did not start (is port $PORT in use? try PORT=5060)" >&2
    exit 1
  fi
}

{
  echo "date:    $(date -Iseconds)"
  echo "commit:  $(git rev-parse HEAD)"
  echo "changes: $(git status --porcelain -- server client common tools | wc -l) uncommitted files in server, client, common, tools"
  echo "node:    $(node --version)"
  echo "os:      $(uname -srm)"
  echo "cpu:     $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | xargs) ($(nproc) threads)"
  echo "memory:  $(awk '/MemTotal/ {printf "%.1f GiB", $2 / 1048576}' /proc/meminfo)"
  echo "network: loopback (server and bots on one machine)"
} >"$OUT/environment.txt"

failed=0

start_server "$OUT/server.log" info
for ((run = 1; run <= RUNS; run++)); do
  command="node tools/load/index.js --port $PORT --clients $CLIENTS --rooms 1 --messages $MESSAGES --size $SIZE --rate 0 --server-pid $SERVER_PID --out evidence/concurrent/results.csv"
  printf '\n=== run %s of %s\n$ %s\n' "$run" "$RUNS" "$command" | tee -a "$OUT/runs.txt"
  status=0
  $command 2>&1 | tee -a "$OUT/runs.txt" || status=$?
  echo "exit status: $status" | tee -a "$OUT/runs.txt"
  ((status == 0)) || failed=1
  sleep 1
done
stop_server

# A short run with a debug log, to show that the server really received the
# senders' messages mixed together and not one sender after another. It is kept
# separate because logging every frame slows the server down.
start_server "$OUT/trace-server.log" debug
status=0
node tools/load/index.js --port "$PORT" --clients "$CLIENTS" --messages "$TRACE_MESSAGES" \
  --size "$SIZE" >/dev/null 2>&1 || status=$?
((status == 0)) || failed=1
stop_server

{
  echo "traced run: $CLIENTS clients, $TRACE_MESSAGES messages each, exit status $status"
  # Log lines look like: <time> DEBUG #3 lgab12-2 (127.0.0.1:5000) <- say 150 B
  awk '/<- say / {
         sender = $4
         total++
         if (sender != last) blocks++
         last = sender
       }
       END {
         printf "say requests received by the server: %d\n", total
         printf "blocks of consecutive requests from one sender: %d\n", blocks
       }' "$OUT/trace-server.log"
  echo "(if the senders had taken turns one after another, there would be $CLIENTS blocks)"
} | tee "$OUT/trace.txt"

echo
if ((failed)); then
  echo "FINISHED WITH PROBLEMS: see $OUT/runs.txt"
else
  echo "FINISHED: all runs were clean. Evidence is in $OUT"
fi
exit "$failed"
