// Realistic, internally consistent Chrome identities, shared by the plain-HTTP path
// (request headers) and the headless browser (UA string + client-hint metadata).

// Chrome's current major version. A stale UA is itself a bot signal, so this is taken from
// CHROME_MAJOR if set, else from the installed headless Chromium once it has launched
// (see render.js), else from this fallback. Bump the fallback when you upgrade.
let chromeMajor = parseInt(process.env.CHROME_MAJOR || '', 10) || 158;
const pinned = Boolean(process.env.CHROME_MAJOR);
export function setChromeMajor(v) { if (!pinned && v > 0) chromeMajor = v; }
export function getChromeMajor() { return chromeMajor; }

const PLATFORMS = {
  windows: {
    uaOs: 'Windows NT 10.0; Win64; x64', chPlatform: 'Windows', navPlatform: 'Win32',
    platformVersion: '15.0.0', architecture: 'x86', bitness: '64', mobile: false, model: '',
  },
  mac: {
    uaOs: 'Macintosh; Intel Mac OS X 10_15_7', chPlatform: 'macOS', navPlatform: 'MacIntel',
    platformVersion: '14.6.1', architecture: 'arm', bitness: '64', mobile: false, model: '',
  },
  android: {
    uaOs: 'Linux; Android 10; K', chPlatform: 'Android', navPlatform: 'Linux armv81',
    platformVersion: '14.0.0', architecture: '', bitness: '', mobile: true, model: 'Pixel 8',
  },
};

const LANG_BY_COUNTRY = {
  us: 'en-US,en;q=0.9', gb: 'en-GB,en;q=0.9', ca: 'en-CA,en;q=0.9,fr-CA;q=0.8', au: 'en-AU,en;q=0.9',
  de: 'de-DE,de;q=0.9,en;q=0.8', fr: 'fr-FR,fr;q=0.9,en;q=0.8', es: 'es-ES,es;q=0.9,en;q=0.8',
  it: 'it-IT,it;q=0.9,en;q=0.8', nl: 'nl-NL,nl;q=0.9,en;q=0.8', br: 'pt-BR,pt;q=0.9,en;q=0.8',
  mx: 'es-MX,es;q=0.9,en;q=0.8', jp: 'ja-JP,ja;q=0.9,en;q=0.8', in: 'en-IN,en;q=0.9,hi;q=0.8',
};

// Chrome permutes brand order and the GREASE brand per major version; any fixed plausible order is fine.
function brands(major, full) {
  const v = full ? (typeof full === 'string' ? full : `${major}.0.0.0`) : String(major);
  return [
    { brand: 'Chromium', version: v },
    { brand: 'Google Chrome', version: v },
    { brand: 'Not.A/Brand', version: full ? '24.0.0.0' : '24' },
  ];
}

/**
 * A fresh browser identity.
 * @returns {{ userAgent, headers, mobile, acceptLanguage, languages, navPlatform, metadata }}
 *   headers:  what to send on a plain HTTP navigation
 *   metadata: userAgentMetadata for CDP Emulation.setUserAgentOverride
 */
export function browserProfile({ device = 'desktop', country, major = chromeMajor, fullVersion } = {}) {
  const key = device === 'mobile' ? 'android' : Math.random() < 0.7 ? 'windows' : 'mac';
  const pf = PLATFORMS[key];
  const userAgent = `Mozilla/5.0 (${pf.uaOs}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${pf.mobile ? 'Mobile ' : ''}Safari/537.36`;
  const acceptLanguage = LANG_BY_COUNTRY[country] || 'en-US,en;q=0.9';
  const headers = {
    'sec-ch-ua': brands(major).map((b) => `"${b.brand}";v="${b.version}"`).join(', '),
    'sec-ch-ua-mobile': pf.mobile ? '?1' : '?0',
    'sec-ch-ua-platform': `"${pf.chPlatform}"`,
    'upgrade-insecure-requests': '1',
    'user-agent': userAgent,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'sec-fetch-site': 'none',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-user': '?1',
    'sec-fetch-dest': 'document',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'accept-language': acceptLanguage,
  };
  return {
    userAgent,
    headers,
    mobile: pf.mobile,
    acceptLanguage,
    // Bare list for the browser, which adds the q-weights itself ("en-US,en" -> "en-US,en;q=0.9").
    languages: acceptLanguage.replace(/;q=[\d.]+/g, ''),
    navPlatform: pf.navPlatform,
    metadata: {
      brands: brands(major),
      // The full build number when known (a real browser), so it agrees with what the browser itself reports.
      fullVersionList: brands(major, fullVersion || true),
      platform: pf.chPlatform,
      platformVersion: pf.platformVersion,
      architecture: pf.architecture,
      model: pf.model,
      mobile: pf.mobile,
      bitness: pf.bitness,
      wow64: false,
    },
  };
}
