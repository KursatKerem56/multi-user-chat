// Issue #29: tools/pcap/frames.js finds our chat frames (a 4-byte length, then
// the payload; PROTOCOL.md section 2) in the TCP segments of a capture.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FRAME_SIZE } from '../common/protocol.js';
import { mapFrames } from '../tools/pcap/frames.js';

/** The bytes of a chat frame whose payload is `len` bytes of 0x41 (len < 256). */
const F = (len) => [0, 0, 0, len, ...Array(len).fill(0x41)];
/** One captured segment: capture frame number, relative seq, payload bytes. */
const seg = (frame, seq, bytes) => ({ frame, seq, payload: Buffer.from(bytes) });

describe('tools/pcap/frames.js mapFrames', () => {
  test('one segment holds exactly one frame', () => {
    const { segments, frames } = mapFrames([seg(10, 1, F(2))]);

    assert.deepEqual(frames, [{ index: 1, length: 6, first: 10, last: 10 }]);
    assert.deepEqual(segments, [
      {
        frame: 10,
        seq: 1,
        len: 6,
        retransmission: false,
        holds: [{ index: 1, from: 1, to: 6, starts: true, ends: true }],
      },
    ]);
  });

  test('three frames coalesced in one segment', () => {
    const { segments, frames } = mapFrames([seg(5, 1, [...F(2), ...F(2), ...F(2)])]);

    assert.equal(frames.length, 3);
    assert.deepEqual(segments[0].holds, [
      { index: 1, from: 1, to: 6, starts: true, ends: true },
      { index: 2, from: 1, to: 6, starts: true, ends: true },
      { index: 3, from: 1, to: 6, starts: true, ends: true },
    ]);
  });

  test('one frame split over three segments', () => {
    const bytes = F(10); // 14 bytes, cut 5 / 5 / 4
    const { segments, frames } = mapFrames([
      seg(7, 1, bytes.slice(0, 5)),
      seg(8, 6, bytes.slice(5, 10)),
      seg(9, 11, bytes.slice(10)),
    ]);

    assert.deepEqual(frames, [{ index: 1, length: 14, first: 7, last: 9 }]);
    assert.deepEqual(
      segments.map((s) => s.holds),
      [
        [{ index: 1, from: 1, to: 5, starts: true, ends: false }],
        [{ index: 1, from: 6, to: 10, starts: false, ends: false }],
        [{ index: 1, from: 11, to: 14, starts: false, ends: true }],
      ],
    );
  });

  test('a length prefix split between segments', () => {
    const bytes = F(2); // the prefix's first 2 bytes in one segment, the rest in the next
    const { segments, frames } = mapFrames([
      seg(1, 1, bytes.slice(0, 2)),
      seg(2, 3, bytes.slice(2)),
    ]);

    assert.deepEqual(frames, [{ index: 1, length: 6, first: 1, last: 2 }]);
    assert.deepEqual(segments[1].holds, [{ index: 1, from: 3, to: 6, starts: false, ends: true }]);
  });

  test('a segment ends one frame and starts the next', () => {
    const a = F(4); // 8 bytes: 5 in the first segment, 3 in the second
    const { segments, frames } = mapFrames([
      seg(1, 1, a.slice(0, 5)),
      seg(2, 6, [...a.slice(5), ...F(1)]),
    ]);

    assert.deepEqual(segments[1].holds, [
      { index: 1, from: 6, to: 8, starts: false, ends: true },
      { index: 2, from: 1, to: 5, starts: true, ends: true },
    ]);
    assert.deepEqual(
      frames.map((f) => [f.index, f.first, f.last]),
      [
        [1, 1, 2],
        [2, 2, 2],
      ],
    );
  });

  test('a retransmitted segment is marked and maps nothing new', () => {
    const { segments, frames } = mapFrames([seg(1, 1, F(2)), seg(2, 1, F(2))]);

    assert.equal(segments[1].retransmission, true);
    assert.deepEqual(segments[1].holds, []);
    assert.equal(frames.length, 1);
  });

  test('a retransmission that also carries new bytes maps only the new ones', () => {
    const [a, b] = [F(2), F(3)]; // 6 bytes, then 7
    const { segments, frames } = mapFrames([seg(1, 1, a), seg(2, 1, [...a, ...b])]);

    assert.equal(segments[1].retransmission, true);
    assert.deepEqual(segments[1].holds, [{ index: 2, from: 1, to: 7, starts: true, ends: true }]);
    assert.deepEqual(
      frames.map((f) => [f.index, f.length, f.first, f.last]),
      [
        [1, 6, 1, 1],
        [2, 7, 2, 2],
      ],
    );
  });

  test('a frame cut off by the end of the capture has no last segment', () => {
    const { frames } = mapFrames([seg(4, 1, F(10).slice(0, 9))]);

    assert.deepEqual(frames, [{ index: 1, length: 14, first: 4, last: null }]);
  });

  test('refuses a stream that does not start at the first byte', () => {
    assert.throws(() => mapFrames([seg(1, 7, F(2))]), /starts at seq 7/);
  });

  test('refuses a stream with missing bytes', () => {
    assert.throws(() => mapFrames([seg(1, 1, F(2)), seg(2, 9, F(2))]), /gap at seq 7/);
  });

  test('refuses a length of 0 or above MAX_FRAME_SIZE', () => {
    const tooBig = Buffer.alloc(4);
    tooBig.writeUInt32BE(MAX_FRAME_SIZE + 1);
    assert.throws(() => mapFrames([seg(1, 1, [0, 0, 0, 0])]), /bad length 0/);
    assert.throws(
      () => mapFrames([seg(1, 1, [...tooBig])]),
      new RegExp(`bad length ${MAX_FRAME_SIZE + 1}`),
    );
  });
});
