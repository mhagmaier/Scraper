#!/usr/bin/env node
import { buildServer } from '../src/server.js';
import { config } from '../src/config.js';
import { getPool } from '../src/scrape.js';

const app = buildServer();
const pool = getPool();
app.log.info(pool.size ? `Loaded ${pool.size} proxies from ${config.proxiesFile}` : 'No proxies configured: using direct connections');
if (!config.apiToken) app.log.warn('API_TOKEN is not set: the API is open to anyone who can reach it');
await app.listen({ port: config.port, host: config.host });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); process.exit(0); });
