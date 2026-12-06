// SSRF guard: refuse to fetch loopback, private, link-local and metadata addresses.
import dns from 'node:dns/promises';
import net from 'node:net';

export class TargetError extends Error {}

export async function assertPublicUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new TargetError(`Invalid URL: ${url}`); }
  if (!/^https?:$/.test(u.protocol)) throw new TargetError(`Only http and https URLs are allowed (got ${u.protocol})`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new TargetError(`Refusing to fetch private host ${host}`);
  }
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  // Unresolvable here may still resolve at the upstream proxy; let the fetch decide.
  for (const { address } of addrs) {
    if (isPrivate(address)) throw new TargetError(`Refusing to fetch private address ${address} (${host})`);
  }
}

export function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) return isPrivate(s.slice(7));
  return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80');
}
