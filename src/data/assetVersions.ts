/**
 * Client-side asset version lookup for cache-busting script-inserted <img>/<video> URLs.
 *
 * The map is baked at build time (vite.config.ts / vitest.config.ts `define`) from
 * shared/asset-versions.ts over the bytes in public/, so a share-image publish (which
 * rebuilds on Render) yields a new URL and returning visitors refetch it. The server
 * compiles src/data without the define and gets an empty map.
 *
 * Card versions also come live from the page: the server puts the current ones in every SPA
 * shell, and they win over the baked ones, so a registry edit shows without a rebuild.
 */
import type { AssetVersions } from '../../shared/asset-versions.js';

export type { AssetVersions };

declare const __ASSET_VERSIONS__: AssetVersions | undefined;

const EMPTY: AssetVersions = { cards: {}, files: {}, audio: [] };
const BAKED: AssetVersions = typeof __ASSET_VERSIONS__ === 'undefined' ? EMPTY : (__ASSET_VERSIONS__ ?? EMPTY);

/** Id of the card-versions JSON element in every SPA shell; CARD_VERSIONS_ELEMENT_ID in server/registry-inject.ts. */
const CARD_VERSIONS_ELEMENT_ID = 'bilko-card-versions';
const VERSION_RE = /^[0-9a-f]{8}$/;

/** The live slug -> card version map the server injected into this page; {} when absent or malformed. Bad entries are dropped. */
export function readInjectedCardVersions(doc: Document | undefined = globalThis.document): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(doc?.getElementById(CARD_VERSIONS_ELEMENT_ID)?.textContent || '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string' && VERSION_RE.test(e[1])),
    );
  } catch {
    return {};
  }
}

const CURRENT: AssetVersions = { ...BAKED, cards: { ...BAKED.cards, ...readInjectedCardVersions() } };

/** /og/<slug>.png?v=<card version>, or /og/<slug>.png when no version is known. */
export function cardImageUrl(slug: string, versions: AssetVersions = CURRENT): string {
  const v = versions.cards[slug];
  return v ? `/og/${slug}.png?v=${v}` : `/og/${slug}.png`;
}

/** <path>?v=<file version> for a declared listing asset, or <path> when unknown. */
export function assetUrl(path: string, versions: AssetVersions = CURRENT): string {
  const v = versions.files[path];
  return v ? `${path}?v=${v}` : path;
}

/** True when the build-time sniff found an audio track in this declared listing.video; false when unknown. */
export function assetHasAudio(path: string, versions: AssetVersions = CURRENT): boolean {
  return Array.isArray(versions.audio) && versions.audio.includes(path);
}
