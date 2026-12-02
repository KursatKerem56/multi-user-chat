// Test instrumentation for issue #23, loaded with `node --import` in front of
// the unchanged server: appends one "<client port>,<bytes>" line to $READS_LOG
// for every chunk a server socket hands to the application ('data' event).

import { appendFileSync } from 'node:fs';
import net from 'node:net';

const file = process.env.READS_LOG;
const emit = net.Server.prototype.emit;

net.Server.prototype.emit = function (event, ...args) {
  if (event === 'connection' && file) {
    const socket = args[0];
    const port = socket.remotePort;
    // Added before the server's own listener, so a chunk is recorded before it is handled.
    socket.on('data', (chunk) => appendFileSync(file, `${port},${chunk.length}\n`));
  }
  return emit.call(this, event, ...args);
};
