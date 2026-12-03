#!/usr/bin/env node
// Normal-operation scenario runner (issue #21): starts five real chat clients
// (alice, bob, carol, dave, eve) against a running server, types the steps of
// evidence/normal/README.md into them, and checks what each one printed.
//
// Writes run.txt (every step with its checks and PASS/FAIL) and one transcript
// per client to --out, so the run can be kept as evidence.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../common/config.js';
import { runNormal, USERS } from './scenario.js';

const usage = `Usage: node tools/normal-run/index.js [--host <addr>] [--port <n>] [--out <dir>]

  --host <addr>   server address (default ${DEFAULT_HOST})
  --port <n>      server port (default ${DEFAULT_PORT})
  --out <dir>     write run.txt and client-<name>.txt here (default: print only)
  --help          show this help

Runs steps N1-N13 of evidence/normal/README.md in order, with five clients.
Exit status: 0 every step passed, 1 a step failed, 2 bad options.`;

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
      out: { type: 'string' },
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

const host = values.host ?? DEFAULT_HOST;
const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be an integer 1-65535');

const report = [];
const print = (line = '') => {
  console.log(line);
  report.push(line);
};

print(`server ${host}:${port}, clients ${USERS.join(', ')}`);
print(`run at ${new Date().toISOString()}, Node.js ${process.version}, ${process.platform}`);
print();

const { steps, clients } = await runNormal({
  host,
  port,
  log: ({ id, title, pass, lines }) => {
    print(`--- ${id}: ${title} ---`);
    for (const line of lines) print(`  ${line}`);
    print(`  => ${pass ? 'PASS' : 'FAIL'}`);
    print();
  },
});

const failed = steps.filter((s) => !s.pass);
print(
  failed.length === 0
    ? `all ${steps.length} steps passed`
    : `${failed.length} step(s) failed: ${failed.map((s) => s.id).join(', ')}`,
);

if (values.out) {
  mkdirSync(values.out, { recursive: true });
  writeFileSync(path.join(values.out, 'run.txt'), `${report.join('\n')}\n`);
  for (const [name, client] of Object.entries(clients)) {
    const file = path.join(values.out, `client-${name}.txt`);
    writeFileSync(file, client.transcriptText());
  }
  console.log(`\nwrote run.txt and ${Object.keys(clients).length} transcripts to ${values.out}`);
}
process.exit(failed.length === 0 ? 0 : 1);
