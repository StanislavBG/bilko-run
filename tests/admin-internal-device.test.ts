import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';

// Real requireAdmin/requireAdminSession over a mocked Clerk backend: ADMIN_TOKEN is the owner's
// session, USER_TOKEN a signed-in stranger, and any other bearer (including bka_ keys) fails verifyToken.
const { verifyTokenMock, getUserMock, createClerkClientMock } = vi.hoisted(() => ({
  verifyTokenMock: vi.fn(),
  getUserMock: vi.fn(),
  createClerkClientMock: vi.fn(),
}));

vi.mock('@clerk/backend', () => ({
  verifyToken: verifyTokenMock,
  createClerkClient: createClerkClientMock,
}));

import { initDb, dbAll, dbRun } from '../server/db.js';
import { registerAdminInternalDeviceRoutes } from '../server/routes/admin-internal-device.js';
import { loadOwnerIds } from '../server/traffic-filters.js';

const ADMIN_EMAIL = 'bilkobibitkov2000@gmail.com';
const ADMIN_TOKEN = 'clerk-admin-session';
const USER_TOKEN = 'clerk-user-session';
const URL = '/api/admin/internal-device';
const VID = '3f2b8c1e-7d4a-4b9e-9c3f-1a2b3c4d5e6f';
const OTHER_VID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SID = '0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6';
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const app = Fastify({ logger: false });
registerAdminInternalDeviceRoutes(app);

beforeAll(async () => {
  process.env.CLERK_SECRET_KEY = 'test-secret';
  createClerkClientMock.mockReturnValue({ users: { getUser: getUserMock } });
  verifyTokenMock.mockImplementation(async (t: string) => {
    if (t === ADMIN_TOKEN) return { sub: 'user_admin' };
    if (t === USER_TOKEN) return { sub: 'user_stranger' };
    throw new Error('invalid token');
  });
  getUserMock.mockImplementation(async (sub: string) => ({
    primaryEmailAddress: { emailAddress: sub === 'user_admin' ? ADMIN_EMAIL : 'stranger@example.com' },
  }));
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  await dbRun('DELETE FROM internal_devices');
});

type Req = { token?: string; cookie?: string; ua?: string; payload?: unknown };

function headers(o: Req): Record<string, string> {
  const h: Record<string, string> = {};
  if (o.token) h.authorization = `Bearer ${o.token}`;
  if (o.cookie) h.cookie = o.cookie;
  if (o.ua) h['user-agent'] = o.ua;
  return h;
}

const vidCookie = (vid: string) => `theme=dark; bilko_sid=${SID}; bilko_vid=${vid}`;
const post = (o: Req = {}) =>
  app.inject({ method: 'POST', url: URL, headers: headers(o), ...(o.payload === undefined ? {} : { payload: o.payload as object }) });
const del = (o: Req = {}) =>
  app.inject({ method: 'DELETE', url: URL, headers: headers(o), ...(o.payload === undefined ? {} : { payload: o.payload as object }) });

const ids = async () => (await dbAll<{ visitor_id: string }>('SELECT visitor_id FROM internal_devices ORDER BY visitor_id')).map((r) => r.visitor_id);
const labelOf = async (vid: string) =>
  (await dbAll<{ label: string | null }>('SELECT label FROM internal_devices WHERE visitor_id = ?', vid))[0]?.label;

describe('internal-device body.visitorId', () => {
  it('POST marks an explicit UUID with no cookie, and it reaches the owner filter', async () => {
    const res = await post({ token: ADMIN_TOKEN, payload: { visitorId: OTHER_VID, label: 'SM desktop' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().current).toEqual({ visitorId: null, marked: false });
    expect(await ids()).toEqual([OTHER_VID]);
    expect((await loadOwnerIds()).cookieIds).toContain(OTHER_VID);
  });

  it('POST marks the explicit id instead of the cookie id, labelled desktop install not the request UA', async () => {
    expect((await post({ token: ADMIN_TOKEN, cookie: vidCookie(VID), ua: MAC_CHROME, payload: { visitorId: OTHER_VID } })).statusCode).toBe(200);
    expect(await ids()).toEqual([OTHER_VID]);
    expect(await labelOf(OTHER_VID)).toBe('desktop install');
  });

  it('cookie-path mark without a label uses the request UA label', async () => {
    expect((await post({ token: ADMIN_TOKEN, cookie: vidCookie(VID), ua: MAC_CHROME })).statusCode).toBe(200);
    expect(await labelOf(VID)).toBe('Chrome on Mac');
  });

  it('explicit ids are stored and matched exactly as sent', async () => {
    const upper = OTHER_VID.toUpperCase();
    expect((await post({ token: ADMIN_TOKEN, payload: { visitorId: OTHER_VID } })).statusCode).toBe(200);
    expect((await post({ token: ADMIN_TOKEN, payload: { visitorId: upper } })).statusCode).toBe(200);
    expect((await ids()).sort()).toEqual([OTHER_VID, upper].sort());
    expect((await del({ token: ADMIN_TOKEN, payload: { visitorId: upper } })).statusCode).toBe(200);
    expect(await ids()).toEqual([OTHER_VID]);
  });

  it('rejects an invalid visitorId with 400 and writes nothing', async () => {
    for (const visitorId of ['not-a-uuid', 42, `${OTHER_VID}x`]) {
      const res = await post({ token: ADMIN_TOKEN, cookie: vidCookie(VID), payload: { visitorId } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/visitorId must be/);
    }
    expect((await del({ token: ADMIN_TOKEN, payload: { visitorId: 'nope' } })).statusCode).toBe(400);
    expect(await ids()).toEqual([]);
  });

  it('unauthenticated or non-admin requests with visitorId are rejected and write nothing', async () => {
    await dbRun('INSERT INTO internal_devices (visitor_id, label, marked_at_ms) VALUES (?, ?, ?)', VID, null, 1);
    for (const token of [undefined, USER_TOKEN]) {
      const p = await post({ token, payload: { visitorId: OTHER_VID } });
      expect([401, 403]).toContain(p.statusCode);
      const d = await del({ token, payload: { visitorId: VID } });
      expect([401, 403]).toContain(d.statusCode);
    }
    expect(await ids()).toEqual([VID]);
  });

  it('DELETE unmarks an explicit id and leaves the cookie device marked', async () => {
    await dbRun('INSERT INTO internal_devices (visitor_id, label, marked_at_ms) VALUES (?, ?, ?), (?, ?, ?)', VID, null, 1, OTHER_VID, null, 2);
    const res = await del({ token: ADMIN_TOKEN, cookie: vidCookie(VID), payload: { visitorId: OTHER_VID } });
    expect(res.statusCode).toBe(200);
    expect(res.json().current).toEqual({ visitorId: VID, marked: true });
    expect(await ids()).toEqual([VID]);
  });

  it('cookie path is unchanged: marks and unmarks the cookie id, and errors without a cookie', async () => {
    const m = await post({ token: ADMIN_TOKEN, cookie: vidCookie(VID) });
    expect(m.statusCode).toBe(200);
    expect(m.json().current).toEqual({ visitorId: VID, marked: true });
    expect(await ids()).toEqual([VID]);
    const noCookie = await post({ token: ADMIN_TOKEN });
    expect(noCookie.statusCode).toBe(400);
    expect(noCookie.json().error).toMatch(/bilko_vid cookie/);
    expect((await del({ token: ADMIN_TOKEN, cookie: vidCookie(VID) })).statusCode).toBe(200);
    expect(await ids()).toEqual([]);
  });
});
