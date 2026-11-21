import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = (path) => fileURLToPath(new URL(path, import.meta.url));

test('server entry point listens and prints its address', async () => {
  const child = spawn(process.execPath, [
    entry('../server/index.js'),
    '--host',
    '127.0.0.1',
    '--port',
    '0',
  ]);
  try {
    const line = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
        if (out.includes('listening on')) resolve(out);
      });
      child.on('exit', (code) => reject(new Error(`server exited with ${code}: ${out}`)));
      setTimeout(() => reject(new Error(`no "listening" line: ${out}`)), 5000).unref();
    });
    assert.match(line, /listening on 127\.0\.0\.1:\d+ \(max 100 clients\)/);
  } finally {
    child.kill();
  }
});

test('server rejects an invalid port', () => {
  assert.throws(
    () =>
      execFileSync(process.execPath, [entry('../server/index.js'), '--port', 'abc'], {
        stdio: 'pipe',
      }),
    (err) => err.status === 2 && /--port must be an integer/.test(err.stderr),
  );
});

test('client entry point starts', () => {
  const out = execFileSync(process.execPath, [entry('../client/index.js'), '--host', '10.0.0.5'], {
    encoding: 'utf8',
  });
  assert.match(out, /10\.0\.0\.5:5050/);
});
