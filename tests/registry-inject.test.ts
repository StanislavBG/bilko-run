// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import { dbRun, initDb } from '../server/db.js';
import { putProject } from '../server/services/registry-db.js';
import { refreshRegistry, getRegistrySnapshot } from '../server/registry-runtime.js';
import { registerSecurityHeaders } from '../server/security-headers.js';
import { cardVersionsElement, registerRegistryInject, registryElement } from '../server/registry-inject.js';
import { loadOgProjects, projectVersion, resolveOg } from '../server/og-meta.js';
import { toCardProject } from '../shared/asset-versions.js';
import { registerProjectsHubRoutes } from '../server/projects-hub.js';
import standaloneJson from '../src/data/standalone-projects.json' with { type: 'json' };

const SHELL =
  '<!DOCTYPE html><html><head><title>bilko</title></head><body>' +
  '<div id="root"><!--bilko-prerender--><!--/bilko-prerender--></div>' +
  '<script type="module" src="/src/main.tsx"></script></body></html>';
const APP_PAGE = '<!DOCTYPE html><html><head></head><body><div id="root"></div><script src="app.js"></script></body></html>';

function entry(slug: string, extra: Record<string, unknown> = {}) {
  return {
    slug,
    name: slug.toUpperCase(),
    tagline: `${slug} tagline`,
    category: 'Test',
    status: 'live',
    year: 2026,
    host: { kind: 'static-path', path: `/projects/${slug}/` },
    ...extra,
  };
}

function extractRegistry(html: string): unknown {
  const m = html.match(/<script type="application\/json" id="bilko-registry">([\s\S]*?)<\/script>/);
  expect(m, 'registry element present').not.toBeNull();
  return JSON.parse(m![1]);
}

function extractVersions(html: string): Record<string, string> {
  const m = html.match(/<script type="application\/json" id="bilko-card-versions">([\s\S]*?)<\/script>/);
  expect(m, 'card versions element present').not.toBeNull();
  return JSON.parse(m![1]);
}

/** The v= of the og:image URL the server puts on this project's page. */
function ogImageVersion(slug: string): string | null {
  const og = resolveOg(`/projects/${slug}/`, { projects: loadOgProjects(), blogPosts: [], staticRoot });
  return new URL(og!.image).searchParams.get('v');
}

let staticRoot: string;
let app: FastifyInstance;
beforeAll(async () => {
  await initDb();
  await dbRun('DELETE FROM bilko_db_projects');
  await dbRun('DELETE FROM bilko_db_project_log');
  staticRoot = mkdtempSync(join(tmpdir(), 'registry-inject-'));
  mkdirSync(join(staticRoot, 'projects', 'alpha'), { recursive: true });
  writeFileSync(join(staticRoot, 'projects', 'alpha', 'og.png'), 'alpha share image');
  await putProject(entry('alpha', { listing: { shareImage: '/projects/alpha/og.png' } }), 'test');
  await refreshRegistry();
  app = Fastify();
  registerSecurityHeaders(app);
  registerRegistryInject(app, { staticRoot });
  registerProjectsHubRoutes(app, SHELL);
  app.get('/projects/alpha/', async (_req, reply) => reply.type('text/html').send(APP_PAGE));
  app.get('/projects/alpha/levels/1.html', async (_req, reply) => reply.type('text/html').send(SHELL));
  app.get('/api/thing', async () => ({ ok: true }));
  app.get('/stripe-page', async (_req, reply) => reply.type('text/html').send('<html><body>Paid</body></html>'));
  app.setNotFoundHandler(async (_req, reply) => reply.type('text/html').send(SHELL));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(staticRoot, { recursive: true, force: true });
});

describe('registry element on SPA shells', () => {
  it('the SPA fallback carries the current snapshot', async () => {
    const res = await app.inject({ method: 'GET', url: '/about?x=1' });
    expect(res.statusCode).toBe(200);
    const data = extractRegistry(res.body) as { slug: string }[];
    expect(data.map((p) => p.slug)).toEqual(getRegistrySnapshot().map((p) => p.slug));
    expect(data.map((p) => p.slug)).toContain('alpha');
    // Placed inside the body, before it closes.
    expect(res.body.indexOf('id="bilko-registry"')).toBeLessThan(res.body.indexOf('</body>'));
    expect(res.body.match(/id="bilko-registry"/g)).toHaveLength(1);
  });

  it('the /projects hub carries it', async () => {
    const res = await app.inject({ method: 'GET', url: '/projects' });
    expect((extractRegistry(res.body) as { slug: string }[]).map((p) => p.slug)).toContain('alpha');
  });

  it('follows registry changes without re-registering', async () => {
    await putProject(entry('beta'), 'test');
    await refreshRegistry();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect((extractRegistry(res.body) as { slug: string }[]).map((p) => p.slug)).toContain('beta');
  });

  it('static-path app pages under /projects/<slug>/ do not get it', async () => {
    for (const url of ['/projects/alpha/', '/projects/alpha/levels/1.html']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.body, url).not.toContain('bilko-registry');
    }
  });

  it('non-shell HTML and JSON responses do not get it', async () => {
    expect((await app.inject({ method: 'GET', url: '/stripe-page' })).body).not.toContain('bilko-registry');
    expect((await app.inject({ method: 'GET', url: '/api/thing' })).body).not.toContain('bilko-registry');
  });
});

describe('card versions element', () => {
  it('SPA shells carry one 8-hex version per registry entry', async () => {
    for (const url of ['/about', '/projects']) {
      const res = await app.inject({ method: 'GET', url });
      const versions = extractVersions(res.body);
      expect(Object.keys(versions).sort(), url).toEqual(getRegistrySnapshot().map((p) => p.slug).sort());
      for (const v of Object.values(versions)) expect(v).toMatch(/^[0-9a-f]{8}$/);
      expect(res.body.match(/id="bilko-card-versions"/g)).toHaveLength(1);
      expect(res.body.indexOf('id="bilko-card-versions"')).toBeLessThan(res.body.indexOf('</body>'));
    }
  });

  it('is absent from static-path app pages, non-shell HTML and JSON', async () => {
    for (const url of ['/projects/alpha/', '/projects/alpha/levels/1.html', '/stripe-page', '/api/thing']) {
      expect((await app.inject({ method: 'GET', url })).body, url).not.toContain('bilko-card-versions');
    }
  });

  it('equals the og:image v= for the same static root', async () => {
    const versions = extractVersions((await app.inject({ method: 'GET', url: '/' })).body);
    expect(versions.alpha).toBe(ogImageVersion('alpha'));
    // The share image bytes under staticRoot count, so the option really reaches the hash.
    const alpha = getRegistrySnapshot().find((p) => p.slug === 'alpha')!;
    expect(versions.alpha).not.toBe(projectVersion(toCardProject(alpha as unknown as Record<string, unknown>)));
  });

  it('changes when shareImage moves to another hosted file', async () => {
    const seen: string[] = [];
    for (const digit of ['a', 'b']) {
      const shareImage = `/projects/alpha/_media/${digit.repeat(64)}.png`;
      await putProject(entry('alpha', { listing: { shareImage } }), 'test');
      await refreshRegistry();
      const versions = extractVersions((await app.inject({ method: 'GET', url: '/' })).body);
      expect(versions.alpha).toBe(ogImageVersion('alpha'));
      seen.push(versions.alpha);
    }
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('skips an entry whose version cannot be computed and keeps the others', () => {
    const versions = extractVersions(cardVersionsElement([null as never, entry('good') as never]));
    expect(Object.keys(versions)).toEqual(['good']);
  });

  it('escapes < in a slug', () => {
    const el = cardVersionsElement([entry('</script>') as never]);
    expect(el.match(/<\/script>/g)).toHaveLength(1);
    expect(Object.keys(extractVersions(el))).toEqual(['</script>']);
  });
});

describe('HTML escaping', () => {
  it('escapes < so a value cannot close the script element', () => {
    const evil = entry('evil', { tagline: '</script><script>alert(1)</script><!--' });
    const el = registryElement([evil as never]);
    const inner = el.slice(el.indexOf('>') + 1, el.lastIndexOf('</script>'));
    expect(inner).not.toContain('<');
    expect(inner).toContain('\\u003c/script>');
    expect((JSON.parse(inner) as { tagline: string }[])[0].tagline).toBe(evil.tagline);
  });

  it('parses back to the same value in a jsdom document', () => {
    const evil = entry('evil', { tagline: '</script><b>x</b>' });
    document.body.innerHTML = registryElement([evil as never]);
    const text = document.getElementById('bilko-registry')!.textContent!;
    expect((JSON.parse(text) as { tagline: string }[])[0].tagline).toBe(evil.tagline);
  });
});

describe('src/data/projectsRegistry.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
  });

  it('builds PROJECTS from the injected element when present', async () => {
    document.body.innerHTML =
      registryElement([entry('injected-one') as never, entry('session-manager') as never]) + '<div id="root"></div>';
    const mod = await import('../src/data/projectsRegistry.js');
    expect(mod.PROJECTS.map((p) => p.slug)).toEqual(['injected-one', 'session-manager']);
    // SPA_ROUTE_OVERRIDES still apply to injected entries.
    expect(mod.PROJECTS[1].host).toEqual({ kind: 'react-route', path: '/products/session-manager' });
  });

  it('falls back to the bundled JSON when the element is absent', async () => {
    const mod = await import('../src/data/projectsRegistry.js');
    expect(mod.PROJECTS.map((p) => p.slug)).toEqual((standaloneJson as { slug: string }[]).map((p) => p.slug));
  });

  it('falls back to the bundled JSON when the element is not a JSON array', async () => {
    document.body.innerHTML = '<script type="application/json" id="bilko-registry">{not json</script>';
    const mod = await import('../src/data/projectsRegistry.js');
    expect(mod.PROJECTS.length).toBe((standaloneJson as unknown[]).length);
  });
});
