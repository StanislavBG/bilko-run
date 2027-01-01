import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import staticPlugin from '@fastify/static';
import { Readable } from 'stream';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, dbRun, dbGet, dbAll, getClient } from '../server/db.js';
import {
  registerEgressMeter, setStaticKnownSlugs, flushEgress, topEgress, topStaticAssets,
  topEgressBySlug, earliestEgressDate,
} from '../server/egress.js';
import { tagAppBackend } from '../server/app-backends/http.js';

const app = Fastify({ logger: false });
// flush:false — no background timer in tests; we flush explicitly.
registerEgressMeter(app, { flush: false });

app.get('/api/tiny', async () => ({ ok: true }));
app.get('/api/fat/:id', async () => ({ blob: 'x'.repeat(50_000) }));
app.get('/not-api', async () => ({ ok: true }));
// Simulates manual.ts's reply.send(createReadStream(...)) — a payload shape
// sizeOf() can't measure, and Content-Length is never set up front for it.
const STREAM_BODY = 'y'.repeat(75_000);
app.get('/api/stream/:id', async (_req, reply) => {
  return reply.send(Readable.from([STREAM_BODY]));
});

beforeAll(async () => {
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  await dbRun('DELETE FROM api_egress_daily');
});

const today = new Date().toISOString().slice(0, 10);

describe('egress meter', () => {
  it('records response bytes per route pattern, not per URL', async () => {
    await app.inject({ method: 'GET', url: '/api/fat/aaa' });
    await app.inject({ method: 'GET', url: '/api/fat/bbb' });
    await flushEgress();

    const row = await dbGet<{ requests: number; bytes: number }>(
      'SELECT requests, bytes FROM api_egress_daily WHERE route = ? AND date = ?',
      '/api/fat/:id', today,
    );
    // Two distinct URLs collapse into one row — cardinality stays bounded.
    expect(row!.requests).toBe(2);
    expect(row!.bytes).toBeGreaterThan(100_000);
  });

  it('ignores non-/api routes', async () => {
    await app.inject({ method: 'GET', url: '/not-api' });
    await flushEgress();
    const row = await dbGet('SELECT route FROM api_egress_daily WHERE route = ?', '/not-api');
    expect(row).toBeFalsy();
  });

  it('separates a high-volume cheap route from a low-volume expensive one', async () => {
    for (let i = 0; i < 20; i++) await app.inject({ method: 'GET', url: '/api/tiny' });
    await app.inject({ method: 'GET', url: '/api/fat/one' });
    await flushEgress();

    const rows = await topEgress(1, 10);
    // Ranked by total bytes: one fat response outweighs twenty tiny ones.
    expect(rows[0].route).toBe('/api/fat/:id');
    expect(rows[0].requests).toBe(1);
    // bytesPerRequest is the column that tells you WHY it's on top.
    expect(rows[0].bytesPerRequest).toBeGreaterThan(50_000);

    const tiny = rows.find((r) => r.route === '/api/tiny')!;
    expect(tiny.requests).toBe(20);
    expect(tiny.bytesPerRequest).toBeLessThan(100);
  });

  it('accumulates across flushes rather than overwriting the bucket', async () => {
    await app.inject({ method: 'GET', url: '/api/tiny' });
    await flushEgress();
    await app.inject({ method: 'GET', url: '/api/tiny' });
    await flushEgress();

    const row = await dbGet<{ requests: number }>(
      'SELECT requests FROM api_egress_daily WHERE route = ?', '/api/tiny',
    );
    expect(row!.requests).toBe(2);
  });

  it('records real byte counts for a streamed response instead of 0', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/stream/one' });
    expect(res.statusCode).toBe(200);
    await flushEgress();

    const row = await dbGet<{ requests: number; bytes: number }>(
      'SELECT requests, bytes FROM api_egress_daily WHERE route = ? AND date = ?',
      '/api/stream/:id', today,
    );
    expect(row!.requests).toBe(1);
    expect(row!.bytes).toBe(Buffer.byteLength(STREAM_BODY));
  });

  it('buckets an unmatched /api/* 404 under a single bounded key, not per-URL', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/does-not-exist-1' });
    const second = await app.inject({ method: 'GET', url: '/api/does-not-exist-2' });
    expect(first.statusCode).toBe(404);
    expect(second.statusCode).toBe(404);
    await flushEgress();

    const row = await dbGet<{ requests: number }>(
      "SELECT requests FROM api_egress_daily WHERE route = 'api:_notfound' AND date = ?",
      today,
    );
    expect(row!.requests).toBe(2);

    const perUrlRows = await dbAll(
      "SELECT route FROM api_egress_daily WHERE route LIKE '%does-not-exist%'",
    );
    expect(perUrlRows.length).toBe(0);
  });

  it('measures UTF-8 bytes, not characters', async () => {
    const local = Fastify({ logger: false });
    registerEgressMeter(local, { flush: false });
    local.get('/api/unicode', async () => ({ s: 'é'.repeat(1000) }));
    await local.ready();
    await local.inject({ method: 'GET', url: '/api/unicode' });
    await flushEgress();

    const row = await dbGet<{ bytes: number }>(
      'SELECT bytes FROM api_egress_daily WHERE route = ?', '/api/unicode',
    );
    // 1000 two-byte chars → ~2000 bytes, not ~1000.
    expect(row!.bytes).toBeGreaterThan(1_900);
  });
});

describe('egress flush batching', () => {
  beforeEach(async () => {
    await dbRun('DELETE FROM api_egress_daily');
  });

  it('writes 3 pending keys in at most one batch call with the same stored totals', async () => {
    await app.inject({ method: 'GET', url: '/api/tiny' });
    await app.inject({ method: 'GET', url: '/api/tiny' });
    await app.inject({ method: 'GET', url: '/api/fat/a' });
    await app.inject({ method: 'GET', url: '/api/stream/a' });

    const spy = vi.spyOn(getClient(), 'batch');
    try {
      await flushEgress();
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(spy.mock.calls[0]?.[1]).toBe('write');
    } finally {
      spy.mockRestore();
    }

    const rows = await dbAll<{ route: string; requests: number; bytes: number }>(
      'SELECT route, requests, bytes FROM api_egress_daily WHERE date = ? ORDER BY route', today,
    );
    expect(rows.map((r) => r.route)).toEqual(['/api/fat/:id', '/api/stream/:id', '/api/tiny']);
    expect(rows.map((r) => Number(r.requests))).toEqual([1, 1, 2]);
    expect(Number(rows[1].bytes)).toBe(Buffer.byteLength(STREAM_BODY));
    expect(Number(rows[0].bytes)).toBeGreaterThan(50_000);
  });
});

describe('static egress meter', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'egress-static-'));
  const assetBytes = 12_345;
  let staticApp: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    mkdirSync(join(fixtureRoot, 'projects', 'demo-app'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'projects', 'demo-app', 'sprite.bin'), Buffer.alloc(assetBytes, 1));

    setStaticKnownSlugs(fixtureRoot);
    staticApp = Fastify({ logger: false });
    registerEgressMeter(staticApp, { flush: false });
    staticApp.get('/api/tiny', async () => ({ ok: true }));
    await staticApp.register(staticPlugin, { root: fixtureRoot, prefix: '/', etag: true });
    await staticApp.ready();
  });

  beforeEach(async () => {
    await dbRun('DELETE FROM api_egress_daily');
    await dbRun('DELETE FROM static_asset_daily');
  });

  it('records real transferred bytes for a known project slug, matching content-length', async () => {
    const res = await staticApp.inject({ method: 'GET', url: '/projects/demo-app/sprite.bin' });
    expect(res.statusCode).toBe(200);
    expect(Number(res.headers['content-length'])).toBe(assetBytes);
    await flushEgress();

    const row = await dbGet<{ requests: number; bytes: number }>(
      'SELECT requests, bytes FROM api_egress_daily WHERE route = ?', 'static:demo-app',
    );
    expect(row!.requests).toBe(1);
    expect(row!.bytes).toBe(assetBytes);
  });

  it('counts a 304 revalidation as a request with 0 bytes, distinct from transfer volume', async () => {
    const first = await staticApp.inject({ method: 'GET', url: '/projects/demo-app/sprite.bin' });
    const etag = first.headers.etag as string;
    await flushEgress();

    const revalidate = await staticApp.inject({
      method: 'GET',
      url: '/projects/demo-app/sprite.bin',
      headers: { 'if-none-match': etag },
    });
    expect(revalidate.statusCode).toBe(304);
    await flushEgress();

    const row = await dbGet<{ requests: number; bytes: number }>(
      'SELECT requests, bytes FROM api_egress_daily WHERE route = ?', 'static:demo-app',
    );
    // First request transferred the full asset; the 304 added a request but no bytes.
    expect(row!.requests).toBe(2);
    expect(row!.bytes).toBe(assetBytes);
  });

  it('buckets an unrecognised /projects/<slug>/ path into static:_other, not a per-URL key', async () => {
    await staticApp.inject({ method: 'GET', url: '/projects/never-registered-app/nope.bin' });
    await staticApp.inject({ method: 'GET', url: '/projects/another-fake-one/also-nope.bin' });
    await flushEgress();

    const rows = await dbAll<{ route: string; requests: number }>(
      "SELECT route, requests FROM api_egress_daily WHERE route LIKE 'static:%'",
    );
    const other = rows.find((r) => r.route === 'static:_other');
    expect(other?.requests).toBe(2);
    expect(rows.some((r) => r.route.includes('never-registered-app'))).toBe(false);
  });

  it('records 0 bytes for a HEAD request even though Content-Length reflects the full resource', async () => {
    const res = await staticApp.inject({ method: 'HEAD', url: '/projects/demo-app/sprite.bin' });
    expect(res.statusCode).toBe(200);
    expect(Number(res.headers['content-length'])).toBe(assetBytes);
    await flushEgress();

    const row = await dbGet<{ requests: number; bytes: number }>(
      'SELECT requests, bytes FROM api_egress_daily WHERE route = ? AND method = ?', 'static:demo-app', 'HEAD',
    );
    expect(row!.requests).toBe(1);
    expect(row!.bytes).toBe(0);
  });

  it('buckets host chrome (non-/projects paths) into static:_host', async () => {
    await staticApp.inject({ method: 'GET', url: '/some-host-asset.js' });
    await flushEgress();

    const row = await dbGet<{ requests: number }>(
      'SELECT requests FROM api_egress_daily WHERE route = ?', 'static:_host',
    );
    expect(row!.requests).toBe(1);
  });

  it('records a matched /api/* route exactly once, not again under a static bucket', async () => {
    await staticApp.inject({ method: 'GET', url: '/api/tiny' });
    await flushEgress();

    const apiRow = await dbGet<{ requests: number }>(
      'SELECT requests FROM api_egress_daily WHERE route = ?', '/api/tiny',
    );
    expect(apiRow!.requests).toBe(1);

    const staticRows = await dbAll<{ route: string }>("SELECT route FROM api_egress_daily WHERE route LIKE 'static:%'");
    expect(staticRows.some((r) => r.route.includes('api'))).toBe(false);
  });

  it('does not double-count an unmatched /api/* request under a static bucket', async () => {
    await staticApp.inject({ method: 'GET', url: '/api/nonexistent-route' });
    await flushEgress();

    const rows = await dbAll<{ route: string }>("SELECT route FROM api_egress_daily WHERE route LIKE 'static:%'");
    expect(rows.some((r) => r.route.includes('api'))).toBe(false);
  });

  it('keeps per-asset rows bounded when many distinct URLs are requested', async () => {
    const dir = join(fixtureRoot, 'projects', 'demo-app', 'many');
    mkdirSync(dir, { recursive: true });
    const N = 60;
    for (let i = 0; i < N; i++) writeFileSync(join(dir, `f${i}.bin`), Buffer.alloc(10, 1));
    // One clearly heavier file that must survive pruning into the top set.
    writeFileSync(join(dir, 'heavy.bin'), Buffer.alloc(5_000, 2));

    for (let i = 0; i < N; i++) {
      await staticApp.inject({ method: 'GET', url: `/projects/demo-app/many/f${i}.bin` });
    }
    await staticApp.inject({ method: 'GET', url: '/projects/demo-app/many/heavy.bin' });
    await flushEgress();

    const rows = await dbAll<{ path: string; bytes: number }>(
      'SELECT path, bytes FROM static_asset_daily WHERE date = ? AND slug = ?', today, 'demo-app',
    );
    // Bounded: top 50 by bytes + one folded `_rest` row — never one row per URL.
    expect(rows.length).toBeLessThanOrEqual(51);
    expect(rows.some((r) => r.path === '/projects/demo-app/many/heavy.bin')).toBe(true);
    expect(rows.some((r) => r.path === '_rest')).toBe(true);

    const top = await topStaticAssets(1, 50, 'demo-app');
    expect(top[0].path).toBe('/projects/demo-app/many/heavy.bin');
  });

  it('records a forwarded app-backend request once under app-backend:<slug>, never as static or an asset', async () => {
    const backendApp = Fastify({ logger: false });
    registerEgressMeter(backendApp, { flush: false });
    const body = JSON.stringify({ ok: true, from: 'backend' });
    backendApp.all('/projects/demo-app/api/*', { config: { appBackend: 'demo-app' } }, async (_req, reply) =>
      reply.type('application/json').send(body),
    );
    await backendApp.ready();

    const res = await backendApp.inject({ method: 'GET', url: '/projects/demo-app/api/state?x=1' });
    expect(res.statusCode).toBe(200);
    await flushEgress();
    await backendApp.close();

    const rows = await dbAll<{ route: string; requests: number; bytes: number }>(
      'SELECT route, requests, bytes FROM api_egress_daily WHERE date = ?', today,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].route).toBe('app-backend:demo-app');
    expect(Number(rows[0].requests)).toBe(1);
    expect(Number(rows[0].bytes)).toBe(Buffer.byteLength(body));
    expect(rows.some((r) => r.route === 'static:demo-app')).toBe(false);

    const assets = await dbAll<{ path: string }>('SELECT path FROM static_asset_daily');
    expect(assets).toHaveLength(0);
  });

  it('records a request tagged by an in-process app under app-backend:<slug>, never as static', async () => {
    const local = Fastify({ logger: false });
    registerEgressMeter(local, { flush: false });
    const body = '<html>é embed</html>';
    local.get('/projects/demo-app/api/embed', {
      onRequest: async (req) => { tagAppBackend(req, 'demo-app'); },
    }, async (_req, reply) => reply.type('text/html').send(body));
    await local.ready();

    const res = await local.inject({ method: 'GET', url: '/projects/demo-app/api/embed' });
    expect(res.statusCode).toBe(200);
    await flushEgress();

    const rows = await dbAll<{ route: string; requests: number; bytes: number }>(
      'SELECT route, requests, bytes FROM api_egress_daily',
    );
    expect(rows.map((r) => r.route)).toEqual(['app-backend:demo-app']);
    expect(Number(rows[0].requests)).toBe(1);
    expect(Number(rows[0].bytes)).toBe(Buffer.byteLength(body));
    await local.close();
  });
});

describe('earliestEgressDate', () => {
  beforeEach(async () => {
    await dbRun('DELETE FROM api_egress_daily');
  });

  it('returns null when the table has never been written to', async () => {
    expect(await earliestEgressDate()).toBeNull();
  });

  it('returns the earliest date once rows exist, regardless of query window', async () => {
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', '/api/old', 1, 100)`,
      '2020-01-01',
    );
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', '/api/new', 1, 100)`,
      today,
    );
    expect(await earliestEgressDate()).toBe('2020-01-01');
  });
});

describe('topEgressBySlug', () => {
  beforeEach(async () => {
    await dbRun('DELETE FROM api_egress_daily');
  });

  it('rolls up static:<slug> rows by project without touching app_manifests', async () => {
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:demo-app', 3, 9000)`,
      today,
    );
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:_host', 5, 500)`,
      today,
    );
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:_other', 1, 100)`,
      today,
    );

    const rows = await topEgressBySlug(1);
    const slugs = rows.map((r) => r.slug);
    // _host and _other are their own rows, not dropped or merged.
    expect(slugs).toEqual(expect.arrayContaining(['demo-app', '_host', '_other']));
    expect(rows[0].slug).toBe('demo-app');
    expect(rows[0].bytesPerRequest).toBe(3000);
  });
});
