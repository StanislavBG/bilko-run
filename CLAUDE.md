@docs/map.md

# Bilko: in-repo rules

Everything above the first heading is imported from the entry map. This file keeps only rules for working inside this repo.

## Git

- Local `main` must match `origin/main` (`git status -sb` in `~/Projects/Bilko`). If not, run `bash scripts/sync-local-main.sh`. Writers: [`docs/repo-writers.md`](docs/repo-writers.md).
- Commit messages and the commit author count as tracked content too. Write "the owner". `session-manager-operations/` is gitignored for this; `pnpm hooks:install` installs the identity guard. See [`docs/identity-boundary.md`](docs/identity-boundary.md).

## Rules

- Never propose solutions; implement them directly.
- TypeScript for every new file.
- Gemini: use the `gemini-flash-latest` alias, with the key in a header, not the URL.
- All SQL is parameterized through the db helpers; never string interpolation.
- `requireAuth` on token-spending endpoints; rate limiting on free-tier endpoints.
- Paid tools share the credit model; free tools (LocalScore, OutdoorHours) deduct nothing.
- Every hosting operation an app needs must be doable by agents through the `bilko-host` MCP or the API; a dashboard-only step is a bug to fix.
- Registry changes go through the `bilko-host` MCP, never by editing `src/data/standalone-projects.json`.
- The registry is schema-validated (`mcp-host-server/src/contract/registry.ts`). Rebuild and commit `mcp-host-server/dist/` with any `src/` change (`tests/mcp-dist-sync.test.ts` enforces this).
- App-specific host code must be added to the list in [`docs/host-internals.md`](docs/host-internals.md#sanctioned-app-specific-host-code) in the same commit, or live in the sibling repo.
- New npm packages follow [`docs/publishing-contract.md`](docs/publishing-contract.md) (templates in `docs/templates/`).
- Paid download bytes never go in this repo. Commit only the sha256 in `shared/web-products.ts`; bytes live in the `web_product_releases` table.

## Testing

CI runs on every push via `.github/workflows/ci.yml`.

Commands:
- `pnpm test` — vitest run
- `pnpm typecheck` — client (`tsc --noEmit`) + server (`tsc -p tsconfig.server.json --noEmit`) + scripts (`tsc -p tsconfig.scripts.json`)
- `pnpm test:e2e` — Playwright

### What a test must guard

A test earns its place by exercising host behavior: security (SSRF, auth, egress), money (tokens, Stripe checkout/webhooks), the publish contract (registry schema, mcp-dist sync), or routing (static-path vs react-route canonicalization). Do not add tests that:
- grep prose, docs, or skill files instead of exercising code
- snapshot the registry or other generated data
- test a sibling app's UI — that belongs in the sibling's own golden spec
- call production bilko.run from vitest
