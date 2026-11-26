#!/usr/bin/env bash
# Issue #23: long messages and message boundaries. Starts a server, runs
# long-messages.js against it and saves the evidence in this folder.
#   bash evidence/long/run.sh        (under a minute)
# Another port: PORT=5060 bash evidence/long/run.sh
set -euo pipefail

PORT=${PORT:-5050}
REPS=${REPS:-3}

OUT=$(cd "$(dirname "$0")" && pwd)
cd "$OUT/../.."

for file in results.csv receipts.csv run.txt server.log server-reads.csv environment.txt; do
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
  echo "network:  loopback (server and clients on one machine), interface MTU $(cat /sys/class/net/lo/mtu 2>/dev/null || echo unknown)"
  echo "settings: reps=$REPS port=$PORT"
} >"$OUT/environment.txt"

READS_LOG="$OUT/server-reads.csv" node --import ./evidence/long/count-reads.js \
  server/index.js --host 127.0.0.1 --port "$PORT" --log-file "$OUT/server.log" >/dev/null &
SERVER_PID=$!
sleep 1
if ! kill -0 "$SERVER_PID" 2>/dev/null; then
  echo "the server did not start (is port $PORT in use? try PORT=5060)" >&2
  exit 1
fi

status=0
node evidence/long/long-messages.js --port "$PORT" --reps "$REPS" --out "$OUT" \
  --reads-log "$OUT/server-reads.csv" 2>&1 | tee "$OUT/run.txt" || status=$?
echo "exit status: $status" >>"$OUT/run.txt"
stop_server
echo
echo "FINISHED with exit status $status. Evidence is in $OUT"
exit "$status"
