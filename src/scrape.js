// The scraping engine: parameter normalisation, the retry/rotation/escalation loop,
// and output shaping. Usable as a library: `import { scrape } from 'trawl'`.
import { config } from './config.js';
import { ProxyPool, PoolError, TIERS } from './proxies.js';
import { browserProfile } from './headers.js';
import { classify } from './detect.js';
import { httpFetch, CookieJar } from './http.js';
import { renderPage } from './render.js';
import { TargetError, assertPublicUrl } from './guard.js';
import { decodeBody, isTextual, toMarkdown, toText, autoparse, extractRules } from './extract.js';

export class ScrapeError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

let defaultPool;
export function getPool() {
  if (!defaultPool) defaultPool = ProxyPool.fromFile(config.proxiesFile);
  return defaultPool;
}
export function setPool(pool) { defaultPool = pool; }

// Sticky sessions keep cookies (and the same proxy, via the pool) across calls.
const sessionJars = new Map(); // session -> { jar, expires }
function jarFor(session) {
  const t = Date.now();
  for (const [k, v] of sessionJars) if (v.expires < t) sessionJars.delete(k);
  if (!session) return new CookieJar();
  let s = sessionJars.get(session);
  if (!s) { s = { jar: new CookieJar(), expires: 0 }; sessionJars.set(session, s); }
  s.expires = t + 15 * 60_000;
  return s.jar;
}

const OUTPUTS = ['raw', 'html', 'text', 'markdown', 'json'];
const truthy = (v) => v === true || v === 1 || ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
function parseMaybeJson(v, name) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (e) { throw new ScrapeError(400, `${name} is not valid JSON: ${e.message}`); }
}
function num(v, name, { min = 0, max = Infinity, dflt } = {}) {
  if (v === undefined || v === '' || v === null) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new ScrapeError(400, `${name} must be a number >= ${min}`);
  return Math.min(n, max);
}

/** Accepts snake_case (API style) or camelCase keys. */
export function normalizeParams(input) {
  const g = (...keys) => { for (const k of keys) if (input[k] !== undefined && input[k] !== '') return input[k]; };
  const url = g('url');
  if (!url) throw new ScrapeError(400, 'Missing required parameter: url');
  try { new URL(url); } catch { throw new ScrapeError(400, `Invalid url: ${url}`); }

  const p = {
    url,
    method: String(g('method') || 'GET').toUpperCase(),
    body: g('body'),
    headers: g('headers') ? parseMaybeJson(g('headers'), 'headers') : {},
    render: truthy(g('render', 'js_render')),
    premium: truthy(g('premium')),
    ultraPremium: truthy(g('ultra_premium', 'ultraPremium')),
    countryCode: g('country_code', 'countryCode', 'country')?.toLowerCase(),
    device: (g('device_type', 'device') || 'desktop').toLowerCase(),
    session: g('session_number', 'session') != null ? String(g('session_number', 'session')) : undefined,
    waitForSelector: g('wait_for_selector', 'waitForSelector'),
    wait: num(g('wait'), 'wait', { max: 30_000, dflt: 0 }),
    scroll: num(g('scroll'), 'scroll', { max: 50, dflt: 0 }),
    actions: g('actions', 'js_instructions') ? parseMaybeJson(g('actions', 'js_instructions'), 'actions') : null,
    screenshot: g('screenshot') ? (String(g('screenshot')) === 'full' ? 'full' : truthy(g('screenshot')) ? 'viewport' : false) : false,
    blockResources: g('block_resources', 'blockResources') !== undefined ? truthy(g('block_resources', 'blockResources')) : undefined,
    output: (g('output', 'output_format', 'format') || (truthy(g('autoparse')) ? 'json' : 'raw')).toLowerCase(),
    extract: g('extract', 'extract_rules') ? parseMaybeJson(g('extract', 'extract_rules'), 'extract') : null,
    retries: Math.floor(num(g('retries'), 'retries', { max: 10, dflt: config.maxRetries })),
    timeoutMs: num(g('timeout'), 'timeout', { min: 2000, max: 180_000, dflt: config.timeoutMs }),
    escalate: g('escalate') !== undefined ? truthy(g('escalate')) : true,
    allowPrivate: input.allowPrivate ?? config.allowPrivateTargets,
  };
  if (!OUTPUTS.includes(p.output)) throw new ScrapeError(400, `output must be one of ${OUTPUTS.join(', ')}`);
  if (!['desktop', 'mobile'].includes(p.device)) throw new ScrapeError(400, 'device_type must be desktop or mobile');
  if (p.countryCode && !/^[a-z]{2}$/.test(p.countryCode)) throw new ScrapeError(400, 'country_code must be a 2-letter code');
  if (p.actions && !Array.isArray(p.actions)) throw new ScrapeError(400, 'actions must be a JSON array');
  if (p.extract && (typeof p.extract !== 'object' || Array.isArray(p.extract))) throw new ScrapeError(400, 'extract must be a JSON object of field -> rule');
  if (typeof p.headers !== 'object' || Array.isArray(p.headers)) throw new ScrapeError(400, 'headers must be a JSON object');
  // Anything that needs a browser implies render.
  if (p.waitForSelector || p.actions || p.screenshot || p.scroll) p.render = true;
  if (p.render && p.method !== 'GET') throw new ScrapeError(400, 'render=true only supports GET');
  if (p.blockResources === undefined) p.blockResources = !p.screenshot;
  if (p.body && typeof p.body === 'object' && !Buffer.isBuffer(p.body)) {
    p.body = JSON.stringify(p.body);
    if (!Object.keys(p.headers).some((h) => h.toLowerCase() === 'content-type')) p.headers['content-type'] = 'application/json';
  }
  // Non-enumerable so it survives being passed around but not JSON round-trips.
  Object.defineProperty(p, '__normalized', { value: true });
  return p;
}

/**
 * Scrape a URL.
 * @param {object} input  see normalizeParams / README
 * @param {{ pool?: ProxyPool, signal?: AbortSignal, log?: Function }} [ctx]
 */
export async function scrape(input, ctx = {}) {
  const p = input.__normalized ? input : normalizeParams(input);
  const pool = ctx.pool || getPool();
  const started = Date.now();
  const deadline = started + p.timeoutMs;
  const domain = new URL(p.url).hostname;
  const jar = jarFor(p.session);
  const trail = []; // per-attempt diagnostics

  if (!p.allowPrivate) {
    try { await assertPublicUrl(p.url); } catch (e) { throw new ScrapeError(422, e.message); }
  }

  let render = p.render;
  let tierIdx = p.ultraPremium ? 2 : p.premium ? 1 : 0;
  const maxTierAvailable = Math.max(-1, ...pool.proxies.map((x) => TIERS.indexOf(x.tier)));
  let blocksAtLevel = 0;
  const tried = new Set();
  let lastBlocked = null;
  let renderUnavailable = false;

  for (let attempt = 0; attempt <= p.retries; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 1500) break;
    if (ctx.signal?.aborted) throw new ScrapeError(499, 'aborted');

    let proxy;
    try {
      proxy = pool.pick({ tier: TIERS[tierIdx], country: p.countryCode, domain, session: p.session, exclude: tried });
    } catch (e) {
      if (!(e instanceof PoolError)) throw e;
      if (tried.size && attempt > 0) { tried.clear(); proxy = pool.pick({ tier: TIERS[tierIdx], country: p.countryCode, domain, session: p.session }); }
      else throw new ScrapeError(400, e.message);
    }
    if (proxy && !proxy.rotating) tried.add(proxy.id); // a rotating gateway hands out a new exit IP each time

    const geo = p.countryCode || proxy?.country || undefined;
    const attemptTimeout = Math.min(remaining, render ? Math.max(config.attemptTimeoutMs, 40_000) : config.attemptTimeoutMs);
    const t0 = Date.now();
    // Each attempt works on a copy of the jar. Cookies are only kept if the attempt succeeds: a
    // blocked response usually sets a flagged session id, and replaying it gets the retry blocked too.
    const attemptJar = jar.clone();
    const info = { attempt: attempt + 1, render, tier: proxy ? proxy.tier : 'direct', proxy: proxy?.id ?? null };

    try {
      let res;
      if (render) {
        res = await renderPage({
          url: p.url, device: p.device, country: geo, proxyUrl: proxy?.url, timeoutMs: attemptTimeout, signal: ctx.signal,
          extraHeaders: stripHopHeaders(p.headers), cookies: attemptJar.toPlaywright(),
          waitForSelector: p.waitForSelector, wait: p.wait, scroll: p.scroll, actions: p.actions,
          screenshot: p.screenshot, blockResources: p.blockResources, allowPrivate: p.allowPrivate,
        });
        attemptJar.fromPlaywright(res.cookies || []);
      } else {
        res = await httpFetch({
          url: p.url, method: p.method, body: p.body,
          headers: { ...browserProfile({ device: p.device, country: geo }).headers, ...lowerKeys(stripHopHeaders(p.headers)) },
          proxyUrl: proxy?.url, jar: attemptJar, timeoutMs: attemptTimeout, maxBytes: config.maxBodyBytes,
          allowPrivate: p.allowPrivate, signal: ctx.signal,
        });
      }

      const ct = res.headers['content-type'] || '';
      const verdict = classify(res.status, isTextual(ct) ? res.body.toString('utf8', 0, 60_000) : '', res.headers);
      trail.push({ ...info, status: res.status, ms: Date.now() - t0, blocked: verdict.blocked, reason: verdict.reason });
      ctx.log?.({ url: p.url, ...trail.at(-1) });

      if (!verdict.blocked && !verdict.retryable) {
        jar.adopt(attemptJar);
        pool.report(proxy, { ok: true, domain });
        return shape(p, res, { attempts: attempt + 1, render, tier: info.tier, country: proxy?.country ?? null, elapsedMs: Date.now() - started, trail });
      }
      pool.report(proxy, { ok: false, banned: verdict.blocked, domain });
      lastBlocked = { res, verdict };
      if (verdict.blocked) blocksAtLevel++;
    } catch (e) {
      if (e instanceof TargetError) throw new ScrapeError(422, e.message);
      if (ctx.signal?.aborted) throw new ScrapeError(499, 'aborted');
      if (render && /Executable doesn't exist|Playwright is not installed|Failed to launch|browserType\.launch/.test(e.message)) {
        // No usable browser. Fatal if the caller asked for one; otherwise carry on over plain HTTP.
        if (p.render) throw new ScrapeError(500, `Headless browser unavailable: ${String(e.message).split('\n')[0]}`);
        render = false; renderUnavailable = true; attempt--;
        trail.push({ ...info, error: 'headless browser unavailable, staying on plain HTTP', ms: Date.now() - t0 });
        continue;
      }
      if (render && e.name === 'TimeoutError' && p.waitForSelector && /waitForSelector|waiting for locator/.test(e.message)) {
        // Selector never appeared. Could be a block; count as one and rotate.
        blocksAtLevel++;
      }
      trail.push({ ...info, error: String(e.message || e).split('\n')[0].slice(0, 300), ms: Date.now() - t0 });
      ctx.log?.({ url: p.url, ...trail.at(-1) });
      pool.report(proxy, { ok: false, banned: false, domain });
    }

    // Escalate after two blocks at the same level: first switch on the browser, then climb proxy tiers.
    if (p.escalate && blocksAtLevel >= 2) {
      if (!render && !renderUnavailable && p.method === 'GET') { render = true; blocksAtLevel = 0; tried.clear(); }
      else if (tierIdx < maxTierAvailable) { tierIdx++; blocksAtLevel = 0; tried.clear(); }
    }
    if (attempt < p.retries) await sleep(Math.min(250 * 2 ** attempt, 2000) * (0.5 + Math.random()));
  }

  const timedOut = Date.now() >= deadline - 1500;
  const msg = lastBlocked
    ? `Target kept blocking or failing (${lastBlocked.verdict.reason || `HTTP ${lastBlocked.res.status}`}) after ${trail.length} attempts`
    : `All ${trail.length} attempts failed${trail.at(-1)?.error ? `: ${trail.at(-1).error}` : ''}`;
  throw new ScrapeError(timedOut ? 504 : 502, msg, { attempts: trail.length, trail, elapsedMs: Date.now() - started });
}

function shape(p, res, meta) {
  const ct = res.headers['content-type'] || '';
  const out = {
    ok: true,
    status: res.status,
    url: p.url,
    finalUrl: res.finalUrl,
    headers: res.headers,
    contentType: ct,
    ...meta,
  };
  if (res.screenshot) out.screenshot = res.screenshot;

  const textual = isTextual(ct);
  const html = textual ? decodeBody(res.body, ct) : null;
  const looksHtml = textual && (/html|xml/i.test(ct) || /^\s*</.test(html || ''));

  if (p.extract) {
    if (!looksHtml) throw new ScrapeError(422, 'extract rules need an HTML response', { contentType: ct });
    out.data = extractRules(html, p.extract, res.finalUrl);
  }
  switch (p.output) {
    case 'raw':
      out.body = res.body;
      break;
    case 'html':
      out.body = Buffer.from(html ?? '', 'utf8');
      out.contentType = 'text/html; charset=utf-8';
      break;
    case 'text':
      out.body = Buffer.from(looksHtml ? toText(html) : html ?? '', 'utf8');
      out.contentType = 'text/plain; charset=utf-8';
      break;
    case 'markdown':
      out.body = Buffer.from(looksHtml ? toMarkdown(html, res.finalUrl) : html ?? '', 'utf8');
      out.contentType = 'text/markdown; charset=utf-8';
      break;
    case 'json':
      out.data = { ...(looksHtml ? autoparse(html, res.finalUrl) : tryJson(html)), ...(out.data ? { extracted: out.data } : {}) };
      out.body = Buffer.from(JSON.stringify(out.data), 'utf8');
      out.contentType = 'application/json';
      break;
  }
  return out;
}

function tryJson(s) {
  try { return { json: JSON.parse(s) }; } catch { return { text: s }; }
}

const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'upgrade', 'accept-encoding', 'authorization-trawl']);
function stripHopHeaders(h = {}) {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (!HOP.has(k.toLowerCase()) && v != null) out[k] = String(v);
  return out;
}
function lowerKeys(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
