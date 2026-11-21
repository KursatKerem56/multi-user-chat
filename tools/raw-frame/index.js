#!/usr/bin/env node
// Raw-frame tool (issue #20): sends hand-made valid and malformed frames to the
// chat server, prints what was sent and what came back, and checks each reply
// against docs/PROTOCOL.md section 6.3.
import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../common/config.js';
import { REGISTER_TIMEOUT_MS } from '../../common/protocol.js';
import { CASES, selectCases } from './cases.js';
import { formatResult, runCase } from './runner.js';

const usage = `Usage: node tools/raw-frame/index.js [--host <addr>] [--port <n>] (--case <ids> | --all)
       node tools/raw-frame/index.js --list

  --host <addr>   server address (default ${DEFAULT_HOST})
  --port <n>      server port (default ${DEFAULT_PORT})
  --case <ids>    cases to run, comma-separated, in that order (see --list)
  --all           every case except idle, which waits for the ${REGISTER_TIMEOUT_MS / 1000} s register timeout
  --list          list the cases and exit
  --help          show this help

Cases of evidence/errors/README.md: E8a-E8c --case zero-length,huge-length,truncated;
E8d-E8i on one connection --case e8-sequence; E12 --case before-register; E14 --case idle.
Exit status: 0 every case passed, 1 a case failed or could not run, 2 bad options.`;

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
      host: { type: 'string', default: DEFAULT_HOST },
      port: { type: 'string', default: String(DEFAULT_PORT) },
      case: { type: 'string' },
      all: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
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
if (values.list) {
  for (const c of CASES) console.log(`${c.id.padEnd(17)}${c.plan.padEnd(9)}${c.title}`);
  process.exit(0);
}

const port = parseInteger('port', values.port, 1, 65535);
if (!values.case && !values.all) fail('nothing to run: give --case or --all');
let cases;
try {
  cases = values.all ? selectCases('all') : selectCases(values.case.split(','));
} catch (err) {
  fail(err.message);
}

let passed = 0;
for (const testCase of cases) {
  let result;
  try {
    result = await runCase(testCase, { host: values.host, port });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(`${formatResult(result)}\n`);
  if (result.pass) passed++;
}
console.log(`${cases.length} cases: ${passed} PASS, ${cases.length - passed} FAIL`);
process.exit(passed === cases.length ? 0 : 1);
