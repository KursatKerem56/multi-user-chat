// Username registration (docs/PROTOCOL.md section 4, `register`).

import { ErrorCode, Request, USERNAME_PATTERN } from '../common/protocol.js';
import { ServerError } from './connection.js';
import { clean } from './format.js';

const NAME_RULES = '1–20 letters, digits, _ or -';

/** Errors after which the user can simply try another name (PROTOCOL.md section 4). */
const RETRYABLE = new Set([ErrorCode.USERNAME_TAKEN, ErrorCode.INVALID_USERNAME]);

/**
 * Register a username, asking again until the server accepts one.
 *
 * Tries `username` first if given (from --username), then prompts. A name
 * that breaks the rules in PROTOCOL.md section 7 is rejected locally, without
 * a round trip; USERNAME_TAKEN and INVALID_USERNAME from the server are shown
 * and the user is asked again on the same connection.
 *
 * Resolves with the registered name as the server spells it, or null if
 * input ended before a name was accepted.
 *
 * @param {import('./connection.js').ChatConnection} connection
 * @param {import('./line-reader.js').LineReader} lines
 * @param {{ username?: string, print: (text: string) => void }} options
 */
export async function register(connection, lines, { username, print }) {
  let candidate = username;
  for (;;) {
    const input = candidate ?? (await lines.next('Username: '));
    candidate = undefined;
    if (input === null) return null;
    const name = input.trim();

    if (!USERNAME_PATTERN.test(name)) {
      print(
        name === ''
          ? `A username is required (${NAME_RULES}).`
          : `"${name}" is not a valid username: use ${NAME_RULES}.`,
      );
      continue;
    }

    try {
      const reply = await connection.request(Request.REGISTER, { username: name });
      return reply.username ?? name;
    } catch (err) {
      if (err instanceof ServerError && RETRYABLE.has(err.code)) {
        print(`${clean(err.message)} (${clean(err.code)}). Please choose another username.`);
        continue;
      }
      throw err;
    }
  }
}
