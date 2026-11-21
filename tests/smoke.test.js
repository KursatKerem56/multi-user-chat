import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const run = (entry, ...args) =>
  execFileSync(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), ...args], {
    encoding: 'utf8',
  });

test('server entry point starts', () => {
  assert.match(run('../server/index.js', '--port', '6000'), /0\.0\.0\.0:6000/);
});

test('client entry point starts', () => {
  assert.match(run('../client/index.js', '--host', '10.0.0.5'), /10\.0\.0\.5:5050/);
});
