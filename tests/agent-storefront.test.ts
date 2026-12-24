import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// The test DB stores no release zip, so the real availableMenuPayload() would list nothing.
const availableMenuPayload = vi.hoisted(() => vi.fn());
vi.mock('../server/services/menu-orders.js', async (orig) => ({
  ...(await orig<typeof import('../server/services/menu-orders.js')>()),
  availableMenuPayload,
}));

import { buildCatalogMcpServer } from '../server/routes/project-catalog.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildLlmsTxt, MCP_REGISTRY_AUTH, registerAgentStorefrontRoutes } from '../server/routes/agent-storefront.js';
import { AGENT_OFFERS, formatPrice } from '../shared/agent-offers.js';
import { formatCents, MENU_ITEMS, menuPayload, WALLET_TOPUP_CENTS } from '../shared/bilko-menu.js';
import { buildCatalog, catalogProjectsOf } from '../src/data/projectCatalog.js';
import type { RegistryProject } from '../mcp-host-server/src/contract/registry.js';
import { initDb } from '../server/db.js';
import { initRegistry, refreshRegistry } from '../server/registry-runtime.js';
import { putProject, deleteProject } from '../server/services/registry-db.js';

// /llms.txt lists the registry snapshot, so load it (imports the bundled registry file) first.
beforeAll(async () => {
  await initDb();
  await initRegistry();
});

beforeEach(() => {
  availableMenuPayload.mockReset();
  availableMenuPayload.mockImplementation(async () => menuPayload());
});

describe('GET /llms.txt', () => {
  async function fetchTxt() {
    const app = Fastify();
    registerAgentStorefrontRoutes(app, { listOffers: async () => AGENT_OFFERS });
    return app.inject({ method: 'GET', url: '/llms.txt' });
  }

  it('serves text/plain with a 5 minute cache', async () => {
    const res = await fetchTxt();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['cache-control']).toBe('public, max-age=300');
  });

  it('links a Bilko Credits top-up for every WALLET_TOPUP_CENTS entry in the MCP and Menu lines', async () => {
    const lines = (await fetchTxt()).body.split('\n');
    const mcp = lines.find(l => l.startsWith('- [MCP endpoint]'))!;
    const menu = lines.find(l => l.startsWith('- [Menu]'))!;
    for (const cents of WALLET_TOPUP_CENTS) {
      const link = `https://bilko.run/buy/credits-${cents / 100}`;
      expect(mcp).toContain(link);
      expect(menu).toContain(link);
    }
  });

  it('starts with the H1 and lists every offer, project and endpoint', async () => {
    const body = (await fetchTxt()).body;
    expect(body.split('\n')[0]).toBe('# bilko.run');
    for (const o of AGENT_OFFERS) {
      expect(body).toContain(o.buyUrl);
      expect(body).toContain(formatPrice(o));
    }
    for (const p of buildCatalog().projects) {
      expect(body).toContain(`- [${p.name}](${p.url}): `);
    }
    for (const e of ['POST https://bilko.run/mcp', 'GET https://bilko.run/api/projects', 'GET https://bilko.run/api/offers']) {
      expect(body).toContain(e);
    }
  });

  it('MCP line names the paid tools with prices from shared data', async () => {
    const body = (await fetchTxt()).body;
    const line = body.split('\n').find(l => l.startsWith('- [MCP endpoint]'))!;
    const roast = AGENT_OFFERS.find(o => o.id === 'pageroast-credit-1')!;
    const kit = MENU_ITEMS.find(i => i.id === 'agent-factory-kit')!;
    expect(line).toContain(`roast_page costs ${formatCents(roast.amountCents)} per audit`);
    expect(line).toContain(`agent-factory-kit ${formatCents(kit.priceCents)}`);
    expect(line).toContain('https://bilko.run/buy/credits-3');
  });

  it('names exactly the tools registered on /mcp', async () => {
    const server = buildCatalogMcpServer();
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const registered = (await client.listTools()).tools.map(t => t.name).sort();
    await client.close();

    const body = (await fetchTxt()).body;
    const line = body.split('\n').find(l => l.includes('POST https://bilko.run/mcp')) ?? '';
    const named = (line.match(/tools (.+?)\. /)?.[1] ?? '').split(', ').sort();
    expect(named).toEqual(registered);
    expect(body).toContain('GET https://bilko.run/api/menu');
  });

  it('describes /api/menu as the Agent Factory Kit and never as a services menu', async () => {
    const body = (await fetchTxt()).body;
    const line = body.split('\n').find(l => l.includes('GET https://bilko.run/api/menu')) ?? '';
    expect(line).toContain('Agent Factory Kit');
    expect(line).toContain('Credits also pay for bilko.run tools');
    expect(body.toLowerCase()).not.toContain('services menu');
  });

  it('tells agents how to book the free hour, with no price', async () => {
    const body = (await fetchTxt()).body;
    const line = body.split('\n').find(l => l.includes('free one-hour conversation')) ?? '';
    expect(line).toContain('list_free_hour_times');
    expect(line).toContain('book_free_hour');
    expect(line).toContain('https://bilko.run/book');
    expect(line).not.toContain('$');
    const buy = body.split('## Buy')[1].split('## Projects')[0];
    expect(buy).not.toContain('free one-hour conversation');
  });
});

describe('/llms.txt names only the menu items on sale', () => {
  const other = { ...menuPayload().items[0], id: 'other-item', name: 'Other Item', price: '$2', priceCents: 200 };

  async function menuCopy() {
    const app = Fastify();
    registerAgentStorefrontRoutes(app, { listOffers: async () => AGENT_OFFERS });
    const res = await app.inject({ method: 'GET', url: '/llms.txt' });
    await app.close();
    expect(res.statusCode).toBe(200);
    return linesOf(res.body);
  }
  function linesOf(body: string) {
    const lines = body.split('\n');
    return {
      mcp: lines.find(l => l.startsWith('- [MCP endpoint]'))!,
      menu: lines.find(l => l.startsWith('- [Menu]'))!,
    };
  }
  function expectNoItems({ mcp, menu }: { mcp: string; menu: string }) {
    for (const line of [mcp, menu]) {
      for (const i of MENU_ITEMS) {
        expect(line).not.toContain(i.id);
        expect(line).not.toContain(i.name);
      }
      expect(line).toMatch(/no menu item is on sale right now\./i);
      expect(line).not.toMatch(/undefined|\(\)|: ?[.,;]|\s[.,;]/);
      expect(line).toMatch(/\.$/);
    }
    expect(mcp).toContain('roast_page costs');
    expect(menu).toContain('Credits also pay for bilko.run tools');
  }

  it('the route leaves out an item that is not on sale', async () => {
    availableMenuPayload.mockResolvedValue({ ...menuPayload(), items: [other] });
    const { mcp, menu } = await menuCopy();
    expect(mcp).toContain('other-item $2');
    expect(menu).toContain('Other Item');
    for (const line of [mcp, menu]) {
      expect(line).not.toContain('agent-factory-kit');
      expect(line).not.toContain('Agent Factory Kit');
    }
  });

  it('reads as complete sentences with no item on sale', async () => {
    availableMenuPayload.mockResolvedValue({ ...menuPayload(), items: [] });
    expectNoItems(await menuCopy());
  });

  it('answers 200 with no items named when the menu lookup rejects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      availableMenuPayload.mockRejectedValue(new Error('db down'));
      expectNoItems(await menuCopy());
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('buildLlmsTxt defaults to every menu item', () => {
    const { mcp, menu } = linesOf(buildLlmsTxt());
    for (const i of MENU_ITEMS) {
      expect(mcp).toContain(`${i.id} ${formatCents(i.priceCents)}`);
      expect(menu).toContain(i.name);
    }
  });
});

describe('/llms.txt project guides', () => {
  const [first, second] = buildCatalog().projects.map(p => p.slug);

  it('adds a Project guides section only for projects that ship llms.txt', () => {
    expect(buildLlmsTxt(AGENT_OFFERS)).not.toContain('## Project guides');
    const body = buildLlmsTxt(AGENT_OFFERS, slug => slug === first);
    expect(body).toContain('## Project guides');
    expect(body).toContain(`(https://bilko.run/projects/${first}/llms.txt)`);
    expect(body).not.toContain(`(https://bilko.run/projects/${second}/llms.txt)`);
  });

  it('links <distPath>/projects/<slug>/llms.txt when the published bundle has one', async () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'llms-dist-'));
    fs.mkdirSync(path.join(dist, 'projects', first), { recursive: true });
    fs.writeFileSync(path.join(dist, 'projects', first, 'llms.txt'), '# Guide\n');
    fs.mkdirSync(path.join(dist, 'projects', second), { recursive: true });
    fs.writeFileSync(path.join(dist, 'projects', second, 'index.html'), '<!doctype html>');
    const app = Fastify();
    registerAgentStorefrontRoutes(app, { listOffers: async () => AGENT_OFFERS, distPath: dist });
    const body = (await app.inject({ method: 'GET', url: '/llms.txt' })).body;
    expect(body).toContain(`(https://bilko.run/projects/${first}/llms.txt)`);
    expect(body).not.toContain(`(https://bilko.run/projects/${second}/llms.txt)`);
  });
});

describe('/llms.txt links each project where its /projects card goes', () => {
  const entries: RegistryProject[] = [
    {
      slug: 'session-manager', name: 'Session Manager', tagline: 'Landing page is a react-route', category: 'Test',
      status: 'live', year: 2026, public: true, host: { kind: 'static-path', path: '/projects/session-manager/' },
    },
    {
      slug: 'llms-external-app', name: 'Llms External App', tagline: 'Lives on another domain', category: 'Test',
      status: 'live', year: 2026, public: true, host: { kind: 'external-url', url: 'https://external.example.com/app' },
    },
    {
      slug: 'llms-static-app', name: 'Llms Static App', tagline: 'Plain static-path app', category: 'Test',
      status: 'live', year: 2026, public: true, host: { kind: 'static-path', path: '/projects/llms-static-app/' },
    },
  ];
  const lines = buildLlmsTxt(AGENT_OFFERS, () => false, catalogProjectsOf(entries)).split('\n');
  const linkOf = (name: string) => lines.find(l => l.startsWith(`- [${name}](`))?.match(/\]\(([^)]+)\)/)?.[1];

  it('sends session-manager to its landing page, not the signed-in phone remote at host.path', () => {
    expect(linkOf('Session Manager')).toBe('https://bilko.run/products/session-manager');
    expect(lines.join('\n')).not.toContain('(https://bilko.run/projects/session-manager/)');
  });

  it('sends an external-url project to its own site and a static-path project to /projects/<slug>/', () => {
    expect(linkOf('Llms External App')).toBe('https://external.example.com/app');
    expect(linkOf('Llms Static App')).toBe('https://bilko.run/projects/llms-static-app/');
  });
});

describe('/llms.txt reads the registry snapshot', () => {
  it('shows a project added to the snapshot and drops one removed from it', async () => {
    const slug = 'llms-snapshot-app';
    const res = await putProject({
      slug, name: 'Llms Snapshot App', tagline: 'Seen only via the snapshot', category: 'Test',
      status: 'live', year: 2026, public: true, host: { kind: 'static-path', path: `/projects/${slug}/` },
    }, 'test');
    expect(res).not.toHaveProperty('error');
    try {
      await refreshRegistry();
      expect(buildLlmsTxt(AGENT_OFFERS)).toContain(`https://bilko.run/projects/${slug}/`);
    } finally {
      await deleteProject(slug, 'test');
      await refreshRegistry();
    }
    expect(buildLlmsTxt(AGENT_OFFERS)).not.toContain(`/projects/${slug}/)`);
  });
});

describe('MCP Registry domain proof', () => {
  it('GET /.well-known/mcp-registry-auth serves the exact proof line as text/plain', async () => {
    const app = Fastify();
    registerAgentStorefrontRoutes(app, { listOffers: async () => AGENT_OFFERS });
    const res = await app.inject({ method: 'GET', url: '/.well-known/mcp-registry-auth' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.body).toBe(`${MCP_REGISTRY_AUTH}\n`);
  });

  it('proof line is a well-formed Ed25519 public key', () => {
    expect(MCP_REGISTRY_AUTH).toMatch(/^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/]{43}=$/);
  });

  it('mcp-registry/server.json points at /mcp with a short description', () => {
    const json = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'mcp-registry', 'server.json'), 'utf8'));
    expect(json.name).toBe('run.bilko/bilko');
    expect(json.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(json.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(json.$schema).toBe('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    expect(json.remotes).toHaveLength(1);
    expect(json.remotes[0].type).toBe('streamable-http');
    expect(json.remotes[0].url).toBe('https://bilko.run/mcp');
    expect(json.description.length).toBeLessThanOrEqual(100);
  });

  it('/llms.txt links the MCP Registry entry', async () => {
    const app = Fastify();
    registerAgentStorefrontRoutes(app, { listOffers: async () => AGENT_OFFERS });
    const body = (await app.inject({ method: 'GET', url: '/llms.txt' })).body;
    expect(body).toContain('- [MCP Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers?search=run.bilko/bilko): this MCP server is listed in the official MCP Registry as run.bilko/bilko.');
  });
});
