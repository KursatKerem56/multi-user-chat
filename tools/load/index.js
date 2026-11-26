#!/usr/bin/env node
// Load generator (issue #19): spawns N bot clients against a running chat
// server, checks every delivery and produces one CSV row for the run.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../common/config.js';
import { CSV_HEADER, MIN_TEXT_SIZE, toCsvRow } from './measure.js';
import { checkConfig, runLoad } from './run.js';

const usage = `Usage: node tools/load/index.js [options]

  --host <addr>      server address (default ${DEFAULT_HOST})
  --port <n>         server port (default ${DEFAULT_PORT})
  --clients <n>      bot clients (default 5)
  --rooms <n>        rooms; bots are dealt to them in turn (default 1)
  --messages <n>     messages each bot sends (default 100)
  --size <bytes>     size of each message text, at least ${MIN_TEXT_SIZE} (default 100)
  --rate <n>         messages per second for each bot (default 0 = no delay)
  --timeout <s>      give up after s seconds with no progress (default 10)
  --server-pid <n>   also record this process's CPU and memory (Linux, same machine)
  --out <file>       append the row to this CSV file (the header is added to a new file)
  --help             show this help

The server must accept at least --clients connections (its --max-clients).
Exit status: 0 clean run; 1 the run failed, or something was lost, corrupted,
duplicated, reordered, refused or disconnected; 2 bad options; 130 interrupted.`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      host: { type: 'string', default: DEFAULT_HOST },
      port: { type: 'string', default: String(DEFAULT_PORT) },
      clients: { type: 'string', default: '5' },
      rooms: { type: 'string', default: '1' },
      messages: { type: 'string', default: '100' },
      size: { type: 'string', default: '100' },
      rate: { type: 'string', default: '0' },
      timeout: { type: 'string', default: '10' },
      'server-pid': { type: 'string' },
      out: { type: 'string' },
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

function integer(name, min, max) {
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < min || n > max)
    fail(`--${name} must be an integer ${min}-${max}`);
  return n;
}

function number(name, min, max) {
  const n = Number(values[name]);
  if (values[name].trim() === '' || !Number.isFinite(n) || n < min || n > max)
    fail(`--${name} must be a number ${min}-${max}`);
  return n;
}

const config = {
  host: values.host,
  port: integer('port', 1, 65535),
  clients: integer('clients', 1, 2000),
  rooms: integer('rooms', 1, 2000),
  messages: integer('messages', 1, 1_000_000),
  size: integer('size', 1, 65_536),
  rate: number('rate', 0, 10_000),
  idleTimeoutMs: number('timeout', 1, 600) * 1000,
  serverPid: values['server-pid'] === undefined ? null : integer('server-pid', 1, 2 ** 31 - 1),
};
try {
  checkConfig(config);
} catch (err) {
  fail(err.message);
}

// Check the output file before the run, not after it.
let needsHeader = true;
if (values.out !== undefined) {
  try {
    const existing = await readFile(values.out, 'utf8');
    if (existing !== '') {
      if (existing.split(/\r?\n/)[0] !== CSV_HEADER) {
        console.error(`${values.out} has different columns; choose another --out file`);
        process.exit(1);
      }
      needsHeader = false;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`cannot read ${values.out}: ${err.message}`);
      process.exit(1);
    }
  }
}

const interrupt = new AbortController();
process.once('SIGINT', () => interrupt.abort());

// Progress and problems go to stderr, so stdout is only the CSV.
console.error(
  `${config.clients} bots, ${config.rooms} room(s), ${config.messages} messages each, ` +
    `${config.size} B, ${config.rate > 0 ? `${config.rate} msg/s per bot` : 'no delay'} ` +
    `-> ${config.host}:${config.port}`,
);

let run;
try {
  run = await runLoad({ ...config, signal: interrupt.signal });
} catch (err) {
  if (interrupt.signal.aborted) {
    console.error('interrupted: no row written');
    process.exit(130);
  }
  console.error(`run failed: ${err.message}`);
  process.exit(1);
}

const row = toCsvRow(run.result);
console.log(`${CSV_HEADER}\n${row}`);
if (values.out !== undefined) {
  try {
    await mkdir(dirname(values.out), { recursive: true });
    await appendFile(values.out, `${needsHeader ? `${CSV_HEADER}\n` : ''}${row}\n`);
  } catch (err) {
    console.error(`cannot write ${values.out}: ${err.message}`);
    process.exit(1);
  }
}

const SHOWN = 10;
for (const problem of run.problems.slice(0, SHOWN)) console.error(`problem: ${problem}`);
if (run.problems.length > SHOWN) console.error(`... and ${run.problems.length - SHOWN} more`);
console.error(run.problems.length === 0 ? 'clean run' : 'run finished with problems');
process.exitCode = run.problems.length === 0 ? 0 : 1;
