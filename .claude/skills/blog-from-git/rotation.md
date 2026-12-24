# Sub-skill: rotation (Part 0) — what you're ALLOWED to write about

Read FIRST, before any scan or drafting. `blog-ledger.md` (this folder) is the memory of what's
been published and the source of truth for *what to cover next* — the git scan tells you what
*changed*, the ledger tells you what you're *allowed* to write about.

## The gap floor is HARD — no override reaches it

`cadence.min_gap_days` (3 days between any two posts' `published_at`) is enforced by
`scripts/blog-cadence-gate.ts`, code, not prose, and nothing in this skill can waive it.
`blog.config.yaml`'s `rotation.override: user-explicit-only` covers the rotation rules below
(the cooldown) ONLY. It is never permission to publish inside the 3-day gap. If the owner asks to "publish now"
while inside the gap, the request is honored by seeding with `published_at` = the `next-slot`
value from `pnpm tsx scripts/blog-cadence-gate.ts next-slot` (scheduled; it goes live automatically
once that time arrives — see `seed.md`), never with today's date. Tell the owner the resulting
go-live time in Pacific Time, not just the raw UTC/ISO value.

## Only public projects can be a subject

A post's subject must be public on https://bilko.run/projects: a `src/data/standalone-projects.json`
entry with `public: true`. Admin-only and untiled projects are never a subject, in any mode, and a
post must not link a non-public project. `scripts/blog-subjects.ts` is the check: `candidates` lists
the public, off-cooldown, non-retired projects before drafting, and `check --post <post.md>` refuses
a post whose frontmatter `project` is not one of them. `scripts/blog-draft.sh` runs both.

## Hard rules

1. **3-post cooldown (blog.config.yaml `rotation.project_cooldown_posts: 3`).** A project covered
   in ANY of the last 3 ledger rows is INELIGIBLE as the next post's subject. Evaluate this against
   `blog-ledger.md`'s recorded per-post rows (the ledger IS the rotation memory), never against a
   heuristic reading of post titles. Rotate through the roster; prefer an on-`/projects` project
   that hasn't had a post recently (the ledger lists "due / under-covered" candidates). If a post
   is due but every candidate project is on cooldown, do not invent one to fill the slot — see
   `blog.config.yaml`'s truth rules.
2. **Retired subjects are never covered.** Anything listed under
   `blog.config.yaml` `rotation.retired_subjects` (today: the Python MCP-Host gateway and the demo
   providers it hosted) is INELIGIBLE as a subject in every mode, including spotlight, and no
   override reaches it. Commits in a retired project's repo are scan noise — skip them. Existing
   posts about it stay published and unedited. Don't confuse retired `mcp-host` with `bilko-host`,
   bilko.run's own TypeScript publishing server, which is live and eligible.

## Procedure

- Read the ledger's "Current rotation state" block. Its "Due" line lists the next candidates in order.
- If the user *names* a project on cooldown, say so plainly, propose the project that's due instead,
  and let them override. A project that is not public cannot be a subject, override or not.
- After seeding, **append a ledger row and update the rotation-state block** (see `seed.md`).

## Spotlight mode (Part 0.25) — a post is due but nothing new shipped

`blog.config.yaml`'s `cadence.no_new_work_fallback: spotlight` fires when a post is due
(`target_gap_days`) and the scan (`scan.md`) finds no rotation-eligible project with new work in
the window. Instead of skipping the slot, write an evergreen feature spotlight:

1. **Pick the subject by ledger coverage age, not git activity.** Never-covered tiled projects
   (slug in `tile_registry` with no ledger row at all) go first; if every tiled project has been
   covered at least once, pick whichever has the oldest last ledger row. The 3-post cooldown
   above still applies — a project covered in any of the last 3 ledger rows is still ineligible,
   even as a spotlight pick.
2. **Ground it in the live tile, README, and source — never in commits.** This is the one mode
   where git contributes nothing, not even focus/window (`grounding.spotlight_mode_exception` in
   `blog.config.yaml`); the subject comes from ledger coverage age instead.
3. **Write it like any other post.** One tone, the plain-language/cool-side-first rules
   (`readability:` and `angle:` in `blog.config.yaml`), and the full phase-5 self-check.
4. **Still write a ledger row on seed**, same as every mode, with a `spotlight` mode note next to
   the tone so the next rotation pass can see it wasn't a diff-driven post.

If even spotlight is exhausted (no tiled project off cooldown), the slot is skipped; do not invent a subject.

## Catch-up mode (Part 0.5) — gap > ~10 days since last post

When the blog has gone quiet for weeks, don't write one mega "everything since June" post — backfill
a **queue of normal-sized posts at the standing 3–5 day cadence**, each dated to when its work
actually happened. The blog should read as if it never stopped.

1. Run the full scan (`scan.md`) for the whole gap window. Cluster the work into per-project story
   units, each anchored to the dates the commits actually landed.
2. Lay out slots every 3–5 days from `last_post + ~4d` to today. Assign one story unit per slot,
   choosing the unit whose commit dates fall nearest the slot. **Rotation rules above apply across
   the whole backfilled sequence** — alternate projects — and vary tones per the experiment log (`voice.md`).
3. Record the planned queue in `blog-ledger.md` under a "Planned backfill queue" block BEFORE
   drafting, so a later session can resume the backfill mid-way.
4. Draft each post exactly as a normal post (scan already done — go straight to `ground.md` for its
   project). Then seed them one at a time with `scripts/blog-seed.sh` (one post per run), each with a backdated
   `published_at` matching its slot.
5. **Backdating is honest here** because each post's `published_at` matches when the work shipped,
   not when the prose was written — the date claims "this is when this happened." Never backdate a
   post about work that didn't occur near its date.
6. Move each queue row into the main ledger table as it seeds; delete the queue block when empty.
