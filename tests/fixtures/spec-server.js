// A chat server in its own process, with the stand-in handlers, so tests can
// kill it the hard way (like a crash or `kill -9`). Prints `port <n>` once it
// is listening.

import { ChatServer } from '../../server/server.js';
import { specHandlers } from './spec-handlers.js';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const server = new ChatServer({ handlers: specHandlers, logger: quiet });
const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
console.log(`port ${port}`);
