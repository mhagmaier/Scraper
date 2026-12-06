import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTarget } from './helpers.js';

process.env.ALLOW_PRIVATE_TARGETS = 'true';
process.env.API_TOKEN = 'secret';
process.env.PROXIES_FILE = '/nonexistent';
const { buildServer } = await import('../src/server.js');

let T, app;
const auth = { authorization: 'Bearer secret' };
before(async () => { T = await startTarget(); app = buildServer({ logger: false }); await app.ready(); });
after(async () => { await app.close(); await T.close(); });

test('rejects missing or wrong token; /health is open', async () => {
  assert.equal((await app.inject({ url: `/scrape?url=${T.url}/ok` })).statusCode, 401);
  assert.equal((await app.inject({ url: `/scrape?url=${T.url}/ok&token=nope` })).statusCode, 401);
  assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
});

test('GET /scrape returns origin body, status and meta headers', async () => {
  const r = await app.inject({ url: `/scrape?token=secret&url=${encodeURIComponent(`${T.url}/ok`)}` });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<h1>Hello/);
  assert.equal(r.headers['x-trawl-attempts'], '1');
  assert.equal(r.headers['x-trawl-status'], '200');
  assert.match(r.headers['content-type'], /text\/html/);
});

test('origin 404 passes through', async () => {
  const r = await app.inject({ url: `/scrape?url=${T.url}/nope`, headers: auth });
  assert.equal(r.statusCode, 404);
});

test('POST /scrape with JSON params, extract rules return JSON', async () => {
  const r = await app.inject({ method: 'POST', url: '/scrape', headers: auth, payload: { url: `${T.url}/ok`, extract: { title: 'h1' } } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { title: 'Hello' });
});

test('json_response envelope', async () => {
  const r = await app.inject({ url: `/scrape?url=${T.url}/ok&output=markdown&json_response=true`, headers: auth });
  const j = r.json();
  assert.equal(j.status, 200);
  assert.match(j.body, /# Hello/);
  assert.equal(j.attempts, 1);
});

test('forward mode: raw body POSTed to the target', async () => {
  const r = await app.inject({ method: 'POST', url: `/scrape?url=${T.url}/post`, headers: { ...auth, 'content-type': 'text/plain' }, payload: 'hello=world' });
  const j = r.json();
  assert.equal(j.method, 'POST');
  assert.equal(j.body, 'hello=world');
  assert.equal(j.ct, 'text/plain');
});

test('keep_headers forwards caller headers but not our auth', async () => {
  const r = await app.inject({ url: `/scrape?url=${T.url}/headers&keep_headers=true`, headers: { ...auth, 'x-custom': 'abc', 'user-agent': 'my-agent' } });
  const h = r.json();
  assert.equal(h['x-custom'], 'abc');
  assert.equal(h['user-agent'], 'my-agent');
  assert.equal(h.authorization, undefined);
});

test('failed scrape returns JSON error with attempt trail', async () => {
  const r = await app.inject({ url: `/scrape?url=${T.url}/challenge&retries=1&escalate=false`, headers: auth });
  assert.equal(r.statusCode, 502);
  const j = r.json();
  assert.match(j.error, /blocking/);
  assert.equal(j.trail.length, 2);
});

test('bad params give 400', async () => {
  const r = await app.inject({ url: '/scrape?url=notaurl', headers: auth });
  assert.equal(r.statusCode, 400);
});

test('async job with webhook callback', async () => {
  let received;
  const hook = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { received = JSON.parse(b); res.end('ok'); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  try {
    const sub = await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload: { url: `${T.url}/ok`, output: 'json', callback_url: `http://127.0.0.1:${hook.address().port}/cb` } });
    assert.equal(sub.statusCode, 202);
    const { id, status } = sub.json();
    assert.ok(['queued', 'running'].includes(status));
    let job;
    for (let i = 0; i < 50; i++) {
      job = (await app.inject({ url: `/jobs/${id}`, headers: auth })).json();
      if (job.status === 'finished' && job.callback) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'finished');
    assert.equal(job.response.data.title, 'Fixture');
    assert.equal(job.callback.status, 200);
    assert.equal(received.id, id);
    assert.equal(received.response.data.title, 'Fixture');
    const raw = await app.inject({ url: `/jobs/${id}/result`, headers: auth });
    assert.equal(raw.json().title, 'Fixture');
  } finally { hook.close(); }
});

test('batch jobs', async () => {
  const sub = await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload: { urls: [`${T.url}/ok`, `${T.url}/json`, `${T.url}/gone`] } });
  assert.equal(sub.statusCode, 202);
  const ids = sub.json().map((j) => j.id);
  assert.equal(ids.length, 3);
  const done = async (id) => {
    for (let i = 0; i < 50; i++) {
      const j = (await app.inject({ url: `/jobs/${id}`, headers: auth })).json();
      if (j.status !== 'queued' && j.status !== 'running') return j;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const results = await Promise.all(ids.map(done));
  assert.deepEqual(results.map((j) => j.response.status), [200, 200, 404]);
});

test('/stats', async () => {
  const s = (await app.inject({ url: '/stats', headers: auth })).json();
  assert.equal(typeof s.inflight, 'number');
  assert.ok(s.jobs.finished >= 1);
});

// ---- regressions from code review ----
test('an unauthenticated request never reaches the target', async () => {
  let hits = 0;
  const spy = http.createServer((req, res) => { hits++; res.end('x'); });
  await new Promise((r) => spy.listen(0, '127.0.0.1', r));
  try {
    const r = await app.inject({ url: `/scrape?url=http://127.0.0.1:${spy.address().port}/` });
    assert.equal(r.statusCode, 401);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hits, 0);
  } finally { spy.close(); }
});

test('over a real socket: request completes, and a client hang-up cancels the scrape', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  // 1. A normal request must not be aborted by its own request stream closing.
  const ok = await fetch(`http://127.0.0.1:${port}/scrape?token=secret&url=${encodeURIComponent(`${T.url}/slow?ms=700`)}`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'slow');
  assert.equal(ok.headers.get('x-trawl-final-url'), `${T.url}/slow?ms=700`);
  // 2. Hang up mid-scrape: in-flight count must drop back to zero well before the 8s target would answer.
  const ac = new AbortController();
  const pending = fetch(`http://127.0.0.1:${port}/scrape?token=secret&url=${encodeURIComponent(`${T.url}/slow?ms=8000`)}`, { signal: ac.signal }).catch(() => null);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await app.inject({ url: '/stats', headers: auth })).json().inflight, 1);
  ac.abort(); await pending;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await app.inject({ url: '/stats', headers: auth })).json().inflight, 0);
});

test('forward mode accepts arbitrary content types', async () => {
  const r = await app.inject({ method: 'POST', url: `/scrape?url=${T.url}/post`, headers: { ...auth, 'content-type': 'application/xml' }, payload: '<a>1</a>' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().body, '<a>1</a>');
  assert.equal(r.json().ct, 'application/xml');
});
