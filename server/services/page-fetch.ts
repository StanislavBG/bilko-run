import * as https from 'node:https';
import * as http from 'node:http';
import * as dns from 'node:dns';
import { isIP } from 'node:net';
import type { LookupAddress, LookupOptions } from 'node:dns';
import type { RequestOptions } from 'node:https';

const MAX_FETCH_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15000;
const USER_AGENT = 'BilkoBot/1.0 (+https://bilko.run)';

export class SsrfError extends Error {
  readonly code = 'SSRF';
  constructor(message = 'Internal/private URLs are not allowed.') {
    super(message);
    this.name = 'SsrfError';
  }
}

function isPrivateV4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** True when ip is loopback, private, link-local, unspecified, CGNAT, ULA or IPv4-mapped private. Non-IPs count as private. */
export function isPrivateAddress(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, '').toLowerCase().split('%')[0];
  const fam = isIP(addr);
  if (fam === 4) return isPrivateV4(addr);
  if (fam !== 6) return true;
  if (addr === '::' || addr === '::1') return true;
  if (/^fe[89ab]/.test(addr)) return true; // fe80::/10
  if (/^f[cd]/.test(addr)) return true; // fc00::/7
  const mappedDotted = addr.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/) ?? addr.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) return isPrivateV4(mappedDotted[1]);
  const mappedHex = addr.match(/^(?:0*:)*:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

export function validatePublicUrl(raw: string): URL {
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP/HTTPS URLs allowed.');
  }
  const host = url.hostname.toLowerCase();
  // url.hostname wraps IPv6 literals in brackets (e.g. [::1]).
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    if (isPrivateAddress(bare)) throw new SsrfError();
  } else if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new SsrfError();
  }
  return url;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup wrapper used as the socket's lookup, so the address actually connected is the one checked. */
function safeLookup(hostname: string, options: LookupOptions, callback: LookupCb): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) { callback(err, options.all ? [] : '', undefined); return; }
    const list = addresses as LookupAddress[];
    if (!list.length || list.some(a => isPrivateAddress(a.address))) {
      callback(new SsrfError() as NodeJS.ErrnoException, options.all ? [] : '', undefined);
      return;
    }
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

type Hop = { redirect: URL } | { body: string };

function fetchOnce(url: URL): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    const protocol = url.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (e: Error) => { if (!settled) { settled = true; reject(e); } };
    const options: RequestOptions = { headers: { 'User-Agent': USER_AGENT }, timeout: TIMEOUT_MS, lookup: safeLookup };
    const req = protocol.get(
      url.toString(),
      options,
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          let next: URL;
          try {
            next = validatePublicUrl(new URL(res.headers.location, url.toString()).toString());
          } catch (e) { fail(e as Error); return; }
          settled = true;
          resolve({ redirect: next });
          return;
        }
        if (!status || status >= 400) {
          res.resume();
          fail(new Error(`HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (c: Buffer) => {
          if (settled) return;
          bytes += c.length;
          if (bytes > MAX_FETCH_BYTES) { fail(new Error('Page too large.')); req.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => { if (!settled) { settled = true; resolve({ body: Buffer.concat(chunks).toString('utf8') }); } });
        res.on('error', fail);
      },
    );
    req.on('error', fail);
    req.on('timeout', () => { fail(new Error('timeout')); req.destroy(); });
  });
}

export async function fetchPageBounded(parsedUrl: URL): Promise<string> {
  let url = validatePublicUrl(parsedUrl.toString());
  let html: string | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await fetchOnce(url);
    if ('body' in r) { html = r.body; break; }
    url = r.redirect;
  }
  if (html === undefined) throw new Error('Too many redirects.');
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 8000);
}
