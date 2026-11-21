import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameDecoder, parsePayload } from '../common/framing.js';
import { ErrorCode, MAX_FRAME_SIZE } from '../common/protocol.js';
import { CASES, selectCases } from '../tools/raw-frame/cases.js';

const byId = (id) => selectCases([id])[0];
const bytesOf = (id) =>
  Buffer.concat(byId(id).steps.flatMap((s) => (s.bytes ? [s.bytes] : []))).toString('hex');

test('every case has a unique id, a plan id, a title, steps and a valid end', () => {
  const ids = CASES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of CASES) {
    assert.ok(c.plan && c.title, c.id);
    assert.ok(c.steps.length > 0, c.id);
    assert.ok(['server', 'open', 'client'].includes(c.end), c.id);
  }
});

test('every expected code exists in ErrorCode', () => {
  const codes = new Set(Object.values(ErrorCode));
  for (const c of CASES) {
    for (const step of c.steps) {
      if (step.expect?.code) assert.ok(codes.has(step.expect.code), `${c.id}: ${step.expect.code}`);
    }
  }
});

test('framing cases send exactly the planned bytes', () => {
  assert.equal(bytesOf('zero-length'), '00000000');
  assert.equal(bytesOf('huge-length'), '00100000');
  assert.equal(bytesOf('header-only'), '00000064');
  assert.equal(bytesOf('truncated'), '00000064' + Buffer.from('{"type":"p').toString('hex'));
  assert.equal(bytesOf('invalid-utf8'), '00000003fffefd');
});

test('garbage declares a length above MAX_FRAME_SIZE', () => {
  assert.ok(byId('garbage').steps[0].bytes.readUInt32BE(0) > MAX_FRAME_SIZE);
});

test('e8-sequence = invalid-json, invalid-utf8, not-object, unknown-type, register, join without room', () => {
  const steps = byId('e8-sequence').steps;
  assert.deepEqual(
    steps.map((s) => s.expect.code ?? s.expect.type),
    ['MALFORMED', 'MALFORMED', 'MALFORMED', 'UNKNOWN_TYPE', 'ok', 'BAD_REQUEST'],
  );
  ['invalid-json', 'invalid-utf8', 'not-object', 'unknown-type'].forEach((id, i) =>
    assert.equal(steps[i], byId(id).steps[0], id),
  );
});

test('split carries one valid ping frame, sent 1 byte at a time', () => {
  const [step] = byId('split').steps;
  assert.deepEqual([...new FrameDecoder().push(step.bytes)].map(parsePayload), [
    { type: 'ping', id: 7 },
  ]);
  assert.equal(step.chunkSize, 1);
  assert.equal(step.delayMs, 20);
});

test('selectCases: all skips idle; unknown ids throw', () => {
  const all = selectCases('all');
  assert.equal(all.length, CASES.length - 1);
  assert.ok(!all.some((c) => c.id === 'idle'));
  assert.throws(() => selectCases(['nope']), /unknown case: nope/);
});
