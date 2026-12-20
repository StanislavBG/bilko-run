import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCatalogFrom, type CatalogProject } from '../../src/data/projectCatalog.js';
import { AGENT_OFFERS, formatPrice, type AgentOffer } from '../../shared/agent-offers.js';
import { formatCents, MENU_ITEMS, WALLET_TOPUP_CENTS } from '../../shared/bilko-menu.js';
import { availableOffers } from '../services/offer-availability.js';
import { catalogProjects, type ListOffers } from './project-catalog.js';

/**
 * /llms.txt (llmstxt.org): what bilko.run is, every public project, every paid
 * offer that can be bought now with price + buy link, and the machine endpoints.
 * Built per request from the available AGENT_OFFERS and the project catalog so it cannot drift.
 * Each project links to its catalog `url`, the same destination as its /projects card
 * (session-manager → /products/session-manager, external-url → the external site).
 * A public project whose published bundle ships its own llms.txt
 * (<dist>/projects/<slug>/llms.txt) is linked under "Project guides".
 */

const CACHE_CONTROL = 'public, max-age=300';
const SITE = 'https://bilko.run';

/** Public half of the MCP Registry HTTP domain proof; the registry fetches it from its cloud, so plain text, no redirect, under 4096 bytes. */
export const MCP_REGISTRY_AUTH = 'v=MCPv1; k=ed25519; p=kdti01mxi/Pt/Ls3HLi1ou3VPNSMLy8n7O+2UzeKEqI=';

const SLUG_RE = /^[a-z0-9-]+$/;

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Tools registered on /mcp (asserted against buildCatalogMcpServer in tests). */
export const MCP_TOOLS = [
  'list_projects',
  'get_project',
  'list_offers',
  'list_menu',
  'list_free_hour_times',
  'book_free_hour',
  'wallet_balance',
  'order_menu_item',
  'roast_page',
] as const;

/** Bilko Credits top-up links, derived from the shared wallet amounts. */
const TOPUP_URLS = WALLET_TOPUP_CENTS.map(c => `${SITE}/buy/credits-${c / 100}`);

/** Paid MCP tools with prices from the shared offer/menu data (never literals). */
function paidMcpToolsLine(): string {
  const roast = AGENT_OFFERS.find(o => o.id === 'pageroast-credit-1');
  if (!roast) throw new Error('pageroast-credit-1 offer missing from shared/agent-offers.ts');
  const roastPrice = `${formatCents(roast.amountCents)} per audit`;
  const items = MENU_ITEMS.map(i => `${i.id} ${formatCents(i.priceCents)}`).join(', ');
  return ` Paid tools: roast_page costs ${roastPrice} (paid with a PageRoast credit or Bilko Credits); order_menu_item sells each menu item at its price (${items}), paid with Bilko Credits. Pay with a bkk_ key: buy credits at ${TOPUP_URLS.join(', ')}; the success page shows the key.`;
}

export function buildLlmsTxt(
  offers: readonly AgentOffer[] = AGENT_OFFERS,
  hasProjectLlmsTxt: (slug: string) => boolean = () => false,
  projectsSource: readonly CatalogProject[] = catalogProjects(),
): string {
  const buy = offers.map(
    o => `- [${o.name} — ${formatPrice(o)}](${o.buyUrl}): ${oneLine(o.summary)} ${oneLine(o.whatYouGet)}`,
  );
  const catalog = buildCatalogFrom(projectsSource).projects;
  const projects = catalog.map(
    p => `- [${p.name}](${p.url}): ${oneLine(p.tagline)}`,
  );
  const guides = catalog
    .filter(p => SLUG_RE.test(p.slug) && hasProjectLlmsTxt(p.slug))
    .map(p => `- [${p.name} llms.txt](${SITE}/projects/${p.slug}/llms.txt): ${p.name}'s own llms.txt, with more detail than this file.`);

  return [
    '# bilko.run',
    '',
    '> bilko.run is a host platform for small independent web apps and tools, with shared sign-in, credits and a project catalog. Each project is its own app; some have paid offers.',
    '',
    '## Buy',
    '',
    ...buy,
    '',
    '## Projects',
    '',
    ...projects,
    '',
    ...(guides.length > 0 ? ['## Project guides', '', ...guides, ''] : []),
    '## For agents',
    '',
    `- [MCP endpoint](${SITE}/mcp): POST ${SITE}/mcp, a streamable HTTP MCP server with tools ${MCP_TOOLS.join(', ')}. list_projects, get_project, list_offers, list_menu, list_free_hour_times and book_free_hour need no key; wallet_balance, order_menu_item and roast_page need a bkk_ key sent as "Authorization: Bearer bkk_...".${paidMcpToolsLine()}`,
    '- [MCP Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers?search=run.bilko/bilko): this MCP server is listed in the official MCP Registry as run.bilko/bilko.',
    `- [Menu](${SITE}/api/menu): GET ${SITE}/api/menu returns the Bilko Agent Factory Kit priced in credits (the only item credits buy there). Credits also pay for bilko.run tools such as roast_page. Top up at ${TOPUP_URLS.join(', ')} (the success page shows a bkk_ key), then spend credits on the kit with POST ${SITE}/api/menu/<itemId>/order or the order_menu_item tool. Check the balance with GET ${SITE}/api/wallet.`,
    `- [Free hour](${SITE}/book): an agent can book a free one-hour conversation with Bilko for a person via the MCP tools list_free_hour_times and book_free_hour (no key needed), or the person can book at ${SITE}/book.`,
    `- [Project catalog](${SITE}/api/projects): GET ${SITE}/api/projects returns every public project as JSON.`,
    `- [Offers](${SITE}/api/offers): GET ${SITE}/api/offers returns every paid offer as JSON, each with a buyUrl to open in a browser to pay via Stripe Checkout. To check a buyUrl without opening a checkout, send HEAD or add ?dryRun=1.`,
    '',
  ].join('\n');
}

export function registerAgentStorefrontRoutes(
  app: FastifyInstance,
  opts: { listOffers?: ListOffers; distPath?: string } = {},
): void {
  const listOffers = opts.listOffers ?? availableOffers;
  const { distPath } = opts;
  const hasProjectLlmsTxt = (slug: string): boolean =>
    distPath !== undefined && existsSync(resolve(distPath, 'projects', slug, 'llms.txt'));
  app.get('/llms.txt', async (_req, reply) => {
    reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Cache-Control', CACHE_CONTROL);
    return buildLlmsTxt(await listOffers(), hasProjectLlmsTxt);
  });
  app.get('/.well-known/mcp-registry-auth', async (_req, reply) => {
    reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Cache-Control', CACHE_CONTROL);
    return MCP_REGISTRY_AUTH + '\n';
  });
}
