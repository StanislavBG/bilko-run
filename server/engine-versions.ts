/**
 * Installed version of each app engine package, shown as `engines` in GET /api/health so a
 * publisher can tell when a new engine version is really live.
 *
 * Reads package.json from disk and never imports an engine: git-viewer is loaded lazily on
 * purpose. require.resolve('<pkg>/package.json') is not usable here because some engines have
 * an `exports` map that hides it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** App slug -> npm package that holds its engine. */
export const ENGINE_PACKAGES: Readonly<Record<string, string>> = {
  livescape: '@bilkobibitkov/livescape',
  'git-viewer': '@bilkobibitkov/git-viewer',
  threewinds: '@threewinds/engine',
};

/** App slug -> installed version, or null when the package is missing or unreadable. */
export type EngineVersions = Record<string, string | null>;

// Walks up because this file's depth differs: server/ under tsx, dist-server/server/ when compiled.
function installedVersion(dependency: string, startDir: string): string | null {
  for (let dir = startDir; ; dir = dirname(dir)) {
    try {
      const raw = readFileSync(join(dir, 'node_modules', dependency, 'package.json'), 'utf8');
      const version = (JSON.parse(raw) as { version?: unknown } | null)?.version;
      return typeof version === 'string' ? version : null;
    } catch (err) {
      // Not in this folder: try the parent. Found but unreadable or not JSON: give up.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(dir) === dir) return null;
    }
  }
}

let cached: EngineVersions | undefined;

/** The no-argument call is read once per process; the parameters are for tests. */
export function engineVersions(packages?: Readonly<Record<string, string>>, startDir?: string): EngineVersions {
  const isDefault = packages === undefined && startDir === undefined;
  if (isDefault && cached) return cached;
  const from = startDir ?? dirname(fileURLToPath(import.meta.url));
  const versions = Object.fromEntries(
    Object.entries(packages ?? ENGINE_PACKAGES).map(([slug, dependency]) => [slug, installedVersion(dependency, from)]),
  );
  if (isDefault) cached = versions;
  return versions;
}
