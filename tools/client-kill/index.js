#!/usr/bin/env node
// Client-kill scenario runner (issue #25): kills real chat client processes
// the ways evidence/client-kill/README.md lists, against a running server,
// and prints what happened, so the run can be pasted into the evidence file.

import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../common/config.js';
import { CASE_IDS, CASES, WAIT_MS, children } from './cases.js';

const usage = `Usage: node tools/client-kill/index.js [--host <addr>] [--port <n>] [--wait-ms <n>] (--case <ids> | --all)
       node tools/client-kill/index.js --list

  --host <addr>   server address (default ${DEFAULT_HOST})
  --port <n>      server port (default ${DEFAULT_PORT})
  --wait-ms <n>   how long to wait for the room to be told after a kill (default ${WAIT_MS})
  --case <ids>    cases to run, comma-separated, in that order (see --list)
  --all           every case, in order
  --list          list the cases and exit
  --help          show this help

Cases map to evidence/client-kill/README.md: kill9 = K1, hangup = K2,
mid-message = K3, several = K4. K5 (network adapter) is run by hand.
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
      'wait-ms': { type: 'string' },
      case: { type: 'string' },
      all: { type: 'boolean' },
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

const host = values.host ?? DEFAULT_HOST;
const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be an integer 1-65535');
const waitMs = values['wait-ms'] === undefined ? WAIT_MS : Number(values['wait-ms']);
if (!Number.isInteger(waitMs) || waitMs < 1) fail('--wait-ms must be a positive integer');
if (values.all && values.case) fail('--all and --case cannot be used together');
if (!values.all && !values.case) fail('give --all or --case <ids>');
const selected = values.all ? CASE_IDS : values.case.split(',').map((s) => s.trim());
for (const id of selected) if (!CASES[id]) fail(`unknown case "${id}" (see --list)`);

console.log(`server ${host}:${port}`);
console.log(`run at ${new Date().toISOString()}\n`);

let failures = 0;
let skipped = 0;
for (const id of selected) {
  console.log(`--- ${id} ---`);
  try {
    const { pass, skip, lines } = await CASES[id]({ host, port, waitMs });
    for (const line of lines) console.log(`  ${line}`);
    if (skip) {
      console.log('  => SKIP\n');
      skipped++;
      continue;
    }
    console.log(`  => ${pass ? 'PASS' : 'FAIL'}\n`);
    if (!pass) failures++;
  } catch (err) {
    console.log(`  could not run: ${err.message}`);
    console.log('  => FAIL\n');
    failures++;
  }
}

// Never leave a client process behind, whatever happened above.
for (const child of children) child.kill('SIGKILL');

const ran = selected.length - skipped;
const skippedNote = skipped ? `, ${skipped} skipped` : '';
console.log(
  failures === 0 ? `all ${ran} cases passed${skippedNote}` : `${failures} case(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);
