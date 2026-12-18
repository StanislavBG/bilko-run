// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initDb, dbAll, dbRun } from '../server/db.js';

const sendMailMock = vi.hoisted(() => vi.fn());
vi.mock('../server/services/mailer.js', async (orig) => ({
  ...(await orig<typeof import('../server/services/mailer.js')>()),
  sendMail: sendMailMock,
}));
const failInsert = vi.hoisted(() => ({ on: false }));
vi.mock('../server/db.js', async (orig) => {
  const real = await orig<typeof import('../server/db.js')>();
  return {
    ...real,
    dbRun: (sql: string, ...args: unknown[]) =>
      failInsert.on && sql.includes('funnel_events') && args[0] === 'mcp_tool_call'
        ? Promise.reject(new Error('db down'))
        : real.dbRun(sql, ...args),
  };
});

let catalog: typeof import('../server/routes/project-catalog.js');
type Res = { isError?: boolean; content: { text: string }[] };
type Auth = Parameters<typeof import('../server/routes/project-catalog.js').buildCatalogMcpServer>[0];

async function call(auth: Auth, name: string, args: Record<string, unknown> = {}): Promise<Res> {
  const server = catalog.buildCatalogMcpServer(auth, async () => []);
  const client = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return (await client.callTool({ name, arguments: args })) as Res; }
  finally { await client.close(); await server.close(); }
}
const rows = async () => (await dbAll(
  "SELECT * FROM funnel_events WHERE event = 'mcp_tool_call' ORDER BY id")) as any[];
const auth = (ip: string, ua?: string): Auth => ({ email: null, ipHash: 'h', ip, ua, sessionId: 's1', visitorId: 'v1', isInternal: 0 });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 10, 2, 20));
  await initDb();
  catalog = await import('../server/routes/project-catalog.js');
});
afterAll(() => { vi.useRealTimers(); });
beforeEach(async () => {
  failInsert.on = false;
  process.env.BILKO_INBOX = 'inbox@bilko.run';
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue({ sent: true });
  await dbRun("DELETE FROM funnel_events WHERE event = 'mcp_tool_call'");
});

describe('mcp_tool_call funnel events', () => {
  it('records list_free_hour_times with client class and bot flag', async () => {
    const res = await call(auth('10.1.0.1', 'Claude-User/1.0'), 'list_free_hour_times');
    expect(res.isError).toBeFalsy();
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].event).toBe(catalog.MCP_TOOL_CALL_EVENT);
    expect(r[0].tool).toBe('bilko-mcp');
    expect(r[0].path).toBe('/mcp');
    expect(r[0].is_bot).toBe(1);
    expect(r[0].session_id).toBe('s1');
    expect(r[0].visitor_id).toBe('v1');
    expect(JSON.parse(r[0].metadata)).toEqual({ mcp_tool: 'list_free_hour_times', client_class: 'ai_user_agent', ua: 'Claude-User/1.0' });
  });

  it('book_free_hour row has only three keys and no argument values', async () => {
    const list = JSON.parse((await call(auth('10.1.0.2', 'x'), 'list_free_hour_times')).content[0].text);
    await dbRun("DELETE FROM funnel_events WHERE event = 'mcp_tool_call'");
    const ua = 'Mozilla/5.0 ' + 'a'.repeat(300);
    await call(auth('10.1.0.3', ua), 'book_free_hour',
      { startMs: list.slots[0].startMs, email: 'secret-mcp@example.com', name: 'Zed', note: 'topic-xyz' });
    const r = await rows();
    expect(r).toHaveLength(1);
    const md = JSON.parse(r[0].metadata);
    expect(Object.keys(md).sort()).toEqual(['client_class', 'mcp_tool', 'ua']);
    expect(md.mcp_tool).toBe('book_free_hour');
    expect(md.ua).toHaveLength(200);
    expect(md.client_class).toBe('human');
    expect(r[0].is_bot).toBe(0);
    expect(JSON.stringify(r[0])).not.toMatch(/secret-mcp|Zed|topic-xyz/);
  });

  it('error results (no key) still record', async () => {
    const w = await call(auth('10.1.0.4', 'curl/8'), 'wallet_balance');
    expect(w.isError).toBe(true);
    const rp = await call(auth('10.1.0.5', 'curl/8'), 'roast_page', { url: 'https://example.com' });
    expect(rp.isError).toBe(true);
    expect((await rows()).map(x => JSON.parse(x.metadata).mcp_tool)).toEqual(['wallet_balance', 'roast_page']);
  });

  it('no auth records script with null ids', async () => {
    await call(undefined, 'list_projects');
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].session_id).toBeNull();
    expect(r[0].visitor_id).toBeNull();
    expect(r[0].is_internal).toBe(0);
    expect(JSON.parse(r[0].metadata)).toEqual({ mcp_tool: 'list_projects', client_class: 'script', ua: '' });
  });

  it('a failing insert does not change the tool result', async () => {
    failInsert.on = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call(auth('10.1.0.6', 'Claude-User/1.0'), 'list_free_hour_times');
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text).slots.length).toBeGreaterThan(0);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    failInsert.on = false;
    expect(await rows()).toHaveLength(0);
  });
});
