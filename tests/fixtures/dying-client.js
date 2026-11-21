// Used by tests/disconnect.test.js: a separate client process that registers,
// joins a room, sends half a frame, prints "ready" and waits to be killed.
// Usage: node tests/fixtures/dying-client.js <port> <username> <room>

import net from 'node:net';
import { encode, FrameDecoder } from '../../common/framing.js';

const [port, username, room] = process.argv.slice(2);
const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
const decoder = new FrameDecoder();
let replies = 0;

socket.on('connect', () => {
  socket.write(encode({ type: 'register', id: 1, username }));
  socket.write(encode({ type: 'join', id: 2, room }));
});

socket.on('data', (chunk) => {
  for (const payload of decoder.push(chunk)) {
    const message = JSON.parse(payload);
    if (message.type === 'ok' && ++replies === 2) {
      // The first 20 bytes of a longer frame: the server sees an incomplete frame.
      const frame = encode({ type: 'say', id: 3, room, text: 'this message never finishes' });
      socket.write(frame.subarray(0, 20));
      process.stdout.write('ready\n');
    }
  }
});

setInterval(() => {}, 1000); // stay alive until killed
