// Finds our chat frames in the TCP segments of a capture (issue #29). A chat
// frame is a 4-byte big-endian length and that many payload bytes (PROTOCOL.md
// section 2). TCP is a byte stream, so one frame can be split over several
// segments and one segment can carry several frames: this says which.

import { MAX_FRAME_SIZE } from '../../common/protocol.js';

const HEADER = 4;

/**
 * Map chat frames onto the segments of one direction of one TCP connection.
 *
 * `segments` are { frame, seq, payload } in capture order: `frame` is the
 * capture's frame number and `seq` the relative sequence number of the first
 * payload byte (1 = the first byte after the SYN).
 *
 * Returns { segments, frames }:
 * - segments: { frame, seq, len, retransmission, holds } for each input
 *   segment. `holds` lists the chat frames with bytes that no earlier segment
 *   carried, as { index, from, to, starts, ends }: `from` and `to` are the
 *   1-based positions in the chat frame of the bytes this segment carries,
 *   and `starts`/`ends` say whether its first and last byte are among them.
 * - frames: { index, length, first, last } for each chat frame. `length`
 *   counts the 4-byte header; `first` and `last` are capture frame numbers,
 *   and `last` is null for a frame the capture ends in the middle of.
 *
 * Throws if the stream does not start at seq 1, skips bytes, or has a length
 * of 0 or above MAX_FRAME_SIZE: the capture is incomplete or not our protocol.
 */
export function mapFrames(segments) {
  const rows = [];
  const frames = [];
  let next = 1; // the first stream byte that no segment has carried yet
  let open = null; // { frame, header, read } for the chat frame being read

  for (const { frame, seq, payload } of segments) {
    if (rows.length === 0 && seq !== 1) throw new Error(`stream starts at seq ${seq}, not 1`);
    if (seq > next) throw new Error(`gap at seq ${next}: the next segment starts at ${seq}`);
    const row = { frame, seq, len: payload.length, retransmission: seq < next, holds: [] };
    rows.push(row);

    // Skip the bytes an earlier segment carried (a retransmission).
    for (let i = next - seq; i < payload.length;) {
      if (open === null) {
        const chat = { index: frames.length + 1, length: null, first: frame, last: null };
        frames.push(chat);
        open = { frame: chat, header: [], read: 0 };
      }
      if (row.holds.at(-1)?.index !== open.frame.index) {
        const from = open.read + 1;
        row.holds.push({
          index: open.frame.index,
          from,
          to: open.read,
          starts: from === 1,
          ends: false,
        });
      }

      let take;
      if (open.frame.length === null) {
        take = Math.min(HEADER - open.header.length, payload.length - i);
        open.header.push(...payload.subarray(i, i + take));
        if (open.header.length === HEADER) {
          const length = Buffer.from(open.header).readUInt32BE(0);
          if (length === 0 || length > MAX_FRAME_SIZE)
            throw new Error(`bad length ${length} in chat frame ${open.frame.index}`);
          open.frame.length = HEADER + length;
        }
      } else {
        take = Math.min(open.frame.length - open.read, payload.length - i);
      }
      open.read += take;
      row.holds.at(-1).to = open.read;
      i += take;

      if (open.read === open.frame.length) {
        open.frame.last = frame;
        row.holds.at(-1).ends = true;
        open = null;
      }
    }
    next = Math.max(next, seq + payload.length);
  }
  return { segments: rows, frames };
}
