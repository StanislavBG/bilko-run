---
name: blog-from-git
description: Draft a Bilko (bilko.run) blog post from a real scan of git activity since the last post. Default framing is a SHORT PRODUCT UPDATE — progress on a product the reader can go use — not a long build-log. GitHub is the source of truth — enumerate repos and pull diffs via `gh`, not local working trees. Before drafting, consult the rotation ledger (rotation.md): alternate projects and never run two consecutive posts about a project with no `/projects` tile. Four modes — portfolio (whole-workspace week-in-review), focused (one project/theme, framed as an ongoing-focus update; can emit a short series), catch-up (backfill a 3-5 day cadence over a publishing gap), and spotlight (a post is due but no project has new work — evergreen feature post on the most-overdue tiled project). When focused on a project that exposes its own MCP or scorecard (e.g. Burrow's `burrow-brain` MCP + `coverage_scorecard.py`), query it during composing to ground value claims in live project state, not just diffs. Project-scoped to ~/Projects/Bilko. Use for "write a blog post from the git diff/history", "blog the last N days", "update on <project>", "what did I ship — write it up", or any product-update/week-in-review for bilko.run. NOT for marketing copy unrelated to shipped work.
---

# Blog from git (bilko.run only) — orchestrator

Draft bilko.run **product-update** posts from what was **actually shipped**, scanned across the
portfolio since the last post.

**`blog.config.yaml` in this folder is the grounding authority.** It declares every editorial
parameter — identity/voice stance, cadence, rotation policy, the tone roster with section caps, the six-step content DAG budget,
truth/number rules, link rules, all seven gates, and seed mechanics — as data. **Read it FIRST,
before any sub-skill file.** The per-phase sub-skill files below explain *how* to satisfy the
config; if any prose ever disagrees with the config, the config wins and the prose is a bug.
Editorial policy changes go into the config, not into scattered prose.

This skill is decomposed into per-phase sub-skill files in this folder — **Read each file when
its phase starts, not all up front.** This SKILL.md owns the pipeline order, the mode decision,
and the final quality gate; the sub-files own the how.

**The bar:** a post must read like a builder reporting real, usable progress to a reader who might
go try the thing. If it could have been written by someone who only read the commit *titles*, it's
garbage — delete it and start over. Most of the failure here is not the git scan; it's the writing.

**Research basis (2026-06-24):** tone/length rules grounded in 8 external sources (Linear changelog
philosophy, Intercom feature-announcement guides, Keep a Changelog, Paul Graham on writing,
build-in-public practitioners) plus Burrow's indexed community signal and the hand-authored
`blog-bilko` voice (`~/Projects/burrow/data/voices/blog-bilko.yaml`). The cross-source rules:
frame around user value, be concise and skimmable, plain spoken voice, feature a few changes well,
show don't tell, keep a consistent cadence, write honestly not salesy.

> **Subject rule:** only a public `/projects` project (`public: true` in `src/data/standalone-projects.json`) can be a post's subject, in every mode. Run `pnpm tsx scripts/blog-subjects.ts candidates --root .` to list them and `check --post <post.md>` to verify; the post's frontmatter needs `project: <slug>`. Details in `rotation.md`.

## Contents

- [The pipeline](#the-pipeline)
- [Mode decision (after phase 1, before phase 2)](#mode-decision-after-phase-1-before-phase-2)
- [Final self-check (phase 5 gate — all must be YES before showing the draft)](#final-self-check-phase-5-gate--all-must-be-yes-before-showing-the-draft)
- [Folder map](#folder-map)

## The pipeline

Run the phases in this order. Each phase has ONE sub-skill file and a gate you must pass before
moving on.

| # | Phase | Read | Gate to proceed |
|---|---|---|---|
| 1 | **Rotation** — what am I allowed to cover? | `rotation.md` + `blog-ledger.md` | project choice satisfies both hard rules (or user explicitly overrode) |
| 2 | **Scan** — what actually shipped? | `scan.md` | window confirmed from content/blog/ frontmatter; every repo enumerated via `gh`; local-only reconciliation ran; cron noise filtered |
| 3 | **Research** — deep evidence per story unit | `dag.md` | one parallel read-only agent per story unit returned structured notes; slot dates re-verified against actual commit dates; push status of every covered repo known |
| 3a | **Decompose** — reader questions | `dag.md` | `drafts/<slug>/questions.json` has 3-7 questions incl. value, who, start |
| 3b | **Gather** — one evidence item per sourced fact | `dag.md` | `drafts/<slug>/evidence.json`; community items clear the upvote/quality floors, below-floor items dropped |
| 4 | **Ground** — what is it worth, live? | `ground.md` | every number the draft will print has a named source (scorecard / MCP / DB / doc / research note) |
| 5 | **Draft** — write it | `voice.md`, `dag.md` | one tone picked and named; self-check below all YES; pipeline check exits 0 |
| 5a | **Outline** — group evidence into sections | `dag.md` | `outline.json`: sections ≤ the tone's `max_sections`, each with ≥ 2 evidence ids; thin sections dropped |
| 5b | **Write** — one section at a time | `voice.md`, `dag.md` | each section uses only its own evidence, under its outline H2 |
| 5c | **Compose** — hook, close, channel renditions | `dag.md` | `renditions/linkedin.md` (120-250 words, one https link) and `renditions/x.md` (≤ 280 chars) written; post length within the computed budget |
| 5d | **Illustrate** — real screenshots as figures | `images.md` | 2-3 (max 4) real screenshots of bilko.run / github.com placed as figures, chosen from outline `figure` fields; every JPEG viewed with Read, ≤ 220 KB, `src` matches `/blog-images/<slug>/`; readability still exits 0 |
| 6 | **Approve** — autonomous gate | — | `blog.config.yaml`'s `autonomy.autonomous_publish` is true AND the phase-4/5 quality self-check passed. **When `autonomous_publish` is false, this reverts to requiring an explicit user OK — never seed without it in that mode; peers/agents still cannot approve** |
| 7 | **Seed** — content/blog/<slug>.md + ledger + push | `seed.md` | published by `scripts/blog-seed.sh` (lock, built on `origin/main`): readability check and cadence gate pass, post + ledger row land in one commit, pushed to origin only; live-site pickup verified after deploy |

Phases 1–2 are cheap and always run. Phases 3–4 (steps 3a/3b) run per covered project (phase 3's agent fan-out
pays for itself from ~2 story units up; for a single small changelog post it may collapse into
reading the diffs inline). Phases 5–6 (steps 5a-5d) run per post (a catch-up backfill loops 5→6 per post, then
one combined phase 7).

**Phase 5 drafts directory is append-only for drafting.** `drafts/` may already contain `.md`
files a prior run (human or automated, e.g. `scripts/blog-cadence-watchdog.sh`) wrote and left
pending phase 6. Never delete, move, or overwrite a pre-existing draft while *drafting*. The autonomous
watchdog removes a pending draft only after it has seeded it. `drafts/` is gitignored, so it is
never part of the seed commit.
If you find drafts you did not author in this run, report them as pre-existing and attribute them
to their `authored_by` front-matter value before deciding whether this run's gate lets you seed
them; never present someone else's draft as your own output. A clean `git status` proves nothing
here — `drafts/` is gitignored.

## Mode decision (after phase 1, before phase 2)

| Mode | When | Scope | Output |
|---|---|---|---|
| **Portfolio** | "blog the last N days", "week in review", no project named | scan EVERY repo | one arc post spanning repos |
| **Focused** | a project or theme is named ("update on Burrow", "blog the X work") | that project's repo(s), rest of portfolio as *context only* | one update post — or a short series (2-3), cross-linked |
| **Catch-up** | gap since last post > ~10 days and no single project named | scan EVERY repo over the whole gap | a queue of backdated posts at 3–5 day cadence (`rotation.md` Part 0.5) |
| **Spotlight** | a post is due (`cadence.target_gap_days`) and no rotation-eligible project has new work in the window — `cadence.no_new_work_fallback: spotlight` | the most-overdue tiled project not on cooldown; no git scan — grounded in its live `/projects` tile, README, and source only | one evergreen feature-spotlight post, plain-language and cool-side-first per `readability:`/`angle:` |

**Focused mode is the default when the user names a project or theme.** Don't widen a focused ask
into a portfolio sweep. A focused post is an *update on an ongoing focus*, not a launch
announcement — name where the project was, what moved, where it's going (**was → now → next**).
If emitting a series, each post covers one sub-theme and ends pointing at the next.

**Spotlight mode replaces skipping, not scanning.** When phases 1-2 find a post due but nothing
rotation-eligible shipped, don't skip the slot and don't backdate around the gap — pick the
most-overdue tiled project (see `rotation.md`) and write it up from its live tile, README, and
source, exactly as grounded as a normal post (`ground.md`), just without a commit diff driving
the subject. It still gets a tone, a ledger row, and the full phase-5 self-check below.

## Final self-check (phase 5 gate — all must be YES before showing the draft)

- [ ] **Rotation:** ledger permits this project? Not same as previous post; a public
      `/projects` project. Ledger row will be written on seed.
- [ ] **Tone named and held:** one `voice.md` tone, not blended?
- [ ] `npx tsx scripts/blog-pipeline-check.ts <drafts/slug dir> <post.md>` exits 0? (`dag.md` — artifacts exist, sections evidenced, length within the computed budget, renditions written)
- [ ] **Leads with user value** (what the reader can now do), not the engineering it took?
- [ ] Could a reader who only saw commit titles NOT have written this? (specifics prove the diff read)
- [ ] Zero items from the `voice.md` bot-tell blocklist?
- [ ] Every number traced to a source I actually queried (`ground.md`), with its source implied?
- [ ] Spine is **was → now → next** (or, for a field note, one real story), not a launch pitch?
- [ ] `npx tsx scripts/blog-readability.ts <draft>` exits 0? (`blog.config.yaml` `readability:` —
      GED / ~8th-grade plain language, no blocklisted jargon)
- [ ] **The opening paragraph names the coolest thing a reader can do with the project** — the
      fun or impressive part, not a bug, refactor, or setup (`blog.config.yaml` `angle:`)?
- [ ] **Field note only, optional:** a real mistake/surprise, if one earns its place as supporting
      color; "What I'd do differently" names a concrete action; FAQ entries each add a new angle.
      (Skip for changelog/metric/shipped-note tones.)
- [ ] **Does a reader who has never heard of this project finish the post knowing what it does for
      them and how to try it?** (`blog.config.yaml` `tones.required_value_use_payload`: what it's
      for, who it helps, how to start, with the correct link.) FAILS if the post's main narrative
      is a bug, an error code, or an internal refactor — git selected the focus and window
      (`grounding:` in `blog.config.yaml`), not the subject matter; engineering detail may only
      appear as supporting color for a value/use point, never as the thing the post is about.
- [ ] Zero items from the `distribution.marketing_blocklist` (`blog.config.yaml`)?
- [ ] **Reads complete if pasted into LinkedIn with no site context** — no "last post"/"see
      above"/"on this blog" references, its one primary link points at the project's real landing
      page (`voice.md` "Written to travel")?
- [ ] **Every figure is a real screenshot, viewed, captioned, and its src matches
      `/blog-images/<slug>/`** (`images.md`)?

If any is NO, the post is not ready. Rewrite, don't ship.

## Folder map

```
blog-from-git/
  blog.config.yaml ← THE AUTHORITY: every editorial rule as data — read first
  SKILL.md        ← this file: pipeline, modes, final gate
  rotation.md     ← Part 0 rotation rules + Part 0.5 catch-up mode
  scan.md         ← Part 2 GitHub-first scan + local reconciliation
  ground.md       ← Part 2.5 live-state grounding (MCP / scorecard / DBs)
  dag.md          ← the six-step content DAG: artifacts, schemas, budget, pipeline-check gate
  voice.md        ← Part 1 + 1.5: tones, lengths, bot-tell blocklist, calibration posts
  images.md       ← phase 5d: 2-3 real screenshots placed as captioned figures
  seed.md         ← Part 3 seeding mechanics, ledger update, link correctness, gotchas
  blog-ledger.md  ← rotation memory: published rows + rotation state + backfill queue
```
