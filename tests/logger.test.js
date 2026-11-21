import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createLogger, openLogFile, quote } from '../server/logger.js';

/** Collects what a logger writes, one entry per write() call. */
function sink() {
  const lines = [];
  return { lines, write: (s) => lines.push(s) };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-log-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// "2026-11-22T10:00:00.000Z " is 25 characters.
const withoutTime = (l) => l.slice(25);

test('a line has an ISO timestamp and a padded level, as the console lines had', () => {
  const stdout = sink();
  createLogger({ stdout }).info('hello');
  assert.equal(stdout.lines.length, 1);
  assert.match(stdout.lines[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO {2}hello\n$/);
});

test('lines below the level are dropped; debugEnabled follows the level', () => {
  const stdout = sink();
  const logger = createLogger({ level: 'warn', stdout, stderr: sink() });
  logger.info('dropped');
  logger.warn('kept');
  assert.deepEqual(stdout.lines.map(withoutTime), ['WARN  kept\n']);
  assert.equal(createLogger({ level: 'info' }).debugEnabled, false);
  assert.equal(createLogger({ level: 'debug' }).debugEnabled, true);
});

test('error lines go to stderr, the rest to stdout', () => {
  const stdout = sink();
  const stderr = sink();
  const logger = createLogger({ level: 'debug', stdout, stderr });
  logger.debug('d');
  logger.info('i');
  logger.warn('w');
  logger.error('e');
  assert.deepEqual(stdout.lines.map(withoutTime), ['DEBUG d\n', 'INFO  i\n', 'WARN  w\n']);
  assert.deepEqual(stderr.lines.map(withoutTime), ['ERROR e\n']);
});

test('with a file, every emitted line is also in the file, in order, once close() resolves', async () => {
  const name = path.join(dir, 'both.log');
  const logger = createLogger({ file: await openLogFile(name), stdout: sink(), stderr: sink() });
  logger.info('a');
  logger.debug('b');
  logger.error('c');
  await logger.close();
  const lines = fs.readFileSync(name, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines.map(withoutTime), ['INFO  a', 'ERROR c']);
});

test('openLogFile appends: what was in the file stays', async () => {
  const name = path.join(dir, 'append.log');
  fs.writeFileSync(name, 'old\n');
  const logger = createLogger({ file: await openLogFile(name), stdout: sink() });
  logger.info('new');
  await logger.close();
  const text = fs.readFileSync(name, 'utf8');
  assert.ok(text.startsWith('old\n'), text);
  assert.ok(text.endsWith('INFO  new\n'), text);
});

test('openLogFile in a missing folder rejects with the path and the code', async () => {
  await assert.rejects(
    openLogFile(path.join(dir, 'missing', 'x.log')),
    /cannot open log file .*missing.*: ENOENT/,
  );
});

test('a failing log file does not stop console logging', async () => {
  const file = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const logger = createLogger({ file, stdout, stderr });
  file.destroy(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await new Promise((resolve) => setImmediate(resolve));
  logger.info('still here');
  logger.info('and here');
  assert.equal(stdout.lines.length, 2);
  assert.equal(stderr.lines.length, 1);
  assert.match(
    stderr.lines[0],
    /ERROR log file write failed: ENOSPC; logging to the console only\n$/,
  );
  await logger.close(); // resolves even though the file failed
});

test('quote escapes control characters and shortens long text', () => {
  assert.equal(quote('a\nb"c'), '"a\\nb\\"c"');
  assert.equal(quote('x\u2028y\u202ez'), '"x\\u2028y\\u202ez"');
  const long = quote('x'.repeat(500));
  assert.ok(long.endsWith('... (500 chars)'), long);
  assert.ok(long.length < 220, `${long.length} characters`);
});

test('a broken console stream does not stop the log file', async () => {
  const name = path.join(dir, 'console-gone.log');
  const stdout = new PassThrough();
  const logger = createLogger({ file: await openLogFile(name), stdout, stderr: sink() });
  // What a `| tee` reader that has exited leaves behind.
  stdout.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await new Promise((resolve) => setImmediate(resolve));
  logger.info('only in the file');
  logger.info('this one too');
  await logger.close();
  const lines = fs.readFileSync(name, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines.map(withoutTime), ['INFO  only in the file', 'INFO  this one too']);
});
