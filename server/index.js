#!/usr/bin/env node
// Chat server entry point: parse options, start the server, stop on Ctrl+C.
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '../common/config.js';
import { ChatServer, DEFAULT_MAX_CLIENTS } from './server.js';

const usage = `Usage: node server/index.js [--host <addr>] [--port <n>] [--max-clients <n>]

  --host <addr>       interface to listen on (default 0.0.0.0 = every interface)
  --port <n>          TCP port (default ${DEFAULT_PORT}; 0 picks a free port)
  --max-clients <n>   connections accepted at once (default ${DEFAULT_MAX_CLIENTS})
  --help              show this help`;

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
const maxClients = parseInteger('max-clients', values['max-clients'], 1, 100_000);

const server = new ChatServer({ maxClients });
try {
  await server.listen({ host: values.host, port });
} catch (err) {
  const hint = err.code === 'EADDRINUSE' ? ' (is another server already running?)' : '';
  console.error(`cannot listen on ${values.host}:${port}: ${err.code ?? err.message}${hint}`);
  process.exit(1);
}

let stopping = false;
async function stop(signal) {
  if (stopping) {
    console.error('forced exit');
    process.exit(1);
  }
  stopping = true;
  await server.close({ reason: `server stopping (${signal})` });
  console.log(`final stats: ${JSON.stringify(server.stats)}`);
  process.exit(0);
}
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
