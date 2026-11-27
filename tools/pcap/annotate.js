#!/usr/bin/env node
// Annotates a capture of our chat traffic (issue #29). It reads the capture
// with tshark, refuses it if it is incomplete, finds our chat frames in each
// TCP segment (frames.js), and writes <base>.frames.txt and <base>.pcapng,
// whose packets carry those labels as comments that Wireshark shows.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { mapFrames } from './frames.js';

/** The tshark fields parseFields reads, in this order. */
export const FIELDS = [
  'frame.number',
  'tcp.stream',
  'ip.src',
  'tcp.srcport',
  'ip.dst',
  'tcp.dstport',
  'tcp.seq',
  'tcp.len',
  'tcp.flags.str',
  'tcp.analysis.retransmission',
  'tcp.analysis.lost_segment',
  'tcp.analysis.ack_lost_segment',
  'tcp.payload',
];

/** The largest TCP payload a 1500-byte MTU allows (1500 - 20 IP - 20 TCP). */
const MAX_SEGMENT = 1460;
const WIRESHARK = '/mnt/c/Program Files/Wireshark';

/** One packet for each line of `tshark -T fields -E separator=/t` with FIELDS. */
export function parseFields(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line !== '')
    .map((line) => {
      const f = line.split('\t');
      return {
        frame: Number(f[0]),
        stream: Number(f[1]),
        src: f[2],
        srcport: Number(f[3]),
        dst: f[4],
        dstport: Number(f[5]),
        seq: Number(f[6]),
        len: Number(f[7]),
        flags: f[8].replaceAll('·', ''), // e.g. 'AP' for ACK + PSH
        retrans: f[9] !== '',
        lost: f[10] !== '',
        ackLost: f[11] !== '',
        payload: Buffer.from(f[12] ?? '', 'hex'),
      };
    });
}

/**
 * Why the capture cannot be used: a missing segment, one above the MSS, or a
 * connection whose start is missing. tshark numbers each direction from 1
 * even without the SYN, so only the missing SYN or SYN-ACK shows that.
 */
export function problems(packets) {
  const found = [];
  const starts = new Map(); // stream -> what the capture has of it
  for (const p of packets) {
    if (p.lost) found.push(`frame ${p.frame}: a segment before it is missing from the capture`);
    if (p.ackLost) found.push(`frame ${p.frame}: it acknowledges data the capture does not have`);
    if (p.len > MAX_SEGMENT)
      found.push(
        `frame ${p.frame}: ${p.len} bytes of TCP payload, more than ${MAX_SEGMENT}: segmentation offload was on`,
      );
    const start = starts.get(p.stream) ?? { data: false, syn: false, synAck: false };
    if (p.len > 0) start.data = true;
    if (p.flags.includes('S')) {
      if (p.flags.includes('A')) start.synAck = true;
      else start.syn = true;
    }
    starts.set(p.stream, start);
  }
  for (const [stream, { data, syn, synAck }] of starts) {
    if (!data || (syn && synAck)) continue;
    const missing = [syn ? null : 'no SYN', synAck ? null : 'no SYN-ACK'].filter(Boolean);
    found.push(
      `stream ${stream}: the capture misses the start of this connection (${missing.join(', ')})`,
    );
  }
  return found;
}

/** Each direction of each connection with its data segments mapped to chat frames. */
function directions(packets) {
  const groups = new Map();
  for (const p of packets) {
    if (p.len === 0) continue;
    const key = `${p.stream} ${p.src}:${p.srcport}`;
    if (!groups.has(key))
      groups.set(key, { label: `${p.src}:${p.srcport} -> ${p.dst}:${p.dstport}`, packets: [] });
    groups.get(key).packets.push(p);
  }
  return [...groups.values()].map(({ label, packets: group }) => {
    try {
      const { segments, frames } = mapFrames(
        group.map(({ frame, seq, payload }) => ({ frame, seq, payload })),
      );
      return { label, rows: segments, frames };
    } catch (err) {
      throw new Error(`${label}: ${err.message}`, { cause: err });
    }
  });
}

/** What one segment carries: whole chat frames, or the part of one it holds. */
function describe(row, frames) {
  const parts = [];
  let whole = [];
  const flush = () => {
    if (whole.length === 1) {
      const payload = frames[whole[0].index - 1].length - 4;
      parts.push(
        `chat frame ${whole[0].index}: 4-byte length prefix = ${payload}, then ${payload} bytes of JSON`,
      );
    } else if (whole.length > 1) {
      parts.push(
        `chat frames ${whole[0].index}-${whole.at(-1).index} (${whole.length} complete frames in one segment)`,
      );
    }
    whole = [];
  };
  for (const h of row.holds) {
    if (h.starts && h.ends) {
      whole.push(h);
      continue;
    }
    flush();
    const total = frames[h.index - 1].length ?? '?';
    parts.push(`part of chat frame ${h.index} (bytes ${h.from}-${h.to} of ${total})`);
  }
  flush();
  return parts.join('; ');
}

/** [frame number, comment] for each SYN, FIN, RST and data segment, by frame number. */
export function comments(packets) {
  const notes = new Map();
  const add = (frame, text) => notes.set(frame, [...(notes.get(frame) ?? []), text]);
  for (const p of packets) {
    const from = `${p.src}:${p.srcport}`;
    if (p.flags.includes('S'))
      add(
        p.frame,
        p.flags.includes('A')
          ? `SYN-ACK from ${from}: accepts it`
          : `SYN from ${from}: opens the connection`,
      );
  }
  for (const { rows, frames } of directions(packets)) {
    for (const row of rows) {
      const text = describe(row, frames);
      if (text) add(row.frame, text);
    }
  }
  for (const p of packets) {
    const from = `${p.src}:${p.srcport}`;
    if (p.flags.includes('F')) add(p.frame, `FIN from ${from}: closes its side`);
    if (p.flags.includes('R')) add(p.frame, `RST from ${from}: resets the connection`);
  }
  return [...notes].sort((a, b) => a[0] - b[0]).map(([frame, texts]) => [frame, texts.join('; ')]);
}

/** The .frames.txt text: counts, then one line per data segment, per direction. */
export function summary(packets) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const lines = [];
  for (const { label, rows, frames } of directions(packets)) {
    const coalesced = rows.filter((r) => r.holds.filter((h) => h.starts && h.ends).length > 1);
    const spread = frames.filter((f) => f.last !== null && f.last !== f.first);
    lines.push(
      `${label}: ${plural(rows.length, 'data segment')}, ${plural(frames.length, 'chat frame')}, ` +
        `${plural(coalesced.length, 'segment')} with 2+ complete frames, ` +
        `${plural(spread.length, 'frame')} over 2+ segments`,
    );
    for (const row of rows) {
      const text = describe(row, frames) || 'retransmission: no new bytes';
      lines.push(`  frame ${row.frame}  seq ${row.seq}  len ${row.len}  ${text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const usage = `Usage: node tools/pcap/annotate.js <capture.pcap> [--tshark <path>] [--editcap <path>]

Reads the capture with tshark and refuses it if a segment is missing or carries
more than ${MAX_SEGMENT} bytes. Otherwise it writes, next to the capture:
  <capture>.frames.txt  the chat frames in each TCP segment, for each direction
  <capture>.pcapng      the capture with those labels as packet comments, and
                        the lines of <capture>.meta.txt as capture comments
The tools default to Wireshark for Windows (${WIRESHARK}) if it is
installed, else to tshark and editcap on the PATH. Existing outputs are never
overwritten. Exit status: 0 written, 1 refused or failed, 2 bad options.`;

const defaultTool = (name) =>
  existsSync(`${WIRESHARK}/${name}.exe`) ? `${WIRESHARK}/${name}.exe` : name;

/** A path the tool can open: Windows tools need a Windows path (wslpath -w). */
const toolPath = (tool, file) =>
  tool.endsWith('.exe')
    ? execFileSync('wslpath', ['-w', path.resolve(file)], { encoding: 'utf8' }).trim()
    : file;

const run = (tool, args) =>
  promisify(execFile)(tool, args, { maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout);

async function main() {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        tshark: { type: 'string' },
        editcap: { type: 'string' },
        help: { type: 'boolean' },
      },
    }));
  } catch (err) {
    console.error(`${err.message}\n\n${usage}`);
    process.exit(2);
  }
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  if (positionals.length !== 1 || !positionals[0].endsWith('.pcap')) {
    console.error(`give one .pcap file\n\n${usage}`);
    process.exit(2);
  }

  const capture = positionals[0];
  const base = capture.slice(0, -'.pcap'.length);
  const outputs = [`${base}.frames.txt`, `${base}.pcapng`];
  const tshark = values.tshark ?? defaultTool('tshark');
  const editcap = values.editcap ?? defaultTool('editcap');
  for (const file of outputs) {
    if (existsSync(file)) {
      console.error(`${file} already exists: evidence is never overwritten`);
      process.exit(1);
    }
  }

  const args = ['-r', toolPath(tshark, capture), '-T', 'fields', '-E', 'separator=/t'];
  const packets = parseFields(await run(tshark, [...args, ...FIELDS.flatMap((f) => ['-e', f])]));
  const found = problems(packets);
  let notes;
  try {
    if (found.length === 0) notes = comments(packets);
  } catch (err) {
    found.push(err.message);
  }
  if (found.length > 0) {
    console.error(`${capture} cannot be used:\n${found.map((line) => `  ${line}`).join('\n')}`);
    process.exit(1);
  }

  await writeFile(outputs[0], summary(packets));
  const meta = existsSync(`${base}.meta.txt`)
    ? (await readFile(`${base}.meta.txt`, 'utf8')).split('\n').filter((line) => line.trim())
    : [];
  await run(editcap, [
    ...notes.flatMap(([frame, text]) => ['-a', `${frame}:${text}`]),
    ...meta.flatMap((line) => ['--capture-comment', line]),
    toolPath(editcap, capture),
    toolPath(editcap, outputs[1]),
  ]);
  console.log(`${packets.length} packets, ${notes.length} comments: ${outputs.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await main();
