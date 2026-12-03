// The client of the mid-message case (K3) of tools/client-kill: it registers,
// joins a room, sends the first half of a long `say` frame, prints "ready"
// once those bytes are handed to the operating system, and waits, like a
// client killed while it is still sending. The runner kills it; it also exits
// when its input closes (the runner died) or the server closes the connection.
// Usage: node tools/client-kill/half-frame.js --host <addr> --port <n> --username <name> --room <room>

import net from 'node:net';
import { parseArgs } from 'node:util';
import { encode, FrameDecoder, parsePayload } from '../../common/framing.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string' },
    port: { type: 'string' },
    username: { type: 'string' },
    room: { type: 'string' },
  },
});

const socket = net.connect({ host: values.host, port: Number(values.port) });
const decoder = new FrameDecoder();
let oks = 0;

socket.on('connect', () => {
  socket.write(encode({ type: 'register', id: 1, username: values.username }));
  socket.write(encode({ type: 'join', id: 2, room: values.room }));
});

socket.on('data', (chunk) => {
  for (const payload of decoder.push(chunk)) {
    const message = parsePayload(payload);
    if (message.type === 'ping') socket.write(encode({ type: 'pong' })); // the server's heartbeat (#17)
    if (message.type === 'ok' && ++oks === 2) {
      const frame = encode({ type: 'say', id: 3, room: values.room, text: 'x'.repeat(60_000) });
      const half = Math.floor(frame.length / 2);
      socket.write(frame.subarray(0, half), () =>
        console.log(`ready: sent ${half} of ${frame.length} bytes`),
      );
    }
  }
});

socket.on('error', (err) => console.error(`half-frame: ${err.code ?? err.message}`));
socket.on('close', () => process.exit(0));
// The open socket keeps this process alive until it is killed; if the runner
// dies first, this process's input closes and it leaves too.
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
