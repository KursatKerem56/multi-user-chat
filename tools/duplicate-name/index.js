#!/usr/bin/env node
// Duplicate-username scenario runner (issue #24): drives the cases of
// evidence/duplicate-username/README.md against a running server and prints
// what was sent and what came back, so the run can be pasted into the
// evidence file.
//
// It speaks the protocol directly rather than through the chat client, so
// the race case (D3) can put several `register` requests in flight at the
// same moment, which no interactive client can do.

import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../common/config.js';
import { CASE_IDS, CASES } from './scenario.js';

const usage = `Usage: node tools/duplicate-name/index.js [--host <addr>] [--port <n>]
                                          [--case <ids> | --all] [--name <name>] [--clients <n>]

  --host <addr>   server address (default ${DEFAULT_HOST})
  --port <n>      server port (default ${DEFAULT_PORT})
  --case <ids>    cases to run, comma-separated, in that order (see --list)
  --all           every case, in order
  --name <name>   username the cases compete for (default alice)
  --clients <n>   connections racing in the "race" case (default 8)
  --list          list the cases and exit
  --help          show this help

Cases map to evidence/duplicate-username/README.md: sequential = D1,
variants = D2, race = D3, freedOnQuit = D4, freedOnReset = D5.
Exit status: 0 every case passed, 1 a case failed or could not run, 2 bad options.`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      case: { type: 'string' },
      all: { type: 'boolean' },
      name: { type: 'string' },
      clients: { type: 'string' },
      list: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  }));
} catch (err) {
  fail(err.message);
}

if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (values.list) {
  for (const id of CASE_IDS) console.log(id);
  process.exit(0);
}

const parseInteger = (name, value, min, max) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    fail(`--${name} must be an integer ${min}-${max}`);
  return n;
};

const host = values.host ?? DEFAULT_HOST;
const port = values.port === undefined ? DEFAULT_PORT : parseInteger('port', values.port, 1, 65535);
const name = values.name ?? 'alice';
const clients = values.clients === undefined ? 8 : parseInteger('clients', values.clients, 2, 50);

if (values.all && values.case) fail('--all and --case cannot be used together');
if (!values.all && !values.case) fail('give --all or --case <ids>');
const selected = values.all ? CASE_IDS : values.case.split(',').map((s) => s.trim());
for (const id of selected) if (!CASES[id]) fail(`unknown case "${id}" (see --list)`);

console.log(`server ${host}:${port}, username "${name}"`);
console.log(`run at ${new Date().toISOString()}\n`);

let failures = 0;
for (const id of selected) {
  console.log(`--- ${id} ---`);
  try {
    const { pass, lines } = await CASES[id]({ host, port, name, clients });
    for (const line of lines) console.log(`  ${line}`);
    console.log(`  => ${pass ? 'PASS' : 'FAIL'}\n`);
    if (!pass) failures++;
  } catch (err) {
    console.log(`  could not run: ${err.message}`);
    console.log('  => FAIL\n');
    failures++;
  }
}

console.log(failures === 0 ? `all ${selected.length} cases passed` : `${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
