// Headless Chromium rendering with a small browser pool, per-request proxy contexts,
// resource blocking, light stealth patches and scripted page actions.
import { createRequire } from 'node:module';
import { config } from './config.js';
import { assertPublicUrl } from './guard.js';
import { browserProfile, setChromeMajor } from './headers.js';

const require = createRequire(import.meta.url);
let pw;
function playwright() {
  if (pw) return pw;
  for (const name of ['playwright', 'playwright-core']) {
    try { pw = require(name); return pw; } catch { /* try next */ }
  }
  throw new Error('Playwright is not installed. Run `npm i playwright && npx playwright install chromium`.');
}

// navigator.webdriver is already false via --disable-blink-features=AutomationControlled, and the UA,
// client hints and navigator.platform come from the CDP override below. Only patch what remains.
const STEALTH = `
  if (!window.chrome) window.chrome = {};
  if (!window.chrome.runtime) window.chrome.runtime = {};
  const origQuery = window.navigator.permissions && window.navigator.permissions.query;
  if (origQuery) window.navigator.permissions.query = (p) =>
    p && p.name === 'notifications' ? Promise.resolve({ state: Notification.permission, onchange: null }) : origQuery.call(navigator.permissions, p);
  for (const proto of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!proto) continue;
    const getParameter = proto.prototype.getParameter;
    proto.prototype.getParameter = function (p) {
      if (p === 37445) return 'Google Inc. (Intel)';
      if (p === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return getParameter.call(this, p);
    };
  }
`;

const BLOCKABLE = new Set(['image', 'media', 'font']);
const RECYCLE_AFTER = 200; // contexts per browser before relaunch (leak control)
const CHALLENGE_TITLE = /just a moment|checking your browser|verifying you are human|one more step/i;

class BrowserPool {
  constructor() { this.slots = []; this.waiters = []; }

  async #launch() {
    const { chromium } = playwright();
    const opts = {
      headless: true,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
    };
    if (config.chromiumPath) return chromium.launch({ ...opts, executablePath: config.chromiumPath });
    // Prefer the full browser in new-headless mode: it behaves like desktop Chrome, whereas the
    // default headless shell is a distinct, easily fingerprinted build. Fall back if it isn't installed.
    try { return await chromium.launch({ ...opts, channel: 'chromium' }); } catch { return chromium.launch(opts); }
  }

  #wakeAll() {
    const ws = this.waiters; this.waiters = [];
    for (const w of ws) w();
  }

  async acquire() {
    for (;;) {
      // Drop dead browsers.
      this.slots = this.slots.filter((s) => s.browser?.isConnected() || s.launching);
      let slot = this.slots
        .filter((s) => !s.launching && !s.retiring && s.active < config.maxPagesPerBrowser)
        .sort((a, b) => a.active - b.active)[0];
      if (!slot && this.slots.length < config.browserPoolSize) {
        slot = { browser: null, active: 0, used: 0, launching: true, major: 0, version: '' };
        this.slots.push(slot);
        try {
          slot.browser = await this.#launch();
          slot.version = slot.browser.version();
          slot.major = parseInt(slot.version, 10) || 0;
          setChromeMajor(slot.major);
        } catch (e) {
          const i = this.slots.indexOf(slot);
          if (i >= 0) this.slots.splice(i, 1);
          throw e;
        } finally {
          slot.launching = false;
          this.#wakeAll(); // others queued behind this launch can share the new browser (or retry)
        }
      }
      if (slot) {
        slot.active++; slot.used++;
        if (slot.used >= RECYCLE_AFTER) slot.retiring = true;
        return slot;
      }
      await new Promise((r) => this.waiters.push(r));
    }
  }

  release(slot) {
    slot.active--;
    if (slot.retiring && slot.active === 0) {
      slot.browser.close().catch(() => {});
      const i = this.slots.indexOf(slot); // may already be gone if the browser crashed
      if (i >= 0) this.slots.splice(i, 1);
    }
    this.#wakeAll();
  }

  async close() {
    await Promise.all(this.slots.map((s) => s.browser?.close().catch(() => {})));
    this.slots = [];
    this.#wakeAll();
  }
}

export const pool = new BrowserPool();

/**
 * Render a page.
 * @param {object} o  { url, device, country, proxyUrl, timeoutMs, extraHeaders, cookies, waitForSelector, wait,
 *                      scroll, actions, screenshot, blockResources, allowPrivate, signal }
 * @returns {{status, headers, body:Buffer, finalUrl, screenshot?:Buffer, cookies}}
 */
export async function renderPage(o) {
  const slot = await pool.acquire();
  let context;
  const onAbort = () => { context?.close().catch(() => {}); };
  try {
    if (o.signal?.aborted) throw new Error('aborted');
    // The identity must match the real browser version, or UA and client hints disagree.
    const profile = browserProfile({ device: o.device, country: o.country, major: slot.major || undefined, fullVersion: slot.version || undefined });
    const ctxOpts = {
      userAgent: profile.userAgent,
      locale: profile.acceptLanguage.split(',')[0],
      viewport: profile.mobile ? { width: 412, height: 915 } : { width: 1366, height: 900 },
      deviceScaleFactor: profile.mobile ? 2.625 : 1,
      isMobile: profile.mobile,
      hasTouch: profile.mobile,
      ignoreHTTPSErrors: config.insecureTls,
      javaScriptEnabled: true,
    };
    if (o.proxyUrl) {
      const u = new URL(o.proxyUrl);
      ctxOpts.proxy = { server: `${u.protocol}//${u.host}` };
      if (u.username) {
        ctxOpts.proxy.username = decodeURIComponent(u.username);
        ctxOpts.proxy.password = decodeURIComponent(u.password);
      }
    }
    context = await slot.browser.newContext(ctxOpts);
    o.signal?.addEventListener('abort', onAbort, { once: true });
    await context.addInitScript(STEALTH);
    if (o.cookies?.length) await context.addCookies(o.cookies).catch(() => {});

    const targetHost = new URL(o.url).hostname;
    const extra = lowerKeys(o.extraHeaders || {});
    const hasExtra = Object.keys(extra).length > 0;
    const checked = new Map(); // hostname -> Promise<boolean allowed>
    await context.route('**/*', async (route) => {
      const req = route.request();
      if (o.blockResources && BLOCKABLE.has(req.resourceType())) return route.abort();
      let host;
      try { host = new URL(req.url()).hostname; } catch { return route.abort(); }
      if (!/^https?:/.test(req.url())) return route.continue();
      if (!o.allowPrivate) {
        if (!checked.has(host)) checked.set(host, assertPublicUrl(req.url()).then(() => true, () => false));
        if (!(await checked.get(host))) return route.abort('blockedbyclient');
      }
      // Caller-supplied headers go to the target site only, never to third-party hosts on the page.
      if (hasExtra && host === targetHost) return route.continue({ headers: { ...req.headers(), ...extra } });
      return route.continue();
    });

    const page = await context.newPage();
    // Full identity override: UA string, sec-ch-ua* headers, navigator.userAgentData and navigator.platform.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: profile.userAgent,
      acceptLanguage: profile.languages, // not the header form: Chrome appends its own q-weights
      platform: profile.navPlatform,
      userAgentMetadata: profile.metadata,
    });

    const deadline = Date.now() + o.timeoutMs;
    const left = () => Math.max(1000, deadline - Date.now());

    let response = await page.goto(o.url, { waitUntil: 'domcontentloaded', timeout: left() });
    // Give client-side frameworks a chance to settle without waiting forever on long-polling.
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, left()) }).catch(() => {});

    // JavaScript challenges (e.g. Cloudflare's interstitial) often clear by themselves in a real browser.
    for (let i = 0; i < 4 && left() > 6000; i++) {
      const title = await page.title().catch(() => '');
      if (!CHALLENGE_TITLE.test(title)) break;
      const nav = await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => null);
      if (nav) {
        response = nav;
        await page.waitForLoadState('networkidle', { timeout: Math.min(4000, left()) }).catch(() => {});
      }
    }

    if (o.waitForSelector) await page.waitForSelector(o.waitForSelector, { timeout: Math.min(left(), 15_000) });
    if (o.actions?.length) await runActions(page, o.actions, left);
    if (o.scroll) await autoScroll(page, o.scroll, left);
    if (o.wait) await page.waitForTimeout(Math.min(o.wait, left()));

    const headers = response ? await response.allHeaders().catch(() => ({})) : {};
    for (const h of ['content-encoding', 'content-length', 'transfer-encoding']) delete headers[h];
    // Non-HTML documents (JSON APIs, XML) come back as-is rather than wrapped in Chrome's viewer markup.
    const originalType = headers['content-type'] || '';
    let body;
    if (response && originalType && !/html/i.test(originalType) && !o.actions?.length && page.url() === response.url()) {
      body = await response.body().catch(() => null);
    }
    if (!body) {
      body = Buffer.from(await page.content(), 'utf8');
      headers['content-type'] = 'text/html; charset=utf-8';
    }
    const screenshot = o.screenshot
      ? await page.screenshot({ fullPage: o.screenshot === 'full', type: 'png', timeout: left() })
      : undefined;
    const cookies = await context.cookies().catch(() => []);
    return {
      status: response ? response.status() : 200,
      headers,
      body,
      finalUrl: page.url(),
      screenshot,
      cookies,
    };
  } catch (e) {
    if (o.signal?.aborted) throw new Error('aborted');
    throw e;
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
    if (context) await context.close().catch(() => {});
    pool.release(slot);
  }
}

function lowerKeys(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

/**
 * Supported actions (array, run in order):
 *   { "click": "css" } { "fill": ["css", "text"] } { "press": "Enter" } { "type": ["css", "text"] }
 *   { "wait": 1500 } { "wait_for": "css" } { "scroll": 2000 | "bottom" } { "select": ["css", "value"] }
 *   { "hover": "css" } { "evaluate": "js expression" }
 */
async function runActions(page, actions, left) {
  for (const a of actions) {
    const t = { timeout: Math.min(left(), 15_000) };
    if (a.click) await page.click(a.click, t);
    else if (a.fill) await page.fill(a.fill[0], String(a.fill[1]), t);
    else if (a.type) await page.locator(a.type[0]).pressSequentially(String(a.type[1]), { delay: 40, ...t });
    else if (a.press) await page.keyboard.press(a.press);
    else if (a.hover) await page.hover(a.hover, t);
    else if (a.select) await page.selectOption(a.select[0], String(a.select[1]), t);
    else if (a.wait) await page.waitForTimeout(Math.min(Number(a.wait), left()));
    else if (a.wait_for) await page.waitForSelector(a.wait_for, t);
    else if (a.scroll) await autoScroll(page, a.scroll === 'bottom' ? 10 : 1, left, a.scroll === 'bottom' ? null : Number(a.scroll));
    else if (a.evaluate) await page.evaluate(a.evaluate);
    else throw new Error(`Unknown action: ${JSON.stringify(a)}`);
  }
}

/** Scroll down `times` screens (or `px` once), waiting for lazy content between steps. */
async function autoScroll(page, times, left, px = null) {
  const n = Math.min(Number(times) || 1, 50);
  for (let i = 0; i < n && left() > 1500; i++) {
    const before = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.evaluate((d) => window.scrollBy(0, d ?? window.innerHeight * 0.9), px);
    await page.waitForTimeout(600);
    const after = await page.evaluate(() => document.documentElement.scrollHeight);
    const atBottom = await page.evaluate(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2);
    if (px === null && atBottom && after === before) break;
  }
}
