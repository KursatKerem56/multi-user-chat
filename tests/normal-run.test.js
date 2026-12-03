// The normal-operation runner (issue #21) against a real server: every step
// of evidence/normal/README.md passes, and the evidence files are written.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const tool = fileURLToPath(new URL('../tools/normal-run/index.js', import.meta.url));
const out = mkdtempSync(path.join(tmpdir(), 'normal-run-'));
let server;
after(async () => {
  await server?.close({ graceMs: 50 });
  rmSync(out, { recursive: true, force: true });
});

/** Run the tool as a child process, without blocking the in-process server. */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args]);
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stdout += d));
    child.on('close', (status) => resolve({ status, stdout }));
  });
}

test('every step N1-N13 passes with five real clients', { timeout: 60_000 }, async () => {
  let port;
  ({ server, port } = await startServer());
  const { status, stdout } = await run(['--port', String(port), '--out', out]);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /all 13 steps passed/);

  const carol = readFileSync(path.join(out, 'client-carol.txt'), 'utf8');
  assert.match(carol, /> \/join general\n\*\*\* You joined #general\./);
  assert.match(carol, /\[exit code 0\]\n$/);
  assert.match(readFileSync(path.join(out, 'run.txt'), 'utf8'), /--- N13: /);
});

test('reports a missing server as a failed N1, with exit status 1', async () => {
  // Port 1 is privileged and never has our server on it.
  const { status, stdout } = await run(['--port', '1']);
  assert.equal(status, 1);
  assert.match(stdout, /N1: Server starts[\s\S]*FAIL/);
});
