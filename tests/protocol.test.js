import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ErrorCode,
  MAX_FRAME_SIZE,
  Request,
  ROOM_PATTERN,
  USERNAME_PATTERN,
  nameKey,
} from '../common/protocol.js';

const spec = readFileSync(new URL('../docs/PROTOCOL.md', import.meta.url), 'utf8');

test('every error code is documented in PROTOCOL.md', () => {
  for (const code of Object.values(ErrorCode)) {
    assert.ok(spec.includes(`| \`${code}\``), `${code} missing from the error table`);
  }
});

test('every request error has a place in the order of checks (section 6.3)', () => {
  const section = spec.split('### 6.3 Order of checks')[1].split('\n## ')[0];
  for (const code of Object.values(ErrorCode)) {
    if (code === ErrorCode.SERVER_FULL) continue; // sent on accept, not in reply to a request
    assert.ok(section.includes(`\`${code}\``), `${code} missing from section 6.3`);
  }
});

test('every request type is documented in PROTOCOL.md', () => {
  for (const type of Object.values(Request)) {
    assert.ok(spec.includes(`| \`${type}\``), `${type} missing from the request table`);
  }
});

test('max frame size matches the spec', () => {
  assert.equal(MAX_FRAME_SIZE, 65_536);
});

test('username rules', () => {
  for (const ok of ['alice', 'Bob_42', 'a', 'x-y', 'a'.repeat(20)]) {
    assert.ok(USERNAME_PATTERN.test(ok), ok);
  }
  for (const bad of ['', 'a'.repeat(21), 'has space', 'ümit', 'a#b', 'line\nbreak']) {
    assert.ok(!USERNAME_PATTERN.test(bad), JSON.stringify(bad));
  }
});

test('room rules', () => {
  assert.ok(ROOM_PATTERN.test('a'.repeat(32)));
  assert.ok(!ROOM_PATTERN.test('a'.repeat(33)));
  assert.ok(!ROOM_PATTERN.test('#networks'));
});

test('names compare case-insensitively', () => {
  assert.equal(nameKey('Alice'), nameKey('aLICE'));
});
