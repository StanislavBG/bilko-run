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
});

const DAY = 86_400_000;

async function hit(o: { vid: string; agoMs: number; slug?: string; isBot?: number; status?: number; isAdmin?: number }) {
  const ts = Date.now() - o.agoMs;
  await dbRun(
    `INSERT INTO page_hits (ts_ms, date, path, slug, status, referrer_host, visitor_hash, country, device, browser, os, is_bot, visitor_id, is_admin)
     VALUES (?, ?, '/p', ?, ?, NULL, ?, 'US', 'desktop', 'Chrome', 'Linux', ?, ?, ?)`,
    ts, new Date(ts).toISOString().slice(0, 10), o.slug ?? 'app', o.status ?? 200,
    `hash-${o.vid}`, o.isBot ?? 0, o.vid, o.isAdmin ?? 0,
  );
}

type Body = { totals: { visitors: number }; byWeek: { start: string; end: string; visitors: number }[] };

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
