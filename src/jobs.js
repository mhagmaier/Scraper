// In-memory async job queue with webhook delivery.
import crypto from 'node:crypto';
import { request } from 'undici';
import { config } from './config.js';
import { scrape, normalizeParams, ScrapeError } from './scrape.js';
import { assertPublicUrl } from './guard.js';

const jobs = new Map(); // id -> job
const queue = [];
let running = 0;

export function submitJob(input, { callbackUrl } = {}) {
  const params = normalizeParams(input); // validate early so bad input fails synchronously
  const job = {
    id: crypto.randomUUID(),
    status: 'queued',
    url: params.url,
    params,
    callbackUrl: callbackUrl || null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    callback: null,
    controller: new AbortController(),
  };
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  return job;
}

export function getJob(id) {
  return jobs.get(id) || null;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === 'queued') {
    queue.splice(queue.indexOf(job), 1);
    finish(job, 'cancelled', null, 'cancelled');
  } else if (job.status === 'running') job.controller.abort();
  return job;
}

export function jobStats() {
  const counts = { queued: 0, running: 0, finished: 0, failed: 0, cancelled: 0 };
  for (const j of jobs.values()) counts[j.status]++;
  return counts;
}

/** Public JSON view of a job. Body is included as text (or base64 for binary). */
export function jobView(job, { includeBody = true } = {}) {
  const v = {
    id: job.id, status: job.status, url: job.url,
    createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
    callback: job.callback,
  };
  if (job.error) v.error = job.error;
  if (job.result) v.response = resultView(job.result, includeBody);
  return v;
}

export function resultView(r, includeBody = true) {
  const textual = /^(text\/|application\/(json|xml|xhtml|javascript|ld\+json))|\+xml|\+json/i.test(r.contentType || '');
  const v = {
    status: r.status, finalUrl: r.finalUrl, contentType: r.contentType, headers: r.headers,
    attempts: r.attempts, render: r.render, tier: r.tier, country: r.country, elapsedMs: r.elapsedMs,
  };
  if (r.data !== undefined) v.data = r.data;
  if (includeBody && r.body) {
    if (textual) v.body = r.body.toString('utf8');
    else { v.body = r.body.toString('base64'); v.bodyEncoding = 'base64'; }
  }
  if (includeBody && r.screenshot) v.screenshot = r.screenshot.toString('base64');
  return v;
}

function pump() {
  while (running < config.jobWorkers && queue.length) {
    const job = queue.shift();
    running++;
    run(job).finally(() => { running--; pump(); });
  }
}

async function run(job) {
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  try {
    const r = await scrape(job.params, { signal: job.controller.signal });
    finish(job, 'finished', r, null);
  } catch (e) {
    const cancelled = job.controller.signal.aborted;
    finish(job, cancelled ? 'cancelled' : 'failed', null, e instanceof ScrapeError || cancelled ? e.message : String(e));
  }
  // Not awaited: a slow or failing webhook must not hold up a worker slot.
  if (job.callbackUrl && job.status !== 'cancelled') deliver(job).catch(() => {});
}

function finish(job, status, result, error) {
  job.status = status;
  job.result = result;
  job.error = error;
  job.finishedAt = new Date().toISOString();
}

async function deliver(job) {
  const payload = JSON.stringify(jobView(job));
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      if (!config.allowPrivateTargets) await assertPublicUrl(job.callbackUrl);
      const res = await request(job.callbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'trawl-webhook/1' },
        body: payload,
        headersTimeout: 15_000,
        bodyTimeout: 15_000,
      });
      await res.body.dump();
      job.callback = { status: res.statusCode, attempts: attempt };
      if (res.statusCode < 500 && res.statusCode !== 429) return;
    } catch (e) {
      job.callback = { error: e.message, attempts: attempt };
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

// Expire old jobs.
setInterval(() => {
  const cutoff = Date.now() - config.jobTtlMs;
  for (const [id, j] of jobs) if (j.finishedAt && Date.parse(j.finishedAt) < cutoff) jobs.delete(id);
}, 60_000).unref();
