// CPU time and memory of another process, read from /proc (Linux only).

import { readFile } from 'node:fs/promises';

// /proc/<pid>/stat counts CPU time in USER_HZ ticks, 100 per second on Linux.
const MS_PER_TICK = 10;

async function readUsage(pid) {
  const [stat, status] = await Promise.all([
    readFile(`/proc/${pid}/stat`, 'utf8'),
    readFile(`/proc/${pid}/status`, 'utf8'),
  ]);
  // The command name (2nd field) may contain spaces; fields are fixed after its ")".
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const cpuMs = (Number(fields[11]) + Number(fields[12])) * MS_PER_TICK; // utime + stime
  const rssKb = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0);
  return { cpuMs, rssMb: rssKb / 1024 };
}

/**
 * Watch process `pid` until stop(). stop() resolves with the average CPU use
 * in percent of one core and the largest resident memory seen, or with nulls
 * if the process went away.
 */
export async function watchProcess(pid, { intervalMs = 200 } = {}) {
  let first;
  try {
    first = await readUsage(pid);
  } catch {
    throw new Error(`cannot read /proc/${pid} (Linux only; is the server's PID right?)`);
  }
  const startedAt = performance.now();
  let maxRss = first.rssMb;
  const timer = setInterval(() => {
    readUsage(pid).then(
      (usage) => (maxRss = Math.max(maxRss, usage.rssMb)),
      () => {}, // reported by stop()
    );
  }, intervalMs);
  timer.unref(); // an interrupted run does not call stop()

  return {
    async stop() {
      clearInterval(timer);
      try {
        const last = await readUsage(pid);
        const elapsed = performance.now() - startedAt;
        return {
          cpuPercent: (100 * (last.cpuMs - first.cpuMs)) / elapsed,
          rssMaxMb: Math.max(maxRss, last.rssMb),
        };
      } catch {
        return { cpuPercent: null, rssMaxMb: null };
      }
    },
  };
}
