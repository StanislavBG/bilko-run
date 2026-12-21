import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import { initDb, dbRun } from '../server/db.js';
import { registerObservabilityRoutes } from '../server/routes/admin-observability.js';
import { MCP_TOOL_CALL_EVENT, MCP_TOOL_CALL_TOOL } from '../server/routes/project-catalog.js';

const auth = vi.hoisted(() => ({ allow: true }));
vi.mock('../server/clerk.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/clerk.js')>();
  return {
    ...original,
    requireAdmin: vi.fn().mockImplementation(async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => void } }) => {
      if (auth.allow) return 'admin@example.com';
      reply.code(401).send({ error: 'unauthorized' });
      return null;
    }),
  };
});

const app = Fastify({ logger: false });
registerObservabilityRoutes(app);

const DAY = 86_400_000;
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sqlTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

beforeAll(async () => {
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  auth.allow = true;
  await dbRun('DELETE FROM page_hits');
  await dbRun('DELETE FROM funnel_events');
});

async function hit(o: { ts: number; vh: string; ua: string; isAdmin?: number; isInternal?: number; path?: string }) {
  await dbRun(
    `INSERT INTO page_hits (ts_ms, date, path, status, visitor_hash, is_bot, ua, is_admin, is_internal)
     VALUES (?, ?, ?, 200, ?, 0, ?, ?, ?)`,
    o.ts, dayKey(o.ts), o.path ?? '/mcp', o.vh, o.ua, o.isAdmin ?? 0, o.isInternal ?? 0,
  );
}

async function call(o: { ts: number; tool: string; cls: string; internal?: number; ua?: string }) {
  await dbRun(
    `INSERT INTO funnel_events (event, tool, metadata, path, is_bot, is_internal, created_at) VALUES (?, ?, ?, '/mcp', ?, ?, ?)`,
    MCP_TOOL_CALL_EVENT, MCP_TOOL_CALL_TOOL, JSON.stringify({ mcp_tool: o.tool, client_class: o.cls, ua: o.ua ?? 'x' }),
    o.cls === 'human' ? 0 : 1, o.internal ?? 0, sqlTs(o.ts),
  );
}

async function get(qs = '') {
  const res = await app.inject({ method: 'GET', url: `/api/admin/mcp-usage${qs}` });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

const OWNER_UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130';
const AI_UA = 'Mozilla/5.0 (compatible; Claude-User/1.0)';

describe('GET /api/admin/mcp-usage', () => {
  it('refuses without an admin key', async () => {
    auth.allow = false;
    const { status } = await get();
    expect(status).toBe(401);
  });

  it('counts requests, clients and tool calls per day, labeling owner rows', async () => {
    const now = Date.now();
    const today = now - 1000;
    const yday = now - DAY;
    await hit({ ts: today, vh: 'owner', ua: OWNER_UA, isAdmin: 1 });
    await hit({ ts: today, vh: 'owner', ua: OWNER_UA });
    await hit({ ts: today, vh: 'ai', ua: AI_UA });
    await hit({ ts: yday, vh: 'ai', ua: AI_UA });
    await hit({ ts: today, vh: 'other', ua: AI_UA, path: '/' });
    await call({ ts: today, tool: 'list_free_hour_times', cls: 'ai_user_agent' });
    await call({ ts: today, tool: 'list_free_hour_times', cls: 'ai_user_agent' });
    await call({ ts: today, tool: 'list_free_hour_times', cls: 'human', internal: 1 });
    await call({ ts: yday, tool: 'book_free_hour', cls: 'ai_user_agent' });
    await call({ ts: today, tool: 'ignored', cls: 'human' }).then(() =>
      dbRun(`UPDATE funnel_events SET event = 'other' WHERE metadata LIKE '%ignored%'`));

    const { status, body } = await get('?days=2');
    expect(status).toBe(200);
    expect(body.days).toBe(2);
    expect(body.daily.map((d: { date: string }) => d.date)).toEqual([dayKey(today), dayKey(yday)]);
    expect(body.from).toBe(dayKey(yday));

    const [d0, d1] = body.daily;
    expect(d0.mcpRequests).toBe(3);
    expect(d0.mcpClients).toBe(2);
    expect(d0.clients).toEqual(expect.arrayContaining([
      { clientClass: 'human', internal: true, count: 1 },
      { clientClass: 'ai_user_agent', internal: false, count: 1 },
    ]));
    expect(d0.clients).toHaveLength(2);
    expect(d0.toolCalls).toEqual(expect.arrayContaining([
      { tool: 'list_free_hour_times', clientClass: 'ai_user_agent', internal: false, count: 2 },
      { tool: 'list_free_hour_times', clientClass: 'human', internal: true, count: 1 },
    ]));
    expect(d0.toolCalls).toHaveLength(2);

    expect(d1.mcpRequests).toBe(1);
    expect(d1.mcpClients).toBe(1);
    expect(d1.clients).toEqual([{ clientClass: 'ai_user_agent', internal: false, count: 1 }]);
    expect(d1.toolCalls).toEqual([{ tool: 'book_free_hour', clientClass: 'ai_user_agent', internal: false, count: 1 }]);

    expect(body.totals).toEqual({ mcpRequests: 4, toolCalls: { list_free_hour_times: 3, book_free_hour: 1 } });
  });

  it('keeps different tools of the same day and class apart', async () => {
    const ts = Date.now() - 1000;
    await call({ ts, tool: 'roast_page', cls: 'script' });
    await call({ ts, tool: 'roast_page', cls: 'script' });
    await call({ ts, tool: 'list_projects', cls: 'script' });
    await call({ ts, tool: 'wallet_balance', cls: 'script' });
    const { body } = await get('?days=1');
    expect(body.daily[0].toolCalls).toEqual([
      { tool: 'roast_page', clientClass: 'script', internal: false, count: 2 },
      { tool: 'list_projects', clientClass: 'script', internal: false, count: 1 },
      { tool: 'wallet_balance', clientClass: 'script', internal: false, count: 1 },
    ]);
    expect(body.totals.toolCalls).toEqual({ roast_page: 2, list_projects: 1, wallet_balance: 1 });
  });

  it('lists callers per tool and UA, labeling internal rows', async () => {
    const ts = Date.now() - 1000;
    const PROBE = 'BotsRated-mcp-probe/0.5';
    const AGENT = 'claude-code/2.0';
    await call({ ts, tool: 'roast_page', cls: 'script', ua: PROBE });
    await call({ ts, tool: 'roast_page', cls: 'script', ua: PROBE });
    await call({ ts, tool: 'roast_page', cls: 'script', ua: AGENT });
    await call({ ts, tool: 'list_projects', cls: 'script', ua: PROBE });
    await call({ ts, tool: 'list_projects', cls: 'human', ua: OWNER_UA, internal: 1 });
    const { body } = await get('?days=2');
    expect(body.daily[0].callers).toEqual([
      { tool: 'roast_page', ua: PROBE, clientClass: 'script', internal: false, count: 2 },
      { tool: 'list_projects', ua: PROBE, clientClass: 'script', internal: false, count: 1 },
      { tool: 'list_projects', ua: OWNER_UA, clientClass: 'human', internal: true, count: 1 },
      { tool: 'roast_page', ua: AGENT, clientClass: 'script', internal: false, count: 1 },
    ]);
    expect(body.daily[1].callers).toEqual([]);
  });

  it('clamps days like the traffic route', async () => {
    expect((await get('?days=500')).body.days).toBe(90);
    expect((await get('?days=500')).body.daily).toHaveLength(90);
    expect((await get('?days=abc')).body.days).toBe(7);
    expect((await get('?days=0')).body.days).toBe(7);
  });

  it('returns a zero-filled window when empty', async () => {
    const { body } = await get();
    expect(body.daily).toHaveLength(7);
    for (const d of body.daily) {
      expect(d).toMatchObject({ mcpRequests: 0, mcpClients: 0, clients: [], toolCalls: [], callers: [] });
    }
    expect(body.totals).toEqual({ mcpRequests: 0, toolCalls: {} });
  });
});
