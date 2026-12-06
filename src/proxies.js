// Upstream proxy pool: loading, selection, health tracking, sticky sessions.
//
// proxies.txt format, one proxy per line (blank lines and # comments ignored):
//   http://user:pass@1.2.3.4:8000                       tier=datacenter country=us
//   http://user-session-{session}:pass@gate.example:7777 tier=premium country=*
//   http://user-country-{country}:pass@gate.example:7777 tier=premium
//
// Placeholders:
//   {session}  replaced with a sticky session id (random per request when no session is given)
//   {country}  replaced with the requested country code; such a proxy serves any country
// A line with {session}, or tagged rotating=true, is a rotating gateway: one entry fronting many
// exit IPs. A block there says nothing about the gateway, so it is never benched or excluded.
// Tiers: datacenter (default), premium, ultra. Higher tiers can stand in for lower ones.
import fs from 'node:fs';
import crypto from 'node:crypto';

export const TIERS = ['datacenter', 'premium', 'ultra'];
const SESSION_TTL_MS = 15 * 60_000;
const DOMAIN_BAN_MS = 10 * 60_000;

export class ProxyPool {
  constructor(entries = []) {
    this.proxies = entries.map((e, i) => ({
      id: i,
      template: e.url,
      tier: TIERS.includes(e.tier) ? e.tier : 'datacenter',
      country: e.country ? e.country.toLowerCase() : null, // null = unknown, '*' = any
      dynamicCountry: e.url.includes('{country}'),
      rotating: e.url.includes('{session}') || ['1', 'true', 'yes'].includes(String(e.rotating || '').toLowerCase()),
      ok: 0,
      fail: 0,
      consecutiveFails: 0,
      cooldownUntil: 0,
      domainBans: new Map(), // domain -> until
    }));
    this.sessions = new Map(); // sessionKey -> { proxyId, sessionId, expires }
  }

  static fromFile(file) {
    if (!fs.existsSync(file)) return new ProxyPool([]);
    return new ProxyPool(parseProxyList(fs.readFileSync(file, 'utf8')));
  }

  get size() { return this.proxies.length; }

  /**
   * Pick a proxy. Returns null for a direct connection (empty pool).
   * opts: { tier, country, domain, session, exclude:Set<id> }
   */
  pick({ tier = 'datacenter', country, domain, session, exclude } = {}) {
    if (!this.proxies.length) {
      if (country || tier !== 'datacenter') {
        throw new PoolError(`No proxies configured that can serve tier=${tier}${country ? ` country=${country}` : ''}.`);
      }
      return null;
    }

    const t = Date.now();
    const sessionKey = session ? `${session}|${tier}|${country || ''}` : null;
    if (sessionKey) {
      const s = this.sessions.get(sessionKey);
      if (s && s.expires > t) {
        const p = this.proxies[s.proxyId];
        if (!exclude?.has(p.id) && !this.#bannedFor(p, domain, t)) {
          s.expires = t + SESSION_TTL_MS;
          return this.#materialize(p, country, s.sessionId);
        }
      }
    }

    const minTier = TIERS.indexOf(tier);
    const eligible = this.proxies.filter((p) =>
      TIERS.indexOf(p.tier) >= minTier
      && (!country || p.dynamicCountry || p.country === '*' || p.country === country)
      && !exclude?.has(p.id));
    if (!eligible.length) {
      throw new PoolError(`No proxies configured that can serve tier=${tier}${country ? ` country=${country}` : ''}.`);
    }

    // Prefer healthy ones; fall back to the least-recently-cooled if everything is resting.
    let candidates = eligible.filter((p) => p.cooldownUntil <= t && !this.#bannedFor(p, domain, t));
    if (!candidates.length) candidates = [...eligible].sort((a, b) => a.cooldownUntil - b.cooldownUntil).slice(0, 3);
    // Exact tier first so premium capacity isn't burned on datacenter work.
    const exactTier = candidates.filter((p) => p.tier === tier);
    if (exactTier.length) candidates = exactTier;

    const p = weightedPick(candidates);
    // Random even for sticky sessions: after a block the mapping is dropped and the next pick gets a new exit IP.
    const sessionId = crypto.randomBytes(6).toString('hex');
    if (sessionKey) this.sessions.set(sessionKey, { proxyId: p.id, sessionId, expires: t + SESSION_TTL_MS });
    return this.#materialize(p, country, sessionId);
  }

  report(proxy, { ok, banned = false, domain }) {
    if (!proxy) return;
    const p = this.proxies[proxy.id];
    if (!p) return;
    if (ok) {
      p.ok++;
      p.consecutiveFails = 0;
      return;
    }
    p.fail++;
    p.consecutiveFails++;
    if (banned && domain && !p.rotating) p.domainBans.set(domain, Date.now() + DOMAIN_BAN_MS);
    // Exponential cooldown after repeated network-level failures: 5s, 10s, 20s ... max 5 min.
    // A rotating gateway only rests when the gateway itself keeps failing, and then only briefly.
    if (!banned && p.consecutiveFails >= (p.rotating ? 4 : 2)) {
      p.cooldownUntil = Date.now() + (p.rotating ? 5_000 : Math.min(300_000, 5_000 * 2 ** (p.consecutiveFails - 2)));
    }
    // Drop the sticky session that used this exit (all of them for a fixed-IP proxy).
    for (const [k, s] of this.sessions) {
      if (s.proxyId === p.id && (!p.rotating || !proxy.sessionId || s.sessionId === proxy.sessionId)) this.sessions.delete(k);
    }
  }

  stats() {
    const t = Date.now();
    return this.proxies.map((p) => ({
      id: p.id,
      host: safeHost(p.template),
      tier: p.tier,
      rotating: p.rotating,
      country: p.dynamicCountry ? '{country}' : p.country,
      ok: p.ok,
      fail: p.fail,
      coolingDown: p.cooldownUntil > t,
      bannedDomains: [...p.domainBans].filter(([, until]) => until > t).map(([d]) => d),
    }));
  }

  #bannedFor(p, domain, t) {
    if (!domain) return false;
    const until = p.domainBans.get(domain);
    if (!until) return false;
    if (until <= t) { p.domainBans.delete(domain); return false; }
    return true;
  }

  #materialize(p, country, sessionId) {
    const url = p.template
      .replaceAll('{session}', sessionId)
      .replaceAll('{country}', country || 'us');
    return { id: p.id, url, tier: p.tier, rotating: p.rotating, sessionId, country: country || (p.country !== '*' ? p.country : null) };
  }
}

export class PoolError extends Error {}

export function parseProxyList(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [first, ...rest] = line.split(/\s+/);
    const entry = { url: normalizeProxyUrl(first) };
    for (const kv of rest) {
      const [k, v] = kv.split('=');
      if (k && v) entry[k.toLowerCase()] = v;
    }
    out.push(entry);
  }
  return out;
}

// Accept "host:port", "host:port:user:pass" and full URLs.
function normalizeProxyUrl(s) {
  if (/^[a-z0-9]+:\/\//i.test(s)) return s;
  const parts = s.split(':');
  if (parts.length === 2) return `http://${s}`;
  if (parts.length === 4) {
    const [h, port, u, pw] = parts;
    return `http://${encodeURIComponent(u)}:${encodeURIComponent(pw)}@${h}:${port}`;
  }
  return `http://${s}`;
}

function weightedPick(list) {
  // Laplace-smoothed success rate as weight; untested proxies get a fair shot.
  const weights = list.map((p) => (p.ok + 1) / (p.ok + p.fail + 2));
  let r = Math.random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < list.length; i++) {
    r -= weights[i];
    if (r <= 0) return list[i];
  }
  return list[list.length - 1];
}

function safeHost(template) {
  try { return new URL(template.replaceAll(/\{\w+\}/g, 'x')).host; } catch { return '?'; }
}
