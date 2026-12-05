import { describe, it, expect } from 'vitest';
import { validatePublicUrl } from '../server/services/page-fetch.js';

describe('SSRF Protection', () => {
  it('allows public URLs', () => {
    expect(() => validatePublicUrl('https://stripe.com')).not.toThrow();
    expect(() => validatePublicUrl('https://example.com')).not.toThrow();
    expect(() => validatePublicUrl('http://github.com')).not.toThrow();
  });

  it('auto-prepends https for bare domains', () => {
    const url = validatePublicUrl('stripe.com');
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('stripe.com');
  });

  it('blocks localhost', () => {
    expect(() => validatePublicUrl('http://localhost')).toThrow(/not allowed/i);
    expect(() => validatePublicUrl('http://localhost:4000')).toThrow(/not allowed/i);
  });

  it('blocks 127.0.0.1', () => {
    expect(() => validatePublicUrl('http://127.0.0.1')).toThrow(/not allowed/i);
    expect(() => validatePublicUrl('http://127.0.0.1:8080')).toThrow(/not allowed/i);
  });

  it('blocks private IP ranges', () => {
    expect(() => validatePublicUrl('http://10.0.0.1')).toThrow(/not allowed/i);
    expect(() => validatePublicUrl('http://192.168.1.1')).toThrow(/not allowed/i);
    expect(() => validatePublicUrl('http://172.16.0.1')).toThrow(/not allowed/i);
  });

  it('blocks AWS metadata IP', () => {
    expect(() => validatePublicUrl('http://169.254.169.254')).toThrow(/not allowed/i);
  });

  it('blocks IPv6 loopback and private', () => {
    expect(() => validatePublicUrl('http://[::1]')).toThrow(/not allowed/i);
    expect(() => validatePublicUrl('http://[::ffff:127.0.0.1]')).toThrow(/not allowed/i);
  });

  it('normalizes non-HTTP inputs to HTTPS', () => {
    // Inputs without "http" prefix get https:// prepended, so "ftp://x.com"
    // becomes "https://ftp//x.com" (hostname=ftp, harmless). The protocol
    // check only matters for inputs starting with "http" like "httpx://".
    const url = validatePublicUrl('ftp://example.com');
    expect(url.protocol).toBe('https:'); // normalized to https
  });

  it('rejects invalid URLs', () => {
    expect(() => validatePublicUrl('')).toThrow();
    expect(() => validatePublicUrl('not a url at all')).toThrow();
  });
});

// ── Offline fetch tests: node:dns / node:http / node:https mocked ──
import { vi, beforeEach } from 'vitest';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

type Route = { status: number; location?: string; body?: string; chunks?: Buffer[] };
const mocks = vi.hoisted(() => ({
  dnsTable: {} as Record<string, { address: string; family: number }[]>,
  routes: {} as Record<string, any>,
}));

vi.mock('node:dns', () => {
  const lookup = (host: string, _opts: any, cb: any) => {
    const r = mocks.dnsTable[host];
    setImmediate(() => (r ? cb(null, r) : cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }))));
  };
  return { lookup, default: { lookup } };
});

function fakeGet(url: string, opts: any, cb: any) {
  const req: any = new EventEmitter();
  req.destroy = () => {};
  const u = new URL(url);
  opts.lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true }, (err: any) => {
    if (err) { req.emit('error', err); return; }
    const route: Route = mocks.routes[u.toString()] ?? { status: 404 };
    const res: any = new PassThrough();
    res.statusCode = route.status;
    res.headers = route.location ? { location: route.location } : {};
    cb(res);
    if (route.chunks) { for (const c of route.chunks) res.write(c); res.end(); }
    else res.end(route.body ?? '');
  });
  return req;
}
vi.mock('node:http', () => ({ get: (...a: any[]) => (fakeGet as any)(...a), default: { get: (...a: any[]) => (fakeGet as any)(...a) } }));
vi.mock('node:https', () => ({ get: (...a: any[]) => (fakeGet as any)(...a), default: { get: (...a: any[]) => (fakeGet as any)(...a) } }));

describe('fetchPageBounded (offline)', () => {
  let fetchPageBounded: (u: URL) => Promise<string>;
  beforeEach(async () => {
    ({ fetchPageBounded } = await import('../server/services/page-fetch.js'));
    for (const k of Object.keys(mocks.dnsTable)) delete mocks.dnsTable[k];
    for (const k of Object.keys(mocks.routes)) delete mocks.routes[k];
    Object.assign(mocks.dnsTable, {
      'good.example': [{ address: '93.184.216.34', family: 4 }],
      'loop.example': [{ address: '127.0.0.1', family: 4 }],
      'meta.example': [{ address: '169.254.169.254', family: 4 }],
      'ula.example': [{ address: 'fd00::1', family: 6 }],
    });
  });

  it('fetches a public page and strips tags', async () => {
    mocks.routes['https://good.example/'] = { status: 200, body: '<p>Hello</p><script>x</script>' };
    await expect(fetchPageBounded(new URL('https://good.example/'))).resolves.toBe('Hello');
  });

  it.each(['loop.example', 'meta.example', 'ula.example'])('rejects host resolving to private address: %s', async (h) => {
    await expect(fetchPageBounded(new URL(`https://${h}/`))).rejects.toMatchObject({ code: 'SSRF' });
  });

  it('rejects a redirect to a private-resolving host with SSRF', async () => {
    mocks.routes['https://good.example/'] = { status: 302, location: 'https://meta.example/latest' };
    await expect(fetchPageBounded(new URL('https://good.example/'))).rejects.toMatchObject({ code: 'SSRF' });
  });

  it('rejects a redirect to a private IP literal with SSRF', async () => {
    mocks.routes['https://good.example/'] = { status: 302, location: 'http://[fd00::1]/' };
    await expect(fetchPageBounded(new URL('https://good.example/'))).rejects.toMatchObject({ code: 'SSRF' });
  });

  it('keeps a multi-byte UTF-8 character split across chunks intact', async () => {
    const bytes = Buffer.from('caf\u00e9!', 'utf8');
    mocks.routes['https://good.example/'] = { status: 200, chunks: [bytes.subarray(0, 4), bytes.subarray(4)] };
    await expect(fetchPageBounded(new URL('https://good.example/'))).resolves.toBe('caf\u00e9!');
  });

  it('rejects a 404 final status', async () => {
    const err = await fetchPageBounded(new URL('https://good.example/missing')).catch(e => e);
    expect(err.message).toMatch(/404/);
    expect(err.code).not.toBe('SSRF');
  });

  it('follows 5 redirects but rejects the sixth', async () => {
    for (let i = 0; i < 5; i++) mocks.routes[`https://good.example/${i}`] = { status: 301, location: `/${i + 1}` };
    mocks.routes['https://good.example/5'] = { status: 200, body: 'done' };
    await expect(fetchPageBounded(new URL('https://good.example/0'))).resolves.toBe('done');
    mocks.routes['https://good.example/5'] = { status: 301, location: '/6' };
    mocks.routes['https://good.example/6'] = { status: 200, body: 'too far' };
    const err = await fetchPageBounded(new URL('https://good.example/0')).catch(e => e);
    expect(err.message).toMatch(/redirect/i);
    expect(err.code).not.toBe('SSRF');
  });
});

describe('validatePublicUrl hardening', () => {
  it("normalises 'httpbin.org' to https", () => {
    expect(validatePublicUrl('httpbin.org').href).toBe('https://httpbin.org/');
  });
  it('rejects private IPv6 literals with code SSRF', () => {
    for (const u of ['http://[fd00::1]', 'http://[fe80::1]', 'http://[::ffff:10.0.0.1]', 'http://100.64.0.1']) {
      expect(() => validatePublicUrl(u)).toThrow(expect.objectContaining({ code: 'SSRF' }));
    }
  });
});

describe('validatePublicUrl SSRF codes', () => {
  it.each(['http://localhost/', 'http://127.0.0.1/', 'http://10.0.0.1/', 'http://[::1]/', 'http://a.localhost/'])('rejects %s with code SSRF', (u) => {
    expect(() => validatePublicUrl(u)).toThrow(expect.objectContaining({ code: 'SSRF' }));
  });
  it('accepts https://example.com/', () => {
    expect(validatePublicUrl('https://example.com/').href).toBe('https://example.com/');
  });
});
