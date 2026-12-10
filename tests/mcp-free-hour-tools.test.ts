// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initDb, dbGet } from '../server/db.js';

const sendMailMock = vi.hoisted(() => vi.fn());
vi.mock('../server/services/mailer.js', async (orig) => ({
  ...(await orig<typeof import('../server/services/mailer.js')>()),
  sendMail: sendMailMock,
}));

let catalog: typeof import('../server/routes/project-catalog.js');
const PRICE_RE = /\$|USD|price|paid/i;
type Res = { isError?: boolean; content: { text: string }[] };

async function withClient<T>(ip: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const server = catalog.buildCatalogMcpServer({ email: null, ipHash: 'h', ip }, async () => []);
  const client = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await fn(client); } finally { await client.close(); await server.close(); }
}
const call = (ip: string, name: string, args: Record<string, unknown> = {}) =>
  withClient(ip, async c => (await c.callTool({ name, arguments: args })) as Res);
const times = async () => JSON.parse((await call('10.0.0.1', 'list_free_hour_times')).content[0].text);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 10, 2, 20));
  await initDb();
  catalog = await import('../server/routes/project-catalog.js');
});
afterAll(() => { vi.useRealTimers(); });
beforeEach(() => {
  process.env.BILKO_INBOX = 'inbox@bilko.run';
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue({ sent: true });
});

describe('free hour MCP tools', () => {
  const texts: string[] = [];

  it('lists times, books one via mcp, and the slot leaves the list', async () => {
    const list = await times();
    expect(typeof list.timeZone).toBe('string');
    expect(typeof list.durationMinutes).toBe('number');
    expect(list.slots.length).toBeGreaterThan(1);
    const s = list.slots[0];
    expect(s.start).toBe(new Date(s.startMs).toISOString());
    texts.push(JSON.stringify(list));

    const res = await call('10.0.0.2', 'book_free_hour', { startMs: s.startMs, email: 'mcp-a@example.com', name: 'Ada', note: 'hello' });
    expect(res.isError).toBeFalsy();
    texts.push(res.content[0].text);
    const data = JSON.parse(res.content[0].text);
    expect(data).toMatchObject({ booked: true, startMs: s.startMs, endMs: s.endMs });
    expect(data.ics).toContain('DTSTART');
    expect(data.cancelHow).toContain('https://bilko.run/api/services/human-for-hire/free-hour/cancel');
    const row: any = await dbGet('SELECT * FROM service_bookings WHERE checkout_session_id = ?', data.cancelToken);
    expect(JSON.parse(row.intake_json)).toMatchObject({ topic: 'hello', tags: [], via: 'mcp', name: 'Ada' });
    const ev: any = await dbGet(
      "SELECT * FROM funnel_events WHERE event = 'free_hour_booked' AND json_extract(metadata, '$.booking_id') = ?", row.id);
    expect(JSON.parse(ev.metadata).via).toBe('mcp');
    expect(ev.is_internal).toBe(0);

    const after = await times();
    expect(after.slots.some((x: any) => x.startMs === s.startMs)).toBe(false);
  });

  it('maps already_booked, slot_unavailable and invalid to isError', async () => {
    const list = await times();
    const again = await call('10.0.0.3', 'book_free_hour', { startMs: list.slots[0].startMs, email: 'MCP-A@example.com' });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain('already_booked');
    expect(again.content[0].text).toContain('another address');
    const gone = await call('10.0.0.3', 'book_free_hour', { startMs: 1, email: 'x@example.com' });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain('list_free_hour_times');
    const bad = await call('10.0.0.3', 'book_free_hour', { startMs: list.slots[0].startMs, email: 'nope' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('invalid');
    texts.push(again.content[0].text, gone.content[0].text, bad.content[0].text);
  });

  it('rate-limits per ip and hides thrown errors', async () => {
    for (let i = 0; i < 6; i++) await call('10.0.0.4', 'book_free_hour', { startMs: 1, email: 'nope' });
    const limited = await call('10.0.0.4', 'book_free_hour', { startMs: 1, email: 'nope' });
    expect(limited.isError).toBe(true);
    expect(limited.content[0].text).toContain('rate_limited');
    texts.push(limited.content[0].text);

    const svc = await import('../server/services/service-bookings.js');
    const spy = vi.spyOn(svc, 'claimedStarts').mockRejectedValue(new Error('secret db detail'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [name, args] of [['list_free_hour_times', {}], ['book_free_hour', { startMs: 1, email: 'z@example.com' }]] as const) {
        const r = await call('10.0.0.5', name, args);
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toBe('unavailable: try again later or book at https://bilko.run/book');
        texts.push(r.content[0].text);
      }
      expect(err).toHaveBeenCalled();
    } finally { spy.mockRestore(); err.mockRestore(); }
  });

  it('never mentions a price in tool metadata or results', async () => {
    const tools = await withClient('10.0.0.6', async c => (await c.listTools()).tools);
    for (const name of ['list_free_hour_times', 'book_free_hour']) {
      const t = tools.find(x => x.name === name)!;
      expect(t).toBeTruthy();
      const strings = [t.title ?? '', t.description ?? ''];
      for (const p of Object.values((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) {
        strings.push(p.description ?? '');
      }
      for (const s of strings) expect(s).not.toMatch(PRICE_RE);
    }
    expect(tools.find(t => t.name === 'list_free_hour_times')!.description).toContain('https://bilko.run/book');
    expect(tools.find(t => t.name === 'book_free_hour')!.description).toContain('consent');
    expect(texts.length).toBeGreaterThanOrEqual(8);
    // ics and cancelToken are opaque data; check the agent-facing text around them.
    for (const t of texts) {
      let s = t;
      try { const d = JSON.parse(t); if (d && typeof d === 'object') { delete d.ics; delete d.cancelToken; s = JSON.stringify(d); } } catch { /* plain text */ }
      expect(s).not.toMatch(PRICE_RE);
    }
  });

  it('shares the /book per-ip bucket over HTTP and marks internal bookings', async () => {
    const { registerFreeHourRoutes } = await import('../server/routes/free-hour.js');
    const app = Fastify();
    catalog.registerProjectCatalogRoutes(app, { listOffers: async () => [] });
    registerFreeHourRoutes(app);
    await app.ready();
    try {
      const list = await times();
      const mcpBook = (ip: string, startMs: number, email: string, url = '/mcp') => app.inject({
        method: 'POST', url, remoteAddress: ip,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'book_free_hour', arguments: { startMs, email } } },
      });
      for (let i = 0; i < 6; i++) {
        await app.inject({ method: 'POST', url: '/api/services/human-for-hire/free-hour', remoteAddress: '10.1.0.1', payload: { email: 'nope', startMs: 1 } });
      }
      const a = (await mcpBook('10.1.0.1', list.slots[0].startMs, 'http-a@example.com')).json();
      expect(a.result.isError).toBe(true);
      expect(a.result.content[0].text).toContain('rate_limited');
      const b = (await mcpBook('10.1.0.2', list.slots[0].startMs, 'http-b@example.com')).json();
      expect(b.result.isError).toBeFalsy();
      expect(JSON.parse(b.result.content[0].text).booked).toBe(true);

      const c = (await mcpBook('10.1.0.3', list.slots[1].startMs, 'http-c@example.com', '/mcp?bilko_internal=1')).json();
      expect(c.result.isError).toBeFalsy();
      const token = JSON.parse(c.result.content[0].text).cancelToken;
      const row: any = await dbGet('SELECT id FROM service_bookings WHERE checkout_session_id = ?', token);
      const ev: any = await dbGet(
        "SELECT * FROM funnel_events WHERE event = 'free_hour_booked' AND json_extract(metadata, '$.booking_id') = ?", row.id);
      expect(ev.is_internal).toBe(1);
      expect(ev.path).toBe('/mcp');
    } finally { await app.close(); }
  });
});
