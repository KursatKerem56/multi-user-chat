// Cases for the raw-frame tool (issue #20): input a well-behaved client never
// sends, each with the reply docs/PROTOCOL.md section 6.3 says the server must
// give. Plan ids (E8a, E12, ...) are the cases in evidence/errors/README.md.
//
// A case is played on one connection, step by step (see runner.js):
//   bytes         written at once, or chunkSize bytes per write, delayMs apart
//   close         the tool ends its side of the connection
//   waitForClose  wait for the server to close the connection
//   expect        the one reply the step must get ({ type, code }); null = none
// `end` is how the connection must end: 'server' (the server closes it),
// 'open' (still open after the last step) or 'client' (the tool closed it).

import { encode } from '../../common/framing.js';
import { ErrorCode, HEADER_SIZE, Reply, Request } from '../../common/protocol.js';

/** A 4-byte big-endian length prefix (PROTOCOL.md section 2). */
export function header(length) {
  const bytes = Buffer.alloc(HEADER_SIZE);
  bytes.writeUInt32BE(length);
  return bytes;
}

/** A length prefix followed by any payload bytes, with no UTF-8 or JSON check. */
export function rawFrame(payload) {
  const bytes = Buffer.from(payload);
  return Buffer.concat([header(bytes.length), bytes]);
}

const error = (code) => ({ type: Reply.ERROR, code });
const request = (label, message, expect) => ({ label, bytes: encode(message), expect });
const notRegistered = error(ErrorCode.NOT_REGISTERED);

// Steps used on their own and again, in order, by e8-sequence.
const invalidJson = {
  label: 'invalid JSON',
  bytes: rawFrame('{"type":"register",'),
  expect: error(ErrorCode.MALFORMED),
};
const invalidUtf8 = {
  label: 'invalid UTF-8',
  bytes: rawFrame(Buffer.from([0xff, 0xfe, 0xfd])),
  expect: error(ErrorCode.MALFORMED),
};
const notObject = {
  label: 'JSON that is not an object',
  bytes: rawFrame('[1,2,3]'),
  expect: error(ErrorCode.MALFORMED),
};
const unknownType = {
  label: 'unknown type',
  bytes: rawFrame('{"type":"dance"}'),
  expect: error(ErrorCode.UNKNOWN_TYPE),
};

export const CASES = [
  {
    id: 'garbage',
    plan: '#20',
    title: 'plain text instead of a frame',
    steps: [
      {
        label: 'plain text',
        bytes: Buffer.from('hello from a plain TCP client\r\n'),
        expect: error(ErrorCode.FRAME_TOO_LARGE),
      },
    ],
    end: 'server',
  },
  {
    id: 'zero-length',
    plan: 'E8a',
    title: 'length prefix 0',
    steps: [{ label: 'length 0', bytes: header(0), expect: error(ErrorCode.FRAME_TOO_LARGE) }],
    end: 'server',
  },
  {
    id: 'huge-length',
    plan: 'E8b',
    title: 'length prefix of 1 MiB, no payload',
    steps: [
      {
        label: 'length 1 MiB',
        bytes: header(1024 * 1024),
        expect: error(ErrorCode.FRAME_TOO_LARGE),
      },
    ],
    end: 'server',
  },
  {
    id: 'header-only',
    plan: '#20',
    title: 'length prefix with no payload, then disconnect',
    steps: [
      { label: 'length 100, no payload', bytes: header(100), expect: null },
      { label: 'close', close: true },
    ],
    end: 'client',
  },
  {
    id: 'truncated',
    plan: 'E8c',
    title: '10 of 100 payload bytes, then disconnect',
    steps: [
      {
        label: 'length 100, 10 bytes of payload',
        bytes: Buffer.concat([header(100), Buffer.from('{"type":"p')]),
        expect: null,
      },
      { label: 'close', close: true },
    ],
    end: 'client',
  },
  {
    id: 'invalid-json',
    plan: 'E8d',
    title: 'payload that is not JSON',
    steps: [invalidJson],
    end: 'open',
  },
  {
    id: 'invalid-utf8',
    plan: 'E8e',
    title: 'payload that is not UTF-8',
    steps: [invalidUtf8],
    end: 'open',
  },
  {
    id: 'not-object',
    plan: 'E8f',
    title: 'JSON payload that is not an object',
    steps: [notObject],
    end: 'open',
  },
  {
    id: 'unknown-type',
    plan: 'E8g',
    title: 'unknown message type',
    steps: [unknownType],
    end: 'open',
  },
  {
    id: 'e8-sequence',
    plan: 'E8d–E8i',
    title: 'E8d–E8i on one connection: the stream stays in sync',
    steps: [
      invalidJson,
      invalidUtf8,
      notObject,
      unknownType,
      request(
        'register',
        { type: Request.REGISTER, id: 1, username: 'rawframe' },
        {
          type: Reply.OK,
        },
      ),
      {
        label: 'join without a room',
        bytes: rawFrame(JSON.stringify({ type: Request.JOIN })),
        expect: error(ErrorCode.BAD_REQUEST),
      },
    ],
    end: 'open',
  },
  {
    id: 'before-register',
    plan: 'E12',
    title: 'chat requests before registering',
    steps: [
      request('join', { type: Request.JOIN, id: 1, room: 'general' }, notRegistered),
      request('say', { type: Request.SAY, id: 2, room: 'general', text: 'hello' }, notRegistered),
      request('pm', { type: Request.PM, id: 3, to: 'bob', text: 'hi' }, notRegistered),
      request('users', { type: Request.USERS, id: 4 }, notRegistered),
      request('ping', { type: Request.PING, id: 5 }, { type: Reply.PONG }),
    ],
    end: 'open',
  },
  {
    id: 'split',
    plan: '#20',
    title: 'a ping sent one byte at a time',
    steps: [
      {
        label: 'ping, 1 byte per write, 20 ms apart',
        bytes: encode({ type: Request.PING, id: 7 }),
        chunkSize: 1,
        delayMs: 20,
        expect: { type: Reply.PONG },
      },
    ],
    end: 'open',
  },
  {
    id: 'idle',
    plan: 'E14',
    title: 'connect and send nothing',
    steps: [{ label: 'wait for the server to close', waitForClose: true }],
    end: 'server',
    bystander: false, // an unregistered bystander would hit the same register timeout
  },
];

/** The cases with these ids, in that order; 'all' = every case except idle. */
export function selectCases(ids) {
  if (ids === 'all') return CASES.filter((c) => c.id !== 'idle');
  return ids.map((id) => {
    const found = CASES.find((c) => c.id === id);
    if (!found) throw new Error(`unknown case: ${id}`);
    return found;
  });
}
