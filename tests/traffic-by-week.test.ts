import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import { initDb, dbRun } from '../server/db.js';
import { registerObservabilityRoutes } from '../server/routes/admin-observability.js';

// byWeek: distinct human visitors per rolling 7-day window (4 rows, oldest first),
// computed server-side so weekly numbers never depend on the 100-row visitors list.

vi.mock('../server/clerk.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/clerk.js')>();
  return { ...original, requireAdmin: vi.fn().mockImplementation(async () => 'bilkobibitkov2000@gmail.com') };
});

const app = Fastify({ logger: false });
registerObservabilityRoutes(app);

beforeAll(async () => {
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  await dbRun('DELETE FROM page_hits');
  await dbRun('DELETE FROM click_events');
});

const DAY = 86_400_000;

async function hit(o: { vid: string; agoMs: number; slug?: string | null; path?: string; isBot?: number; status?: number; isAdmin?: number }) {
  const ts = Date.now() - o.agoMs;
  await dbRun(
    `INSERT INTO page_hits (ts_ms, date, path, slug, status, referrer_host, visitor_hash, country, device, browser, os, is_bot, visitor_id, is_admin)
     VALUES (?, ?, ?, ?, ?, NULL, ?, 'US', 'desktop', 'Chrome', 'Linux', ?, ?, ?)`,
    ts, new Date(ts).toISOString().slice(0, 10), o.path ?? '/p', o.slug === undefined ? 'app' : o.slug, o.status ?? 200,
    `hash-${o.vid}`, o.isBot ?? 0, o.vid, o.isAdmin ?? 0,
  );
}

type Body = {
  totals: { visitors: number; hits: number; clicks: number };
  byWeek: { start: string; end: string; visitors: number }[];
  byDay: { date: string; visitors: number }[];
  topPages: { path: string; hits: number; visitors: number }[];
  topClicks: { path: string; clicks: number }[];
  filters: { path: string | null };
};

async function traffic(qs: string): Promise<Body> {
  const res = await app.inject({ method: 'GET', url: `/api/admin/traffic${qs}` });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body) as Body;
}

describe('GET /api/admin/traffic byWeek', () => {
  it('counts a daily repeat visitor once per week, oldest week first', async () => {
    for (let d = 0; d < 28; d++) await hit({ vid: 'daily', agoMs: d * DAY + 60_000 });
    // Week 2 back only: two more visitors.
    await hit({ vid: 'w2-a', agoMs: 15 * DAY });
    await hit({ vid: 'w2-b', agoMs: 16 * DAY });
    // Excluded: bot, error response, other slug, owner, older than 4 weeks.
    await hit({ vid: 'bot', agoMs: DAY, isBot: 1 });
    await hit({ vid: 'err', agoMs: DAY, status: 404 });
    await hit({ vid: 'other', agoMs: DAY, slug: 'other' });
    await hit({ vid: 'owner', agoMs: DAY, isAdmin: 1 });
    await hit({ vid: 'old', agoMs: 29 * DAY });

    const body = await traffic('?days=30&slug=app&self=exclude');
    expect(body.byWeek.map(w => w.visitors)).toEqual([1, 3, 1, 1]);
    // days=30 still sees 'old' (29 days back); byWeek stops at 28 days.
    expect(body.totals.visitors).toBe(4);
    const ends = body.byWeek.map(w => Date.parse(w.end));
    const starts = body.byWeek.map(w => Date.parse(w.start));
    for (let i = 0; i < 4; i++) expect(ends[i] - starts[i]).toBe(7 * DAY);
    for (let i = 1; i < 4; i++) expect(starts[i]).toBe(ends[i - 1]);
  });

  it("newest week equals totals.visitors of the days=7 report for the same slug", async () => {
    await hit({ vid: 'a', agoMs: 60_000 });
    await hit({ vid: 'a', agoMs: 3 * DAY });
    await hit({ vid: 'b', agoMs: 6 * DAY });
    await hit({ vid: 'c', agoMs: 8 * DAY });
    await hit({ vid: 'other', agoMs: DAY, slug: 'other' });

    const week = await traffic('?days=7&slug=app&self=exclude');
    const month = await traffic('?days=30&slug=app&self=exclude');
    expect(week.totals.visitors).toBe(2);
    expect(month.byWeek).toHaveLength(4);
    expect(month.byWeek[3].visitors).toBe(week.totals.visitors);
    expect(week.byWeek[3].visitors).toBe(week.totals.visitors);
  });

  it('returns 4 zero rows when there is no traffic', async () => {
    const body = await traffic('?days=7');
    expect(body.byWeek.map(w => w.visitors)).toEqual([0, 0, 0, 0]);
  });
});

async function click(o: { vid: string; agoMs: number; path: string }) {
  const ts = Date.now() - o.agoMs;
  await dbRun(
    `INSERT INTO click_events (ts_ms, date, path, slug, tag, label, href, visitor_hash, is_bot, visitor_id)
     VALUES (?, ?, ?, NULL, 'a', 'Buy', '/buy/x', ?, 0, ?)`,
    ts, new Date(ts).toISOString().slice(0, 10), o.path, `hash-${o.vid}`, o.vid,
  );
}

describe('GET /api/admin/traffic path filter', () => {
  const PAGE = '/products/session-manager';

  async function seed() {
    await hit({ vid: 'a', agoMs: 60_000, path: PAGE, slug: null });
    await hit({ vid: 'a', agoMs: 2 * DAY, path: PAGE, slug: null });
    await hit({ vid: 'b', agoMs: 3 * DAY, path: `${PAGE}/`, slug: null });
    await hit({ vid: 'c', agoMs: 10 * DAY, path: PAGE, slug: null });
    // Excluded: other page, prefix match, the /projects/ app, bot, owner.
    await hit({ vid: 'd', agoMs: DAY, path: '/products/other', slug: null });
    await hit({ vid: 'e', agoMs: DAY, path: `${PAGE}/pricing`, slug: null });
    await hit({ vid: 'f', agoMs: DAY, path: '/projects/session-manager/', slug: 'session-manager' });
    await hit({ vid: 'bot', agoMs: DAY, path: PAGE, slug: null, isBot: 1 });
    await hit({ vid: 'owner', agoMs: DAY, path: PAGE, slug: null, isAdmin: 1 });
    await click({ vid: 'a', agoMs: 60_000, path: PAGE });
    await click({ vid: 'd', agoMs: DAY, path: '/products/other' });
  }

  it("totals.visitors equals that page's topPages visitors in the unfiltered report", async () => {
    await hit({ vid: 'a', agoMs: 60_000, path: PAGE, slug: null });
    await hit({ vid: 'b', agoMs: 3 * DAY, path: PAGE, slug: null });
    await hit({ vid: 'd', agoMs: DAY, path: '/products/other', slug: null });
    await hit({ vid: 'owner', agoMs: DAY, path: PAGE, slug: null, isAdmin: 1 });
    const all = await traffic('?days=7&self=exclude');
    const row = all.topPages.find(p => p.path === PAGE);
    const one = await traffic(`?days=7&self=exclude&path=${encodeURIComponent(PAGE)}`);
    expect(row?.visitors).toBe(2);
    expect(one.totals.visitors).toBe(row?.visitors);
    expect(one.totals.hits).toBe(row?.hits);
  });

  it('counts only that path (with or without trailing slash) in totals, byWeek, byDay and clicks', async () => {
    await seed();
    const body = await traffic(`?days=30&self=exclude&path=${encodeURIComponent(PAGE)}`);
    expect(body.filters.path).toBe(PAGE);
    expect(body.totals.visitors).toBe(3);
    expect(body.totals.hits).toBe(4);
    expect(body.byWeek.map(w => w.visitors)).toEqual([0, 0, 1, 2]);
    expect(body.byDay.reduce((n, d) => n + d.visitors, 0)).toBe(4);
    expect(new Set(body.topPages.map(p => p.path))).toEqual(new Set([PAGE, `${PAGE}/`]));
    expect(body.totals.clicks).toBe(1);
    expect(body.topClicks.map(c => c.path)).toEqual([PAGE]);

    // A trailing slash in the request matches the same rows.
    const slashed = await traffic(`?days=30&self=exclude&path=${encodeURIComponent(`${PAGE}/`)}`);
    expect(slashed.totals.visitors).toBe(3);
    expect(slashed.filters.path).toBe(`${PAGE}/`);
  });

  it('echoes filters.path as null without the param, and rejects a path without a leading slash', async () => {
    await seed();
    const body = await traffic('?days=30&self=exclude');
    expect(body.filters.path).toBeNull();
    expect(body.totals.visitors).toBe(6);
    const bad = await app.inject({ method: 'GET', url: '/api/admin/traffic?path=products' });
    expect(bad.statusCode).toBe(400);
    const long = await app.inject({ method: 'GET', url: `/api/admin/traffic?path=/${'x'.repeat(200)}` });
    expect(long.statusCode).toBe(400);
  });
});
