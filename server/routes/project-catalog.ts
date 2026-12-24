import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { buildCatalogFrom, catalogProjectsOf, type CatalogProject } from '../../src/data/projectCatalog.js';
import { getRegistrySnapshot } from '../registry-runtime.js';
import { registerPageRoastMcpTool } from './tools/page-roast.js';
import { hashIp } from './tools/_shared.js';
import { verifyAgentApiKey } from '../services/agent-api-keys.js';
import { AGENT_OFFERS, formatPrice, type AgentOffer } from '../../shared/agent-offers.js';
import { availableOffers } from '../services/offer-availability.js';
import { formatCents, menuPayload, WALLET_TOPUP_CENTS, type MenuItem } from '../../shared/bilko-menu.js';
import { availableMenuPayload, placeMenuOrder } from '../services/menu-orders.js';
import { getWalletCents } from '../services/wallet.js';
import { bookFreeHour, freeHourRateOk, listFreeHourSlots } from '../services/free-hour-booking.js';
import { readSessionIds } from '../session-identity.js';
import { internalFlag } from '../internal-traffic.js';
import { dbRun } from '../db.js';
import { classifyVisitor } from '../services/analytics.js';

export const MCP_TOOL_CALL_EVENT = 'mcp_tool_call';
export const MCP_TOOL_CALL_TOOL = 'bilko-mcp';

/**
 * Public project catalog: exactly the cards an anonymous visitor sees on
 * /projects, as JSON (GET /api/projects) and as an MCP endpoint
 * (POST /mcp, streamable HTTP, stateless). Catalog tools need no auth; the
 * only keyless write tool is book_free_hour. order_menu_item and roast_page
 * need a bkk_ key.
 * Contract: docs/host-contract.md → "Public project catalog".
 */

// 5 minutes keeps consumers close to live registry edits.
const CACHE_CONTROL = 'public, max-age=300';

function json(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

/** Offers listed to agents: only those that can be bought and delivered now. */
export type ListOffers = () => Promise<readonly AgentOffer[]>;

function offersForProject(project: { slug: string; url: string }, offers: readonly AgentOffer[]) {
  const paths = new Set([`/projects/${project.slug}/`, new URL(project.url, 'https://bilko.run').pathname]);
  return offers
    .filter(o => paths.has(new URL(o.pageUrl).pathname))
    .map(o => ({ id: o.id, price: formatPrice(o), buyUrl: o.buyUrl }));
}

// Catalog projects for the current registry snapshot, rebuilt only when the snapshot changes
// (refreshRegistry swaps the array, so identity is the change signal).
let cachedSnapshot: readonly unknown[] | null = null;
let cachedProjects: readonly CatalogProject[] = [];
export function catalogProjects(): readonly CatalogProject[] {
  const snapshot = getRegistrySnapshot();
  if (snapshot !== cachedSnapshot) {
    cachedProjects = catalogProjectsOf(snapshot);
    cachedSnapshot = snapshot;
  }
  return cachedProjects;
}

function enrichedCatalog(offers: readonly AgentOffer[]) {
  const catalog = buildCatalogFrom(catalogProjects());
  return { ...catalog, projects: catalog.projects.map(p => ({ ...p, offers: offersForProject(p, offers) })) };
}

/** The free hour: bookable by agents, never priced. */
const FREE_HOUR = {
  name: 'Free hour with Bilko',
  summary: 'A free one-hour video conversation with Bilko for a person, one per email address.',
  pageUrl: 'https://bilko.run/book',
  howToBook:
    'POST https://bilko.run/mcp: call list_free_hour_times, then book_free_hour with a startMs and the person\'s email (no key needed). Or open https://bilko.run/book in a browser.',
} as const;

export function buildOffersPayload(offers: readonly AgentOffer[] = AGENT_OFFERS) {
  return {
    offers: offers.map(o => ({
      id: o.id,
      name: o.name,
      summary: o.summary,
      whatYouGet: o.whatYouGet,
      price: formatPrice(o),
      amount: o.amountCents / 100,
      currency: 'USD',
      billing: o.billing,
      pageUrl: o.pageUrl,
      buyUrl: o.buyUrl,
      payWith: o.payWith,
      howToBuy: `Open ${o.buyUrl} in a browser to pay via Stripe Checkout.`,
    })),
    freeHour: FREE_HOUR,
  };
}

const TOPUP_URL = 'https://bilko.run/buy/credits-5';
const topupLinks = WALLET_TOPUP_CENTS.map(c => `${formatCents(c)} at https://bilko.run/buy/credits-${c / 100}`).join(', ');

/** Price-bearing descriptions for the wallet tools, built from shared/bilko-menu.ts so they cannot drift from checkout. */
export const WALLET_BALANCE_DESCRIPTION =
  `Returns the Bilko Credits wallet balance (US dollars) of the API key owner. Needs "Authorization: Bearer bkk_...". ` +
  `Top-ups: ${topupLinks}; the checkout success page shows the bkk_ key. ` +
  `No key: the tool returns an error naming the checkout link ${TOPUP_URL}.`;

/** What the agent-facing copy says about a menu item. */
export type MenuCopyItem = Pick<MenuItem, 'id' | 'name' | 'priceCents'>;

/** Menu items to advertise now; none when the lookup fails, so the copy never names an item that may not be on sale. */
export async function onSaleMenuItems(): Promise<readonly MenuCopyItem[]> {
  try {
    return (await availableMenuPayload()).items;
  } catch (err) {
    console.error('[menu] on-sale items lookup failed:', err instanceof Error ? err.message : err);
    return [];
  }
}

const NO_MENU_ITEMS = 'No menu item is on sale right now.';

function orderMenuItemDescription(items: readonly MenuCopyItem[]): string {
  const onSale = items.length > 0
    ? `Items: ${items.map(i => `${i.id} ${formatCents(i.priceCents)}`).join(', ')}.`
    : NO_MENU_ITEMS;
  return `Orders one item from list_menu, paid from the Bilko Credits wallet of the bkk_ key owner ("Authorization: Bearer bkk_..."). ` +
    `${onSale} ` +
    `Top up at ${topupLinks}; the checkout success page shows the bkk_ key. ` +
    `No key: the tool returns an error naming the checkout link ${TOPUP_URL}. intake holds the item's intake fields as strings.`;
}

function listMenuDescription(items: readonly MenuCopyItem[]): string {
  const onSale = items.length > 0 ? `On sale now: ${items.map(i => i.name).join(', ')}.` : NO_MENU_ITEMS;
  return `Returns the Bilko credits menu: wallet top-ups and every orderable item (id, price, kind, intake fields). ${onSale} No API key needed. Order with order_menu_item.`;
}

const ORDER_LIMIT = 20;
const ORDER_WINDOW_MS = 60_000;
const orderHits = new Map<string, { count: number; resetAt: number }>();

function orderRateLimited(email: string): boolean {
  const t = Date.now();
  if (orderHits.size > 1000) {
    for (const [k, v] of orderHits) if (v.resetAt <= t) orderHits.delete(k);
  }
  const hit = orderHits.get(email);
  if (!hit || hit.resetAt <= t) {
    orderHits.set(email, { count: 1, resetAt: t + ORDER_WINDOW_MS });
    return false;
  }
  hit.count += 1;
  return hit.count > ORDER_LIMIT;
}

const FREE_HOUR_UNAVAILABLE = 'unavailable: try again later or book at https://bilko.run/book';
const FREE_HOUR_CANCEL_URL = 'https://bilko.run/api/services/human-for-hire/free-hour/cancel';

function mcpError(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}

function keyRequired(tool: string, invalidKey?: boolean) {
  return mcpError(
    `${invalidKey ? 'Invalid API key. ' : 'API key required. '}${tool} spends Bilko Credits from the wallet of the API key owner. Top up and get a key at ${TOPUP_URL}, then send the header "Authorization: Bearer bkk_...".`,
  );
}

export function buildCatalogMcpServer(
  auth?: {
    email: string | null; ipHash: string; invalidKey?: boolean;
    ip?: string; sessionId?: string | null; visitorId?: string | null; isInternal?: 0 | 1;
    ua?: string;
  },
  listOffers: ListOffers = availableOffers,
  menuItems: readonly MenuCopyItem[] = menuPayload().items,
): McpServer {
  const server = new McpServer({ name: 'bilko-run-projects', version: '1.0.0' });

  // One funnel_events row per tool call (never the arguments). Wrapping
  // registerTool here covers every tool, including ones added by helpers.
  const ua = (auth?.ua ?? '').slice(0, 200);
  const clientClass = classifyVisitor(ua);
  async function recordToolCall(name: string): Promise<void> {
    try {
      await dbRun(
        'INSERT INTO funnel_events (event, tool, metadata, session_id, visitor_id, path, is_bot, is_internal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        MCP_TOOL_CALL_EVENT, MCP_TOOL_CALL_TOOL,
        JSON.stringify({ mcp_tool: name, client_class: clientClass, ua }),
        auth?.sessionId ?? null, auth?.visitorId ?? null, '/mcp',
        clientClass !== 'human' ? 1 : 0, auth?.isInternal ?? 0,
      );
    } catch (err) {
      console.error('[mcp] tool call record failed', err);
    }
  }
  const origRegister = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (...a: unknown[]) => {
    const name = a[0] as string;
    const handler = a[a.length - 1] as (...h: unknown[]) => unknown;
    const wrapped = async (...h: unknown[]) => { await recordToolCall(name); return handler(...h); };
    return origRegister(...a.slice(0, -1), wrapped);
  };

  server.registerTool(
    'list_projects',
    {
      title: 'List public projects',
      description:
        'Returns every project publicly listed on https://bilko.run/projects, in page order, with how to talk about each (audience, talking_points) and any paid offers (id, price, buyUrl). Same data as GET https://bilko.run/api/projects.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => json(enrichedCatalog(await listOffers())),
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get a public project',
      description:
        'Returns one publicly listed bilko.run project by slug. Non-public or unknown slugs return a not-found error.',
      inputSchema: { slug: z.string().min(1).max(64) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ slug }) => {
      const project = catalogProjects().find(p => p.slug === slug);
      if (!project) {
        return { isError: true, content: [{ type: 'text' as const, text: `Project "${slug}" not found.` }] };
      }
      return json({ ...project, offers: offersForProject(project, await listOffers()) });
    },
  );

  server.registerTool(
    'list_offers',
    {
      title: 'List paid offers',
      description:
        'Returns everything for sale on https://bilko.run: id, price, what you get, and a buyUrl to open in a browser to pay via Stripe Checkout. Also returns freeHour, a free one-hour call with Bilko that you book with list_free_hour_times then book_free_hour. Same data as GET https://bilko.run/api/offers.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => json(buildOffersPayload(await listOffers())),
  );

  server.registerTool(
    'list_menu',
    {
      title: 'List the Bilko credits menu',
      description: listMenuDescription(menuItems),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => json(await availableMenuPayload()),
  );

  server.registerTool(
    'list_free_hour_times',
    {
      title: 'List open free hour times',
      description:
        'Returns the open start times for a free one-hour video call with Bilko (timeZone, durationMinutes, slots with startMs, endMs and an ISO-8601 start). No API key needed. Book one with book_free_hour. When slots is empty, offer the person https://bilko.run/book instead.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const r = await listFreeHourSlots();
        return json({
          timeZone: r.timeZone,
          durationMinutes: r.durationMinutes,
          slots: r.slots.map(s => ({ startMs: s.startMs, endMs: s.endMs, start: new Date(s.startMs).toISOString() })),
        });
      } catch (err: any) {
        console.error('[mcp] list_free_hour_times failed:', err?.message);
        return mcpError(FREE_HOUR_UNAVAILABLE);
      }
    },
  );

  server.registerTool(
    'book_free_hour',
    {
      title: 'Book a free hour with Bilko',
      description:
        'Books one open time from list_free_hour_times for a person and sends them a calendar invite by email. No API key needed. Book only with the consent of the person who owns the email address. One free hour per email address.',
      inputSchema: {
        startMs: z.number().int().describe('startMs of an open time from list_free_hour_times.'),
        email: z.string().max(254).describe('Email address of the person the call is for; the invite goes there.'),
        name: z.string().max(200).optional().describe('Name of the person, optional.'),
        note: z.string().max(2000).optional().describe('What the person wants to talk about, optional.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ startMs, email, name, note }) => {
      if (!freeHourRateOk(auth?.ip ?? 'unknown')) {
        return mcpError('rate_limited: too many free hour bookings from this address. Try again in an hour.');
      }
      try {
        const r = await bookFreeHour({
          email, name, topic: note ?? '', tags: [], startMs, via: 'mcp',
          sessionId: auth?.sessionId ?? null, visitorId: auth?.visitorId ?? null, isInternal: auth?.isInternal ?? 0,
        });
        switch (r.status) {
          case 'ok':
            return json({
              booked: true,
              startMs: r.booking.startMs,
              endMs: r.booking.endMs,
              cancelToken: r.cancelToken,
              ics: r.ics,
              cancelHow: `To cancel, POST {"token": "<cancelToken>"} as JSON to ${FREE_HOUR_CANCEL_URL}.`,
            });
          case 'invalid':
            return mcpError('invalid: check the email address, startMs and field lengths.');
          case 'slot_unavailable':
            return mcpError('slot_unavailable: that time is no longer open. Call list_free_hour_times again and pick another time.');
          case 'already_booked':
            return mcpError('already_booked: this email already has a free hour booked. Do not retry with another address.');
        }
      } catch (err: any) {
        console.error('[mcp] book_free_hour failed:', err?.message);
        return mcpError(FREE_HOUR_UNAVAILABLE);
      }
    },
  );

  server.registerTool(
    'wallet_balance',
    {
      title: 'Bilko Credits wallet balance',
      description: WALLET_BALANCE_DESCRIPTION,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!auth?.email) return keyRequired('wallet_balance', auth?.invalidKey);
      const balanceCents = await getWalletCents(auth.email);
      return json({ balanceCents, balance: formatCents(balanceCents) });
    },
  );

  server.registerTool(
    'order_menu_item',
    {
      title: 'Order a menu item with Bilko Credits',
      description: orderMenuItemDescription(menuItems),
      inputSchema: { itemId: z.string().min(1).max(64), intake: z.record(z.string(), z.string()) },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ itemId, intake }) => {
      if (!auth?.email) return keyRequired('order_menu_item', auth?.invalidKey);
      if (orderRateLimited(auth.email.toLowerCase())) {
        return mcpError('Too many orders. Limit is 20 per minute; try again in a minute.');
      }
      const result = await placeMenuOrder({ email: auth.email, itemId, intake, via: 'mcp' });
      switch (result.status) {
        case 'ok':
          return json({
            orderId: result.order.id,
            itemId: result.order.item_id,
            status: result.order.status,
            priceCents: result.order.price_cents,
            balanceCents: result.balanceCents,
            balance: formatCents(result.balanceCents),
          });
        case 'insufficient_credits':
          return mcpError(`insufficient_credits: balance is ${formatCents(result.balanceCents ?? 0)}. Top up at ${TOPUP_URL}.`);
        case 'invalid_intake':
          return mcpError('invalid_intake: intake does not match the item fields. See list_menu for the required fields.');
        case 'unknown_item':
          return mcpError('unknown_item: no such menu item. See list_menu for valid ids.');
        case 'unavailable':
          return mcpError('unavailable: this item is not on sale yet. See list_menu for what is available.');
      }
    },
  );

  registerPageRoastMcpTool(server, auth ?? { email: null, ipHash: hashIp('unknown') });

  return server;
}

export function registerProjectCatalogRoutes(
  app: FastifyInstance,
  opts: { listOffers?: ListOffers } = {},
): void {
  const listOffers = opts.listOffers ?? availableOffers;

  app.get('/api/projects', async (_req, reply) => {
    reply.header('Cache-Control', CACHE_CONTROL);
    return enrichedCatalog(await listOffers());
  });

  app.get('/api/offers', async (_req, reply) => {
    reply.header('Cache-Control', CACHE_CONTROL);
    return buildOffersPayload(await listOffers());
  });

  // Stateless streamable HTTP with plain JSON replies: a fresh server +
  // transport per request (the SDK's stateless pattern), no session state.
  // Uses the Web-standard transport, not the Node one: the Node transport
  // (via @hono/node-server) waits to drain a body Fastify already read, then
  // calls destroySoon() on the socket, which drops keep-alive connections.
  app.post('/mcp', async (req, reply) => {
    // Agent key is optional: catalog tools are public; only roast_page needs it.
    const authHeader = req.headers.authorization;
    let email: string | null = null;
    let invalidKey = false;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer bkk_')) {
      email = await verifyAgentApiKey(authHeader.slice('Bearer '.length));
      invalidKey = !email;
    }
    const { sessionId, visitorId } = readSessionIds(req.headers.cookie);
    const server = buildCatalogMcpServer(
      { email, ipHash: hashIp(req.ip), invalidKey, ip: req.ip, sessionId, visitorId, isInternal: internalFlag(req),
        ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '' },
      listOffers,
      await onSaleMenuItems(),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const res = await transport.handleRequest(
        new Request(`http://localhost${req.url}`, { method: 'POST', headers }),
        { parsedBody: req.body },
      );
      reply.status(res.status);
      res.headers.forEach((v, k) => { reply.header(k, v); });
      return reply.send(await res.text());
    } finally {
      await transport.close();
      await server.close();
    }
  });

  // No server-initiated streams or sessions in stateless mode.
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.status(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
