// Turns server events into the lines the user sees (issue #15).
//
//   [14:05:09] [#general] alice: hello
//   [14:05:12] [PM from bob] are you coming?
//   [14:05:15] [PM to bob] yes
//   *** carol joined #general
//   *** dave left #general (disconnected)
//
// Every line the client prints starts with `[`, `***`, `error:` or
// `warning:`, never with a space. Continuation lines of a multi-line message
// are indented (see clean()), so text from another user can never pass for
// a line of its own.

import { Event, LeaveReason } from '../common/protocol.js';

const pad = (n) => String(n).padStart(2, '0');

/** Server timestamp (ms since the epoch) → local `HH:MM:SS`. */
export function formatTime(ts) {
  const date = Number.isFinite(ts) ? new Date(ts) : new Date();
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Indent for the continuation lines of a multi-line message. */
export const CONTINUATION = '    ';

/**
 * Characters replaced with `?` in text from other users:
 * - C0/C1 control characters except tab and newline: escape sequences that
 *   move the cursor, clear the screen or change colours, and `\r`, which
 *   would let text overwrite the start of its own line;
 * - Unicode bidirectional controls (U+061C, U+200E/F, U+202A–U+202E,
 *   U+2066–U+2069), which reorder how text is displayed: `abc\u202Efdp.exe`
 *   would show as "abcexe.pdf";
 * - U+2028/U+2029 (line/paragraph separator), which some terminals treat as
 *   a line break.
 */
/* eslint-disable no-control-regex -- matching control characters is the point here */
const UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

/**
 * Make text from other users safe to print. Unsafe characters become `?`.
 * Newlines are kept, but every continuation line is indented with
 * CONTINUATION, so a message cannot fake a line that looks like a separate
 * message, PM or notice. Tabs are kept.
 */
export function clean(text) {
  return String(text).replace(UNSAFE, '?').replace(/\n/g, `\n${CONTINUATION}`);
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
