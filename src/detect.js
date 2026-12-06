// Decide whether a response is a real page or an anti-bot block / CAPTCHA wall.
//
// Markers must only match the block page itself. Vendors also inject scripts into the pages they
// let through (Cloudflare's /cdn-cgi/challenge-platform/ loader, Imperva's _Incapsula_Resource,
// PerimeterX and DataDome tags), so the mere presence of a vendor name proves nothing.

const BLOCK_STATUSES = new Set([403, 429, 503, 520, 521, 522, 523, 524, 525, 526]);

// Matched anywhere in the first 60 KB, whatever the page size.
const STRONG = [
  [/<title>\s*(just a moment|attention required!|pardon our interruption|robot check|access to this page has been denied|you have been blocked|are you a robot\??|security check(point)?|bot verification)/i, 'challenge title'],
  [/window\._cf_chl_opt|id=["']challenge-error-text["']|cf-browser-verification|id=["']cf-challenge-running["']/i, 'cloudflare challenge'],
  [/geo\.captcha-delivery\.com\/(captcha|interstitial)|var dd\s*=\s*\{[^}]*['"]rt['"]\s*:/i, 'datadome'],
  [/id=["']px-captcha["']|window\._pxAppId\s*=[^;]*;[\s\S]{0,400}(captcha|blockScript)/i, 'perimeterx'],
  // Not the "To discuss automated access to Amazon data" comment: Amazon prints it on every error
  // page, including genuine 404s for products that no longer exist.
  [/\/errors(_page)?\/validateCaptcha|Type the characters you see in this image|Enter the characters you see below/i, 'amazon robot check'],
  [/our systems have detected unusual traffic from your computer network|\/sorry\/index\?continue=/i, 'google unusual traffic'],
];

// Only count on small documents: real pages embed these too (login forms with reCAPTCHA, Imperva's
// loader script, Akamai error text quoted in a help article...).
const SMALL_PAGE = 20_000;
const WEAK = [
  [/_Incapsula_Resource|Incapsula incident ID/i, 'imperva'],
  [/<title>\s*access denied\s*<\/title>[\s\S]*(you don't have permission to access|reference\s*(&#35;|#))/i, 'akamai access denied'],
  [/class=["']g-recaptcha["']|class=["']h-captcha["']|hcaptcha\.com\/1\/api\.js|challenges\.cloudflare\.com\/turnstile/i, 'captcha wall'],
  [/distil_r_captcha|distilIdentificationBlock/i, 'distil'],
  // Amazon's soft interstitial: a near-empty page with a single "continue shopping" button.
  [/Click the button below to continue shopping/i, 'amazon interstitial'],
  [/<title>\s*Sorry! Something went wrong!\s*<\/title>/i, 'amazon error page'],
];

/**
 * @returns {{ blocked: boolean, reason?: string, retryable: boolean, proxyFault?: boolean }}
 * retryable=false means the target genuinely answered (e.g. 404) and retrying is pointless.
 * proxyFault=true means the upstream proxy, not the target, refused us.
 */
export function classify(status, body = '', headers = {}) {
  if (status === 407) return { blocked: false, reason: 'proxy authentication failed (407)', retryable: true, proxyFault: true };

  const text = typeof body === 'string' ? body : '';
  const head = text.slice(0, 60_000);
  const marker = findMarker(head, text.length);

  if (status >= 200 && status < 400) {
    if (marker) return { blocked: true, reason: `${marker} (HTTP ${status})`, retryable: true };
    return { blocked: false, retryable: false };
  }
  if (marker) return { blocked: true, reason: `${marker} (HTTP ${status})`, retryable: true };
  if (BLOCK_STATUSES.has(status)) {
    const server = String(headers.server || '').toLowerCase();
    return { blocked: true, reason: `HTTP ${status}${server ? ` from ${server}` : ''}`, retryable: true };
  }
  if (status >= 500) return { blocked: false, reason: `HTTP ${status}`, retryable: true };
  // Other 4xx (404, 410, 401, 400...) are final answers from the origin.
  return { blocked: false, retryable: false };
}

function findMarker(head, fullLength) {
  for (const [re, name] of STRONG) if (re.test(head)) return name;
  if (fullLength <= SMALL_PAGE) for (const [re, name] of WEAK) if (re.test(head)) return name;
  return null;
}
