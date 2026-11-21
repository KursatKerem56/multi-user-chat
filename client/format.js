// Turns server events into the lines the user sees (issue #15).
//
//   [14:05:09] [#general] alice: hello
//   [14:05:12] [PM from bob] are you coming?
//   [14:05:15] [PM to bob] yes
//   *** carol joined #general
//   *** dave left #general (disconnected)

import { Event, LeaveReason } from '../common/protocol.js';

const pad = (n) => String(n).padStart(2, '0');

/** Server timestamp (ms since the epoch) → local `HH:MM:SS`. */
export function formatTime(ts) {
  const date = Number.isFinite(ts) ? new Date(ts) : new Date();
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Make text from other users safe to print: control characters (escape
 * sequences that move the cursor, clear the screen or change colours) are
 * replaced with `?`. Tabs and newlines are kept.
 */
export function clean(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}

/** `#name` for display; the `#` is not part of the name on the wire (PROTOCOL.md 7). */
export const roomLabel = (room) => `#${clean(room)}`;

export function formatRoomMessage({ room, from, text, ts }) {
  return `[${formatTime(ts)}] [${roomLabel(room)}] ${clean(from)}: ${clean(text)}`;
}

export function formatPrivate({ from, text, ts }) {
  return `[${formatTime(ts)}] [PM from ${clean(from)}] ${clean(text)}`;
}

export function formatPrivateSent({ to, text, ts }) {
  return `[${formatTime(ts)}] [PM to ${clean(to)}] ${clean(text)}`;
}

/** One display line for an unsolicited server event, or null to show nothing. */
export function formatEvent(event) {
  switch (event.type) {
    case Event.MESSAGE:
      return formatRoomMessage(event);
    case Event.PRIVATE:
      return formatPrivate(event);
    case Event.JOINED:
      return `*** ${clean(event.user)} joined ${roomLabel(event.room)}`;
    case Event.LEFT:
      return `*** ${clean(event.user)} left ${roomLabel(event.room)}${
        event.reason === LeaveReason.DISCONNECT ? ' (disconnected)' : ''
      }`;
    case Event.SHUTDOWN:
      return `*** The server is shutting down: ${clean(event.reason ?? 'no reason given')}`;
    default:
      // Unknown events are ignored, so a newer server can add events safely.
      return null;
  }
}

/** `alice, bob, carol` (as given by the server). */
export const nameList = (names) => names.map(clean).join(', ');
