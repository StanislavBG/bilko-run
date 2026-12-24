import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { cardVersion, toCardProject, type CardProject } from '../shared/asset-versions.js';
import { getRegistrySnapshot, onRegistryChange } from './registry-runtime.js';
import { BOOKING_PAGE_DESCRIPTION, BOOKING_PAGE_TITLE } from '../shared/booking-page.js';

export interface OgMeta {
  title: string;
  description: string;
  url: string;
  image: string;
  /** 'summary' for a square image (e.g. an avatar); default is the 1200x630 large card. */
  card?: 'summary' | 'summary_large_image';
}

/** Per-request override for one page, keyed by path + query (e.g. git-viewer `?u=`). */
export type OgDynamicResolver = (path: string, query: URLSearchParams) => Promise<OgMeta | null>;

/** Card fields of a registry entry; see shared/asset-versions.ts. */
export type OgProject = CardProject;

export interface OgContext {
  projects: readonly OgProject[];
  blogPosts: readonly { slug: string; title: string; excerpt: string }[];
  dynamic?: readonly OgDynamicResolver[];
  /** Root of the served static bundle (dist); enables listing.shareImage lookups. */
  staticRoot?: string;
  /** Loads hosted card media (/projects/<slug>/_media/<file>); defaults to the listing-media store. */
  getHostedMedia?: (slug: string, file: string) => Promise<Buffer | null>;
}

const SITE = 'https://bilko.run';
const DEFAULT_IMAGE = `${SITE}/og/default.png`;

const DEFAULT_META: OgMeta = {
  title: 'bilko.run — Small AI tools, one at a time',
  description:
    'A studio of one shipping small AI tools: trading bots that trade in public, a weather report, a live GitHub dashboard, a session scheduler and a free AI academy. Most are free or open source.',
  url: `${SITE}/`,
  image: DEFAULT_IMAGE,
};

const SECTION_PAGES: Record<string, { title: string; description: string; url?: string }> = {
  '/book': { title: BOOKING_PAGE_TITLE, description: BOOKING_PAGE_DESCRIPTION, url: `${SITE}/book` },
  '/projects': {
    title: 'Projects — bilko.run',
    description: 'Every project Bilko is building: live apps, games and tools, each in its own repo.',
  },
  '/blog': {
    title: 'Blog — bilko.run',
    description:
      'Lessons from building AI tools solo. Build logs, technical deep dives, and honest takes on shipping software in 2026.',
  },
  '/pricing': {
    title: 'Pricing — bilko.run',
    description: 'A free hour with Bilko, then $100 / hour. Tools run on prepaid credits, with no subscriptions.',
  },
};

const SLUG_RE = /^[a-z0-9-]+$/;
const PROJECT_PATH_RE = /^\/projects\/([^/]+)\/(?:index\.html)?$/;
const PRODUCT_PATH_RE = /^\/products\/session-manager(\/manual)?\/?$/;
const BLOG_PATH_RE = /^\/blog\/([^/]+)$/;

function readRegistryFile(file?: string): Array<Record<string, unknown>> {
  const rel = 'src/data/standalone-projects.json';
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = file
    ? [file]
    : [resolve(process.cwd(), rel), resolve(here, '..', '..', rel), resolve(here, '..', rel)];
  const found = candidates.find(p => existsSync(p));
  if (!found) throw new Error(`og-meta: registry not found; tried ${candidates.join(', ')}`);
  return JSON.parse(readFileSync(found, 'utf-8')) as Array<Record<string, unknown>>;
}

/** The live card list loadOgProjects() hands out; rewritten in place on every registry change. */
let liveProjects: OgProject[] | null = null;

/**
 * Card fields of every registry entry. With `file`, reads that registry file (tests). Without
 * it, reads getRegistrySnapshot() and returns one shared array that an onRegistryChange
 * listener rewrites in place, so an OgContext built from it at boot shows registry edits
 * without a deploy. Before initRegistry has loaded anything (scripts, tests) the snapshot is
 * empty and the bundled registry file is read instead.
 */
export function loadOgProjects(file?: string): OgProject[] {
  if (file) return readRegistryFile(file).map(toCardProject);
  if (liveProjects) return liveProjects;
  const snapshot = getRegistrySnapshot();
  const live: OgProject[] = snapshot.length > 0
    ? snapshot.map(p => toCardProject(p as unknown as Record<string, unknown>))
    : readRegistryFile().map(toCardProject);
  liveProjects = live;
  onRegistryChange(next => {
    live.splice(0, live.length, ...next.map(p => toCardProject(p as unknown as Record<string, unknown>)));
  });
  return live;
}

const versionCache = new Map<string, string>();

/** 8-hex content version for a project's card: copy plus icon/shareImage bytes when readable. */
export function projectVersion(p: OgProject, staticRoot?: string): string {
  const key = JSON.stringify([p.slug, p.displayName ?? p.name, p.tagline, p.category, p.icon ?? '', p.shareImage ?? '', staticRoot ?? '']);
  const hit = versionCache.get(key);
  if (hit) return hit;
  const v = cardVersion(p, staticRoot);
  versionCache.set(key, v);
  return v;
}

function projectImage(p: OgProject, ctx: OgContext): string {
  return `${SITE}/og/${p.slug}.png?v=${projectVersion(p, ctx.staticRoot)}`;
}

function projectMeta(p: OgProject, url: string, image: string): OgMeta {
  return { title: `${p.displayName ?? p.name} — bilko.run`, description: p.tagline, url, image };
}

export function resolveOg(path: string, ctx: OgContext): OgMeta | null {
  const clean = path.split('#')[0].split('?')[0];
  if (clean === '/') return { ...DEFAULT_META };

  const section = SECTION_PAGES[clean];
  if (section) return { ...section, url: section.url ?? `${SITE}${clean}`, image: DEFAULT_IMAGE };

  const proj = PROJECT_PATH_RE.exec(clean);
  if (proj) {
    const slug = proj[1];
    if (!SLUG_RE.test(slug)) return null;
    const p = ctx.projects.find(x => x.slug === slug);
    return p ? projectMeta(p, `${SITE}/projects/${slug}/`, projectImage(p, ctx)) : null;
  }

  const prod = PRODUCT_PATH_RE.exec(clean);
  if (prod) {
    const p = ctx.projects.find(x => x.slug === 'session-manager');
    if (!p) return null;
    const canonical = `/products/session-manager${prod[1] ?? ''}`;
    return projectMeta(p, `${SITE}${canonical}`, projectImage(p, ctx));
  }

  const blog = BLOG_PATH_RE.exec(clean);
  if (blog) {
    const slug = blog[1];
    if (!SLUG_RE.test(slug)) return null;
    const post = ctx.blogPosts.find(x => x.slug === slug);
    return post
      ? { title: post.title, description: post.excerpt, url: `${SITE}/blog/${slug}`, image: DEFAULT_IMAGE }
      : null;
  }

  return null;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function injectOgMeta(html: string, meta: OgMeta): string {
  if (!/<\/head>/i.test(html)) return html;
  const hasCanonical = /<link\b(?=[^>]*\brel\s*=\s*["']?canonical["']?[\s/>])[^>]*>/i.test(html);
  const stripped = html
    .replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, '')
    .replace(/<meta\b(?=[^>]*\bname\s*=\s*["']?description["']?[\s/>])[^>]*>/gi, '')
    .replace(/<meta\b(?=[^>]*\bproperty\s*=\s*["']?og:)[^>]*>/gi, '')
    .replace(/<meta\b(?=[^>]*\bname\s*=\s*["']?twitter:)[^>]*>/gi, '');
  const t = esc(meta.title);
  const d = esc(meta.description);
  const u = esc(meta.url);
  const i = esc(meta.image);
  const large = meta.card !== 'summary';
  const block = [
    `<title>${t}</title>`,
    `<meta name="description" content="${d}" />`,
    ...(hasCanonical ? [] : [`<link rel="canonical" href="${u}" />`]),
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="bilko.run" />`,
    `<meta property="og:title" content="${t}" />`,
    `<meta property="og:description" content="${d}" />`,
    `<meta property="og:url" content="${u}" />`,
    `<meta property="og:image" content="${i}" />`,
    ...(large
      ? [`<meta property="og:image:width" content="1200" />`, `<meta property="og:image:height" content="630" />`]
      : []),
    `<meta name="twitter:card" content="${large ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:site" content="@BilkoBibitkov" />`,
    `<meta name="twitter:title" content="${t}" />`,
    `<meta name="twitter:description" content="${d}" />`,
    `<meta name="twitter:image" content="${i}" />`,
  ]
    .map(l => `    ${l}`)
    .join('\n');
  return stripped.replace(/<\/head>/i, () => `${block}\n  </head>`);
}
