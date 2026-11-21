// Server logger (issue #13): one line per event on the console and, with
// --log-file, in a file as well. The format is the one the first console
// logger used: `<ISO UTC timestamp> <LEVEL padded to 5> <message>`.
// The file is an asynchronous write stream (docs/DESIGN.md section 2.4).

import fs from 'node:fs';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

const format = (level, msg) =>
  `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`;

// Console streams that have failed, e.g. with EPIPE once the `| tee` reading
// the server's output has exited. A failed stream is skipped from then on, so
// the server and the log file keep going. One 'error' listener per stream,
// however many loggers share it.
const watched = new WeakSet();
const broken = new WeakSet();
function watch(stream) {
  if (typeof stream.on !== 'function' || watched.has(stream)) return;
  watched.add(stream);
  stream.on('error', () => broken.add(stream));
}
const writeTo = (stream, line) => {
  if (!broken.has(stream)) stream.write(line);
};

/**
 * A logger with debug, info, warn and error. Lines below `level` are dropped.
 * `error` lines go to stderr, the rest to stdout, and every line also goes to
 * `file` (an open write stream) when one is given. If the file fails, logging
 * goes on with the console only; if a console stream fails, it is skipped.
 */
export function createLogger({
  level = 'info',
  file = null,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const min = LOG_LEVELS.indexOf(level);
  watch(stdout);
  watch(stderr);
  let out = file; // null once the file has failed or been closed
  file?.on('error', (err) => {
    if (!out) return;
    out = null;
    const reason = err.code ?? err.message;
    writeTo(
      stderr,
      format('error', `log file write failed: ${reason}; logging to the console only`),
    );
  });
  const emit = (lvl) => (msg) => {
    if (LOG_LEVELS.indexOf(lvl) < min) return;
    const line = format(lvl, msg);
    writeTo(lvl === 'error' ? stderr : stdout, line);
    out?.write(line);
  };
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    debugEnabled: min === 0,
    /** End the file; resolves once every line written so far has been flushed to it. */
    close() {
      const stream = out;
      out = null;
      return stream ? new Promise((resolve) => stream.end(resolve)) : Promise.resolve();
    },
  };
}

/** Open `path` for appending; rejects with a one-line message if it cannot. */
export function openLogFile(path) {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(path, { flags: 'a' });
    const fail = (err) =>
      reject(new Error(`cannot open log file ${path}: ${err.code ?? err.message}`));
    stream.once('error', fail);
    stream.once('open', () => {
      stream.off('error', fail);
      resolve(stream);
    });
  });
}

// Characters JSON.stringify leaves as they are but that can still break or
// reorder a line on screen: C1 controls, line and paragraph separators, bidi
// controls. Built from code points, so this file stays plain ASCII.
const INVISIBLE = new RegExp(
  `[${[
    [0x7f, 0x9f],
    [0x200e, 0x200f],
    [0x2028, 0x2029],
    [0x202a, 0x202e],
    [0x2066, 0x2069],
  ]
    .map(([from, to]) => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`)
    .join('')}]`,
  'g',
);

/**
 * Client text for a log line: quoted and escaped, so it can never start a
 * line of its own, and cut after `max` characters.
 */
export function quote(value, max = 200) {
  const text = String(value);
  const shown = JSON.stringify(text.slice(0, max)).replace(
    INVISIBLE,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return text.length > max ? `${shown}... (${text.length} chars)` : shown;
}
