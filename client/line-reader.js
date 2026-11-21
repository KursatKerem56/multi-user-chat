// Reads input one line at a time, from a terminal or from a pipe.
//
// readline emits 'line' as soon as a line arrives, whether or not anyone is
// waiting for it. With piped input (`... | node client/index.js`) many lines
// arrive at once, before registration has finished; LineReader queues them so
// none are lost, and hands them out in order through next().

import readline from 'node:readline';

export class LineReader {
  #rl;
  #queue = [];
  #waiters = [];
  #ended = false;

  /** True if input comes from an interactive terminal. */
  interactive;

  /**
   * @param {object} [options]
   * @param {() => void} [options.onInterrupt] called on Ctrl+C in a terminal.
   *   readline catches Ctrl+C itself, so without this the client would not stop.
   */
  constructor({ input = process.stdin, output = process.stdout, onInterrupt } = {}) {
    this.interactive = Boolean(input.isTTY);
    this.#rl = readline.createInterface({
      input,
      output: this.interactive ? output : undefined,
      terminal: this.interactive,
    });
    if (onInterrupt) this.#rl.on('SIGINT', onInterrupt);
    this.#rl.on('line', (line) => {
      const waiter = this.#waiters.shift();
      if (waiter) waiter(line);
      else this.#queue.push(line);
    });
    // End of input (Ctrl+D, or the end of a pipe).
    this.#rl.on('close', () => {
      this.#ended = true;
      for (const waiter of this.#waiters.splice(0)) waiter(null);
    });
  }

  /**
   * Next line of input, or null at end of input. In a terminal, `prompt` is
   * shown first; with piped input no prompt is printed, to keep output clean.
   */
  next(prompt = '') {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift());
    if (this.#ended) return Promise.resolve(null);
    if (prompt && this.interactive) {
      this.#rl.setPrompt(prompt);
      this.#rl.prompt();
    }
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  close() {
    this.#rl.close();
  }
}
