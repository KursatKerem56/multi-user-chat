#!/usr/bin/env node
// Error-conditions scenario runner (issue #26): runs the cases of
// evidence/errors/README.md with real clients, the raw-frame tool (#20) and
// server processes it starts, interrupts and kills itself, and checks each
// result. Writes run.txt, the server logs, client transcripts and tool output
// to --out.
//
// It starts its own servers, so nothing else may be listening on --port.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '../../common/config.js';
import { runErrors } from './scenario.js';

const usage = `Usage: node tools/error-run/index.js --out <dir> [--port <n>] [--skip <ids>]

  --out <dir>    write run.txt, server logs, transcripts and tool output here
  --port <n>     port for the main server (default ${DEFAULT_PORT}); E1, E2, E6
                 and E7 use free ports picked at run time
  --skip <ids>   cases to leave out, comma-separated (e.g. E4,E14: the slow ones)
  --help         show this help

Runs E1-E14 of evidence/errors/README.md, in the order E1-E5, E9-E11, E8,
E12-E14, E6, E7 (each group needs the state the previous one left).
Exit status: 0 every case run passed, 1 a case failed, 2 bad options.`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      out: { type: 'string' },
      port: { type: 'string' },
      skip: { type: 'string' },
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
if (!values.out) fail('--out is required');
const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be an integer 1-65535');
const skip = values.skip ? values.skip.split(',').map((s) => s.trim().toUpperCase()) : [];

const outDir = values.out;
mkdirSync(outDir, { recursive: true });
// The servers append to their logs; start each run with fresh ones.
for (const name of ['server.log', 'E06-server.log', 'E07-server.log']) {
  rmSync(path.join(outDir, name), { force: true });
}

const report = [];
const print = (line = '') => {
  console.log(line);
  report.push(line);
};
print(`main server port ${port}, evidence in ${outDir}`);
print(`run at ${new Date().toISOString()}, Node.js ${process.version}, ${process.platform}`);
print();

let cases, files;
try {
  ({ cases, files } = await runErrors({
    port,
    outDir,
    skip,
    log: ({ id, title, pass, lines }) => {
      print(`--- ${id}: ${title} ---`);
      for (const line of lines) print(`  ${line}`);
      print(`  => ${pass === null ? 'SKIPPED' : pass ? 'PASS' : 'FAIL'}`);
      print();
    },
  }));
} catch (err) {
  // A server that cannot start, usually because something else holds --port.
  console.error(`error: ${err.message}; is something else listening on port ${port}?`);
  process.exit(1);
}

const ran = cases.filter((c) => c.pass !== null);
const failed = ran.filter((c) => !c.pass);
print(
  failed.length === 0
    ? `all ${ran.length} cases run passed${ran.length < cases.length ? ` (${cases.length - ran.length} skipped)` : ''}`
    : `${failed.length} case(s) failed: ${failed.map((c) => c.id).join(', ')}`,
);

writeFileSync(path.join(outDir, 'run.txt'), `${report.join('\n')}\n`);
for (const [name, text] of Object.entries(files)) writeFileSync(path.join(outDir, name), text);
process.exit(failed.length === 0 ? 0 : 1);
