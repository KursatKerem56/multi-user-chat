import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, FrameDecoder, parsePayload, ProtocolError } from '../common/framing.js';
import { ErrorCode, MAX_FRAME_SIZE } from '../common/protocol.js';

/** Feed chunks to a decoder and collect parsed messages. */
function decodeAll(decoder, chunks) {
  const out = [];
  for (const chunk of chunks) {
    for (const payload of decoder.push(chunk)) out.push(parsePayload(payload));
  }
  return out;
}

/** Split a buffer into chunks of the given sizes (the rest goes in the last chunk). */
function splitEvery(buf, size) {
  const chunks = [];
  for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
  return chunks;
}

/** Small deterministic PRNG so the fuzz test is reproducible. */
function rng(seed) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const header = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

const isError = (code, fatal) => (err) =>
  err instanceof ProtocolError && err.code === code && err.fatal === fatal;

describe('encode', () => {
  test('matches the register example in PROTOCOL.md section 10 byte for byte', () => {
    const frame = encode({ type: 'register', id: 1, username: 'alice' });
    const expected = Buffer.from(
      '0000002d7b2274797065223a227265676973746572222c226964223a312c22757365726e616d65223a22616c696365227d',
      'hex',
    );
    assert.deepEqual(frame, expected);
    assert.equal(frame.length, 49);
  });

  test('length counts UTF-8 bytes, not characters', () => {
    const frame = encode({ type: 'say', text: 'ğüş 🙂' });
    const payload = frame.subarray(4);
    assert.equal(frame.readUInt32BE(0), payload.length);
    assert.equal(payload.toString('utf8'), '{"type":"say","text":"ğüş 🙂"}');
    assert.ok(payload.length > '{"type":"say","text":"ğüş 🙂"}'.length);
  });

  test('a payload of exactly the limit is allowed, one byte more is not', () => {
    const base = Buffer.byteLength(JSON.stringify({ type: 'say', text: '' }));
    const fits = { type: 'say', text: 'x'.repeat(MAX_FRAME_SIZE - base) };
    assert.equal(encode(fits).length, 4 + MAX_FRAME_SIZE);

    const tooBig = { type: 'say', text: 'x'.repeat(MAX_FRAME_SIZE - base + 1) };
    assert.throws(() => encode(tooBig), isError(ErrorCode.FRAME_TOO_LARGE, false));
  });

  test('only plain objects can be encoded', () => {
    for (const bad of [[1, 2], 'text', 42, null, undefined]) {
      assert.throws(() => encode(bad), TypeError);
    }
  });
});

describe('FrameDecoder', () => {
  const messages = [
    { type: 'register', id: 1, username: 'alice' },
    { type: 'join', id: 2, room: 'networks' },
    { type: 'say', id: 3, room: 'networks', text: 'hello\nwith newline and 🙂' },
    { type: 'ping' },
  ];
  const stream = Buffer.concat(messages.map((m) => encode(m)));

  test('one frame in one chunk', () => {
    assert.deepEqual(decodeAll(new FrameDecoder(), [encode(messages[0])]), [messages[0]]);
  });

  test('several frames coalesced in one chunk', () => {
    assert.deepEqual(decodeAll(new FrameDecoder(), [stream]), messages);
  });

  test('frames fed one byte at a time', () => {
    assert.deepEqual(decodeAll(new FrameDecoder(), splitEvery(stream, 1)), messages);
  });

  test('every possible split point between two chunks', () => {
    for (let i = 0; i <= stream.length; i++) {
      const chunks = [stream.subarray(0, i), stream.subarray(i)];
      assert.deepEqual(decodeAll(new FrameDecoder(), chunks), messages, `split at ${i}`);
    }
  });

  test('header split across chunks', () => {
    const frame = encode(messages[1]);
    const chunks = [frame.subarray(0, 1), frame.subarray(1, 3), frame.subarray(3)];
    assert.deepEqual(decodeAll(new FrameDecoder(), chunks), [messages[1]]);
  });

  test('random chunk sizes over many messages (fuzz)', () => {
    const random = rng(42);
    const many = Array.from({ length: 500 }, (_, i) => ({
      type: 'say',
      id: i,
      room: 'r',
      text: 'x'.repeat(Math.floor(random() * 3000)),
    }));
    const bytes = Buffer.concat(many.map((m) => encode(m)));
    const chunks = [];
    for (let i = 0; i < bytes.length;) {
      const size = 1 + Math.floor(random() * 4000);
      chunks.push(bytes.subarray(i, i + size));
      i += size;
    }
    assert.deepEqual(decodeAll(new FrameDecoder(), chunks), many);
  });

  test('a maximum-size frame arriving in 1460-byte segments', () => {
    const base = Buffer.byteLength(JSON.stringify({ type: 'say', text: '' }));
    const big = { type: 'say', text: 'y'.repeat(MAX_FRAME_SIZE - base) };
    const chunks = splitEvery(encode(big), 1460);
    assert.ok(chunks.length > 40);
    assert.deepEqual(decodeAll(new FrameDecoder(), chunks), [big]);
  });

  test('a maximum-size frame fed one byte at a time stays fast', () => {
    const base = Buffer.byteLength(JSON.stringify({ type: 'say', text: '' }));
    const big = { type: 'say', text: 'z'.repeat(MAX_FRAME_SIZE - base) };
    const started = performance.now();
    assert.deepEqual(decodeAll(new FrameDecoder(), splitEvery(encode(big), 1)), [big]);
    assert.ok(performance.now() - started < 2000, 'byte-by-byte decoding must not be quadratic');
  });

  test('empty chunks are harmless', () => {
    const frame = encode(messages[0]);
    const chunks = [Buffer.alloc(0), frame.subarray(0, 5), Buffer.alloc(0), frame.subarray(5)];
    assert.deepEqual(decodeAll(new FrameDecoder(), chunks), [messages[0]]);
  });

  test('tracks a partial frame', () => {
    const decoder = new FrameDecoder();
    const frame = encode(messages[0]);
    assert.equal(decoder.hasPartialFrame, false);
    decodeAll(decoder, [frame.subarray(0, 10)]);
    assert.equal(decoder.hasPartialFrame, true);
    assert.equal(decoder.bufferedBytes, 10);
    decodeAll(decoder, [frame.subarray(10)]);
    assert.equal(decoder.bufferedBytes, 0);

    decodeAll(decoder, [frame.subarray(0, 7)]);
    decoder.reset();
    assert.equal(decoder.bufferedBytes, 0);
    assert.deepEqual(decodeAll(decoder, [frame]), [messages[0]]);
  });

  test('zero length is a fatal FRAME_TOO_LARGE', () => {
    const decoder = new FrameDecoder();
    assert.throws(() => decodeAll(decoder, [header(0)]), isError(ErrorCode.FRAME_TOO_LARGE, true));
  });

  test('an oversized length is rejected from the header alone', () => {
    const decoder = new FrameDecoder();
    // 1 MiB declared, no payload sent: the error must come before any payload arrives.
    assert.throws(
      () => decodeAll(decoder, [header(1024 * 1024)]),
      isError(ErrorCode.FRAME_TOO_LARGE, true),
    );
    assert.equal(decoder.bufferedBytes, 0, 'nothing is kept after a framing error');
  });

  test('limit + 1 is rejected, the limit itself is accepted', () => {
    assert.throws(
      () => decodeAll(new FrameDecoder(), [header(MAX_FRAME_SIZE + 1)]),
      isError(ErrorCode.FRAME_TOO_LARGE, true),
    );
    const decoder = new FrameDecoder();
    assert.deepEqual([...decoder.push(header(MAX_FRAME_SIZE))], []);
    assert.equal(decoder.bufferedBytes, 4);
  });

  test('custom maxFrameSize', () => {
    const decoder = new FrameDecoder({ maxFrameSize: 10 });
    assert.throws(
      () => decodeAll(decoder, [encode(messages[0])]),
      isError('FRAME_TOO_LARGE', true),
    );
  });

  test('frames before a bad header are still delivered, then the error is thrown', () => {
    const decoder = new FrameDecoder();
    const got = [];
    const chunk = Buffer.concat([encode(messages[0]), encode(messages[1]), header(0)]);
    assert.throws(
      () => {
        for (const payload of decoder.push(chunk)) got.push(parsePayload(payload));
      },
      isError(ErrorCode.FRAME_TOO_LARGE, true),
    );
    assert.deepEqual(got, [messages[0], messages[1]]);
  });

  test('after a framing error the decoder refuses more data', () => {
    const decoder = new FrameDecoder();
    assert.throws(() => decodeAll(decoder, [header(0)]));
    assert.throws(() => decoder.push(encode(messages[0])), isError('FRAME_TOO_LARGE', true));
  });

  test('a payload error does not break the stream (framing stays in sync)', () => {
    const bad = Buffer.from('{"type":');
    const stream2 = Buffer.concat([header(bad.length), bad, encode(messages[0])]);
    const decoder = new FrameDecoder();
    const payloads = [...decoder.push(stream2)];
    assert.equal(payloads.length, 2);
    assert.throws(() => parsePayload(payloads[0]), isError(ErrorCode.MALFORMED, false));
    assert.deepEqual(parsePayload(payloads[1]), messages[0]);
  });
});

describe('parsePayload', () => {
  const malformed = {
    'invalid UTF-8': Buffer.from([0xff, 0xfe, 0xfd]),
    'truncated UTF-8 sequence': Buffer.concat([
      Buffer.from('{"type":"say","text":"'),
      Buffer.from([0xc4]),
    ]),
    'invalid JSON': Buffer.from('{"type":"register",'),
    'JSON array': Buffer.from('[1,2,3]'),
    'JSON string': Buffer.from('"hello"'),
    'JSON number': Buffer.from('42'),
    'JSON null': Buffer.from('null'),
    'missing type': Buffer.from('{"id":1}'),
    'non-string type': Buffer.from('{"type":5}'),
    'byte order mark': Buffer.from('﻿{"type":"ping"}'),
  };

  for (const [name, payload] of Object.entries(malformed)) {
    test(`${name} → MALFORMED (not fatal)`, () => {
      assert.throws(() => parsePayload(payload), isError(ErrorCode.MALFORMED, false));
    });
  }

  test('a valid payload keeps every field, including unknown ones', () => {
    const msg = { type: 'dance', id: 7, extra: { nested: [1, 2] }, text: 'çok güzel 🙂' };
    assert.deepEqual(parsePayload(Buffer.from(JSON.stringify(msg))), msg);
  });
});
