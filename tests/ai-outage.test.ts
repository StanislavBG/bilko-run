import { vi, describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('../server/clerk.js', () => ({
  verifyClerkToken: async () => null,
  requireAuth: async () => 'buyer@example.com',
  ADMIN_EMAILS: [],
}));
vi.mock('../server/services/stripe.js', () => ({
  hasPurchased: async () => false,
  getActiveSubscriptionLive: async () => ({ isPro: false, tier: 'free' }),
}));

import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { initDb, dbRun, dbAll } from '../server/db.js';
import { grantFreeTokens, getTokenBalance } from '../server/services/tokens.js';
import { AI_UNAVAILABLE_MESSAGE } from '../server/services/ai-health.js';
import { registerHeadlineGraderRoutes } from '../server/routes/tools/headline-grader.js';
import { registerStackAuditRoutes } from '../server/routes/tools/stack-audit.js';
import { unseenAlert } from '../scripts/ai-alert-notify.js';

const gemini = vi.fn();
const refuse = (status: number, message: string) => async () =>
  new Response(JSON.stringify({ error: { code: status, message } }), { status });
const noCredit = refuse(402, 'Your prepayment credits are depleted.');
const answer = async () => new Response(JSON.stringify({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ total_score: 70, grade: 'B' }) }] } }],
}), { status: 200 });

let app: FastifyInstance;
const grade = () => app.inject({
  method: 'POST', url: '/api/demos/headline-grader', payload: { headline: 'Cut your AWS bill 40% in a week' },
});
const alerts = () => dbAll<{ id: number; alert_kind: string; details_json: string; resolved_at: number | null }>(
  'SELECT * FROM cost_alerts ORDER BY id');

beforeAll(async () => {
  await initDb();
  app = Fastify({ logger: false });
  registerHeadlineGraderRoutes(app);
  registerStackAuditRoutes(app);
  await app.ready();
});

beforeEach(async () => {
  for (const t of ['usage_tracking', 'usage_daily', 'cost_alerts', 'app_errors']) await dbRun(`DELETE FROM ${t}`);
  vi.stubEnv('GEMINI_API_KEY', 'k');
  vi.stubGlobal('fetch', gemini.mockReset().mockImplementation(noCredit));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Gemini out of credit', () => {
  it('tells the visitor, counts no free use, reports each failure and alerts once', async () => {
    for (let i = 0; i < 4; i++) { // one more than the free limit
      const res = await grade();
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: AI_UNAVAILABLE_MESSAGE });
    }
    expect(await dbAll('SELECT * FROM usage_tracking')).toEqual([]);
    const errors = await dbAll<{ app: string; name: string }>('SELECT app, name FROM app_errors');
    expect(errors).toHaveLength(4);
    expect(errors[0]).toMatchObject({ app: 'ai-tools', name: 'gemini.no_credit' });
    expect(await alerts()).toHaveLength(1);
  });

  it('works again once credit is back, closes the alert, and a later outage alerts anew', async () => {
    await grade();
    gemini.mockImplementation(answer);
    expect((await grade()).statusCode).toBe(200);
    expect((await alerts())[0].resolved_at).not.toBeNull();
    gemini.mockImplementation(noCredit);
    await grade();
    expect((await alerts()).map((a) => a.resolved_at === null)).toEqual([false, true]);
  });

  it('gives a paid credit back', async () => {
    await grantFreeTokens('buyer@example.com');
    const before = await getTokenBalance('buyer@example.com');
    const res = await app.inject({
      method: 'POST', url: '/api/demos/stack-audit', payload: { tools: 'Slack, Notion, Jira, Linear, Figma', team_size: 5 },
    });
    expect(res.statusCode).toBe(503);
    expect(await getTokenBalance('buyer@example.com')).toBe(before);
  });
});

describe('other Gemini failures', () => {
  it.each([
    [400, 'API key not valid. Please pass a valid API key.'],
    [403, 'Permission denied'],
  ])('a refused key (%i) alerts too', async (status, message) => {
    gemini.mockImplementation(refuse(status, message));
    expect((await grade()).statusCode).toBe(503);
    expect(await alerts()).toHaveLength(1);
  });

  it('a rate limit is reported but does not alert', async () => {
    gemini.mockImplementation(refuse(429, 'You exceeded your current quota, please check your plan and billing details.'));
    expect((await grade()).statusCode).toBe(500);
    expect(await dbAll('SELECT * FROM app_errors')).toHaveLength(1);
    expect(await alerts()).toEqual([]);
  });
});

describe('unseenAlert', () => {
  const a = (id: number, alert_kind = 'ai_tools_down') => ({ id, alert_kind, details_json: '{}' });
  it('picks the newest AI alert and never repeats one', () => {
    expect(unseenAlert([a(3), a(5), a(9, 'user_cap')], 3)?.id).toBe(5);
    expect(unseenAlert([a(5)], 5)).toBeNull();
  });
});
