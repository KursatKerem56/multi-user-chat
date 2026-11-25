// Heartbeat (#17): ping a registered client that has gone quiet, and drop it
// when it stops answering (docs/PROTOCOL.md section 5.3, docs/DESIGN.md 6.4).

/**
 * What the server should do with one session at time `now` (ms): send a
 * `ping`, drop the client, or nothing yet. Updates the session's heartbeat
 * fields: `lastPingAt` (when the latest unanswered ping went out, or null)
 * and `missedPings`. Any bytes from the client count as an answer, since
 * `lastSeen` is set on every 'data' event.
 *
 * @param {{ lastSeen: number, lastPingAt: number | null, missedPings: number }} session
 * @param {number} now
 * @param {{ intervalMs: number, maxMissed: number }} rule
 * @returns {'ping' | 'drop' | null}
 */
export function heartbeatStep(session, now, { intervalMs, maxMissed }) {
  if (session.lastPingAt !== null && session.lastSeen >= session.lastPingAt) {
    // Anything the client sent since our ping is its answer: it is alive.
    session.lastPingAt = null;
    session.missedPings = 0;
  }
  const since = session.lastPingAt ?? session.lastSeen;
  if (now - since < intervalMs) return null;
  if (session.lastPingAt !== null) {
    session.missedPings++; // a whole interval passed with no answer
    if (session.missedPings >= maxMissed) return 'drop';
  }
  session.lastPingAt = now;
  return 'ping';
}
