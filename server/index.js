#!/usr/bin/env node
// Chat server entry point. The TCP listener is implemented in issue #6.
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '../common/config.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '0.0.0.0' },
    port: { type: 'string', default: String(DEFAULT_PORT) },
  },
});

console.log(`chat server: would listen on ${values.host}:${values.port} (not implemented yet)`);
