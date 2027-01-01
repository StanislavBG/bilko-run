/**
 * The live public project list (GET https://bilko.run/api/projects) for the blog scripts.
 * src/data/standalone-projects.json is a build-time copy and can miss a newly listed project, so
 * callers read this first and fall back to that file when it is unavailable.
 * BLOG_CATALOG_URL overrides the address (tests pass a data: URL).
 */
export const CATALOG_URL = 'https://bilko.run/api/projects';
const CATALOG_TIMEOUT_MS = 15_000;

/** One catalog entry; fields other than slug and url are passed through (docs/host-contract.md). */
export interface CatalogEntry {
  slug: string;
  url: string;
  [field: string]: unknown;
}

export function parseCatalog(body: unknown): CatalogEntry[] {
  const list = (body as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(list)) throw new Error('no projects list');
  return list.filter((p): p is CatalogEntry =>
    typeof p === 'object' && p !== null && typeof p.slug === 'string' && typeof p.url === 'string');
}

/** Never throws: an unavailable catalog is an empty list and a line on stderr. */
export async function loadCatalog(): Promise<CatalogEntry[]> {
  try {
    const res = await fetch(process.env.BLOG_CATALOG_URL || CATALOG_URL, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseCatalog(await res.json());
  } catch (e) {
    process.stderr.write(`blog-catalog: live project list unavailable, using the registry file: ${(e as Error).message}\n`);
    return [];
  }
}
