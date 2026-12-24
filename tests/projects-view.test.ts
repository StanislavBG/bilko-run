// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { PUBLIC_CARDS, HUB_CARDS, projectCard } from '../src/data/projectsView';
import { isHostedMediaPath } from '../shared/listing-media';
import { PROJECTS } from '../src/data/projectsRegistry';
import { projectMetadataRows } from '../src/data/projectMetadata';
import commitCounts from '../src/data/commit-counts.json' with { type: 'json' };
import { ListingSchema } from '../mcp-host-server/src/contract/registry';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { resolveOg, loadOgProjects } from '../server/og-meta';
import { buildAssetVersions } from '../shared/asset-versions';
import { cardImageUrl, assetUrl, assetHasAudio, readInjectedCardVersions } from '../src/data/assetVersions';
import { CARD_VERSIONS_ELEMENT_ID } from '../server/registry-inject';

const COUNTS = commitCounts as Record<string, number>;
const PUBLIC_PROJECTS = PROJECTS.filter(p => p.public === true);

describe('projectsView public cards', () => {
  it('shows exactly the registry projects marked public', () => {
    expect(new Set(PUBLIC_CARDS.map(c => c.slug))).toEqual(new Set(PUBLIC_PROJECTS.map(p => p.slug)));
    expect(PUBLIC_CARDS.length).toBe(PUBLIC_PROJECTS.length);
  });

  it("each public card's name is its registry displayName ?? name", () => {
    const names = new Map(PUBLIC_PROJECTS.map(p => [p.slug, p.displayName ?? p.name]));
    for (const c of PUBLIC_CARDS) expect(c.name, c.slug).toBe(names.get(c.slug));
  });

  it('orders public cards by non-increasing commit count', () => {
    const count = (slug: string) => COUNTS[slug] ?? 0;
    for (let i = 0; i < PUBLIC_CARDS.length - 1; i++) {
      expect(count(PUBLIC_CARDS[i].slug), PUBLIC_CARDS[i].slug).toBeGreaterThanOrEqual(count(PUBLIC_CARDS[i + 1].slug));
    }
  });
});

describe('projectsView share-card thumbnails', () => {
  it('every project card uses its versioned /og share card (same v= as og:image); packages have none', () => {
    const ctx = { projects: loadOgProjects(), blogPosts: [], staticRoot: resolve(__dirname, '..', 'public') };
    for (const c of HUB_CARDS) {
      if (c.type === 'project') {
        const image = resolveOg(`/projects/${c.slug}/`, ctx)?.image;
        expect(image, c.slug).toBeDefined();
        const v = new URL(image!).searchParams.get('v');
        expect(v, c.slug).toMatch(/^[0-9a-f]{8}$/);
        expect(c.thumbnail, c.slug).toBe(`/og/${c.slug}.png?v=${v}`);
      }
      if (c.type === 'package') expect(c.thumbnail).toBeUndefined();
    }
  });

  it('cardImageUrl changes when the share image bytes change', () => {
    const root = mkdtempSync(join(tmpdir(), 'projects-view-'));
    try {
      mkdirSync(join(root, 'projects', 'fx'), { recursive: true });
      const raw = [{ slug: 'fx', name: 'Fx', tagline: 't', category: 'c', listing: { shareImage: '/projects/fx/og.png' } }];
      writeFileSync(join(root, 'projects', 'fx', 'og.png'), Buffer.from('share-v1'));
      const v1 = buildAssetVersions(raw, root);
      writeFileSync(join(root, 'projects', 'fx', 'og.png'), Buffer.from('share-v2'));
      const v2 = buildAssetVersions(raw, root);
      const a = cardImageUrl('fx', v1);
      const b = cardImageUrl('fx', v2);
      expect(a).toBe(`/og/fx.png?v=${v1.cards.fx}`);
      expect(b).toBe(`/og/fx.png?v=${v2.cards.fx}`);
      expect(a).not.toBe(b);
      expect(assetUrl('/projects/fx/og.png', v2)).toBe(`/projects/fx/og.png?v=${v2.files['/projects/fx/og.png']}`);
      expect(cardImageUrl('nope', v2)).toBe('/og/nope.png');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('assetUrl returns the bare path for an unknown path', () => {
    expect(assetUrl('/projects/nope/clip.mp4')).toBe('/projects/nope/clip.mp4');
    expect(assetUrl('/projects/nope/clip.mp4', { cards: {}, files: {}, audio: [] })).toBe('/projects/nope/clip.mp4');
  });
});

describe('live card versions from the page', () => {
  // The static import above ran without a document, so it holds the build-time versions.
  const [slug, otherSlug] = PUBLIC_CARDS.filter(c => c.type === 'project').map(c => c.slug);
  const LIVE = '0123abcd';
  const fakeDoc = (text: string | null) =>
    ({
      getElementById: (id: string) =>
        id === CARD_VERSIONS_ELEMENT_ID && text !== null ? { textContent: text } : null,
    }) as unknown as Document;

  async function withPage(text: string | null, check: (m: typeof import('../src/data/assetVersions')) => void) {
    vi.resetModules();
    vi.stubGlobal('document', fakeDoc(text));
    try {
      check(await import('../src/data/assetVersions'));
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  }

  const MALFORMED: [string, string | null][] = [
    ['missing element', null],
    ['empty element', ''],
    ['invalid JSON', '{"a":'],
    ['null', 'null'],
    ['array', JSON.stringify([LIVE])],
    ['string', JSON.stringify(LIVE)],
    ['number', '12345678'],
    ['short version', JSON.stringify({ [slug]: '0123abc' })],
    ['long version', JSON.stringify({ [slug]: '0123abcde' })],
    ['uppercase version', JSON.stringify({ [slug]: '0123ABCD' })],
    ['non-hex version', JSON.stringify({ [slug]: '0123abcg' })],
    ['trailing newline version', JSON.stringify({ [slug]: `${LIVE}\n` })],
    ['non-string version', JSON.stringify({ [slug]: 12345678 })],
  ];

  it('the live version wins, and a slug missing from the element keeps its build-time version', async () => {
    const baked = cardImageUrl(slug);
    expect(baked).toMatch(/\?v=[0-9a-f]{8}$/);
    expect(baked).not.toContain(LIVE);
    await withPage(JSON.stringify({ [slug]: LIVE }), m => {
      expect(m.cardImageUrl(slug)).toBe(`/og/${slug}.png?v=${LIVE}`);
      expect(m.cardImageUrl(otherSlug)).toBe(cardImageUrl(otherSlug));
      // An explicit map is used as given, and the other lookups keep the build-time map.
      expect(m.cardImageUrl(slug, { cards: { [slug]: 'ffffffff' }, files: {}, audio: [] })).toBe(`/og/${slug}.png?v=ffffffff`);
      expect(m.cardImageUrl(slug, { cards: {}, files: {}, audio: [] })).toBe(`/og/${slug}.png`);
      for (const p of PROJECTS) {
        const video = p.listing?.video;
        if (!video) continue;
        expect(m.assetUrl(video)).toBe(assetUrl(video));
        expect(m.assetHasAudio(video)).toBe(assetHasAudio(video));
      }
    });
  });

  it.each(MALFORMED)('%s falls back to the build-time version', async (_name, text) => {
    expect(readInjectedCardVersions(fakeDoc(text))).toEqual({});
    await withPage(text, m => expect(m.cardImageUrl(slug)).toBe(cardImageUrl(slug)));
  });

  it('one malformed version does not drop the valid ones, and no document reads as empty', () => {
    const text = JSON.stringify({ [slug]: LIVE, [otherSlug]: 'nope' });
    expect(readInjectedCardVersions(fakeDoc(text))).toEqual({ [slug]: LIVE });
    expect(readInjectedCardVersions(undefined)).toEqual({});
  });
});

describe('projectsView card video', () => {
  it("each project card's video is assetUrl(listing.video) when set, undefined otherwise; packages have none", () => {
    const bySlug = new Map(PROJECTS.map(p => [p.slug, p]));
    for (const c of HUB_CARDS) {
      if (c.type === 'package') {
        expect(c.video, c.slug).toBeUndefined();
        continue;
      }
      const video = bySlug.get(c.slug)?.listing?.video;
      expect(c.video, c.slug).toBe(video ? assetUrl(video) : undefined);
    }
  });

  it('videoHasAudio is undefined without a video and assetHasAudio(listing.video) with one', () => {
    const bySlug = new Map(PROJECTS.map(p => [p.slug, p]));
    for (const c of HUB_CARDS) {
      const video = c.type === 'project' ? bySlug.get(c.slug)?.listing?.video : undefined;
      if (!video) {
        expect(c.videoHasAudio, c.slug).toBeUndefined();
        continue;
      }
      expect(c.videoHasAudio, c.slug).toBe(assetHasAudio(video));
    }
  });

  it('assetHasAudio reads the audio list and is false when a map has none', () => {
    const v = { cards: {}, files: {}, audio: ['/projects/a/clip.mp4'] };
    expect(assetHasAudio('/projects/a/clip.mp4', v)).toBe(true);
    expect(assetHasAudio('/projects/b/clip.mp4', v)).toBe(false);
    expect(assetHasAudio('/projects/a/clip.mp4', { cards: {}, files: {} } as never)).toBe(false);
  });
});

describe('projectsView listing-driven enrichment', () => {
  const byslug = (s: string) => HUB_CARDS.find(c => c.slug === s);

  it('git-viewer and launch-kit cards carry metric/detail from their registry listing', () => {
    for (const slug of ['git-viewer', 'launch-kit']) {
      const p = PROJECTS.find(x => x.slug === slug)!;
      const card = byslug(slug);
      expect(card, slug).toBeDefined();
      // launch-kit's listing currently carries no metric/detail; only git-viewer proves enrichment.
      if (slug === 'git-viewer') {
        expect(p.listing?.metric, `${slug} metric`).toBeDefined();
        expect(p.listing?.detail, `${slug} detail`).toBeDefined();
      }
      expect(card?.metric).toBe(p.listing?.metric);
      expect(card?.metricLabel).toBe(p.listing?.metricLabel);
      expect(card?.lang).toBe(p.listing?.lang);
      expect(card?.detail).toBe(p.listing?.detail);
    }
  });

  it('a project with no listing metric/detail has none on its card', () => {
    const bare = PROJECTS.filter(p => p.listing?.metric === undefined && p.listing?.detail === undefined);
    for (const p of bare) {
      const card = HUB_CARDS.find(c => c.type === 'project' && c.slug === p.slug);
      if (!card) continue;
      expect(card.metric, p.slug).toBeUndefined();
      expect(card.detail, p.slug).toBeUndefined();
    }
  });
});

describe('projectMetadataRows', () => {
  it('lists every listing key for git-viewer and flags absent offering as missing', () => {
    const gv = PROJECTS.find(p => p.slug === 'git-viewer')!;
    const rows = projectMetadataRows(gv);
    const byKey = new Map(rows.map(r => [r.key, r]));
    for (const k of ListingSchema.keyof().options) {
      expect(byKey.has(`listing.${k}`), `listing.${k}`).toBe(true);
    }
    if (gv.listing?.offering === undefined) {
      expect(byKey.get('listing.offering')).toEqual({ key: 'listing.offering', value: '', missing: true });
    }
    expect(byKey.get('slug')?.value).toBe('git-viewer');
  });

  it('marks listing.offering missing when absent', () => {
    const base = PROJECTS[0];
    const rows = projectMetadataRows({ ...base, listing: { ...base.listing, offering: undefined } });
    expect(rows.find(r => r.key === 'listing.offering')?.missing).toBe(true);
  });
});

describe('projectsView hosted card video', () => {
  const HOSTED = `/projects/demo/_media/${'b'.repeat(64)}.mp4`;
  const base = PROJECTS[0];

  it('uses a hosted listing.video as is and points videoMetaUrl at its .json', () => {
    const card = projectCard({ ...base, listing: { ...(base.listing ?? {}), video: HOSTED } } as typeof base);
    expect(card.video).toBe(HOSTED);
    expect(card.videoMetaUrl).toBe(`${HOSTED}.json`);
  });

  it('leaves bundle videos unchanged with no videoMetaUrl', () => {
    const bundle = '/projects/demo/tile.mp4';
    const card = projectCard({ ...base, listing: { ...(base.listing ?? {}), video: bundle } } as typeof base);
    expect(card.video).toBe(assetUrl(bundle));
    expect(card.videoMetaUrl).toBeUndefined();
    for (const c of HUB_CARDS) {
      const v = c.type === 'project' ? PROJECTS.find(p => p.slug === c.slug)?.listing?.video : undefined;
      if (!v || !isHostedMediaPath(v)) expect(c.videoMetaUrl, c.slug).toBeUndefined();
    }
  });
});
