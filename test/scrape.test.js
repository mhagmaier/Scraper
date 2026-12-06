import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { scrape, ScrapeError, ProxyPool, browserPool } from '../src/index.js';
import { classify } from '../src/detect.js';
import { startTarget, startProxy } from './helpers.js';

let T;
const direct = new ProxyPool([]);
const base = { allowPrivate: true, retries: 3 };

before(async () => { T = await startTarget(); });
after(async () => { await T.close(); await browserPool.close(); });

test('plain fetch returns origin body, status and headers', async () => {
  const r = await scrape({ ...base, url: `${T.url}/ok` }, { pool: direct });
  assert.equal(r.status, 200);
  assert.match(r.body.toString(), /<h1>Hello<\/h1>/);
  assert.equal(r.attempts, 1);
  assert.equal(r.tier, 'direct');
});

test('sends a realistic browser header set', async () => {
  const r = await scrape({ ...base, url: `${T.url}/headers`, country_code: undefined }, { pool: direct });
  const h = JSON.parse(r.body);
  assert.match(h['user-agent'], /Mozilla\/5\.0/);
  assert.ok(h['accept-language']);
  assert.ok(h.accept.includes('text/html'));
});

test('custom headers are forwarded', async () => {
  const r = await scrape({ ...base, url: `${T.url}/headers`, headers: { 'X-Test': 'yes', 'User-Agent': 'mine' } }, { pool: direct });
  const h = JSON.parse(r.body);
  assert.equal(h['x-test'], 'yes');
  assert.equal(h['user-agent'], 'mine');
});

test('follows redirects and carries cookies set on the way', async () => {
  const r = await scrape({ ...base, url: `${T.url}/redirect` }, { pool: direct });
  assert.equal(r.finalUrl, `${T.url}/cookie`);
  assert.match(r.body.toString(), /sid=abc123/);
});

test('decompresses gzip', async () => {
  const r = await scrape({ ...base, url: `${T.url}/gzip` }, { pool: direct });
  assert.equal(r.body.toString(), 'compressed hello');
});

test('404 is returned as-is without retries', async () => {
  const r = await scrape({ ...base, url: `${T.url}/missing` }, { pool: direct });
  assert.equal(r.status, 404);
  assert.equal(r.attempts, 1);
});

test('POST with JSON body is forwarded', async () => {
  const r = await scrape({ ...base, url: `${T.url}/post`, method: 'POST', body: { a: 1 } }, { pool: direct });
  const j = JSON.parse(r.body);
  assert.equal(j.method, 'POST');
  assert.equal(j.body, '{"a":1}');
  assert.equal(j.ct, 'application/json');
});

test('retries through blocks until the page comes through', async () => {
  const r = await scrape({ ...base, url: `${T.url}/flaky?key=k1&n=2`, escalate: false }, { pool: direct });
  assert.equal(r.status, 200);
  assert.equal(r.attempts, 3);
  assert.match(r.body.toString(), /passed after 3/);
  assert.equal(r.trail.filter((t) => t.blocked).length, 2);
});

test('gives up with 502 when the target always blocks', async () => {
  await assert.rejects(
    scrape({ ...base, url: `${T.url}/challenge`, retries: 2, escalate: false }, { pool: direct }),
    (e) => e instanceof ScrapeError && e.status === 502 && e.details.attempts === 3,
  );
});

test('escalates to the headless browser after repeated blocks', async () => {
  const r = await scrape({ ...base, url: `${T.url}/flaky?key=k2&n=2` }, { pool: direct });
  assert.equal(r.status, 200);
  assert.equal(r.render, true);
  assert.deepEqual(r.trail.map((t) => t.render), [false, false, true]);
});

test('timeouts are enforced', async () => {
  await assert.rejects(
    scrape({ ...base, url: `${T.url}/slow?ms=10000`, timeout: 3000, retries: 5 }, { pool: direct }),
    (e) => e instanceof ScrapeError && e.status === 504,
  );
});

test('blocks private targets unless allowed', async () => {
  await assert.rejects(scrape({ url: `${T.url}/ok`, allowPrivate: false }, { pool: direct }), (e) => e.status === 422);
  await assert.rejects(scrape({ url: 'http://169.254.169.254/latest/meta-data', allowPrivate: false }, { pool: direct }), (e) => e.status === 422);
  await assert.rejects(scrape({ url: 'file:///etc/passwd' }, { pool: direct }), (e) => e.status === 422);
});

test('rejects bad parameters with 400', async () => {
  await assert.rejects(scrape({}), (e) => e.status === 400);
  await assert.rejects(scrape({ url: 'nope' }), (e) => e.status === 400);
  await assert.rejects(scrape({ url: 'https://x.com', output: 'pdf' }), (e) => e.status === 400);
  await assert.rejects(scrape({ url: 'https://x.com', country_code: 'usa' }), (e) => e.status === 400);
});

test('geotargeting without matching proxies is a clear 400', async () => {
  await assert.rejects(scrape({ ...base, url: `${T.url}/ok`, country_code: 'de' }, { pool: direct }), (e) => e.status === 400 && /country=de/.test(e.message));
});

// ---- output formats ----
test('output=markdown', async () => {
  const r = await scrape({ ...base, url: `${T.url}/ok`, output: 'markdown' }, { pool: direct });
  assert.match(r.body.toString(), /^# Hello/m);
  assert.match(r.body.toString(), /\[A\]\(http:\/\/127\.0\.0\.1:\d+\/a\)/);
});

test('output=text', async () => {
  const r = await scrape({ ...base, url: `${T.url}/ok`, output: 'text' }, { pool: direct });
  assert.match(r.body.toString(), /Hello/);
  assert.doesNotMatch(r.body.toString(), /</);
});

test('output=json autoparses metadata, JSON-LD, links and tables', async () => {
  const r = await scrape({ ...base, url: `${T.url}/ok`, output: 'json' }, { pool: direct });
  assert.equal(r.data.title, 'Fixture');
  assert.equal(r.data.description, 'desc');
  assert.equal(r.data.jsonLd[0].name, 'Widget');
  assert.equal(r.data.links.length, 2);
  assert.deepEqual(r.data.tables[0], [['k', 'v'], ['x', '1']]);
});

test('extract rules', async () => {
  const r = await scrape({
    ...base, url: `${T.url}/ok`,
    extract: { title: 'h1', price: { selector: '.price', attr: 'data-v' }, items: { selector: '.item', all: true, fields: { name: 'span', href: { selector: 'a', attr: 'href' } } } },
  }, { pool: direct });
  assert.equal(r.data.title, 'Hello');
  assert.equal(r.data.price, '9.99');
  assert.equal(r.data.items.length, 2);
  assert.equal(r.data.items[1].name, 'two');
  assert.match(r.data.items[0].href, /\/a$/);
});

// ---- rendering ----
test('render executes JavaScript', async () => {
  const r = await scrape({ ...base, url: `${T.url}/js`, render: true, wait_for_selector: '.late' }, { pool: direct });
  assert.match(r.body.toString(), /rendered by js/);
  assert.equal(r.render, true);
});

test('render returns non-HTML documents untouched', async () => {
  const r = await scrape({ ...base, url: `${T.url}/json`, render: true }, { pool: direct });
  assert.equal(r.body.toString(), '{"a":1}');
});

test('render with actions and infinite scroll', async () => {
  const a = await scrape({ ...base, url: `${T.url}/form`, actions: [{ fill: ['#q', 'abc'] }, { click: '#go' }, { wait_for: '#out:not(:empty)' }] }, { pool: direct });
  assert.match(a.body.toString(), /you typed abc/);
  const s = await scrape({ ...base, url: `${T.url}/infinite`, scroll: 6, output: 'json', extract: { rows: { selector: '.row', all: true } } }, { pool: direct });
  assert.ok(s.data.extracted.rows.length > 20, `got ${s.data.extracted.rows.length} rows`);
});

test('screenshot returns a PNG', async () => {
  const r = await scrape({ ...base, url: `${T.url}/ok`, screenshot: true }, { pool: direct });
  assert.equal(r.screenshot.subarray(1, 4).toString(), 'PNG');
});

// ---- proxies ----
test('routes through an authenticated upstream proxy', async () => {
  const p = await startProxy('good');
  try {
    const pool = new ProxyPool([{ url: p.url }]);
    const r = await scrape({ ...base, url: `${T.url}/ok` }, { pool });
    assert.equal(r.status, 200);
    assert.equal(r.tier, 'datacenter');
    assert.equal(p.stats.hits, 1);
    assert.equal(p.stats.auths[0], 'Basic ' + Buffer.from('user:pass').toString('base64'));
  } finally { await p.close(); }
});

test('rotates away from banned and dead proxies, and remembers', async () => {
  const good = await startProxy('good');
  const banned = await startProxy('banned');
  const dead = await startProxy('dead');
  try {
    const pool = new ProxyPool([{ url: banned.url }, { url: dead.url }, { url: good.url }]);
    for (let i = 0; i < 4; i++) {
      const r = await scrape({ ...base, url: `${T.url}/ok`, escalate: false }, { pool });
      assert.equal(r.status, 200);
    }
    const stats = pool.stats();
    assert.equal(stats[2].fail, 0);
    assert.equal(stats[2].ok, 4);
    // Banned proxy is benched for this domain, so it is tried at most once.
    assert.ok(banned.stats.hits <= 1, `banned proxy hit ${banned.stats.hits} times`);
    assert.deepEqual(stats[0].bannedDomains, banned.stats.hits ? ['127.0.0.1'] : []);
  } finally { await Promise.all([good.close(), banned.close(), dead.close()]); }
});

test('sticky sessions reuse the same proxy and cookies', async () => {
  const a = await startProxy('good');
  const b = await startProxy('good');
  try {
    const pool = new ProxyPool([{ url: a.url }, { url: b.url }]);
    await scrape({ ...base, url: `${T.url}/redirect`, session_number: 7 }, { pool });
    for (let i = 0; i < 5; i++) {
      const r = await scrape({ ...base, url: `${T.url}/cookie`, session_number: 7 }, { pool });
      assert.match(r.body.toString(), /sid=abc123/);
    }
    assert.ok(a.stats.hits === 0 || b.stats.hits === 0, `hits split ${a.stats.hits}/${b.stats.hits}`);
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('premium tier and country selection', async () => {
  const dc = await startProxy('good');
  const prem = await startProxy('good');
  try {
    const pool = new ProxyPool([{ url: dc.url, country: 'us' }, { url: prem.url, tier: 'premium', country: 'de' }]);
    const r1 = await scrape({ ...base, url: `${T.url}/ok`, premium: true }, { pool });
    assert.equal(r1.tier, 'premium');
    const r2 = await scrape({ ...base, url: `${T.url}/ok`, country_code: 'de' }, { pool });
    assert.equal(r2.country, 'de'); // premium proxy stands in for datacenter when it's the only one in DE
    const r3 = await scrape({ ...base, url: `${T.url}/ok`, country_code: 'us' }, { pool });
    assert.equal(r3.tier, 'datacenter');
    assert.equal(prem.stats.hits, 2);
    assert.equal(dc.stats.hits, 1);
  } finally { await Promise.all([dc.close(), prem.close()]); }
});

test('proxy templates fill in {session} and {country}', () => {
  const pool = new ProxyPool([{ url: 'http://u-{country}-s-{session}:p@gate:1', tier: 'premium' }]);
  const a = pool.pick({ tier: 'premium', country: 'fr', session: 'x' });
  const b = pool.pick({ tier: 'premium', country: 'fr', session: 'x' });
  assert.match(a.url, /^http:\/\/u-fr-s-[0-9a-f]{12}:p@gate:1$/);
  assert.equal(a.url, b.url);
});

test('block detector', () => {
  assert.equal(classify(200, '<html><title>Just a moment...</title>').blocked, true);
  assert.equal(classify(200, '<html>Our systems have detected unusual traffic from your computer network').blocked, true);
  assert.equal(classify(200, '<html><title>Shop</title><div class="g-recaptcha"></div>' + 'x'.repeat(20000)).blocked, false);
  assert.equal(classify(200, '<html><title>Verify</title><div class="g-recaptcha"></div></html>').blocked, true);
  assert.equal(classify(429, '').blocked, true);
  assert.equal(classify(404, '').retryable, false);
  assert.equal(classify(500, '').retryable, true);
});

// ---- regressions from code review ----
import http from 'node:http';
import { CookieJar } from '../src/http.js';

test('detector does not flag pages that merely embed vendor scripts', () => {
  const big = 'x'.repeat(30_000);
  // Cloudflare injects this loader into pages it lets through.
  assert.equal(classify(200, `<html><title>Shop</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>${big}`).blocked, false);
  assert.equal(classify(200, `<html><title>Shop</title><script src="/_Incapsula_Resource?SWJIYLWA=1"></script>${big}`).blocked, false);
  assert.equal(classify(200, `<html><title>Shop</title><script src="https://client.perimeterx.net/PX123/main.min.js"></script>${big}`).blocked, false);
  // ...but the block pages themselves are caught.
  assert.equal(classify(200, '<html><body><iframe src="/_Incapsula_Resource?CWUDNSAI=9"></iframe>Request unsuccessful. Incapsula incident ID: 1</body></html>').blocked, true);
  assert.equal(classify(403, '<html><head><title>Access Denied</title></head><body>You don\'t have permission to access "x" on this server. Reference #18.1</body></html>').reason, 'akamai access denied (HTTP 403)');
  assert.equal(classify(200, '<html><body><form action="/errors/validateCaptcha">Enter the characters you see below</form></body></html>').blocked, true);
  // Amazon's genuine 404 carries the "automated access" comment too; it must stay a final answer.
  const amazon404 = classify(404, '<html><title>Page Not Found</title><!-- To discuss automated access to Amazon data please contact api-services-support@amazon.com. --></html>');
  assert.equal(amazon404.blocked, false); assert.equal(amazon404.retryable, false);
  assert.equal(classify(200, '<html><script>window._cf_chl_opt={}</script></html>').blocked, true);
  const v = classify(407, '');
  assert.equal(v.blocked, false); assert.equal(v.proxyFault, true);
});

test('rendered requests carry one consistent browser identity', async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<html><body><pre id="h">${JSON.stringify(req.headers)}</pre><script>
      navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'uaFullVersion']).then((he) => {
        document.body.dataset.nav = JSON.stringify({ ua: navigator.userAgent, platform: navigator.platform, wd: navigator.webdriver,
          brands: navigator.userAgentData.brands.map(b => b.brand), uaPlatform: navigator.userAgentData.platform, lang: navigator.language,
          full: he.uaFullVersion, list: he.fullVersionList });
      });
    </script></body></html>`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await scrape({ ...base, url: `http://127.0.0.1:${srv.address().port}/`, render: true, country_code: undefined, wait: 300,
      extract: { h: '#h', nav: { selector: 'body', attr: 'data-nav' } } }, { pool: direct });
    const h = JSON.parse(r.data.h); const nav = JSON.parse(r.data.nav);
    const major = /Chrome\/(\d+)/.exec(h['user-agent'])[1];
    assert.doesNotMatch(h['user-agent'] + h['sec-ch-ua'], /Headless/i);
    assert.match(h['sec-ch-ua'], new RegExp(`"Google Chrome";v="${major}"`));
    assert.equal(nav.ua, h['user-agent']);
    assert.equal(nav.wd, false);
    assert.ok(nav.brands.includes('Google Chrome') && !nav.brands.some((b) => /headless/i.test(b)));
    const win = /Windows/.test(nav.ua);
    assert.equal(nav.platform, win ? 'Win32' : 'MacIntel');
    assert.equal(h['sec-ch-ua-platform'], win ? '"Windows"' : '"macOS"');
    assert.equal(nav.uaPlatform, win ? 'Windows' : 'macOS');
    assert.equal(nav.lang, 'en-US');
    assert.equal(h['accept-language'], 'en-US,en;q=0.9'); // was "en-US,en;q=0.9;q=0.9"
    assert.equal(nav.list.find((x) => x.brand === 'Google Chrome').version, nav.full);
  } finally { srv.close(); }
});

test('plain-HTTP identity is consistent and current', async () => {
  const r = await scrape({ ...base, url: `${T.url}/headers`, device_type: 'mobile' }, { pool: direct });
  const h = JSON.parse(r.body);
  const major = /Chrome\/(\d+)/.exec(h['user-agent'])[1];
  assert.ok(Number(major) >= 150, `stale Chrome version ${major}`);
  assert.match(h['sec-ch-ua'], new RegExp(`v="${major}"`));
  assert.match(h['user-agent'], /Android.*Mobile Safari/);
  assert.equal(h['sec-ch-ua-mobile'], '?1');
  assert.equal(h['sec-ch-ua-platform'], '"Android"');
});

test('caller credentials are not forwarded across origins on redirect', async () => {
  let seen;
  const other = http.createServer((req, res) => { seen = req.headers; res.end('landed'); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const first = http.createServer((req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}/x` }); res.end(); });
  await new Promise((r) => first.listen(0, '127.0.0.1', r));
  try {
    const r = await scrape({ ...base, url: `http://127.0.0.1:${first.address().port}/`, headers: { Authorization: 'Bearer s3cret', Cookie: 'a=1', 'X-Keep': 'yes' } }, { pool: direct });
    assert.equal(r.body.toString(), 'landed');
    assert.equal(seen.authorization, undefined);
    assert.equal(seen.cookie, undefined);
    assert.equal(seen['x-keep'], 'yes');
  } finally { first.close(); other.close(); }
});

test('cookie jar honours expiry and refuses bare-TLD domains', () => {
  const jar = new CookieJar();
  jar.store('https://shop.example.com/', ['a=1; Path=/', 'b=2; Domain=example.com', 'evil=1; Domain=com']);
  assert.equal(jar.header('https://shop.example.com/x'), 'a=1; b=2');
  assert.equal(jar.header('https://other.com/'), '');
  jar.store('https://shop.example.com/', ['a=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'b=x; Domain=example.com; Max-Age=0']);
  assert.equal(jar.header('https://shop.example.com/x'), '');
});

test('rotating gateways are not benched or excluded after a block', () => {
  const pool = new ProxyPool([{ url: 'http://u-{session}:p@gate:1' }]);
  const a = pool.pick({ domain: 'x.com' });
  pool.report(a, { ok: false, banned: true, domain: 'x.com' });
  const b = pool.pick({ domain: 'x.com', exclude: new Set() });
  assert.equal(b.rotating, true);
  assert.notEqual(a.url, b.url); // new session id = new exit IP
  assert.deepEqual(pool.stats()[0].bannedDomains, []);
  // sticky session keeps its exit until it is blocked, then moves
  const s1 = pool.pick({ session: 's' }); const s2 = pool.pick({ session: 's' });
  assert.equal(s1.url, s2.url);
  pool.report(s2, { ok: false, banned: true, domain: 'x.com' });
  assert.notEqual(pool.pick({ session: 's' }).url, s1.url);
});

test('bad numbers and bad JSON are 400s, not silent failures', async () => {
  await assert.rejects(scrape({ url: 'https://x.com', retries: 'abc' }), (e) => e.status === 400);
  await assert.rejects(scrape({ url: 'https://x.com', timeout: 'soon' }), (e) => e.status === 400);
  await assert.rejects(scrape({ url: 'https://x.com', extract: '{oops' }), (e) => e.status === 400 && /extract/.test(e.message));
});

test('markdown keeps article headers and form-wrapped pages; extract ignores inline scripts', async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<html><body><form id="aspnet"><article><header><h1>Title</h1></header><p>Body text</p><span id="p">$5<script>var x=1</script><style>.a{}</style></span></article></form></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/`;
    const md = await scrape({ ...base, url, output: 'markdown' }, { pool: direct });
    assert.match(md.body.toString(), /# Title/);
    assert.match(md.body.toString(), /Body text/);
    const ex = await scrape({ ...base, url, extract: { p: '#p' } }, { pool: direct });
    assert.equal(ex.data.p, '$5');
  } finally { srv.close(); }
});

test('retries start clean: cookies from a blocked response are not replayed', async () => {
  const r = await scrape({ ...base, url: `${T.url}/taint?key=t1`, escalate: false }, { pool: direct });
  assert.equal(r.attempts, 2);
  assert.match(r.body.toString(), /clean retry passed/);
  // Same through the browser, and with a sticky session only the good cookie is remembered.
  const b = await scrape({ ...base, url: `${T.url}/taint?key=t2`, render: true, session_number: 'taint' }, { pool: direct });
  assert.equal(b.attempts, 2);
  const c = await scrape({ ...base, url: `${T.url}/cookie`, session_number: 'taint' }, { pool: direct });
  assert.match(c.body.toString(), /good=1/);
  assert.doesNotMatch(c.body.toString(), /flagged/);
});
