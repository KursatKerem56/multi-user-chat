// The chat itself, once registered (issue #15): runs the user's commands and
// shows what the server sends. Knows nothing about sockets or the terminal;
// it talks to a ChatConnection and prints through the functions it is given.

import { ErrorCode, nameKey, Request, ROOM_PATTERN, USERNAME_PATTERN } from '../common/protocol.js';
import { HELP_TEXT, parseCommand } from './commands.js';
import { ServerError } from './connection.js';
import { clean, formatEvent, formatPrivateSent, nameList, roomLabel } from './format.js';

const ROOM_RULES = '1–32 letters, digits, _ or -';

export class ChatSession {
  /** Registered username (display spelling), set after registration. */
  username = null;
  /** Rooms we are in: lower-case name → display name. */
  rooms = new Map();
  /** Display name of the room plain text goes to, or null. */
  current = null;

  /**
   * @param {import('./connection.js').ChatConnection} connection
   * @param {{ print: (text: string) => void, printError: (text: string) => void }} output
   */
  constructor(connection, { print, printError }) {
    this.connection = connection;
    this.print = print;
    this.printError = printError;
  }

  /** Prompt that shows the current room, e.g. `[#general] > `. */
  get prompt() {
    return this.current ? `[${roomLabel(this.current)}] > ` : '> ';
  }

  /** Show an unsolicited server event (room message, PM, notice). */
  handleEvent(event) {
    const line = formatEvent(event);
    if (line !== null) this.print(line);
  }

  /**
   * Run one line of input. Resolves with 'quit' when the user asked to
   * leave, otherwise undefined. Server errors are shown, not thrown.
   */
  async handleLine(line) {
    const command = parseCommand(line);
    try {
      switch (command.kind) {
        case 'empty':
          return;
        case 'error':
          this.printError(command.message);
          return;
        case 'help':
          this.print(HELP_TEXT);
          return;
        case 'quit':
          return 'quit';
        case 'say':
          return await this.#say(command.text);
        case 'join':
          return await this.#join(command.room);
        case 'leave':
          return await this.#leave(command.room);
        case 'msg':
          return await this.#msg(command.to, command.text);
        case 'rooms':
          return await this.#listRooms();
        case 'users':
          return await this.#listUsers();
        case 'who':
          return await this.#who(command.room);
      }
    } catch (err) {
      this.#showError(err);
    }
  }

  async #say(text) {
    if (!this.current) {
      this.printError('you are not in a room; join one first with /join <room>');
      return;
    }
    // No local echo: the server sends the message back to us like to every
    // other member, so everyone sees the room in the same order.
    await this.connection.request(Request.SAY, { room: this.current, text });
  }

  async #join(room) {
    if (!this.#checkRoomName(room)) return;
    const known = this.rooms.get(nameKey(room));
    if (known) {
      // Already a member: just make it the current room, no request needed.
      this.current = known;
      this.print(`*** Now talking in ${roomLabel(known)}`);
      return;
    }
    const reply = await this.connection.request(Request.JOIN, { room });
    this.rooms.set(nameKey(reply.room), reply.room);
    this.current = reply.room;
    this.print(
      `*** You joined ${roomLabel(reply.room)}. Members (${reply.members.length}): ${nameList(reply.members)}`,
    );
  }

  async #leave(room = this.current) {
    if (!room) {
      this.printError('you are not in a room; usage: /leave <room>');
      return;
    }
    if (!this.#checkRoomName(room)) return;
    const reply = await this.connection.request(Request.LEAVE, { room });
    this.rooms.delete(nameKey(reply.room));
    let message = `*** You left ${roomLabel(reply.room)}.`;
    if (this.current && nameKey(this.current) === nameKey(reply.room)) {
      // Fall back to the room joined most recently, if any.
      this.current = [...this.rooms.values()].at(-1) ?? null;
      message += this.current
        ? ` Now talking in ${roomLabel(this.current)}.`
        : ' You are not in any room now; /join <room> to talk.';
    }
    this.print(message);
  }

  async #msg(to, text) {
    if (!USERNAME_PATTERN.test(to)) {
      this.printError(`"${to}" is not a valid username`);
      return;
    }
    const reply = await this.connection.request(Request.PM, { to, text });
    this.print(formatPrivateSent({ to, text, ts: reply.ts }));
  }

  async #listRooms() {
    const { rooms } = await this.connection.request(Request.ROOMS);
    if (rooms.length === 0) {
      this.print('*** No rooms yet. Create one with /join <room>.');
      return;
    }
    const list = rooms.map((r) => `${roomLabel(r.name)} (${r.members})`).join(', ');
    this.print(`*** Rooms (${rooms.length}): ${list}`);
  }

  async #listUsers() {
    const { users } = await this.connection.request(Request.USERS);
    this.print(`*** Online (${users.length}): ${nameList(users)}`);
  }

  async #who(room = this.current) {
    if (!room) {
      this.printError('you are not in a room; usage: /who <room>');
      return;
    }
    if (!this.#checkRoomName(room)) return;
    const reply = await this.connection.request(Request.MEMBERS, { room });
    this.print(
      `*** Members of ${roomLabel(reply.room)} (${reply.members.length}): ${nameList(reply.members)}`,
    );
  }

  #checkRoomName(room) {
    if (ROOM_PATTERN.test(room)) return true;
    this.printError(`"${room}" is not a valid room name: use ${ROOM_RULES}`);
    return false;
  }

  #showError(err) {
    if (err instanceof ServerError) {
      // The server's text can quote what users typed, so it is cleaned too.
      this.printError(`${clean(err.message)} (${clean(err.code)})`);
    } else if (err.code === ErrorCode.FRAME_TOO_LARGE) {
      // Refused before sending (PROTOCOL.md section 4): the connection is fine.
      this.printError(`message not sent: it is too long (${err.message})`);
    } else if (this.connection.closed) {
      // The connection's 'close' handler explains what happened.
    } else {
      this.printError(err.message);
    }
  }
}
