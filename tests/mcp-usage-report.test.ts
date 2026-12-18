// @vitest-environment node
// mcp_usage_report as a sibling session calls it: the admin endpoint body comes back unchanged; errors are isError.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerReportTools } from '../mcp-host-server/src/report-tools.js';

const KEY = 'bka_supersecretkeyvalue';
const BODY = {
  days: 7, from: '2026-12-12', generatedAt: 1,
  daily: [{ date: '2026-12-18', mcpRequests: 3, mcpClients: 2, clients: [{ clientClass: 'agent', internal: false, count: 2 }], toolCalls: [{ tool: 'list_free_hour_times', clientClass: 'agent', internal: true, count: 1 }] }],
  totals: { mcpRequests: 3, toolCalls: { list_free_hour_times: 1 } },
};
let fetchMock: ReturnType<typeof vi.fn>;
type ToolResult = { isError?: boolean; content: { text: string }[] };

async function call(args: Record<string, unknown> = {}): Promise<ToolResult> {
  const server = new McpServer({ name: 'bilko-host', version: 'test' });
  registerReportTools(server);
  const client = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return (await client.callTool({ name: 'mcp_usage_report', arguments: args })) as ToolResult;
  } finally {
    await client.close();
    await server.close();
  }
}

const respond = (status: number, body: unknown) =>
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));

describe('mcp_usage_report', () => {
  beforeEach(() => {
    vi.stubEnv('BILKO_ADMIN_KEY', KEY);
    vi.stubEnv('BILKO_BASE_URL', 'https://bilko.test');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('calls /api/admin/mcp-usage?days=7 with the bearer key and returns the body unchanged', async () => {
    respond(200, BODY);
    const r = await call();
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text)).toEqual(BODY);
    const [url, init] = fetchMock.mock.calls[0];
    const u = new URL(url as string);
    expect(u.pathname).toBe('/api/admin/mcp-usage');
    expect(u.searchParams.get('days')).toBe('7');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
  });

  it('404 says the host predates the tool', async () => {
    respond(404, {});
    const r = await call({ days: 3 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(
      'bilko.run returned 404 for /api/admin/mcp-usage (the host predates mcp_usage_report; deploy the host first)',
    );
  });

  it.each([401, 500])('%i comes back as isError naming the status', async (status) => {
    respond(status, { error: 'x' });
    const r = await call();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(String(status));
  });
});
