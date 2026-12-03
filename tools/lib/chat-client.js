// A real chat-client process (client/index.js) driven through its stdin, for
// the scenario runners in tools/normal-run (#21) and tools/error-run (#26).
// Keeps everything the client printed, plus a readable transcript with the
// typed lines (`> …`) and step headers mixed in.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLIENT = fileURLToPath(new URL('../../client/index.js', import.meta.url));

/** How long to wait for output that should appear. */
export const WAIT_MS = 5000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class ChatClient {
  out = ''; // everything the client printed, and nothing else
  transcript = ''; // the same, with typed lines and step headers mixed in
  exitCode = undefined;
  exitedAt = undefined;

  /**
   * @param {string} name   label for the transcript file
   * @param {string[]} args command-line arguments for client/index.js
   */
  constructor(name, args) {
    this.name = name;
    this.transcript = `$ node client/index.js ${args.join(' ')}\n`;
    this.child = spawn(process.execPath, [CLIENT, ...args]);
    const add = (chunk) => {
      const text = chunk.toString('utf8');
      this.out += text;
      this.transcript += text;
    };
    this.child.stdout.on('data', add);
    this.child.stderr.on('data', add);
    // Typing into a client that has already exited is part of some error cases.
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((resolve) =>
      this.child.on('close', (code) => {
        this.exitCode = code;
        this.exitedAt = Date.now();
        resolve(code);
      }),
    );
  }

  /** Client for `name` on host:port, registering as `name`. */
  static connect(name, host, port) {
    return new ChatClient(name, ['--host', host, '--port', String(port), '--username', name]);
  }

  type(line) {
    this.transcript += `> ${line}\n`;
    this.child.stdin.write(`${line}\n`);
  }

  /** Close stdin, as Ctrl+D or the end of a pipe would. */
  endInput() {
    this.transcript += '> (end of input)\n';
    this.child.stdin.end();
  }

  header(text) {
    this.transcript += `\n--- ${text} ---\n`;
  }

  /** Position in `out`, to look only at what was printed after it. */
  mark() {
    return this.out.length;
  }

  since(mark) {
    return this.out.slice(mark);
  }

  /** Wait until the output after `mark` matches `pattern`; returns the match or null. */
  async waitFor(pattern, mark = 0, ms = WAIT_MS) {
    const end = Date.now() + ms;
    for (;;) {
      const match = pattern.exec(this.since(mark));
      if (match) return match;
      if (Date.now() > end || this.exitCode !== undefined) return pattern.exec(this.since(mark));
      await sleep(20);
    }
  }

  /** Exit code, or 'still running' if the client has not exited within `ms`. */
  waitExit(ms = WAIT_MS) {
    return Promise.race([this.exited, sleep(ms).then(() => 'still running')]);
  }

  /** The file a transcript is saved as. */
  transcriptText() {
    const end = this.exitCode === undefined ? '[still running]' : `[exit code ${this.exitCode}]`;
    return `${this.transcript.trimEnd()}\n\n${end}\n`;
  }
}
