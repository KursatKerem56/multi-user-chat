// Parses what the user types into commands (issue #15).

/** Every command, in the order /help lists them. */
export const COMMANDS = [
  { usage: '<text>', help: 'send text to your current room' },
  { usage: '/join <room>', help: 'join a room (created if new) and make it your current room' },
  { usage: '/leave [room]', help: 'leave a room (default: your current room)' },
  { usage: '/msg <user> <text>', help: 'send a private message' },
  { usage: '/rooms', help: 'list all rooms and how many members they have' },
  { usage: '/users', help: 'list everyone online' },
  { usage: '/who [room]', help: 'list the members of a room (default: your current room)' },
  { usage: '/help', help: 'show this list' },
  { usage: '/quit', help: 'leave the chat' },
];

export const HELP_TEXT = [
  'Commands:',
  ...COMMANDS.map(({ usage, help }) => `  ${usage.padEnd(20)} ${help}`),
  'Room names may be written with or without #. Start a message with // to send',
  'text that begins with /.',
].join('\n');

const NAMES = new Set(['join', 'leave', 'msg', 'rooms', 'users', 'who', 'help', 'quit']);

/**
 * Parse one input line.
 *
 * Returns one of:
 *   { kind: 'empty' }                         blank line: nothing to do
 *   { kind: 'say', text }                     plain text for the current room
 *   { kind: 'join' | 'leave' | 'who', room }  room may be undefined for leave/who
 *   { kind: 'msg', to, text }
 *   { kind: 'rooms' | 'users' | 'help' | 'quit' }
 *   { kind: 'error', message }                bad command; nothing is sent
 */
export function parseCommand(line) {
  if (line.trim() === '') return { kind: 'empty' };
  // "//text" sends "/text" as an ordinary message.
  if (line.startsWith('//')) return { kind: 'say', text: line.slice(1) };
  if (!line.startsWith('/')) return { kind: 'say', text: line };

  const [, name = '', rest = ''] = /^\/(\S*)\s*(.*)$/s.exec(line);
  const command = name.toLowerCase();
  if (!NAMES.has(command)) {
    return {
      kind: 'error',
      message: `unknown command "/${name}"; type /help for the list of commands`,
    };
  }
  const args = rest.trim();
  const room = args.replace(/^#/, '');

  switch (command) {
    case 'join':
      if (!args) return { kind: 'error', message: 'usage: /join <room>' };
      return { kind: 'join', room };
    case 'leave':
      return { kind: 'leave', room: args ? room : undefined };
    case 'who':
      return { kind: 'who', room: args ? room : undefined };
    case 'msg': {
      // The message text is kept exactly as typed after the username.
      const match = /^(\S+)\s+(.*\S.*)$/s.exec(rest);
      if (!match) return { kind: 'error', message: 'usage: /msg <user> <text>' };
      return { kind: 'msg', to: match[1], text: match[2] };
    }
    default:
      if (args) return { kind: 'error', message: `usage: /${command} (it takes no arguments)` };
      return { kind: command };
  }
}
