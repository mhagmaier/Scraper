# trawl

A self-hosted scraping API. Send it a URL; it fetches the page through rotating proxies with realistic browser
headers, detects anti-bot blocks and CAPTCHA walls, retries on fresh proxies, escalates to a headless browser and
higher proxy tiers when needed, and returns the HTML (or text, markdown, JSON, extracted fields, or a screenshot).

Use it three ways: as an HTTP API, as a CLI, or as a Node library.

## Setup

```bash
npm install
npm i playwright && npx playwright install chromium   # only needed for render / screenshots / escalation
cp proxies.example.txt proxies.txt                      # optional; without it requests go out directly
API_TOKEN=change-me npm start                           # listens on :8080
```

Or with Docker:

```bash
docker build -t trawl .
docker run -p 8080:8080 -e API_TOKEN=change-me -v $PWD/proxies.txt:/app/proxies.txt trawl
```

Requires Node 22.19+.

## HTTP API

Authenticate with `Authorization: Bearer <API_TOKEN>` or `?token=<API_TOKEN>` (open if `API_TOKEN` is unset).

### `GET /scrape`

```bash
curl -H "Authorization: Bearer change-me" "http://localhost:8080/scrape?url=https://example.com"
curl "http://localhost:8080/scrape?token=change-me&url=https://example.com&render=true&output=markdown"
```

The response is the target's body with the target's status code. Metadata is in headers:
`x-trawl-status`, `x-trawl-final-url`, `x-trawl-attempts`, `x-trawl-render`, `x-trawl-tier`, `x-trawl-elapsed-ms`.

### `POST /scrape`

Same parameters as a JSON body (handy for `extract` and `actions`):

```bash
curl -X POST localhost:8080/scrape -H "Authorization: Bearer change-me" -H "content-type: application/json" -d '{
  "url": "https://quotes.toscrape.com/js/",
  "render": true,
  "extract": { "quotes": { "selector": ".quote", "all": true,
                "fields": { "text": ".text", "author": ".author" } } }
}'
```

**Forward mode:** put the params in the query string and the body is sent to the target as-is:

```bash
curl -X POST "localhost:8080/scrape?token=change-me&url=https://httpbin.org/post" -H "content-type: application/json" -d '{"a":1}'
```

### Parameters

| Parameter | Description |
|---|---|
| `url` | Target URL (required). |
| `render` | `true` to load the page in headless Chromium and run its JavaScript. |
| `premium` / `ultra_premium` | Use the `premium` / `ultra` proxy tier. |
| `country_code` | Two-letter country; picks proxies tagged for it, or fills `{country}` in templated proxies. |
| `device_type` | `desktop` (default) or `mobile` (UA, viewport, touch). |
| `session_number` | Sticky session: same proxy and cookie jar across calls for 15 minutes. |
| `output` | `raw` (default, the bytes as served), `html`, `text`, `markdown`, `json` (auto-parsed: title, meta, OpenGraph, JSON-LD, headings, links, images, tables). `autoparse=true` is an alias for `output=json`. |
| `extract` | CSS extraction rules (see below). With `output=raw` the response is the extracted JSON. |
| `wait_for_selector` | Wait for a CSS selector before capturing (implies render). |
| `wait` | Extra milliseconds to wait after load (render). |
| `scroll` | Scroll down N screens to trigger lazy loading (implies render). |
| `actions` | Browser steps, run in order (implies render): `{"click":"css"}`, `{"fill":["css","text"]}`, `{"type":["css","text"]}`, `{"press":"Enter"}`, `{"hover":"css"}`, `{"select":["css","value"]}`, `{"wait":1000}`, `{"wait_for":"css"}`, `{"scroll":1500}` or `{"scroll":"bottom"}`, `{"evaluate":"js"}`. |
| `screenshot` | `true` (viewport) or `full` (implies render). Returns `image/png` unless `output` or `json_response` is set. |
| `block_resources` | Skip images, fonts and media while rendering (default `true`, `false` when taking a screenshot). |
| `method`, `body`, `headers` | HTTP method, request body and extra headers (JSON object) to send to the target. |
| `keep_headers` | `true` to forward your own request headers to the target. |
| `retries` | Extra attempts after the first (default 4, max 10). |
| `timeout` | Total time budget in ms (default 70000). |
| `escalate` | `false` disables automatic escalation (see below). |
| `json_response` | `true` returns a JSON envelope: `status`, `headers`, `body`, `data`, `finalUrl`, `attempts`, `screenshot` (base64)... |

### Extract rules

```json
{
  "title":  "h1",
  "price":  { "selector": ".price", "attr": "data-value" },
  "links":  { "selector": "a", "attr": "href", "all": true },
  "body":   { "selector": "#main", "type": "html" },
  "items":  { "selector": ".card", "all": true,
              "fields": { "name": "h3", "url": { "selector": "a", "attr": "href" } } }
}
```

URLs in `href`/`src` are made absolute. Text ignores inline `<script>`/`<style>`.

Example, an Amazon product page (works over plain HTTP, no `render` needed):

```bash
curl -X POST localhost:8080/scrape -H "Authorization: Bearer change-me" -H "content-type: application/json" -d '{
  "url": "https://www.amazon.com/dp/B09B8V1LZ3",
  "extract": {
    "title": "#productTitle",
    "price": ".a-price .a-offscreen",
    "rating": "#acrPopover .a-icon-alt",
    "reviews": "#acrCustomerReviewText",
    "availability": "#availability",
    "brand": "#bylineInfo",
    "bullets": { "selector": "#feature-bullets li span.a-list-item", "all": true },
    "image": { "selector": "#landingImage", "attr": "src" },
    "asin": { "selector": "#ASIN", "attr": "value" }
  }
}'
```

### Async jobs

```bash
# one URL
curl -X POST localhost:8080/jobs -H "Authorization: Bearer change-me" -H "content-type: application/json" \
  -d '{"url":"https://example.com","output":"markdown","callback_url":"https://your.app/hook"}'
# batch: shared params apply to every URL
curl -X POST localhost:8080/jobs ... -d '{"urls":["https://a.com","https://b.com"],"render":true}'
```

- `GET /jobs/:id`: status (`queued`, `running`, `finished`, `failed`, `cancelled`) and the result envelope.
- `GET /jobs/:id/result`: the raw result body, as `/scrape` would return it.
- `DELETE /jobs/:id`: cancel.
- If `callback_url` is set, the finished job is POSTed there as JSON (retried up to 5 times on 5xx or 429).

Jobs live in memory and expire `JOB_TTL_MIN` minutes after finishing.

### Other endpoints

- `GET /health`: liveness check, no auth.
- `GET /stats`: in-flight count, job counts, browser pool, per-proxy success/failure, cooldowns and domain bans.

## How a request is handled

1. Validate params, refuse private/loopback/metadata addresses (SSRF guard, checked on every redirect hop and every
   browser sub-request).
2. Pick a proxy: matching tier and country, not cooling down, not banned for this domain, weighted by success rate.
   Sticky sessions reuse their proxy.
3. Fetch with one coherent, current Chrome identity (UA, `sec-ch-ua*`, `sec-fetch-*`, `accept-language` matched to
   the country), following redirects with a cookie jar. Credentials you attach (`Authorization`, `Cookie`) are not
   forwarded if the site redirects to another origin. In the browser the same identity is applied to the UA string,
   client hints, `navigator.platform` and `navigator.userAgentData`, using the real Chromium version.
4. Classify the response. Real answers (2xx/3xx, plus 404 and other final 4xx) are returned. Blocks (403/429/503 from
   WAFs, Cloudflare/DataDome/PerimeterX/Imperva/Akamai block pages, Google "unusual traffic", Amazon's robot check and
   "continue shopping" interstitial, CAPTCHA walls) bench that proxy for the domain for 10 minutes. Network failures
   put the proxy on an exponential cooldown. The detector only matches the block pages themselves, not the vendor
   scripts those services inject into pages they let through.
5. Retry on a different proxy with backoff, **starting clean**: cookies set by a blocked response are discarded, so
   a flagged session is never replayed. After two blocks at the same level it **escalates**: first to the headless
   browser (skipped if no browser is installed), then up the proxy tiers (`datacenter` → `premium` → `ultra`) if you
   have them.
6. If every attempt fails: `502` (or `504` on timeout) with a JSON `trail` of each attempt.

## Proxies

`proxies.txt`, one per line:

```
http://user:pass@203.0.113.10:8000    tier=datacenter country=us
203.0.113.11:8000:user:pass            tier=datacenter country=de
http://cust-cc-{country}-sess-{session}:PASS@gate.residential.example:7777   tier=premium
```

`{session}` and `{country}` are filled in per request, which is how most residential and unblocker providers take
sticky sessions and geotargeting. A line containing `{session}`, or tagged `rotating=true`, is treated as a rotating
gateway (one address, many exit IPs): it is never benched for a domain, and each retry gets a new exit.
HTTP(S) proxies only. Set `PROXIES_FILE` to load from elsewhere.

## CLI

```bash
npx trawl https://example.com --output markdown
npx trawl https://quotes.toscrape.com/js/ --render --extract '{"q":{"selector":".text","all":true}}'
npx trawl https://example.com --screenshot full -o page.png
npx trawl --help
```

Attempts are logged to stderr.

## Library

```js
import { scrape, ProxyPool } from 'trawl';

const r = await scrape({ url: 'https://example.com', render: true, output: 'markdown' });
console.log(r.status, r.attempts, r.body.toString());

// custom pool
const pool = new ProxyPool([{ url: 'http://u:p@1.2.3.4:8000', tier: 'premium', country: 'de' }]);
await scrape({ url: 'https://example.de', country_code: 'de', premium: true }, { pool });
```

## Configuration (env vars)

| Var | Default | |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | |
| `API_TOKEN` | unset | Required token for the HTTP API. |
| `PROXIES_FILE` | `./proxies.txt` | |
| `TIMEOUT_MS` | `70000` | Default total budget per scrape. |
| `ATTEMPT_TIMEOUT_MS` | `25000` | Per-attempt budget (renders get at least 40 s). |
| `MAX_RETRIES` | `4` | |
| `MAX_BODY_BYTES` | `20971520` | |
| `MAX_CONCURRENCY` | `50` | Server-wide in-flight scrapes; over it returns `429`. |
| `BROWSER_POOL_SIZE` | `2` | Chromium processes. |
| `MAX_PAGES_PER_BROWSER` | `6` | Concurrent pages per process. |
| `CHROMIUM_PATH` | | Use a specific Chromium binary. |
| `CHROME_MAJOR` | from installed Chromium | Chrome version to claim on plain-HTTP requests. A stale version is a bot signal; bump it as Chrome moves on. |
| `JOB_WORKERS` | `4` | Concurrent async jobs. |
| `JOB_TTL_MIN` | `60` | |
| `INSECURE_TLS` | `false` | Skip certificate checks on target sites. |
| `ALLOW_PRIVATE_TARGETS` | `false` | Allow localhost/LAN targets. |

## Tests

```bash
npm test
```

52 tests run against local fixtures: a target site with Cloudflare-style blocks, flagged-session cookies, redirects,
gzip, JS-rendered content and infinite scroll, plus fake good, banned and dead upstream proxies.

## Limits

- No CAPTCHA solving. Walls are detected and routed around by rotating proxies and escalating. Hard targets need
  good residential or unblocker proxies in the `premium`/`ultra` tiers.
- The browser identity covers the UA, client hints, `navigator.platform`, `navigator.webdriver` and the WebGL vendor,
  not advanced TLS/JA3 fingerprinting. Plain HTTP requests carry Node's TLS fingerprint.
- Async job results are held in memory until they expire, so a very large batch of big pages needs RAM to match.
- Jobs, sticky sessions and proxy health live in memory, in one process.
