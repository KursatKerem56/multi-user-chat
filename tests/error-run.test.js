// The error-conditions runner (issue #26), end to end: it starts, interrupts
// and kills its own server processes and every case it runs passes. E4 (needs
// an address that drops packets, which depends on the network) and E14 (waits
// 30 s for the register timeout) are left out here; both are in the evidence run.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../tools/error-run/index.js', import.meta.url));
const out = mkdtempSync(path.join(tmpdir(), 'error-run-'));
after(() => rmSync(out, { recursive: true, force: true }));

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args]);
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stdout += d));
    child.on('close', (status) => resolve({ status, stdout }));
  });
}

test(
  'every error case passes, and the evidence files are written',
  { timeout: 120_000 },
  async () => {
    const port = await freePort();
    const { status, stdout } = await run([
      '--out',
      out,
      '--port',
      String(port),
      '--skip',
      'E4,E14',
    ]);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /all 12 cases run passed \(2 skipped\)/);

    for (const file of [
      'run.txt',
      'server.log',
      'E06-server.log',
      'E07-server.log',
      'E08-raw-frame.txt',
    ]) {
      assert.ok(existsSync(path.join(out, file)), `${file} written`);
    }
    // E6: a real Ctrl+C, so the server shut down cleanly; E7: a kill, so it did not.
    assert.match(readFileSync(path.join(out, 'E06-server.log'), 'utf8'), /server stopped/);
    assert.doesNotMatch(readFileSync(path.join(out, 'E07-server.log'), 'utf8'), /shutting down/);
    // E13 keeps the transcript readable.
    assert.match(
      readFileSync(path.join(out, 'E13-message-too-long.txt'), 'utf8'),
      /<70,000 × "x">/,
    );
  },
);

test('--out is required', async () => {
  const { status, stdout } = await run([]);
  assert.equal(status, 2);
  assert.match(stdout, /--out is required/);
});
