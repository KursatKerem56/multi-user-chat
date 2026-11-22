#!/usr/bin/env node
// Chat client entry point: parse options, connect, register a username,
// then run chat commands (client/chat.js) until the user quits. If the
// connection ends for any other reason (server shutdown, crash, network
// loss), say why and exit (issue #16).
//
// Exit codes: 0 = left normally, 1 = could not connect or lost the
// connection, 2 = invalid command-line options, 130 = a second Ctrl+C
// while leaving (forced exit).

import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../common/config.js';
import { Request } from '../common/protocol.js';
import { ChatSession } from './chat.js';
import {
  ChatConnection,
  CONNECT_TIMEOUT_MS,
  ConnectError,
  describeClose,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
} from './connection.js';
import { LineReader } from './line-reader.js';
import { register } from './register.js';

const usage = `Usage: node client/index.js [--host <addr>] [--port <n>] [--username <name>]

  --host <addr>       server hostname or IP address (default ${DEFAULT_HOST})
  --port <n>          server TCP port (default ${DEFAULT_PORT})
  --username <name>   username to register; you are asked if it is missing or taken
  --help              show this help

Connecting gives up after ${CONNECT_TIMEOUT_MS / 1000} s. Once connected, the client pings the server
after ${HEARTBEAT_INTERVAL_MS / 1000} s of silence and reports the connection as lost if there is no
answer within ${HEARTBEAT_TIMEOUT_MS / 1000} s.`;

function usageError(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      host: { type: 'string', default: DEFAULT_HOST },
      port: { type: 'string', default: String(DEFAULT_PORT) },
      username: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  }));
} catch (err) {
  usageError(err.message);
}
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const host = values.host;
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  usageError('--port must be an integer 1–65535');
}

// All output goes through the LineReader, so lines that arrive while the user
// is typing are printed above the prompt instead of breaking into it.
const print = (text) => lines.print(text);
const printError = (text) => lines.print(`error: ${text}`, process.stderr);
const printWarning = (text) => lines.print(`warning: ${text}`, process.stderr);

let connection = null;
let quitting = false;
let exiting = false;

/**
 * Stop the client with `code`. Lets stdout/stderr flush instead of calling
 * process.exit() at once (writes to a pipe can be asynchronous), with a
 * short fallback in case something still holds the event loop open.
 */
function exit(code) {
  if (exiting) return;
  exiting = true;
  process.exitCode = code;
  lines.close();
  connection?.destroy();
  setTimeout(() => process.exit(code), 500).unref();
}

/**
 * How long to wait for the server's reply to `quit`. A frozen server or a
 * dropped network (half-open connection, DESIGN.md section 6.3) never
 * answers, and leaving must not hang on it.
 */
const QUIT_TIMEOUT_MS = 2000;

/** Leave cleanly: send `quit`, wait briefly for the reply, close the connection. */
async function quit() {
  if (quitting || exiting) return;
  quitting = true;
  if (connection && !connection.closed) {
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), QUIT_TIMEOUT_MS);
    });
    const answered = connection.request(Request.QUIT).then(
      () => false,
      () => false, // the server is gone already; nothing left to say goodbye to
    );
    if (await Promise.race([answered, timedOut])) {
      printWarning(`the server did not answer within ${QUIT_TIMEOUT_MS / 1000} s; closing anyway.`);
    }
    clearTimeout(timer);
    connection.end();
  }
  exit(0);
}

/** Ctrl+C: leave cleanly; a second Ctrl+C while leaving exits at once. */
function interrupt() {
  if (quitting || exiting) {
    console.error('forced exit');
    process.exit(130);
  }
  quit();
}

// Created before connecting, so lines piped in early are queued, not lost.
const lines = new LineReader({ onInterrupt: interrupt });
process.on('SIGINT', interrupt); // Ctrl+C when input is not a terminal
process.on('SIGTERM', quit);

try {
  connection = await ChatConnection.connect({ host, port });
} catch (err) {
  if (!(err instanceof ConnectError)) throw err;
  printError(err.message);
  exit(1);
}

if (connection) {
  // Incoming messages are handled as they arrive (Node's event loop), even
  // while the client is waiting for the user to type: the receive path never
  // waits for input.
  const chat = new ChatSession(connection, { print, printError });
  connection.on('warning', printWarning);
  connection.on('event', (event) => chat.handleEvent(event));
  connection.on('close', (info) => {
    // We closed it ourselves (quit, or exit after an error already explained).
    if (quitting || exiting) return;
    // A shutdown was announced (its notice is already on screen); anything
    // else is unexpected and goes to stderr.
    if (info.reason === 'shutdown') print(describeClose(info));
    else lines.print(describeClose(info), process.stderr);
    exit(1);
  });
  // Notice a server that disappears without closing the connection.
  connection.startHeartbeat();

  const { server, version } = connection.welcome;
  print(`Connected to ${server} at ${host}:${port} (protocol version ${version}).`);

  let username = null;
  try {
    username = await register(connection, lines, { username: values.username, print });
  } catch (err) {
    // If the connection closed, the 'close' handler has already explained why.
    if (!connection.closed) {
      printError(`registration failed: ${err.message}`);
      exit(1);
    }
  }

  if (username === null) {
    if (!exiting) {
      printError('no username entered; disconnecting.');
      quitting = true;
      connection.end();
      exit(1);
    }
  } else {
    chat.username = username;
    print(`Registered as ${username}. Type /help for commands, /join <room> to start.`);
    // Commands run one at a time, in the order typed (or piped).
    for (;;) {
      const line = await lines.next(chat.prompt);
      if (line === null || exiting) break;
      if ((await chat.handleLine(line)) === 'quit') break;
    }
    await quit();
  }
}
