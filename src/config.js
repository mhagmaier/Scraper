// Configuration. Everything can be overridden with environment variables.
import path from 'node:path';

const env = process.env;
const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export const config = {
  port: int(env.PORT, 8080),
  host: env.HOST || '0.0.0.0',
  apiToken: env.API_TOKEN || '',              // if set, HTTP API requires ?token= or Authorization: Bearer
  proxiesFile: env.PROXIES_FILE || path.resolve('proxies.txt'),

  timeoutMs: int(env.TIMEOUT_MS, 70_000),     // total budget for one scrape incl. retries
  attemptTimeoutMs: int(env.ATTEMPT_TIMEOUT_MS, 25_000),
  maxRetries: int(env.MAX_RETRIES, 4),        // extra attempts after the first
  maxBodyBytes: int(env.MAX_BODY_BYTES, 20 * 1024 * 1024),
  insecureTls: bool(env.INSECURE_TLS, false),   // skip certificate checks on target sites
  allowPrivateTargets: bool(env.ALLOW_PRIVATE_TARGETS, false), // block localhost/LAN targets by default

  browserPoolSize: int(env.BROWSER_POOL_SIZE, 2),
  maxPagesPerBrowser: int(env.MAX_PAGES_PER_BROWSER, 6),
  chromiumPath: env.CHROMIUM_PATH || '',

  maxConcurrency: int(env.MAX_CONCURRENCY, 50), // server-wide in-flight scrapes
  jobWorkers: int(env.JOB_WORKERS, 4),
  jobTtlMs: int(env.JOB_TTL_MIN, 60) * 60_000,
};
