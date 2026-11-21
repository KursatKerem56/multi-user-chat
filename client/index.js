#!/usr/bin/env node
// Chat client entry point. Connecting and registering is implemented in issue #14.
import { parseArgs } from 'node:util';
import { DEFAULT_HOST, DEFAULT_PORT } from '../common/config.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: DEFAULT_HOST },
    port: { type: 'string', default: String(DEFAULT_PORT) },
  },
});

console.log(`chat client: would connect to ${values.host}:${values.port} (not implemented yet)`);
