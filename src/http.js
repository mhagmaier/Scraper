// Plain HTTP fetching through an (optional) upstream proxy, with manual redirect
// handling so every hop goes through the SSRF guard and the cookie jar.
import { request, Agent, ProxyAgent } from 'undici';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { assertPublicUrl } from './guard.js';
import { config } from './config.js';

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotli = promisify(zlib.brotliDecompress);
const zstd = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null;

const MAX_REDIRECTS = 10;
const tls = () => (config.insecureTls ? { rejectUnauthorized: false } : {});
const directAgent = new Agent({ connect: { timeout: 10_000, ...tls() }, keepAliveTimeout: 10_000 });
const proxyAgents = new Map(); // proxy url -> ProxyAgent (reused for keep-alive)

function dispatcherFor(proxyUrl) {
  if (!proxyUrl) return directAgent;
  let a = proxyAgents.get(proxyUrl);
  if (!a) {
    const u = new URL(proxyUrl);
    if (!/^https?:$/.test(u.protocol)) throw new Error(`Unsupported proxy protocol ${u.protocol} (use http:// or https://)`);
    const opts = { uri: `${u.protocol}//${u.host}`, connect: { timeout: 10_000 }, requestTls: tls() };
    if (u.username) {
      opts.token = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    }
    a = new ProxyAgent(opts);
    if (proxyAgents.size > 500) { // session-templated proxies create many distinct URLs
      const [k, old] = proxyAgents.entries().next().value;
      proxyAgents.delete(k); old.close().catch(() => {});
    }
    proxyAgents.set(proxyUrl, a);
  }
  return a;
}

/**
 * @param {object} o
 * @param {string} o.url
 * @param {string} [o.method]
 * @param {object} [o.headers]
 * @param {string|Buffer} [o.body]
 * @param {string|null} [o.proxyUrl]
 * @param {CookieJar} [o.jar]
 * @param {number} o.timeoutMs
 * @param {number} o.maxBytes
 * @param {boolean} [o.allowPrivate]
 * @param {AbortSignal} [o.signal]
 */
export async function httpFetch(o) {
  let url = stripHash(o.url);
  let method = (o.method || 'GET').toUpperCase();
  let body = o.body;
  let baseHeaders = { ...o.headers };
  const startOrigin = new URL(url).origin;
  const dispatcher = dispatcherFor(o.proxyUrl);
  const deadline = Date.now() + o.timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!o.allowPrivate) await assertPublicUrl(url);
    const headers = { ...baseHeaders };
    const cookie = o.jar?.header(url);
    if (cookie) headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie;

    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('attempt timed out');
    const signal = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining);

    const res = await request(url, {
      method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body,
      dispatcher, signal, headersTimeout: remaining, bodyTimeout: remaining,
    });
    const resHeaders = flattenHeaders(res.headers);
    o.jar?.store(url, res.headers['set-cookie']);

    if (res.statusCode >= 300 && res.statusCode < 400 && resHeaders.location) {
      await res.body.dump();
      url = stripHash(new URL(resHeaders.location, url).toString());
      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === 'POST')) {
        method = 'GET'; body = undefined;
        baseHeaders = omit(baseHeaders, ['content-type', 'content-length']);
      }
      // Credentials the caller attached are for the original site only.
      if (new URL(url).origin !== startOrigin) baseHeaders = omit(baseHeaders, ['authorization', 'cookie', 'proxy-authorization']);
      continue;
    }

    const raw = await readCapped(res.body, o.maxBytes);
    const decoded = await decompress(raw, resHeaders['content-encoding']);
    delete resHeaders['content-encoding'];
    delete resHeaders['content-length'];
    delete resHeaders['transfer-encoding'];
    return { status: res.statusCode, headers: resHeaders, body: decoded, finalUrl: url };
  }
  throw new Error('too many redirects');
}

function stripHash(u) {
  const i = u.indexOf('#');
  return i < 0 ? u : u.slice(0, i);
}

function omit(headers, names) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!names.includes(k.toLowerCase())) out[k] = v;
  return out;
}

async function readCapped(stream, max) {
  const chunks = [];
  let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > max) { stream.destroy(); throw new Error(`response larger than ${max} bytes`); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function decompress(buf, encoding) {
  if (!encoding || !buf.length) return buf;
  try {
    for (const enc of encoding.split(',').map((s) => s.trim().toLowerCase()).reverse()) {
      if (enc === 'gzip' || enc === 'x-gzip') buf = await gunzip(buf);
      else if (enc === 'br') buf = await brotli(buf);
      else if (enc === 'deflate') buf = await inflate(buf).catch(() => inflateRaw(buf));
      else if (enc === 'zstd' && zstd) buf = await zstd(buf);
    }
  } catch { /* server lied about encoding; return as-is */ }
  return buf;
}

function flattenHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k] = Array.isArray(v) ? (k === 'set-cookie' ? v : v.join(', ')) : v;
  return out;
}

/** Minimal cookie jar: name=value per registrable host, enough for redirects and sticky sessions. */
export class CookieJar {
  constructor() { this.byHost = new Map(); }
  clone() {
    const j = new CookieJar();
    for (const [d, m] of this.byHost) j.byHost.set(d, new Map(m));
    return j;
  }
  /** Replace this jar's contents with another's. */
  adopt(other) { this.byHost = other.clone().byHost; }
  store(url, setCookie) {
    if (!setCookie) return;
    const host = new URL(url).hostname;
    for (const line of [].concat(setCookie)) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const domainAttr = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
      const domain = domainAttr ? domainAttr.slice(7).replace(/^\./, '').toLowerCase() : host;
      if (!(host === domain || host.endsWith('.' + domain))) continue;
      if (domain !== host && !domain.includes('.')) continue; // refuse bare-TLD cookies like Domain=com
      const expired = attrs.some((a) => {
        const t = a.trim();
        if (/^max-age=(0|-\d+)$/i.test(t)) return true;
        const m = /^expires=(.+)$/i.exec(t);
        return m ? Date.parse(m[1]) < Date.now() : false;
      });
      if (!this.byHost.has(domain)) this.byHost.set(domain, new Map());
      if (expired) this.byHost.get(domain).delete(name); else this.byHost.get(domain).set(name, value);
    }
  }
  header(url) {
    const host = new URL(url).hostname;
    const parts = [];
    for (const [domain, cookies] of this.byHost) {
      if (host === domain || host.endsWith('.' + domain)) for (const [k, v] of cookies) parts.push(`${k}=${v}`);
    }
    return parts.join('; ');
  }
  toPlaywright() {
    const out = [];
    for (const [domain, cookies] of this.byHost) {
      for (const [name, value] of cookies) out.push({ name, value, domain: '.' + domain, path: '/' });
    }
    return out;
  }
  fromPlaywright(list) {
    for (const c of list) {
      const d = c.domain.replace(/^\./, '');
      if (!this.byHost.has(d)) this.byHost.set(d, new Map());
      this.byHost.get(d).set(c.name, c.value);
    }
  }
}
