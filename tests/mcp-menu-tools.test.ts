// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const placeMenuOrder = vi.fn();
const getWalletCents = vi.fn();
const availableMenuPayload = vi.fn();
vi.mock('../server/services/menu-orders.js', () => ({
  placeMenuOrder: (...a: unknown[]) => placeMenuOrder(...a),
  availableMenuPayload: (...a: unknown[]) => availableMenuPayload(...a),
}));
vi.mock('../server/services/wallet.js', () => ({ getWalletCents: (...a: unknown[]) => getWalletCents(...a) }));

import { buildCatalogMcpServer, registerProjectCatalogRoutes } from '../server/routes/project-catalog.js';
import { menuPayload, MENU_ITEMS, WALLET_TOPUP_CENTS, formatCents } from '../shared/bilko-menu.js';

async function call(
  auth: { email: string | null; ipHash: string; invalidKey?: boolean } | undefined,
  name: string,
  args: Record<string, unknown> = {},
) {
  const server = buildCatalogMcpServer(auth, async () => []);
  const client = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const res = await client.callTool({ name, arguments: args });
    return res as { isError?: boolean; content: { text: string }[] };
  } finally {
    await client.close();
    await server.close();
  }
}

const KEYED = { email: 'agent@example.com', ipHash: 'h' };

beforeEach(() => { availableMenuPayload.mockReset(); availableMenuPayload.mockImplementation(async () => menuPayload()); placeMenuOrder.mockReset(); getWalletCents.mockReset(); });

describe('menu MCP tools', () => {
  it('list_menu needs no key and returns menuPayload()', async () => {
    const res = await call(undefined, 'list_menu');
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toEqual(menuPayload());
  });

  it('list_menu omits what availableMenuPayload omits, and lists the kit when it returns it', async () => {
    const full = menuPayload();
    availableMenuPayload.mockResolvedValueOnce({ ...full, items: full.items.filter((i) => i.id !== 'agent-factory-kit') });
    const without = JSON.parse((await call(undefined, 'list_menu')).content[0].text);
    expect(without.items.map((i: any) => i.id)).not.toContain('agent-factory-kit');
    const withKit = JSON.parse((await call(undefined, 'list_menu')).content[0].text);
    expect(withKit.items.map((i: any) => i.id)).toContain('agent-factory-kit');
  });

  it('order_menu_item maps unavailable to a not-on-sale error', async () => {
    placeMenuOrder.mockResolvedValueOnce({ status: 'unavailable' });
    const res = await call(KEYED, 'order_menu_item', { itemId: 'agent-factory-kit', intake: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not on sale yet');
  });

  it('wallet_balance and order_menu_item refuse without a key, and with an invalid key', async () => {
    for (const auth of [undefined, { email: null, ipHash: 'h', invalidKey: true }]) {
      for (const [name, args] of [['wallet_balance', {}], ['order_menu_item', { itemId: 'x', intake: {} }]] as const) {
        const res = await call(auth, name, args);
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('https://bilko.run/buy/credits-5');
        expect(res.content[0].text).toContain('Authorization: Bearer bkk_...');
      }
    }
    expect(placeMenuOrder).not.toHaveBeenCalled();
  });

  it('wallet_balance returns cents and formatted balance', async () => {
    getWalletCents.mockResolvedValue(450);
    const res = await call(KEYED, 'wallet_balance');
    expect(JSON.parse(res.content[0].text)).toEqual({ balanceCents: 450, balance: '$4.50' });
  });

  it('order_menu_item places an order via mcp and returns id, status and balance', async () => {
    placeMenuOrder.mockResolvedValue({
      status: 'ok',
      order: { id: 7, item_id: 'some-item', status: 'queued', price_cents: 100 },
      balanceCents: 400,
    });
    const res = await call(KEYED, 'order_menu_item', { itemId: 'some-item', intake: { a: 'b' } });
    expect(res.isError).toBeFalsy();
    expect(placeMenuOrder).toHaveBeenCalledWith({ email: 'agent@example.com', itemId: 'some-item', intake: { a: 'b' }, via: 'mcp' });
    const data = JSON.parse(res.content[0].text);
    expect(data).toMatchObject({ orderId: 7, status: 'queued', balanceCents: 400, balance: '$4' });
  });

  it('maps failure statuses to isError text', async () => {
    placeMenuOrder.mockResolvedValueOnce({ status: 'insufficient_credits', balanceCents: 50 });
    const poor = await call(KEYED, 'order_menu_item', { itemId: 'i', intake: {} });
    expect(poor.isError).toBe(true);
    expect(poor.content[0].text).toContain('insufficient_credits');
    expect(poor.content[0].text).toContain('https://bilko.run/buy/credits-5');
    for (const status of ['invalid_intake', 'unknown_item', 'unavailable']) {
      placeMenuOrder.mockResolvedValueOnce({ status });
      const res = await call(KEYED, 'order_menu_item', { itemId: 'i', intake: {} });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain(status);
    }
  });

  it('limits order_menu_item to 20 calls a minute per key email', async () => {
    placeMenuOrder.mockResolvedValue({ status: 'unknown_item' });
    const auth = { email: 'burst@example.com', ipHash: 'h' };
    for (let i = 0; i < 20; i++) await call(auth, 'order_menu_item', { itemId: 'i', intake: {} });
    expect(placeMenuOrder).toHaveBeenCalledTimes(20);
    const res = await call(auth, 'order_menu_item', { itemId: 'i', intake: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Too many');
    expect(placeMenuOrder).toHaveBeenCalledTimes(20);
  });
});

describe('paid tool descriptions carry prices', () => {
  it('order_menu_item and wallet_balance list prices from the shared menu', async () => {
    const server = buildCatalogMcpServer(undefined, async () => []);
    const client = new Client({ name: 't', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      const order = tools.find(t => t.name === 'order_menu_item')!.description!;
      const wallet = tools.find(t => t.name === 'wallet_balance')!.description!;
      for (const item of MENU_ITEMS) expect(order).toContain(`${item.id} ${formatCents(item.priceCents)}`);
      for (const c of WALLET_TOPUP_CENTS) {
        expect(wallet).toContain(`${formatCents(c)} at https://bilko.run/buy/credits-${c / 100}`);
      }
      for (const d of [order, wallet]) {
        expect(d).toContain('https://bilko.run/buy/');
        expect(d).toMatch(/No key/);
        expect(d.length).toBeLessThanOrEqual(1024);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('POST /mcp tools/list names only the menu items on sale', () => {
  const other = { ...menuPayload().items[0], id: 'other-item', name: 'Other Item', price: '$2', priceCents: 200 };

  async function descriptions() {
    const app = Fastify();
    registerProjectCatalogRoutes(app, { listOffers: async () => [] });
    const res = await app.inject({
      method: 'POST', url: '/mcp',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    const tools = res.json().result.tools as { name: string; description: string }[];
    for (const t of tools) expect(t.description.length).toBeLessThanOrEqual(1024);
    const of = (name: string) => tools.find(t => t.name === name)!.description;
    return { order: of('order_menu_item'), list: of('list_menu') };
  }
  function expectNoItems(d: { order: string; list: string }) {
    for (const text of [d.order, d.list]) {
      for (const i of MENU_ITEMS) {
        expect(text).not.toContain(i.id);
        expect(text).not.toContain(i.name);
      }
      expect(text).not.toContain('Agent Factory Kit');
      expect(text).toContain('No menu item is on sale right now.');
      expect(text).not.toMatch(/undefined|\(\)|: ?[.,;]|\s[.,;]/);
    }
  }

  it('leaves out an item that is not on sale', async () => {
    availableMenuPayload.mockResolvedValue({ ...menuPayload(), items: [other] });
    const { order, list } = await descriptions();
    expect(order).toContain('other-item $2');
    expect(list).toContain('Other Item');
    for (const text of [order, list]) {
      expect(text).not.toContain('agent-factory-kit');
      expect(text).not.toContain('Agent Factory Kit');
    }
  });

  it('reads as complete sentences with no item on sale', async () => {
    availableMenuPayload.mockResolvedValue({ ...menuPayload(), items: [] });
    expectNoItems(await descriptions());
  });

  it('answers 200 with no items named when the menu lookup rejects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      availableMenuPayload.mockRejectedValue(new Error('db down'));
      expectNoItems(await descriptions());
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});
