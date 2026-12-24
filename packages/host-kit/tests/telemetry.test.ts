import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { track, trackFlow, log, logError, flush, initTelemetry, resolveEnv, _resetForTest } from '../src/telemetry';
import type { TelemetryEnv } from '../src/telemetry';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VID_A = '11111111-1111-4111-8111-111111111111';
const VID_B = '22222222-2222-4222-8222-222222222222';
const SID_A = '33333333-3333-4333-8333-333333333333';

function readCookie(name: string): string | null {
  const m = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return m ? m.slice(name.length + 1) : null;
}
function clearCookies() {
  for (const n of ['bilko_vid', 'bilko_sid']) document.cookie = `${n}=; Path=/; Max-Age=0`;
}

let beacon: ReturnType<typeof vi.fn>;

function sent(): { url: string; body: any }[] {
  return beacon.mock.calls.map(([url, blob]) => ({ url: url as string, blob: blob as Blob }))
    .map((c) => ({ url: c.url, body: (c.blob as any)._body }));
}

beforeEach(() => {
  _resetForTest();
  clearCookies();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  // Capture bodies synchronously (Blob contents are async in jsdom).
  beacon = vi.fn((_url: string, blob: Blob) => {
    const text = (globalThis as any).__lastText;
    void text;
    return true;
  });
  const OrigBlob = globalThis.Blob;
  vi.stubGlobal('Blob', class extends OrigBlob {
    _body: any;
    _type: string | undefined;
    constructor(parts: BlobPart[], opts?: BlobPropertyBag) {
      super(parts, opts);
      this._type = opts?.type;
      try { this._body = JSON.parse(String(parts[0])); } catch { this._body = null; }
    }
  });
  Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true, writable: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session identity cookies', () => {
  it('reuses valid cookie ids and rewrites sid', () => {
    document.cookie = `bilko_vid=${VID_A}; Path=/`;
    document.cookie = `bilko_sid=${SID_A}; Path=/`;
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    const ev = sent()[0].body.batch[0];
    expect(ev.visitor_id).toBe(VID_A);
    expect(ev.session_id).toBe(SID_A);
    expect(readCookie('bilko_vid')).toBe(VID_A);
    expect(readCookie('bilko_sid')).toBe(SID_A);
    expect(localStorage.getItem('bilko_vid')).toBe(VID_A);
  });

  it('the cookie wins over a differing localStorage copy', () => {
    document.cookie = `bilko_vid=${VID_A}; Path=/`;
    localStorage.setItem('bilko_vid', VID_B);
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    expect(sent()[0].body.batch[0].visitor_id).toBe(VID_A);
    expect(readCookie('bilko_vid')).toBe(VID_A);
    expect(localStorage.getItem('bilko_vid')).toBe(VID_A);
  });

  it('mints a fresh vid when only the localStorage copy is left', () => {
    localStorage.setItem('bilko_vid', VID_B);
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    const vid = sent()[0].body.batch[0].visitor_id;
    expect(vid).not.toBe(VID_B);
    expect(readCookie('bilko_vid')).toBe(vid);
    expect(localStorage.getItem('bilko_vid')).toBe(vid);
  });

  it('rotates sid once the cookie is absent and never caches it', () => {
    initTelemetry({ app: 't', version: '1' });
    track('a');
    const first = readCookie('bilko_sid')!;
    expect(first).toMatch(UUID_RE);
    track('b');
    expect(readCookie('bilko_sid')).toBe(first);
    document.cookie = 'bilko_sid=; Path=/; Max-Age=0';
    track('c');
    const second = readCookie('bilko_sid')!;
    expect(second).toMatch(UUID_RE);
    expect(second).not.toBe(first);
    flush();
    const batch = sent()[0].body.batch;
    expect(batch[0].session_id).toBe(first);
    expect(batch[2].session_id).toBe(second);
    expect(batch[0].visitor_id).toBe(batch[2].visitor_id);
  });

  it('treats an invalid cookie id as absent', () => {
    document.cookie = 'bilko_vid=not-a-uuid; Path=/';
    initTelemetry({ app: 't', version: '1' });
    track('x');
    expect(readCookie('bilko_vid')).toMatch(UUID_RE);
  });
});

describe('touchSession call volume and id fallback', () => {
  it('a single logError writes exactly 2 cookies', () => {
    initTelemetry({ app: 't', version: '1' });
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    const writes: string[] = [];
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get() { return desc.get!.call(document); },
      set(v: string) { writes.push(v); desc.set!.call(document, v); },
    });
    try {
      logError(new Error('boom'));
    } finally {
      delete (document as any).cookie;
    }
    expect(writes).toHaveLength(2);
  });

  it('produces a valid UUID visitor id when crypto.randomUUID is undefined', () => {
    vi.stubGlobal('crypto', {});
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    const ev = sent()[0].body.batch[0];
    expect(ev.visitor_id).toMatch(UUID_RE);
    expect(ev.session_id).toMatch(UUID_RE);
  });
});

describe('endpoint', () => {
  it('is absolute off bilko.run', () => {
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    expect(sent()[0].url).toBe('https://bilko.run/api/telemetry/event');
  });

  it('is relative on bilko.run and www.bilko.run', () => {
    for (const host of ['bilko.run', 'www.bilko.run']) {
      _resetForTest();
      beacon.mockClear();
      vi.stubGlobal('location', { ...window.location, hostname: host, pathname: '/', protocol: 'https:', href: `https://${host}/` });
      initTelemetry({ app: 't', version: '1' });
      track('x');
      flush();
      expect(sent()[0].url).toBe('/api/telemetry/event');
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true, writable: true });
    }
  });

  it('initTelemetry({ endpoint }) overrides', () => {
    initTelemetry({ app: 't', version: '1', endpoint: 'https://example.test/t' });
    track('x');
    flush();
    expect(sent()[0].url).toBe('https://example.test/t/event');
  });
});

describe('uninitialized track()', () => {
  it('derives app slug from /projects/<slug>/ and batches to /event', () => {
    window.history.replaceState({}, '', '/projects/my-app/page');
    track('hello');
    flush();
    const calls = sent();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://bilko.run/api/telemetry/event');
    expect(calls[0].body.batch[0]).toMatchObject({ app: 'my-app', name: 'hello' });
    expect(calls.some((c) => c.url.includes('/api/analytics/event'))).toBe(false);
  });

  it("falls back to app 'bilko'", () => {
    track('hello');
    flush();
    expect(sent()[0].body.batch[0].app).toBe('bilko');
  });
});

describe('trackFlow and props', () => {
  it('sends flow.step with props and path', () => {
    window.history.replaceState({}, '', '/projects/my-app/');
    initTelemetry({ app: 't', version: '1' });
    trackFlow('checkout', 'start', { plan: 'pro' });
    flush();
    const ev = sent()[0].body.batch[0];
    expect(ev.name).toBe('checkout.start');
    expect(ev.props).toMatchObject({ flow: 'checkout', step: 'start', plan: 'pro', path: '/projects/my-app/' });
  });

  it('keeps a caller-provided path', () => {
    initTelemetry({ app: 't', version: '1' });
    track('x', { path: '/custom' });
    flush();
    expect(sent()[0].body.batch[0].props.path).toBe('/custom');
  });

  it('drops invalid flow/step silently', () => {
    initTelemetry({ app: 't', version: '1' });
    trackFlow('Bad Flow', 'start');
    trackFlow('ok', '-bad');
    trackFlow('a'.repeat(41), 'ok');
    flush();
    expect(beacon).not.toHaveBeenCalled();
  });

  it('stripPII still redacts email props', () => {
    initTelemetry({ app: 't', version: '1' });
    track('x', { email: 'a@b.c', ok: 1 });
    flush();
    expect(sent()[0].body.batch[0].props).toMatchObject({ email: '[redacted]', ok: 1 });
  });
});

describe('env', () => {
  function onHost(hostname: string, webdriver = false) {
    const protocol = hostname.endsWith('bilko.run') ? 'https:' : 'http:';
    vi.stubGlobal('location', { ...window.location, hostname, pathname: '/', protocol, href: `${protocol}//${hostname}/` });
    if (webdriver) Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
  }
  const envs = (kind = 'event') =>
    sent().find((c) => c.url.endsWith(`/${kind}`))!.body.batch.map((r: { env?: string }) => r.env);

  afterEach(() => {
    delete (navigator as { webdriver?: boolean }).webdriver;
  });

  it.each<[string, boolean, TelemetryEnv]>([
    ['bilko.run', false, 'prod'],
    ['www.bilko.run', false, 'prod'],
    ['localhost', false, 'dev'],
    ['127.0.0.1', false, 'dev'],
    ['localhost', true, 'test'],
    ['bilko.run', true, 'prod'],
  ])('%s with webdriver %s resolves to %s', (host, webdriver, env) => {
    onHost(host, webdriver);
    expect(resolveEnv()).toBe(env);
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    expect(envs()).toEqual([env]);
  });

  it("initTelemetry({ env: 'test' }) overrides the resolved env on bilko.run", () => {
    onHost('bilko.run');
    initTelemetry({ app: 't', version: '1', env: 'test' });
    track('x');
    flush();
    expect(envs()).toEqual(['test']);
  });

  it('ignores an env that is not prod, dev or test', () => {
    onHost('localhost');
    initTelemetry({ app: 't', version: '1', env: 'staging' as unknown as TelemetryEnv });
    track('x');
    flush();
    expect(envs()).toEqual(['dev']);
  });

  it('stamps env on the flushed event, log and error batches', () => {
    onHost('localhost');
    initTelemetry({ app: 't', version: '1' });
    track('x');
    log.warn('careful');
    logError(new Error('boom'));
    flush();
    expect(sent().map((c) => c.url)).toEqual([
      'https://bilko.run/api/telemetry/event',
      'https://bilko.run/api/telemetry/log',
      'https://bilko.run/api/telemetry/error',
    ]);
    expect([envs('event'), envs('log'), envs('error')]).toEqual([['dev'], ['dev'], ['dev']]);
  });

  it('track() auto-init resolves env once, at init', () => {
    onHost('localhost', true);
    track('a');
    delete (navigator as { webdriver?: boolean }).webdriver;
    track('b');
    flush();
    expect(envs()).toEqual(['test', 'test']);
  });
});

describe('flush delivery', () => {
  const blobType = () => (beacon.mock.calls[0][1] as any)._type;

  it('falls back to fetch with the same body when sendBeacon returns false', () => {
    beacon.mockReturnValue(false);
    const f = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal('fetch', f);
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://bilko.run/api/telemetry/event');
    expect(JSON.parse(init.body as string)).toEqual(sent()[0].body);
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit' });
    expect((init.headers as Record<string, string>)['content-type']).toMatch(/^text\/plain/);
  });

  it('falls back to fetch when sendBeacon throws, and never throws itself', () => {
    beacon.mockImplementation(() => { throw new Error('beacon boom'); });
    const f = vi.fn(() => { throw new Error('fetch boom'); });
    vi.stubGlobal('fetch', f);
    initTelemetry({ app: 't', version: '1' });
    track('x');
    expect(() => flush()).not.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('uses text/plain for a cross-origin endpoint', () => {
    initTelemetry({ app: 't', version: '1' });
    track('x');
    flush();
    expect(blobType()).toBe('text/plain;charset=UTF-8');
  });

  it('keeps application/json for a same-origin endpoint', () => {
    beacon.mockReturnValue(false);
    const f = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal('fetch', f);
    initTelemetry({ app: 't', version: '1', endpoint: '/api/telemetry' });
    track('x');
    flush();
    expect(blobType()).toBe('application/json');
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(init.credentials).toBe('same-origin');
  });

  it('event payloads carry version', () => {
    initTelemetry({ app: 't', version: '9.9.9' });
    track('x');
    flush();
    expect(sent()[0].body.batch[0].version).toBe('9.9.9');
  });
});
