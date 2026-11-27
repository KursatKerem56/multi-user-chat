// Issue #29: tools/pcap/annotate.js reads tshark's field output, refuses
// incomplete captures and labels each segment with the chat frames it carries.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { comments, parseFields, problems, summary } from '../tools/pcap/annotate.js';

/** tshark's tcp.flags.str: 12 places, '·' for a clear flag (written '.' here). */
const flags = (s) => s.replaceAll('.', '·');
/** The bytes of a chat frame whose payload is `len` bytes of 0x41 (len < 256). */
const F = (len) => [0, 0, 0, len, ...Array(len).fill(0x41)];

const CLIENT = { src: '10.29.0.2', srcport: 40000, dst: '10.29.0.1', dstport: 5050 };
const SERVER = { src: '10.29.0.1', srcport: 5050, dst: '10.29.0.2', dstport: 40000 };
/** A packet as parseFields returns it. */
const pkt = (frame, side, seq, flagLetters, bytes = []) => ({
  frame,
  stream: 0,
  ...side,
  seq,
  len: bytes.length,
  flags: flagLetters,
  retrans: false,
  lost: false,
  ackLost: false,
  payload: Buffer.from(bytes),
});

describe('tools/pcap/annotate.js', () => {
  test('parseFields reads tshark lines', () => {
    // Lines 1 and 4 are real output of Windows tshark 4.6.10 for an
    // experiment capture; line 9 is a FIN in the same layout.
    const text = [
      `1\t0\t10.9.0.1\t54948\t10.9.0.2\t5050\t0\t0\t${flags('..........S.')}\t\t\t\t\r`,
      `4\t0\t10.9.0.1\t54948\t10.9.0.2\t5050\t1\t7\t${flags('.......AP...')}\t\t\t\t6d73672030300a\r`,
      `9\t0\t10.9.0.2\t5050\t10.9.0.1\t54948\t141\t0\t${flags('.......A...F')}\t1\t\t1\t\r`,
      '',
    ].join('\n');

    assert.deepEqual(parseFields(text), [
      {
        frame: 1,
        stream: 0,
        src: '10.9.0.1',
        srcport: 54948,
        dst: '10.9.0.2',
        dstport: 5050,
        seq: 0,
        len: 0,
        flags: 'S',
        retrans: false,
        lost: false,
        ackLost: false,
        payload: Buffer.alloc(0),
      },
      {
        frame: 4,
        stream: 0,
        src: '10.9.0.1',
        srcport: 54948,
        dst: '10.9.0.2',
        dstport: 5050,
        seq: 1,
        len: 7,
        flags: 'AP',
        retrans: false,
        lost: false,
        ackLost: false,
        payload: Buffer.from('msg 00\n'),
      },
      {
        frame: 9,
        stream: 0,
        src: '10.9.0.2',
        srcport: 5050,
        dst: '10.9.0.1',
        dstport: 54948,
        seq: 141,
        len: 0,
        flags: 'AF',
        retrans: true,
        lost: false,
        ackLost: true,
        payload: Buffer.alloc(0),
      },
    ]);
  });

  test('problems flags missing segments and oversized segments', () => {
    const start = [pkt(1, CLIENT, 0, 'S'), pkt(2, SERVER, 0, 'AS')];
    const clean = pkt(3, CLIENT, 1, 'AP', F(2));

    assert.deepEqual(problems([...start, clean]), []);
    assert.deepEqual(
      problems([
        ...start,
        { ...clean, frame: 7, lost: true },
        { ...clean, frame: 8, ackLost: true },
        { ...clean, frame: 9, len: 16560 },
      ]),
      [
        'frame 7: a segment before it is missing from the capture',
        'frame 8: it acknowledges data the capture does not have',
        'frame 9: 16560 bytes of TCP payload, more than 1460: segmentation offload was on',
      ],
    );
  });

  test('problems flags a connection whose start the capture missed', () => {
    // tshark numbers each direction from 1 even without the SYN, so only the
    // missing SYN and SYN-ACK show that the start is gone.
    const data = pkt(5, CLIENT, 1, 'AP', F(2));

    assert.deepEqual(problems([data]), [
      'stream 0: the capture misses the start of this connection (no SYN, no SYN-ACK)',
    ]);
    assert.deepEqual(problems([pkt(1, CLIENT, 0, 'S'), data]), [
      'stream 0: the capture misses the start of this connection (no SYN-ACK)',
    ]);
  });

  test('comments label opening, coalesced, split and closing segments', () => {
    const split = F(10); // 14 bytes, cut 5 / 5 / 4
    const packets = [
      pkt(1, CLIENT, 0, 'S'),
      pkt(2, SERVER, 0, 'AS'),
      pkt(3, CLIENT, 1, 'A'),
      pkt(4, CLIENT, 1, 'AP', [...F(2), ...F(2), ...F(2)]),
      pkt(5, CLIENT, 19, 'AP', split.slice(0, 5)),
      pkt(6, CLIENT, 24, 'AP', split.slice(5, 10)),
      pkt(7, CLIENT, 29, 'AP', split.slice(10)),
      pkt(8, SERVER, 1, 'AP', F(2)),
      pkt(9, CLIENT, 33, 'AF'),
      pkt(10, SERVER, 7, 'AR'),
    ];

    assert.deepEqual(comments(packets), [
      [1, 'SYN from 10.29.0.2:40000: opens the connection'],
      [2, 'SYN-ACK from 10.29.0.1:5050: accepts it'],
      [4, 'chat frames 1-3 (3 complete frames in one segment)'],
      [5, 'part of chat frame 4 (bytes 1-5 of 14)'],
      [6, 'part of chat frame 4 (bytes 6-10 of 14)'],
      [7, 'part of chat frame 4 (bytes 11-14 of 14)'],
      [8, 'chat frame 1: 4-byte length prefix = 2, then 2 bytes of JSON'],
      [9, 'FIN from 10.29.0.2:40000: closes its side'],
      [10, 'RST from 10.29.0.1:5050: resets the connection'],
    ]);
  });

  test('summary counts segments and frames for each direction', () => {
    const packets = [
      pkt(4, CLIENT, 1, 'AP', [...F(2), ...F(2)]),
      pkt(5, CLIENT, 13, 'AP', F(10).slice(0, 7)),
      pkt(6, CLIENT, 20, 'AP', F(10).slice(7)),
    ];
    const text = summary(packets);

    assert.match(
      text,
      /^10\.29\.0\.2:40000 -> 10\.29\.0\.1:5050: 3 data segments, 3 chat frames, 1 segment with 2\+ complete frames, 1 frame over 2\+ segments$/m,
    );
    assert.match(text, /^ {2}frame 5 +seq 13 +len 7 +part of chat frame 3 \(bytes 1-7 of 14\)$/m);
  });
});
