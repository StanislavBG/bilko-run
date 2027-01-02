import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { registerLivescape } from '../server/livescape.js';
import { appBackendSlugOf } from '../server/app-backends/http.js';
import { getClient, initDb, dbAll, dbRun } from '../server/db.js';
import { registerEgressMeter, flushEgress } from '../server/egress.js';
import { registerPageHitRecorder, flushPageHits } from '../server/page-hits.js';

const engine = vi.hoisted(() => ({ throwOnCreate: false }));

vi.mock('@bilkobibitkov/livescape', async (importOriginal) => {
  const original = await importOriginal<typeof import('@bilkobibitkov/livescape')>();
  return {
    createLivescape: (options: Parameters<typeof original.createLivescape>[0]) => {
      if (engine.throwOnCreate) throw new Error('engine is broken');
      return original.createLivescape(options);
    },
  };
});

vi.mock('../server/clerk.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/clerk.js')>()),
  verifyClerkToken: async (header?: string) => (header === 'Bearer good' ? 'reader@example.com' : null),
}));

const API = '/projects/livescape/api';
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Only the bg_ prefix is known here: which tables exist, and their columns, is the engine's own business.
async function engineTables(): Promise<string[]> {
  const rows = await dbAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bg\\_%' ESCAPE '\\'`);
  return rows.map(({ name }) => name);
}

async function hasEngineTables(): Promise<boolean> {
  return (await engineTables()).length > 0;
}

async function dropEngineTables(): Promise<void> {
  for (const name of await engineTables()) await dbRun(`DROP TABLE "${name}"`);
}

beforeAll(async () => {
  await initDb();
});

describe('Livescape inside the host server', () => {
  let app: FastifyInstance;
  let base = '';
  const slugByUrl = new Map<string, string | undefined>();

  beforeAll(async () => {
    app = Fastify({ trustProxy: true });
    // The engine rewrites req.url, so note the requested one before it runs.
    const requested = new WeakMap<object, string>();
    app.addHook('onRequest', async (req) => { requested.set(req, req.url); });
    app.addHook('onResponse', async (req) => { slugByUrl.set(requested.get(req)!, appBackendSlugOf(req)); });
    // Same order as server/index.ts: the engine first, then CORS and the recorders.
    await registerLivescape(app);
    await app.register(cors, { origin: ['https://bilko.run'], credentials: true });
    registerEgressMeter(app, { flush: false });
    registerPageHitRecorder(app, { flush: false });
    app.get('/projects/livescape/', async (_req, reply) => reply.type('text/html').send('<h1>host page</h1>'));
    app.get('/projects/other/api/health', async () => ({ from: 'host' }));
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    await vi.waitFor(async () => expect(await hasEngineTables()).toBe(true), { timeout: 2000, interval: 20 });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers the health check', async () => {
    const res = await fetch(`${base}${API}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('signs users in with the host token check', async () => {
    expect((await fetch(`${base}${API}/me`)).status).toBe(401);
    expect((await fetch(`${base}${API}/me`, { headers: { authorization: 'Bearer forged' } })).status).toBe(401);
    const res = await fetch(`${base}${API}/me`, { headers: { authorization: 'Bearer good' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: 'reader@example.com' });
  });

  it('leaves its own page and other apps to the host', async () => {
    expect(await (await fetch(`${base}/projects/livescape/`)).text()).toBe('<h1>host page</h1>');
    expect(await (await fetch(`${base}/projects/other/api/health`)).json()).toEqual({ from: 'host' });
  });

  it('serves the embed frame sandboxed, metered per app and not as a page view', async () => {
    await settle(50);
    await flushEgress();
    await flushPageHits();
    await dbRun('DELETE FROM api_egress_daily');
    await dbRun('DELETE FROM page_hits');

    const ua = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36' };
    // An unknown key is refused, but the engine sets the sandbox on every /embed response, so no
    // engine rows are needed. An engine version that drops the sandbox must fail here: the frame
    // runs AI-written code on the bilko.run origin.
    const frame = `${API}/embed/frame?key=unknown&domain=example.com`;
    const res = await fetch(`${base}${frame}`, {
      headers: { ...ua, referer: 'https://example.com/', origin: 'https://example.com' },
    });
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
    // Opaque origin: with allow-same-origin the AI-written code would run as bilko.run.
    expect(res.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    await res.text();
    // Control: the recorder does see a host page on the same server.
    await (await fetch(`${base}/projects/livescape/`, { headers: ua })).text();

    await settle(50);
    await flushEgress();
    await flushPageHits();
    expect(await dbAll('SELECT path FROM page_hits')).toEqual([{ path: '/projects/livescape/' }]);
    expect(await dbAll(`SELECT method, requests FROM api_egress_daily WHERE route = 'app-backend:livescape'`))
      .toEqual([{ method: 'GET', requests: 1 }]);
    // The refusal is text/plain, which the page recorder skips anyway; the tag is what keeps a real frame out.
    expect(slugByUrl.get(frame)).toBe('livescape');
    expect(slugByUrl.has('/projects/livescape/')).toBe(true);
    expect(slugByUrl.get('/projects/livescape/')).toBeUndefined();
  });

  it('rate-limits per visitor, not per proxy', async () => {
    const beat = async (ip: string) => {
      const res = await fetch(`${base}${API}/embed/heartbeat?key=none&domain=example.com`, {
        headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': `${ip}, 10.0.0.1` },
      });
      await res.text();
      return res.status;
    };
    const many: number[] = [];
    for (let i = 1; i <= 40; i++) many.push(await beat(`203.0.113.${i}`));
    expect(many).not.toContain(429);

    const one: number[] = [];
    for (let i = 0; i < 40; i++) one.push(await beat('198.51.100.7'));
    expect(one).toContain(429);
  });
});

describe('a broken Livescape never stops the host', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    engine.throwOnCreate = false;
    await app?.close();
    app = undefined;
    vi.restoreAllMocks();
  });

  it('boots when the database start never settles', async () => {
    const batch = vi.spyOn(getClient(), 'batch').mockImplementation(() => new Promise(() => {}));
    app = Fastify({ pluginTimeout: 500 });
    await registerLivescape(app);
    await app.ready();
    expect(batch).toHaveBeenCalled();
  });

  it('boots when the database start rejects, logs it, and stops retrying once closed', async () => {
    const batch = vi.spyOn(getClient(), 'batch').mockRejectedValue(new Error('database is down'));
    app = Fastify();
    const logged = vi.spyOn(app.log, 'error');
    await registerLivescape(app, { retryMs: 50 });
    await app.ready();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.anything(), 'livescape: failed to start'));
    await app.close();
    const calls = batch.mock.calls.length;
    await settle(250);
    expect(batch).toHaveBeenCalledTimes(calls);
  });

  it('boots when the engine fails to load, and logs it', async () => {
    engine.throwOnCreate = true;
    app = Fastify();
    const logged = vi.spyOn(app.log, 'error');
    await registerLivescape(app);
    await app.ready();
    expect(logged).toHaveBeenCalledWith(expect.anything(), 'livescape: failed to load');
    expect((await app.inject({ url: `${API}/health` })).statusCode).toBe(404);
  });

  it('creates its tables on a retry after a failed start', async () => {
    await dropEngineTables();
    expect(await hasEngineTables()).toBe(false);
    const batch = vi.spyOn(getClient(), 'batch').mockImplementationOnce(async () => {
      throw new Error('database is down');
    });
    app = Fastify();
    await registerLivescape(app, { retryMs: 20 });
    await app.ready();
    await vi.waitFor(async () => expect(await hasEngineTables()).toBe(true), { timeout: 2000, interval: 20 });
    // The first call failed, so the tables came from a later one.
    expect(batch.mock.calls.length).toBeGreaterThan(1);
  });
});
