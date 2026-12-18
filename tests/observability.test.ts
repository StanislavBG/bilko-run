import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import { initDb, dbRun } from '../server/db.js';
import { registerObservabilityRoutes } from '../server/routes/admin-observability.js';

const ADMIN_EMAIL = 'bilkobibitkov2000@gmail.com';

// Mock requireAdmin directly so tests control auth without a real Clerk connection.
// Default: reject with 403. asAdmin() switches it to admit the admin email.
vi.mock('../server/clerk.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/clerk.js')>();
  return {
    ...original,
    requireAdmin: vi.fn().mockImplementation(async (_req: any, reply: any) => {
      reply.status(403).send({ error: 'Admin access required.' });
      return null;
    }),
  };
});

import { requireAdmin } from '../server/clerk.js';
const mockAdmin = requireAdmin as ReturnType<typeof vi.fn>;

function asAdmin() {
  mockAdmin.mockImplementation(async () => ADMIN_EMAIL);
}

const app = Fastify({ logger: false });
registerObservabilityRoutes(app);

beforeAll(async () => {
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  await dbRun('DELETE FROM app_manifests');
  await dbRun('DELETE FROM app_errors');
  await dbRun('DELETE FROM app_logs');
  await dbRun('DELETE FROM synthetic_runs');
  await dbRun('DELETE FROM cost_alerts');
  await dbRun('DELETE FROM api_egress_daily');
  await dbRun('DELETE FROM static_asset_daily');
  await dbRun('DELETE FROM app_installs');
  await dbRun('DELETE FROM page_hits');
  await dbRun('DELETE FROM click_events');
  delete process.env.BILKO_LATEST_HOST_KIT;
  // Reset to default: reject
  mockAdmin.mockImplementation(async (_req: any, reply: any) => {
    reply.status(403).send({ error: 'Admin access required.' });
    return null;
  });
});

function get(url: string) {
  return app.inject({ method: 'GET', url });
}

async function insertManifest(slug: string, opts: {
  appVersion?: string;
  gitSha?: string;
  hostKitVersion?: string;
  bundleSizeGz?: number;
} = {}) {
  await dbRun(
    `INSERT INTO app_manifests
       (slug, schema_version, app_version, built_at, git_sha, git_branch,
        host_kit_version, golden_path, golden_expect, health_path,
        bundle_size_gz, bundle_files, manifest_json, updated_at)
     VALUES (?, 1, ?, '2026-05-08T12:00:00.000Z', ?, 'main', ?, '/projects/test/', '', NULL, ?, 10, '{}', ?)
     ON CONFLICT(slug) DO UPDATE SET app_version=excluded.app_version, updated_at=excluded.updated_at`,
    slug,
    opts.appVersion ?? '1.0.0',
    opts.gitSha ?? 'abc1234def',
    opts.hostKitVersion ?? '0.3.0',
    opts.bundleSizeGz ?? 204800,
    Math.floor(Date.now() / 1000),
  );
}

describe('auth gate', () => {
  it('rejects unauthenticated request with 403', async () => {
    const res = await get('/api/admin/observability');
    expect(res.statusCode).toBe(403);
  });

  it('rejects non-admin user with 403', async () => {
    // default mock already rejects — just confirm
    const res = await get('/api/admin/observability');
    expect(res.statusCode).toBe(403);
  });

  it('allows admin user through', async () => {
    asAdmin();
    const res = await get('/api/admin/observability');
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /api/admin/runtime', () => {
  it('keeps the runtime from non-admins', async () => {
    const res = await get('/api/admin/runtime');
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(process.version);
  });

  it('reports the running Node and a NODE_VERSION override', async () => {
    asAdmin();
    vi.stubEnv('NODE_VERSION', undefined);
    expect((await get('/api/admin/runtime')).json()).toEqual({
      node: process.version,
      openssl: process.versions.openssl,
      nodeVersionEnv: null,
    });
    vi.stubEnv('NODE_VERSION', '22.0.0');
    expect((await get('/api/admin/runtime')).json().nodeVersionEnv).toBe('22.0.0');
    vi.unstubAllEnvs();
  });
});

describe('aggregator — empty state', () => {
  it('returns empty rows when no manifests', async () => {
    asAdmin();
    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    expect(body.rows).toEqual([]);
    expect(typeof body.generatedAt).toBe('number');
  });
});

describe('aggregator — 24h counts', () => {
  it('returns correct 24h error count and excludes older errors', async () => {
    asAdmin();
    await insertManifest('error-slug');
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      await dbRun(
        `INSERT INTO app_errors (app, version, name, msg, created_at) VALUES (?, '1.0.0', 'Error', 'boom', ?)`,
        'error-slug', now - i * 100,
      );
    }
    // older than 24h — must be excluded
    await dbRun(
      `INSERT INTO app_errors (app, version, name, msg, created_at) VALUES (?, '1.0.0', 'Error', 'old', ?)`,
      'error-slug', now - 90_000,
    );

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'error-slug');
    expect(row).toBeDefined();
    expect(row.errors24h).toBe(3);
  });

  it('returns correct warn/error log counts', async () => {
    asAdmin();
    await insertManifest('log-slug');
    const now = Math.floor(Date.now() / 1000);
    await dbRun(
      `INSERT INTO app_logs (app, version, level, msg, created_at) VALUES (?, '1.0.0', 'warn', 'w1', ?)`,
      'log-slug', now - 100,
    );
    await dbRun(
      `INSERT INTO app_logs (app, version, level, msg, created_at) VALUES (?, '1.0.0', 'warn', 'w2', ?)`,
      'log-slug', now - 200,
    );
    await dbRun(
      `INSERT INTO app_logs (app, version, level, msg, created_at) VALUES (?, '1.0.0', 'error', 'e1', ?)`,
      'log-slug', now - 300,
    );

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'log-slug');
    expect(row.warnLogs24h).toBe(2);
    expect(row.errorLogs24h).toBe(1);
  });

  it('returns synthetic pass/fail counts and latestOk', async () => {
    asAdmin();
    await insertManifest('synth-slug');
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 4; i++) {
      await dbRun(
        `INSERT INTO synthetic_runs (slug, ok, http_status, load_ms, expect_found, ran_at)
         VALUES (?, 1, 200, 300, 1, ?)`,
        'synth-slug', now - i * 60,
      );
    }
    await dbRun(
      `INSERT INTO synthetic_runs (slug, ok, http_status, load_ms, expect_found, ran_at)
       VALUES (?, 0, 500, 900, 0, ?)`,
      'synth-slug', now - 500,
    );

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'synth-slug');
    expect(row.synthetic.passes).toBe(4);
    expect(row.synthetic.fails).toBe(1);
    expect(row.synthetic.latestOk).toBe(true);
  });
});

describe('aggregator — missing data', () => {
  it('sibling with no telemetry has synthetic.latestOk=null, not false', async () => {
    asAdmin();
    await insertManifest('bare-slug');
    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'bare-slug');
    expect(row).toBeDefined();
    expect(row.synthetic.latestOk).toBeNull();
    expect(row.errors24h).toBe(0);
    expect(row.traffic24h).toBe(0);
    expect(row.warnLogs24h).toBe(0);
    expect(row.errorLogs24h).toBe(0);
  });

  it('zero-data slug does not inherit counts from an active sibling', async () => {
    asAdmin();
    await insertManifest('active-slug');
    await insertManifest('inactive-slug');
    const now = Math.floor(Date.now() / 1000);
    await dbRun(
      `INSERT INTO app_errors (app, version, name, msg, created_at) VALUES (?, '1.0.0', 'Error', 'boom', ?)`,
      'active-slug', now - 10,
    );

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const inactive = body.rows.find((r: any) => r.slug === 'inactive-slug');
    expect(inactive.errors24h).toBe(0);
    expect(inactive.synthetic.latestOk).toBeNull();
  });
});

describe('aggregator — host-kit drift', () => {
  it('returns minor_behind when kit is 1 minor behind', async () => {
    asAdmin();
    process.env.BILKO_LATEST_HOST_KIT = '0.5.0';
    await insertManifest('drift-minor', { hostKitVersion: '0.4.0' });

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'drift-minor');
    expect(row.hostKitDrift).toBe('minor_behind');
  });

  it('returns major_behind when kit is 2+ minors behind', async () => {
    asAdmin();
    process.env.BILKO_LATEST_HOST_KIT = '0.5.0';
    await insertManifest('drift-major', { hostKitVersion: '0.2.0' });

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'drift-major');
    expect(row.hostKitDrift).toBe('major_behind');
  });

  it('returns unknown drift when BILKO_LATEST_HOST_KIT is unset', async () => {
    asAdmin();
    await insertManifest('drift-unknown', { hostKitVersion: '0.3.0' });

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'drift-unknown');
    expect(row.hostKitDrift).toBe('unknown');
  });

  it('returns current when kit matches latest', async () => {
    asAdmin();
    process.env.BILKO_LATEST_HOST_KIT = '0.3.0';
    await insertManifest('drift-current', { hostKitVersion: '0.3.0' });

    const res = await get('/api/admin/observability');
    const body = JSON.parse(res.body);
    const row = body.rows.find((r: any) => r.slug === 'drift-current');
    expect(row.hostKitDrift).toBe('current');
  });
});

describe('GET /api/admin/egress — bandwidth visible without manifests', () => {
  it('returns earliestDate=null and empty rows when the egress table has never been written to', async () => {
    asAdmin();
    const res = await get('/api/admin/egress');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.earliestDate).toBeNull();
    expect(body.bySlug).toEqual([]);
    expect(body.rows).toEqual([]);
  });

  it('surfaces a static:<slug> egress row even when app_manifests is completely empty', async () => {
    asAdmin();
    const today = new Date().toISOString().slice(0, 10);
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:no-manifest-app', 4, 40000)`,
      today,
    );

    const manifestRes = await get('/api/admin/observability');
    const manifestBody = JSON.parse(manifestRes.body);
    expect(manifestBody.rows).toEqual([]); // no manifest ⇒ no app row, unchanged behavior

    const egressRes = await get('/api/admin/egress');
    const egressBody = JSON.parse(egressRes.body);
    expect(egressBody.earliestDate).toBe(today);
    const row = egressBody.bySlug.find((r: any) => r.slug === 'no-manifest-app');
    expect(row).toBeDefined();
    expect(row.bytes).toBe(40000);
    expect(row.requests).toBe(4);
  });

  it('keeps static:_host and static:_other as their own rows, not dropped', async () => {
    asAdmin();
    const today = new Date().toISOString().slice(0, 10);
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:_host', 2, 200)`,
      today,
    );
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', 'static:_other', 1, 100)`,
      today,
    );

    const res = await get('/api/admin/egress');
    const body = JSON.parse(res.body);
    const slugs = body.bySlug.map((r: any) => r.slug);
    expect(slugs).toContain('_host');
    expect(slugs).toContain('_other');
  });

  it('returns route rows sorted by bytes descending with bytesPerRequest', async () => {
    asAdmin();
    const today = new Date().toISOString().slice(0, 10);
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', '/api/small', 10, 100)`,
      today,
    );
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES (?, 'GET', '/api/big', 2, 20000)`,
      today,
    );

    const res = await get('/api/admin/egress');
    const body = JSON.parse(res.body);
    expect(body.rows[0].route).toBe('/api/big');
    expect(body.rows[0].bytesPerRequest).toBe(10000);
  });

  it('returns a distinct "no traffic in window" signal when earliestDate predates the requested window', async () => {
    asAdmin();
    await dbRun(
      `INSERT INTO api_egress_daily (date, method, route, requests, bytes) VALUES ('2020-01-01', 'GET', '/api/ancient', 1, 100)`,
    );

    const res = await get('/api/admin/egress?days=1');
    const body = JSON.parse(res.body);
    expect(body.earliestDate).toBe('2020-01-01');
    expect(body.rows).toEqual([]); // nothing in the 1-day window, but metering clearly has run
  });
});

describe('Session Manager panel — /api/admin/observability/installs', () => {
  const now = Math.floor(Date.now() / 1000);

  async function seedInstall(id: string, over: Record<string, unknown> = {}) {
    const r = {
      app: 'session-manager', app_version: '0.81.0', platform: 'linux', arch: 'x64',
      first_seen_at: now - 60 * 86_400, last_seen_at: now, seeds: null, ...over,
    };
    await dbRun(
      `INSERT INTO app_installs (install_id, app, app_version, platform, arch, first_seen_at, last_seen_at, seen_count, seeds)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      id, r.app, r.app_version, r.platform, r.arch, r.first_seen_at, r.last_seen_at, r.seeds,
    );
  }

  it('requires admin', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/observability/installs' });
    expect(res.statusCode).toBe(403);
  });

  it('rolls up total / active / new installs and breakdowns', async () => {
    asAdmin();
    await seedInstall('a');
    await seedInstall('b', { platform: 'darwin', arch: 'arm64', app_version: '0.82.0' });
    await seedInstall('c', { last_seen_at: now - 20 * 86_400 });          // active30, not active7
    await seedInstall('d', { first_seen_at: now - 2 * 86_400 });          // new in last 7d
    await seedInstall('other', { app: 'not-session-manager' });           // must be excluded

    const res = await app.inject({ method: 'GET', url: '/api/admin/observability/installs' });
    const body = JSON.parse(res.body);
    expect(body.app).toBe('session-manager');
    expect(body.installs.total).toBe(4);
    expect(body.installs.active7).toBe(3);
    expect(body.installs.active30).toBe(4);
    expect(body.installs.new7).toBe(1);
    expect(body.installs.byPlatform.find((p: any) => p.platform === 'linux').n).toBe(3);
    expect(body.installs.byArch.find((a: any) => a.arch === 'arm64').n).toBe(1);
    expect(body.installs.byVersion.find((v: any) => v.app_version === '0.82.0').installs).toBe(1);
  });

  it('rolls up first-run setup outcomes per step from the seeds profile field', async () => {
    asAdmin();
    await seedInstall('a', { seeds: JSON.stringify({ devPlugin: 'done', schedulerMcp: 'failed' }) });
    await seedInstall('b', { seeds: JSON.stringify({ devPlugin: 'done', schedulerMcp: 'exhausted' }) });
    await seedInstall('c');                                                   // client that sends no seeds
    await seedInstall('other', { app: 'not-session-manager', seeds: JSON.stringify({ devPlugin: 'pending' }) });

    const res = await app.inject({ method: 'GET', url: '/api/admin/observability/installs' });
    expect(JSON.parse(res.body).installs.bySeed).toEqual([
      { seed: 'devPlugin', done: 2, pending: 0, failed: 0, exhausted: 0 },
      { seed: 'schedulerMcp', done: 0, pending: 0, failed: 1, exhausted: 1 },
    ]);
  });

  it('groups errors by version and returns top signatures with counts', async () => {
    asAdmin();
    const ins = (v: string, msg: string, vis: string) => dbRun(
      `INSERT INTO app_errors (app, version, name, msg, visitor_id, created_at)
       VALUES ('session-manager', ?, 'TypeError', ?, ?, ?)`,
      v, msg, vis, now,
    );
    await ins('0.82.0', 'boom', 'i1');
    await ins('0.82.0', 'boom', 'i2');
    await ins('0.82.0', 'other', 'i1');
    await ins('0.81.0', 'boom', 'i3');

    const res = await app.inject({ method: 'GET', url: '/api/admin/observability/installs' });
    const body = JSON.parse(res.body);

    const bad = body.errorsByVersion.find((e: any) => e.version === '0.82.0');
    expect(bad.errors).toBe(3);
    expect(bad.visitors).toBe(2);

    expect(body.topSignatures[0].msg).toBe('boom');
    expect(body.topSignatures[0].n).toBe(3);
    expect(body.topSignatures[0].visitors).toBe(3);
  });

  it('the main observability payload advertises desktop apps', async () => {
    asAdmin();
    await seedInstall('a');
    const res = await app.inject({ method: 'GET', url: '/api/admin/observability' });
    const body = JSON.parse(res.body);
    expect(body.desktopApps).toEqual([{ app: 'session-manager', installs: 1, active7: 1 }]);
  });
});

async function insertHit(opts: {
  path: string; slug: string | null; visitor: string; status?: number; isBot?: number;
  visitorId?: string | null; clientVid?: string | null; isAdmin?: number;
}) {
  const ts = Date.now() - 60_000;
  await dbRun(
    `INSERT INTO page_hits (ts_ms, date, path, slug, status, referrer_host, visitor_hash, country, device, browser, os, is_bot, visitor_id, client_vid, is_admin)
     VALUES (?, ?, ?, ?, ?, NULL, ?, 'US', 'desktop', 'Chrome', 'Linux', ?, ?, ?, ?)`,
    ts, new Date(ts).toISOString().slice(0, 10), opts.path, opts.slug,
    opts.status ?? 200, opts.visitor, opts.isBot ?? 0,
    opts.visitorId ?? null, opts.clientVid ?? null, opts.isAdmin ?? 0,
  );
}

async function seedTraffic() {
  await insertHit({ path: '/projects/demo/', slug: 'demo', visitor: 'v1' });
  await insertHit({ path: '/projects/demo/', slug: 'demo', visitor: 'v2' });
  await insertHit({ path: '/projects/demo/', slug: 'demo', visitor: 'bot1', isBot: 1 });
  await insertHit({ path: '/projects/demo/missing', slug: 'demo', visitor: 'v3', status: 404 });
}

describe('GET /api/admin/traffic', () => {
  it('rejects non-admin with 403', async () => {
    const res = await get('/api/admin/traffic');
    expect(res.statusCode).toBe(403);
  });

  it('reports human hits, bots and 404s separately', async () => {
    asAdmin();
    await seedTraffic();
    const res = await get('/api/admin/traffic');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.days).toBe(7);
    expect(body.totals).toEqual({ hits: 2, visitors: 2, confirmedVisitors: 0, botHits: 1, notFound: 1, clicks: 0 });
    expect(body.topClicks).toEqual([]);
    expect(body.bySlug[0].slug).toBe('demo');
    expect(body.recent.length).toBe(4);
    expect(body.quality).toEqual({ botVisitors: 1, singleHitVisitors: 2, cookieVisitors: 0, cookieSince: null });
  });

  it('quality counts single-hit visitors and bilko_vid cookie uniques', async () => {
    asAdmin();
    await seedTraffic();
    await insertHit({ path: '/b', slug: null, visitor: 'v1' });
    await dbRun(`UPDATE page_hits SET client_vid = 'c1' WHERE visitor_hash = 'v1'`);
    const body = JSON.parse((await get('/api/admin/traffic')).body);
    expect(body.quality.singleHitVisitors).toBe(1);
    expect(body.quality.cookieVisitors).toBe(1);
    expect(body.quality.cookieSince).toBe(new Date(Date.now() - 60_000).toISOString().slice(0, 10));
  });
});

describe('GET /api/admin/traffic byClass', () => {
  async function insertClassHit(path: string, visitor: string, cls: string | null, isBot: number, status = 200) {
    await insertHit({ path, slug: null, visitor, isBot, status });
    await dbRun(
      `UPDATE page_hits SET visitor_class = ? WHERE visitor_hash = ? AND path = ?`,
      cls, visitor, path,
    );
  }

  it('breaks hits down by visitor class, zero-filled, NULL derived from is_bot', async () => {
    asAdmin();
    await insertClassHit('/p', 'h1', 'human', 0);
    await insertClassHit('/p', 'h2', 'human', 0);
    await insertClassHit('/p', 'ai1', 'ai_crawler', 1);
    await insertClassHit('/q', 'ai1', 'ai_crawler', 1);
    await insertClassHit('/p', 'api1', 'api_client', 1);
    await insertClassHit('/q', 'old1', null, 1);
    await insertClassHit('/q', 'old2', null, 0);
    await insertClassHit('/err', 'h3', 'human', 0, 404);
    const body = JSON.parse((await get('/api/admin/traffic')).body);

    expect(body.byClass.map((c: { class: string }) => c.class)).toEqual(
      ['human', 'search_crawler', 'ai_crawler', 'ai_user_agent', 'api_client', 'script'],
    );
    const by = Object.fromEntries(body.byClass.map((c: { class: string; hits: number; visitors: number }) => [c.class, c]));
    expect(by.human).toEqual({ class: 'human', hits: 3, visitors: 3 });
    expect(by.ai_crawler).toEqual({ class: 'ai_crawler', hits: 2, visitors: 1 });
    expect(by.api_client).toEqual({ class: 'api_client', hits: 1, visitors: 1 });
    expect(by.script).toEqual({ class: 'script', hits: 1, visitors: 1 });
    expect(by.search_crawler).toEqual({ class: 'search_crawler', hits: 0, visitors: 0 });
    const sum = body.byClass.reduce((n: number, c: { hits: number }) => n + c.hits, 0);
    expect(sum).toBe(7);

    const tp = body.topPagesByClass as { path: string; class: string; hits: number; visitors: number }[];
    expect(tp).toContainEqual({ path: '/p', class: 'human', hits: 2, visitors: 2 });
    expect(tp).toContainEqual({ path: '/q', class: 'ai_crawler', hits: 1, visitors: 1 });
    expect(tp).toContainEqual({ path: '/q', class: 'script', hits: 1, visitors: 1 });
    expect(tp.some(r => r.path === '/err')).toBe(false);

    const rc = Object.fromEntries(body.recent.map((r: { visitorId: string; visitorClass: string }) => [r.visitorId, r.visitorClass]));
    expect(rc.ai1).toBe('ai_crawler');
    expect(rc.old1).toBe('script');
    expect(rc.old2).toBe('human');
  });
});

describe('GET /api/admin/traffic clicks', () => {
  async function insertClick(visitor: string, isBot = 0) {
    const now = Date.now();
    await dbRun(
      `INSERT INTO click_events (ts_ms, date, path, slug, tag, label, href, visitor_hash, is_bot)
       VALUES (?, ?, '/projects/demo/', 'demo', 'button', 'Buy now', NULL, ?, ?)`,
      now, new Date(now).toISOString().slice(0, 10), visitor, isBot,
    );
  }

  it('aggregates human clicks and excludes bots', async () => {
    asAdmin();
    await insertClick('v1');
    await insertClick('v1');
    await insertClick('v2');
    await insertClick('bot1', 1);
    const body = JSON.parse((await get('/api/admin/traffic')).body);
    expect(body.totals.clicks).toBe(3);
    expect(body.topClicks[0]).toMatchObject({ path: '/projects/demo/', tag: 'button', label: 'Buy now', clicks: 3, visitors: 2 });
  });
});

describe('observability rollup traffic24h', () => {
  it('counts human page_hits per slug', async () => {
    asAdmin();
    await insertManifest('demo');
    await seedTraffic();
    const res = await get('/api/admin/observability');
    const row = JSON.parse(res.body).rows.find((r: any) => r.slug === 'demo');
    expect(row.traffic24h).toBe(2);
  });
});

describe('GET /api/admin/traffic full detail', () => {
  // visitorId is the ip+ua hash; clientVid is the bilko_vid cookie id that sessions.visitor_id holds.
  async function hit(o: { ts: number; path: string; visitorId?: string | null; hash?: string; isAdmin?: number; email?: string | null; ip?: string; ua?: string; ref?: string | null; clientVid?: string | null }) {
    await dbRun(
      `INSERT INTO page_hits (ts_ms, date, path, slug, status, referrer_host, visitor_hash, country, device, browser, os, is_bot, ip, ua, referrer, visitor_id, user_email, is_admin, client_vid)
       VALUES (?, ?, ?, NULL, 200, NULL, ?, 'US', 'desktop', 'Chrome', 'Linux', 0, ?, ?, ?, ?, ?, ?, ?)`,
      o.ts, new Date(o.ts).toISOString().slice(0, 10), o.path, o.hash ?? 'h',
      o.ip ?? '1.2.3.4', o.ua ?? 'UA/1', o.ref ?? null, o.visitorId ?? null, o.email ?? null, o.isAdmin ?? 0,
      o.clientVid ?? null,
    );
  }
  async function click(ts: number, visitorId: string, label: string, clientVid: string | null = null) {
    await dbRun(
      `INSERT INTO click_events (ts_ms, date, path, slug, tag, label, href, visitor_hash, is_bot, ip, visitor_id, user_email, is_admin, client_vid)
       VALUES (?, ?, '/a', NULL, 'button', ?, '/go', 'h', 0, '1.2.3.4', ?, NULL, 0, ?)`,
      ts, new Date(ts).toISOString().slice(0, 10), label, visitorId, clientVid,
    );
  }

  it('recent rows carry ip/ua/userEmail and visitors aggregate hits+clicks', async () => {
    asAdmin();
    const now = Date.now();
    await hit({ ts: now - 5000, path: '/a', visitorId: 'vid1', email: 'x@y.com', ref: 'https://r.com/p' });
    await hit({ ts: now - 4000, path: '/b', visitorId: 'vid1', email: 'x@y.com' });
    await click(now - 3000, 'vid1', 'Buy');
    const body = JSON.parse((await get('/api/admin/traffic')).body);
    expect(body.recent[0]).toMatchObject({ ip: '1.2.3.4', ua: 'UA/1', visitorId: 'vid1', userEmail: 'x@y.com', isAdmin: false });
    expect(body.totals.visitors).toBe(1);
    expect(body.visitors).toHaveLength(1);
    expect(body.visitors[0]).toMatchObject({ visitorId: 'vid1', ip: '1.2.3.4', userEmail: 'x@y.com', hits: 2, clicks: 1, pages: 2, isAdmin: false });
  });

  it('recent rows carry sessionId (null when absent)', async () => {
    asAdmin();
    const now = Date.now();
    await hit({ ts: now - 5000, path: '/a' });
    await dbRun(`UPDATE page_hits SET session_id = 's-123' WHERE path = '/a'`);
    await hit({ ts: now - 6000, path: '/b' });
    const body = JSON.parse((await get('/api/admin/traffic')).body);
    expect(body.recent[0].sessionId).toBe('s-123');
    expect(body.recent[1].sessionId).toBeNull();
  });

  it('counts one visitor_id once across days in totals, topPages, bySlug and topClicks', async () => {
    asAdmin();
    const now = Date.now();
    const day = 86_400_000;
    for (const [ts, hash] of [[now - 60_000, 'hash-day2'], [now - day - 60_000, 'hash-day1']] as const) {
      const date = new Date(ts).toISOString().slice(0, 10);
      await dbRun(
        `INSERT INTO page_hits (ts_ms, date, path, slug, status, referrer_host, visitor_hash, country, device, browser, os, is_bot, visitor_id)
         VALUES (?, ?, '/projects/stable/', 'stable', 200, NULL, ?, 'US', 'desktop', 'Chrome', 'Linux', 0, 'stable-vid')`,
        ts, date, hash,
      );
      await dbRun(
        `INSERT INTO click_events (ts_ms, date, path, slug, tag, label, href, visitor_hash, is_bot, visitor_id)
         VALUES (?, ?, '/projects/stable/', 'stable', 'button', 'Stable btn', NULL, ?, 0, 'stable-vid')`,
        ts, date, hash,
      );
    }
    const body = JSON.parse((await get('/api/admin/traffic?days=7&slug=stable')).body);
    expect(body.totals.visitors).toBe(1);
    expect(body.topPages[0]).toMatchObject({ path: '/projects/stable/', hits: 2, visitors: 1 });
    expect(body.bySlug[0]).toMatchObject({ slug: 'stable', hits: 2, visitors: 1 });
    expect(body.topClicks[0]).toMatchObject({ label: 'Stable btn', clicks: 2, visitors: 1 });
  });

  it('self=exclude drops admin rows; default includes and flags them', async () => {
    asAdmin();
    const now = Date.now();
    await hit({ ts: now - 2000, path: '/a', visitorId: 'me', isAdmin: 1 });
    await hit({ ts: now - 1000, path: '/a', visitorId: 'other' });
    const all = JSON.parse((await get('/api/admin/traffic')).body);
    expect(all.totals.hits).toBe(2);
    expect(all.visitors.find((v: any) => v.visitorId === 'me').isAdmin).toBe(true);
    const ex = JSON.parse((await get('/api/admin/traffic?self=exclude')).body);
    expect(ex.totals.hits).toBe(1);
    expect(ex.visitors.map((v: any) => v.visitorId)).toEqual(['other']);
    expect(ex.recent).toHaveLength(1);
  });

  it('timeline merges hits and clicks in time order and 403s non-admins', async () => {
    expect((await get('/api/admin/traffic/visitor/vid1')).statusCode).toBe(403);
    asAdmin();
    const now = Date.now();
    await hit({ ts: now - 3000, path: '/a', visitorId: 'vid1' });
    await click(now - 2000, 'vid1', 'Buy');
    await hit({ ts: now - 1000, path: '/b', visitorId: 'vid1' });
    await hit({ ts: now - 1500, path: '/z', visitorId: 'other' });
    const body = JSON.parse((await get('/api/admin/traffic/visitor/vid1')).body);
    expect(body.events.map((e: any) => [e.kind, e.path])).toEqual([['hit', '/a'], ['click', '/a'], ['hit', '/b']]);
    expect(body.events[1]).toMatchObject({ label: 'Buy', href: '/go', ip: '1.2.3.4' });
  });

  it('timeline takes a bilko_vid cookie id and follows that browser across ip+ua hashes', async () => {
    asAdmin();
    const now = Date.now();
    // One browser (cookie c-1) on two networks, so two ip+ua hashes.
    await hit({ ts: now - 3000, path: '/a', visitorId: 'hash-home', clientVid: 'c-1' });
    await click(now - 2000, 'hash-home', 'Buy', 'c-1');
    await hit({ ts: now - 1000, path: '/b', visitorId: 'hash-cafe', clientVid: 'c-1' });
    await hit({ ts: now - 1500, path: '/z', visitorId: 'hash-other', clientVid: 'c-2' });
    const body = JSON.parse((await get('/api/admin/traffic/visitor/c-1')).body);
    expect(body.visitorId).toBe('c-1');
    expect(body.events.map((e: any) => [e.kind, e.path])).toEqual([['hit', '/a'], ['click', '/a'], ['hit', '/b']]);
    expect(body.events[1]).toMatchObject({ label: 'Buy', href: '/go' });
    // An ip+ua hash still matches only its own rows.
    const home = JSON.parse((await get('/api/admin/traffic/visitor/hash-home')).body);
    expect(home.events.map((e: any) => [e.kind, e.path])).toEqual([['hit', '/a'], ['click', '/a']]);
  });
});

describe('GET /api/admin/traffic mine and bots filters', () => {
  type RecentHit = { path: string; isBot: boolean; isMine: boolean };
  type ClassRow = { class: string; hits: number; visitors: number };

  // The admin row is where both owner ids come from: visitor_id own-h (ip+ua hash) and client_vid own-c (bilko_vid cookie).
  async function seedOwnerTraffic() {
    await insertHit({ path: '/p/admin', slug: 'demo', visitor: 'x1', isAdmin: 1, visitorId: 'own-h', clientVid: 'own-c' });
    // Signed out on another network: only the cookie ties it to the owner.
    await insertHit({ path: '/p/signed-out', slug: 'demo', visitor: 'x2', visitorId: 'net-h', clientVid: 'own-c' });
    // Same ip+ua hash as the admin row, no cookie.
    await insertHit({ path: '/p/same-hash', slug: 'demo', visitor: 'x3', visitorId: 'own-h' });
    await insertHit({ path: '/p/stranger', slug: 'demo', visitor: 'x4', visitorId: 'str-h', clientVid: 'str-c' });
    await insertHit({ path: '/p/bot', slug: 'demo', visitor: 'x5', visitorId: 'bot-h', isBot: 1 });
  }
  async function traffic(qs = '') {
    const res = await get(`/api/admin/traffic${qs}`);
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body);
  }
  const recentPaths = (body: { recent: RecentHit[] }) => body.recent.map(r => r.path).sort();
  // generatedAt and byWeek's window bounds come from the request clock.
  const withoutClock = (body: Record<string, unknown>) => ({
    ...body, generatedAt: 0,
    byWeek: (body.byWeek as { visitors: number }[]).map(w => w.visitors),
  });

  // loadOwnerIds also reads page_views; keep it empty so the owner ids come only from the seed.
  beforeEach(async () => {
    await dbRun('DELETE FROM page_views');
  });

  it('default counts every human, flags the owner hits in recent and echoes the filters', async () => {
    asAdmin();
    await seedOwnerTraffic();
    const body = await traffic();
    expect(body.totals).toEqual({ hits: 4, visitors: 3, confirmedVisitors: 2, botHits: 1, notFound: 0, clicks: 0 });
    expect(body.visitors.map((v: { visitorId: string }) => v.visitorId).sort()).toEqual(['net-h', 'own-h', 'str-h']);
    expect(body.recent).toHaveLength(5);
    expect(Object.fromEntries((body.recent as RecentHit[]).map(r => [r.path, r.isMine]))).toEqual({
      '/p/admin': true,
      '/p/signed-out': true,
      '/p/same-hash': true,
      '/p/stranger': false,
      '/p/bot': false,
    });
    expect(body.filters).toEqual({ mine: 'include', bots: 'include', mineHits: 3, path: null });
  });

  it('mine=exclude and self=exclude both drop the three owner hits from totals, visitors and recent', async () => {
    asAdmin();
    await seedOwnerTraffic();
    const mine = await traffic('?mine=exclude');
    expect(mine.totals).toEqual({ hits: 1, visitors: 1, confirmedVisitors: 0, botHits: 1, notFound: 0, clicks: 0 });
    expect(mine.visitors.map((v: { visitorId: string }) => v.visitorId)).toEqual(['str-h']);
    expect(recentPaths(mine)).toEqual(['/p/bot', '/p/stranger']);
    expect((mine.recent as RecentHit[]).some(r => r.isMine)).toBe(false);
    expect(mine.filters).toEqual({ mine: 'exclude', bots: 'include', mineHits: 3, path: null });

    const self = await traffic('?self=exclude');
    expect(withoutClock(self)).toEqual(withoutClock(mine));
  });

  it('bots=exclude drops bots from recent and byClass while totals.botHits still counts them', async () => {
    asAdmin();
    await seedOwnerTraffic();
    const all = await traffic();
    expect((all.byClass as ClassRow[]).find(c => c.class === 'script')).toEqual({ class: 'script', hits: 1, visitors: 1 });

    const body = await traffic('?bots=exclude');
    expect(body.totals).toEqual({ hits: 4, visitors: 3, confirmedVisitors: 2, botHits: 1, notFound: 0, clicks: 0 });
    expect(recentPaths(body)).toEqual(['/p/admin', '/p/same-hash', '/p/signed-out', '/p/stranger']);
    expect((body.recent as RecentHit[]).some(r => r.isBot)).toBe(false);
    const byClass = body.byClass as ClassRow[];
    expect(byClass).toHaveLength(6);
    expect(byClass.find(c => c.class === 'human')).toEqual({ class: 'human', hits: 4, visitors: 3 });
    expect(byClass.filter(c => c.class !== 'human' && c.hits !== 0)).toEqual([]);
    expect((body.topPagesByClass as ClassRow[]).filter(r => r.class !== 'human')).toEqual([]);
    expect(body.filters).toEqual({ mine: 'include', bots: 'exclude', mineHits: 3, path: null });

    const both = await traffic('?mine=exclude&bots=exclude');
    expect(recentPaths(both)).toEqual(['/p/stranger']);
    expect(both.filters).toEqual({ mine: 'exclude', bots: 'exclude', mineHits: 3, path: null });
  });

  it('binds the mine clause after the slug, and mineHits follows the slug', async () => {
    asAdmin();
    await seedOwnerTraffic();
    const demo = await traffic('?slug=demo&mine=exclude');
    expect(demo.totals.hits).toBe(1);
    expect(recentPaths(demo)).toEqual(['/p/bot', '/p/stranger']);
    expect(demo.filters.mineHits).toBe(3);
    expect((await traffic('?slug=other')).filters.mineHits).toBe(0);
  });

  it('mine=exclude drops the owner clicks from clicks and visitor click counts', async () => {
    asAdmin();
    await seedOwnerTraffic();
    for (const [visitorId, clientVid] of [['net-h', 'own-c'], ['str-h', 'str-c']] as const) {
      const now = Date.now();
      await dbRun(
        `INSERT INTO click_events (ts_ms, date, path, slug, tag, label, href, visitor_hash, is_bot, visitor_id, client_vid, is_admin)
         VALUES (?, ?, '/p/demo', 'demo', 'button', 'Go', NULL, ?, 0, ?, ?, 0)`,
        now, new Date(now).toISOString().slice(0, 10), visitorId, visitorId, clientVid,
      );
    }
    expect((await traffic()).totals.clicks).toBe(2);
    const ex = await traffic('?mine=exclude');
    expect(ex.totals.clicks).toBe(1);
    expect(ex.topClicks).toHaveLength(1);
    expect(ex.topClicks[0]).toMatchObject({ label: 'Go', clicks: 1, visitors: 1 });
    expect(ex.visitors).toHaveLength(1);
    expect(ex.visitors[0]).toMatchObject({ visitorId: 'str-h', clicks: 1 });
  });
});

describe('aggregator — cost alerts', () => {
  it('returns global alerts once and keeps per-row alerts to their own slug', async () => {
    asAdmin();
    await insertManifest('slug-a');
    await insertManifest('slug-b');
    const now = Math.floor(Date.now() / 1000);
    await dbRun(
      `INSERT INTO cost_alerts (alert_kind, app_slug, details_json, created_at) VALUES (?, NULL, ?, ?)`,
      'global_spend', '{"g":1}', now,
    );
    await dbRun(
      `INSERT INTO cost_alerts (alert_kind, app_slug, details_json, created_at) VALUES (?, ?, ?, ?)`,
      'app_spend', 'slug-a', '{"a":1}', now,
    );
    const body = JSON.parse((await get('/api/admin/observability')).body);
    const rowA = body.rows.find((r: any) => r.slug === 'slug-a');
    const rowB = body.rows.find((r: any) => r.slug === 'slug-b');
    expect(rowA.openAlerts).toHaveLength(1);
    expect(rowA.openAlerts[0].kind).toBe('app_spend');
    expect(rowB.openAlerts).toHaveLength(0);
    expect(body.globalAlerts).toEqual([{ kind: 'global_spend', details: '{"g":1}' }]);
  });
});

describe('blog-cadence auth gate', () => {
  it('rejects unauthenticated request with 403', async () => {
    const res = await get('/api/admin/blog-cadence');
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /api/admin/observability/errors', () => {
  const now = () => Math.floor(Date.now() / 1000);
  async function insertError(o: {
    app?: string; name?: string | null; stack?: string | null; msg?: string;
    version?: string | null; env?: string | null; ageSec?: number; url?: string | null;
    context?: string | null;
  } = {}) {
    await dbRun(
      `INSERT INTO app_errors (app, version, name, msg, stack, url, ua, session_id, context_json, created_at, env)
       VALUES (?, ?, ?, ?, ?, ?, 'ua-test', 'sess-1', ?, ?, ?)`,
      o.app ?? 'alpha', o.version === undefined ? '1.0.0' : o.version,
      o.name === undefined ? 'TypeError' : o.name, o.msg ?? 'boom',
      o.stack === undefined ? 'at foo (a.js:1)' : o.stack, o.url ?? '/x',
      o.context === undefined ? null : o.context,
      now() - (o.ageSec ?? 10), o.env === undefined ? null : o.env,
    );
  }

  it('returns 403 without admin on both endpoints', async () => {
    expect((await get('/api/admin/observability/errors')).statusCode).toBe(403);
    expect((await get('/api/admin/observability/errors/1')).statusCode).toBe(403);
  });

  it('groups by signature with counts, versions, and ordering', async () => {
    asAdmin();
    await insertError({ version: '1.0.0' });
    await insertError({ version: '1.1.0' });
    await insertError({ version: '1.1.0' });
    await insertError({ name: 'RangeError', stack: 'at bar (b.js:2)', msg: 'range' });
    const res = await get('/api/admin/observability/errors');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.env).toBe('prod');
    expect(body.days).toBe(1);
    expect(body.totals).toEqual({ errors: 4, groups: 2 });
    expect(body.groups).toHaveLength(2);
    const [g1, g2] = body.groups;
    expect(g1).toMatchObject({ app: 'alpha', name: 'TypeError', count: 3, sampleUrl: '/x' });
    expect(g1.signature).toBe('TypeError|at foo (a.js:1)');
    expect(g1.versions.sort()).toEqual(['1.0.0', '1.1.0']);
    expect(typeof g1.sampleId).toBe('number');
    expect(g2).toMatchObject({ name: 'RangeError', count: 1 });
  });

  it('filters by app and env (NULL env counts as prod)', async () => {
    asAdmin();
    await insertError({ app: 'alpha', env: null });
    await insertError({ app: 'beta', env: 'prod' });
    await insertError({ app: 'beta', env: 'dev' });
    const byApp = (await get('/api/admin/observability/errors?app=beta')).json();
    expect(byApp.app).toBe('beta');
    expect(byApp.totals.errors).toBe(1);
    const prod = (await get('/api/admin/observability/errors')).json();
    expect(prod.totals.errors).toBe(2);
    const dev = (await get('/api/admin/observability/errors?env=dev')).json();
    expect(dev.totals.errors).toBe(1);
    expect(dev.groups[0].app).toBe('beta');
  });

  it('respects the days window', async () => {
    asAdmin();
    await insertError({ ageSec: 2 * 86_400 });
    expect((await get('/api/admin/observability/errors')).json().totals.errors).toBe(0);
    expect((await get('/api/admin/observability/errors?days=3')).json().totals.errors).toBe(1);
  });

  it('treats an injection-style app value as a literal', async () => {
    asAdmin();
    await insertError();
    const res = await get(`/api/admin/observability/errors?app=${encodeURIComponent("x' OR '1'='1")}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().groups).toEqual([]);
  });

  it('detail: 400 for bad id, 404 for unknown, full row with parsed context', async () => {
    asAdmin();
    await insertError({ context: '{"k":1}' });
    const list = (await get('/api/admin/observability/errors')).json();
    const id = list.groups[0].sampleId;
    expect((await get('/api/admin/observability/errors/abc')).statusCode).toBe(400);
    expect((await get('/api/admin/observability/errors/999999')).statusCode).toBe(404);
    const ok = await get(`/api/admin/observability/errors/${id}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      id, app: 'alpha', stack: 'at foo (a.js:1)', url: '/x', ua: 'ua-test',
      session_id: 'sess-1', version: '1.0.0', context_json: { k: 1 },
    });
    expect(ok.json()).toHaveProperty('created_at');
    expect(ok.json()).toHaveProperty('env');
  });
});
