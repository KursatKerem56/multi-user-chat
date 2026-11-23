#!/usr/bin/env node
// Chat server entry point: parse options, start the server, stop on Ctrl+C.
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '../common/config.js';
import { createLogger, LOG_LEVELS, openLogFile } from './logger.js';
import { ChatServer, DEFAULT_MAX_CLIENTS, MAX_CLIENTS_LIMIT } from './server.js';

const usage = `Usage: node server/index.js [--host <addr>] [--port <n>] [--max-clients <n>]
         [--log-file <path>] [--log-level <level>] [--stats-interval <s>]

  --host <addr>          interface to listen on (default 0.0.0.0 = every interface)
  --port <n>             TCP port (default ${DEFAULT_PORT}; 0 picks a free port)
  --max-clients <n>      connections accepted at once (default ${DEFAULT_MAX_CLIENTS},
                         at most ${MAX_CLIENTS_LIMIT} so the list of online users fits in one frame)
  --log-file <path>      also append the log to this file
  --log-level <level>    ${LOG_LEVELS.join(', ')} (default info); debug logs every frame
  --stats-interval <s>   log the counters every s seconds (default 0: only when stopping)
  --help                 show this help`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

function parseInteger(name, value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    fail(`--${name} must be an integer ${min}–${max}`);
  return n;
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      host: { type: 'string', default: '0.0.0.0' },
      port: { type: 'string', default: String(DEFAULT_PORT) },
      'max-clients': { type: 'string', default: String(DEFAULT_MAX_CLIENTS) },
      'log-file': { type: 'string' },
      'log-level': { type: 'string', default: 'info' },
      'stats-interval': { type: 'string', default: '0' },
      help: { type: 'boolean', default: false },
    },
  }));
} catch (err) {
  fail(err.message);
}
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const port = parseInteger('port', values.port, 0, 65535);
const maxClients = parseInteger('max-clients', values['max-clients'], 1, MAX_CLIENTS_LIMIT);
const statsInterval = parseInteger('stats-interval', values['stats-interval'], 0, 86_400);
if (!LOG_LEVELS.includes(values['log-level'])) {
  fail(`--log-level must be one of ${LOG_LEVELS.join(', ')}`);
}

let file = null;
if (values['log-file']) {
  try {
    file = await openLogFile(values['log-file']);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
const logger = createLogger({ level: values['log-level'], file });

const server = new ChatServer({ maxClients, logger, statsIntervalMs: statsInterval * 1000 });

let stopping = false;
async function stop(signal) {
  if (stopping) {
    console.error('forced exit');
    process.exit(1);
  }
  stopping = true;
  await server.close({ reason: `server stopping (${signal})` });
  logger.info(`final stats: ${JSON.stringify(server.snapshot())}`);
  await logger.close(); // flush the log file before exiting
  process.exit(0);
}
// Installed before listen(): the "listening on" line is printed inside
// listen(), and anything that reacts to it (a script, a test, a person) may
// press Ctrl+C at once. Without a handler in place, that signal would kill the
// process instead of shutting down cleanly. A signal that arrives before the
// server is listening still exits cleanly: close() has nothing to close.
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

try {
  await server.listen({ host: values.host, port });
} catch (err) {
  const hint = err.code === 'EADDRINUSE' ? ' (is another server already running?)' : '';
  console.error(`cannot listen on ${values.host}:${port}: ${err.code ?? err.message}${hint}`);
  await logger.close();
  process.exit(1);
}
