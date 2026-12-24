<!-- md-network-map owner: the owner last-review: 2026-12-24 -->
# Bilko map

Read this first. Paths here are from the root of the Bilko repo: `~/Projects/Bilko` when you work in another repo, or your own checkout or worktree when you work in this one.

## What Bilko is

bilko.run is a **host platform**, not a product. Each app is its own product in its own repo under `~/Projects/`, built in its own Claude session. The host provides sign-in (Clerk), credits and the wallet (Stripe), a shared component kit, brand chrome, the blog and the admin pages. The repo is `StanislavBG/bilko-run` (remote `origin`, branch `main`).

The live app list is the registry in Bilko-DB: read it with the `bilko-host` MCP tool `list_projects`, or `GET https://bilko.run/api/projects` for the public ones. An entry with `public: true` shows on `/projects`. Do not copy the list into docs; it drifts.

Pick the entry that matches your job. Each is a different need.

## 1. Host my app on bilko.run (you work in a sibling repo)

Use the `bilko-host` MCP; do not hand-edit this repo.

- `docs/host-contract.md`: the spec. Host kinds, Bilko-DB (every app's database for JSON, text and images), registry rules, listing, publish gate, telemetry, manifest.
- `packages/host-kit/README.md`: client SDK (auth, header, telemetry, publish CLI).
- `mcp-host-server/README.md`: the MCP tools that register, publish and inspect apps, and the keys they need.
- `docs/observability.md`: errors and metrics for your app.
- `docs/project-feedback-api.md`: the API for reading the visitor feedback left on your project.

## 2. Change the host platform (auth, credits, API, registry, deploy)

- `CLAUDE.md`: in-repo rules, test commands.
- `README.md`: run it locally, folder-by-folder layout.
- `docs/host-internals.md`: server and client internals, sanctioned app-specific code.
- `docs/commerce.md`: credits, wallet, offers, agent storefront, bookable services, subscriptions. Paid downloads are in `docs/host-contract.md` ("Selling a downloadable web product").
- `docs/deployment.md`: Render, env vars, Node version, confirming a deploy.
- `docs/repo-writers.md`: who writes to the repo; keeping local `main` equal to `origin/main`.
- `docs/secrets-rotation.md`: secrets and how to rotate them.
- `docs/identity-boundary.md`: the repo is public; what must never be committed.
- `docs/publishing-contract.md`: publishing npm packages (host-kit and others).
- `docs/model-calls.md`: every `claude -p` call site and the RULE-17 exception list.
- `.claude/skills/error-triage/SKILL.md`: sort production errors and send each to the repo that owns it.

## 3. Change bilko.run's own pages or blog

- `docs/site.md`: URLs, routes, voice and tone.
- `content/blog/README.md`: how a post, image or video goes live.
- `.claude/skills/blog-from-git/SKILL.md`: the skill and rules that draft blog posts.

## Rules everyone shares

- Push only to `origin` `main` of `StanislavBG/bilko-run`.
- This repo is public. The owner's real name and personal email never go in tracked files.
- New apps are `static-path` in their own repo. Fix the sibling that owns the source, never the published copy in `public/projects/<slug>/`.
- Each app is independent: no cross-dependencies between apps.
- Paid-tier entitlement comes only from the verified Clerk token, never from the request body.
