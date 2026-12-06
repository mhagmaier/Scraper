// HTTP API around the scraping engine.
import Fastify from 'fastify';
import crypto from 'node:crypto';
import { config } from './config.js';
import { scrape, normalizeParams, getPool, ScrapeError } from './scrape.js';
import { submitJob, getJob, cancelJob, jobView, jobStats, resultView } from './jobs.js';
import { pool as browserPool } from './render.js';

const CONTROL_PARAMS = new Set(['token', 'json_response', 'keep_headers']);
const NO_FORWARD = new Set(['host', 'connection', 'content-length', 'authorization', 'accept-encoding', 'x-forwarded-for',
  'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'content-type', 'cookie-trawl']);

export function buildServer(opts = {}) {
  const app = Fastify({ logger: opts.logger ?? { level: process.env.LOG_LEVEL || 'info' }, bodyLimit: 5 * 1024 * 1024 });
  let inflight = 0;

  // Anything that isn't JSON is kept as raw bytes so forward mode can pass it to the target untouched.
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (req, body, done) => done(null, body));
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => done(null, body));

  app.addHook('onRequest', async (req, reply) => {
    if (!config.apiToken || req.url.split('?')[0] === '/health') return;
    const given = req.query?.token || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(String(given)); const b = Buffer.from(config.apiToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return reply.code(401).send({ error: 'Invalid or missing token' }); // returning reply halts the request
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ScrapeError) return reply.code(err.status).send({ error: err.message, ...err.details });
    if (err instanceof SyntaxError) return reply.code(400).send({ error: `Invalid JSON: ${err.message}` });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'Internal error', message: err.message });
  });

  // GET  /scrape?url=...&render=true&country_code=de ...
  // POST /scrape  {"url": "...", "render": true, ...}
  // POST /scrape?url=...  (raw body forwarded to the target as a POST)
  const handleScrape = async (req, reply) => {
    const input = gatherInput(req);
    if (inflight >= config.maxConcurrency) {
      return reply.code(429).send({ error: `Server busy: ${config.maxConcurrency} scrapes in flight` });
    }
    inflight++;
    const ac = new AbortController();
    // Stop working (and free the proxy/browser) if the caller hangs up before we answer.
    reply.raw.on('close', () => { if (!reply.raw.writableFinished) ac.abort(); });
    try {
      const r = await scrape(input, { signal: ac.signal, log: (e) => req.log.debug(e, 'attempt') });
      setMetaHeaders(reply, r);
      if (truthy(input.json_response)) return reply.code(200).send(resultView(r));
      if (r.screenshot && input.output === undefined && !input.extract) {
        return reply.code(200).type('image/png').send(r.screenshot);
      }
      if (r.data && input.extract && (input.output === undefined || input.output === 'raw')) {
        return reply.code(200).send(r.data);
      }
      return reply.code(passableStatus(r.status)).type(r.contentType || 'application/octet-stream').send(r.body);
    } finally {
      inflight--;
    }
  };
  app.get('/scrape', handleScrape);
  app.post('/scrape', handleScrape);
  app.put('/scrape', handleScrape);

  // Async jobs
  app.post('/jobs', async (req, reply) => {
    const body = typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
    const { urls, callback_url: callbackUrl, callbackUrl: cb2, ...shared } = body;
    const cb = callbackUrl || cb2;
    if (Array.isArray(urls)) {
      if (urls.length > 10_000) throw new ScrapeError(400, 'At most 10,000 urls per batch');
      // Validate everything before queueing anything.
      urls.forEach((u) => normalizeParams({ ...shared, url: u }));
      const created = urls.map((u) => submitJob({ ...shared, url: u }, { callbackUrl: cb }));
      return reply.code(202).send(created.map((j) => jobView(j, { includeBody: false })));
    }
    const job = submitJob(body, { callbackUrl: cb });
    return reply.code(202).send(jobView(job, { includeBody: false }));
  });

  app.get('/jobs/:id', async (req, reply) => {
    const job = getJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'No such job (unknown or expired)' });
    return jobView(job);
  });

  // Raw result body, as /scrape would have returned it.
  app.get('/jobs/:id/result', async (req, reply) => {
    const job = getJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'No such job (unknown or expired)' });
    if (job.status !== 'finished') return reply.code(409).send({ error: `Job is ${job.status}`, status: job.status, jobError: job.error });
    setMetaHeaders(reply, job.result);
    return reply.code(passableStatus(job.result.status)).type(job.result.contentType || 'application/octet-stream').send(job.result.body);
  });

  app.delete('/jobs/:id', async (req, reply) => {
    const job = cancelJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'No such job' });
    return jobView(job, { includeBody: false });
  });

  app.get('/health', async () => ({ ok: true }));

  app.get('/stats', async () => ({
    inflight,
    maxConcurrency: config.maxConcurrency,
    jobs: jobStats(),
    browsers: browserPool.slots.map((s) => ({ active: s.active, used: s.used })),
    proxies: getPool().stats(),
  }));

  app.addHook('onClose', async () => { await browserPool.close(); });
  return app;
}

function gatherInput(req) {
  const q = { ...(req.query || {}) };
  let input;
  if (req.method === 'GET') input = q;
  else if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && !q.url) input = { ...q, ...req.body };
  else {
    // Forward mode: params in the query string, request body goes to the target.
    input = { ...q, method: q.method || req.method, body: req.body ?? undefined };
    if (req.headers['content-type']) input.headers = { 'content-type': req.headers['content-type'], ...(input.headers ? JSON.parse(input.headers) : {}) };
  }
  if (truthy(input.keep_headers)) {
    const fwd = {};
    for (const [k, v] of Object.entries(req.headers)) if (!NO_FORWARD.has(k) && !k.startsWith('x-trawl-')) fwd[k] = v;
    const own = typeof input.headers === 'string' ? JSON.parse(input.headers) : input.headers || {};
    input.headers = { ...fwd, ...own };
  }
  for (const k of CONTROL_PARAMS) if (k !== 'json_response') delete input[k];
  return input;
}

function setMetaHeaders(reply, r) {
  reply.header('x-trawl-status', r.status);
  reply.header('x-trawl-final-url', r.finalUrl); // already percent-encoded by URL parsing
  reply.header('x-trawl-attempts', r.attempts);
  reply.header('x-trawl-render', r.render ? '1' : '0');
  reply.header('x-trawl-tier', r.tier);
  reply.header('x-trawl-elapsed-ms', r.elapsedMs);
  // Pass through a few useful origin headers.
  for (const h of ['last-modified', 'etag', 'content-language']) if (r.headers[h]) reply.header(h, r.headers[h]);
}

// Some sites answer with codes HTTP servers refuse to send (LinkedIn's 999). The real one is in x-trawl-status.
const passableStatus = (s) => (s >= 200 && s <= 599 ? s : 502);
const truthy = (v) => v === true || ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
