// @vitest-environment node
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify from 'fastify';
import { dbRun, initDb } from '../server/db.js';
import { refreshRegistry } from '../server/registry-runtime.js';
import { buildSitemapXml, registerSitemapRoutes, type SitemapInput } from '../server/routes/sitemap.js';
import { putProject } from '../server/services/registry-db.js';
import type { Project } from '../src/data/projectsRegistry.js';

const base = { year: 2026, category: 'x', tagline: 't' };
const stat = (slug: string, extra: Partial<Project> = {}): Project =>
  ({ ...base, slug, name: slug, status: 'live', public: true, host: { kind: 'static-path', path: `/projects/${slug}/` }, ...extra }) as Project;

function build(over: Partial<SitemapInput> = {}): string {
  return buildSitemapXml({ projects: [], posts: [], isPublished: () => true, robotsTxt: '', ...over });
}

describe('buildSitemapXml', () => {
  it('lists static pages and a static-path project with trailing slash when index.html exists', () => {
    const xml = build({ projects: [stat('academy')] });
    for (const p of ['/', '/projects', '/book', '/blog', '/forum', '/contact', '/pricing']) {
      expect(xml).toContain(`<loc>https://bilko.run${p}</loc>`);
    }
    expect(xml).toContain('<loc>https://bilko.run/projects/academy/</loc>');
    expect(xml).not.toContain('<loc>https://bilko.run/bilko</loc>');
  });

  it('omits a static-path project whose index.html is missing', () => {
    expect(build({ projects: [stat('academy')], isPublished: () => false })).not.toContain('/projects/academy/');
  });

  it('omits non-public, non-live and external entries; includes react-route', () => {
    const xml = build({
      projects: [
        stat('hidden', { public: false }),
        stat('draft', { status: 'draft' as Project['status'] }),
        stat('ext', { host: { kind: 'external-url', url: 'https://example.com/' } as Project['host'] }),
        stat('session-manager', { host: { kind: 'react-route', path: '/products/session-manager' } }),
      ],
    });
    expect(xml).not.toContain('hidden');
    expect(xml).not.toContain('draft');
    expect(xml).not.toContain('example.com');
    expect(xml).toContain('<loc>https://bilko.run/products/session-manager</loc>');
  });

  it('excludes robots-disallowed paths, honoring longest Allow', () => {
    const robotsTxt = 'User-agent: *\nDisallow: /projects/game-academy/\nDisallow: /blog\nAllow: /blog/ok\n';
    const xml = build({
      projects: [stat('game-academy'), stat('academy')],
      posts: [{ slug: 'ok', publishedAt: '2026-01-01 00:00:00' }, { slug: 'nope', publishedAt: '2026-01-01' }],
      robotsTxt,
    });
    expect(xml).not.toContain('game-academy');
    expect(xml).toContain('/projects/academy/');
    expect(xml).toContain('/blog/ok<');
    expect(xml).not.toContain('/blog/nope');
  });

  it('ignores rules for other user agents', () => {
    const xml = build({ projects: [stat('academy')], robotsTxt: 'User-agent: Bot\nDisallow: /\n' });
    expect(xml).toContain('/projects/academy/');
  });

  it('formats lastmod as YYYY-MM-DD and escapes & in locs', () => {
    const xml = build({ posts: [{ slug: 'a&b', publishedAt: '2026-03-04T10:20:30.000Z' }] });
    expect(xml).toContain('<loc>https://bilko.run/blog/a&amp;b</loc>');
    expect(xml).not.toContain('a&b');
    const ok = build({ posts: [{ slug: 'a-b', publishedAt: '2026-03-04T10:20:30.000Z' }] });
    expect(ok).toContain('<lastmod>2026-03-04</lastmod>');
  });
});

const HATCH_ROOT = '<loc>https://bilko.run/projects/hatch-day/</loc>';
const CALCULATOR = '<loc>https://bilko.run/projects/hatch-day/calculator/</loc>';

describe('extra project sub-pages', () => {
  const hatch = (extra: Partial<Project> = {}) => stat('hatch-day', { public: undefined, ...extra });

  it('lists the calculator of a live, non-public project, but not the project root', () => {
    const xml = build({ projects: [hatch()] });
    expect(xml).toContain(CALCULATOR);
    expect(xml).not.toContain(HATCH_ROOT);
  });

  it('lists both the root and the calculator once the project is public', () => {
    const xml = build({ projects: [hatch({ public: true })] });
    expect(xml).toContain(HATCH_ROOT);
    expect(xml).toContain(CALCULATOR);
  });

  it('lists the planner page and all ten bird pages, but not the planner thanks page', () => {
    const xml = build({ projects: [hatch()] });
    const birds = [
      'chicken', 'duck', 'muscovy-duck', 'coturnix-quail', 'bobwhite-quail',
      'goose', 'turkey', 'guinea-fowl', 'pheasant', 'peafowl',
    ];
    for (const page of ['hatch-planner', ...birds.map(b => `${b}-egg-hatch-time`)]) {
      expect(xml).toContain(`<loc>https://bilko.run/projects/hatch-day/${page}/</loc>`);
    }
    expect(xml).not.toContain('thanks');
  });

  it.each<[string, Partial<SitemapInput>]>([
    ['the sub-page is not published', { projects: [hatch()], isPublished: (_slug, subPath) => subPath === undefined }],
    ['the project is not in the registry', { projects: [stat('academy')] }],
    ['the project is not live', { projects: [hatch({ status: 'draft' as Project['status'] })] }],
    ['the host kind is not static-path', { projects: [hatch({ host: { kind: 'react-route', path: '/products/hatch-day' } })] }],
    ['robots.txt disallows the path', { projects: [hatch()], robotsTxt: 'User-agent: *\nDisallow: /projects/hatch-day/calculator/\n' }],
  ])('leaves the calculator out when %s', (_case, over) => {
    expect(build(over)).not.toContain('hatch-day/calculator');
  });
});

describe('GET /sitemap.xml: the calculator follows the published files', () => {
  let dist: string;

  async function clearRegistry(): Promise<void> {
    await dbRun('DELETE FROM bilko_db_projects');
    await dbRun('DELETE FROM bilko_db_project_log');
    await dbRun('DELETE FROM bilko_db_meta');
    await refreshRegistry();
  }

  function publish(...parts: string[]): void {
    const dir = join(dist, 'projects', ...parts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<html></html>');
  }

  // A fresh app per call, because the route memoizes its answer.
  async function fetchSitemap(): Promise<string> {
    const app = Fastify();
    registerSitemapRoutes(app, { distPath: dist });
    const res = await app.inject({ method: 'GET', url: '/sitemap.xml' });
    await app.close();
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  beforeAll(async () => {
    await initDb();
    dist = mkdtempSync(join(tmpdir(), 'sitemap-'));
    writeFileSync(join(dist, 'robots.txt'), 'User-agent: *\nAllow: /\n');
    await clearRegistry();
    await putProject(
      {
        slug: 'hatch-day', name: 'Hatch Day', tagline: 't', category: 'Test', status: 'live', year: 2026,
        host: { kind: 'static-path', path: '/projects/hatch-day/' },
      },
      'test:sitemap',
    );
    await refreshRegistry();
  });
  afterAll(async () => {
    rmSync(dist, { recursive: true, force: true });
    await clearRegistry();
  });

  it('is absent with only the project root published, present once its own index.html exists', async () => {
    publish('hatch-day');
    expect(await fetchSitemap()).not.toContain('hatch-day');

    publish('hatch-day', 'calculator');
    const xml = await fetchSitemap();
    expect(xml).toContain(CALCULATOR);
    expect(xml).not.toContain(HATCH_ROOT);
  });
});
