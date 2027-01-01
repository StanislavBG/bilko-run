#!/usr/bin/env bash
# Sourced by blog-draft.sh, blog-seed.sh and blog-cadence-watchdog.sh — do not execute,
# and do not `set -e` here. Shared helpers for the blog-from-git pipeline entrypoints.

BP_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=blog-watchdog-env.sh
source "$BP_LIB_DIR/blog-watchdog-env.sh"

# Pinned model for the draft (runs through scripts/claude-task.ts).
BP_CLAUDE_MODEL="claude-sonnet-5"
# Pinned effort for the draft Task (one of low/medium/high/xhigh/max).
BP_CLAUDE_EFFORT="high"

BP_DRAFT_REQUIRED_BINARIES=(claude git jq npx pnpm timeout)
BP_SEED_REQUIRED_BINARIES=(awk curl flock git jq node npx pnpm timeout)

# Echoes the space-separated required binaries that do not resolve. Empty = all fine.
bp_missing_binaries() {
  local bin missing=()
  for bin in "${BP_DRAFT_REQUIRED_BINARIES[@]}"; do
    command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
  done
  echo "${missing[*]:-}"
}

# Same as bp_missing_binaries, for blog-seed.sh (no claude needed; curl/jq/flock/node are).
bp_missing_seed_binaries() {
  local bin missing=()
  for bin in "${BP_SEED_REQUIRED_BINARIES[@]}"; do
    command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
  done
  echo "${missing[*]:-}"
}

# Escapes $1 for use inside a JSON string (newlines/tabs flattened to spaces).
bp_json_escape() {
  printf '%s' "$1" | tr '\n\r\t' '   ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\000-\037'
}

# bp_fm_get <file> <key> — value of a single-line top-level frontmatter key, unquoted. A
# double-quoted value has its \" and \\ escapes decoded (post.md and drafts write JSON-quoted values).
bp_fm_get() {
  awk -v key="$2" '
    NR == 1 { if ($0 != "---") exit; next }
    $0 == "---" { exit }
    index($0, key ":") == 1 {
      v = substr($0, length(key) + 2)
      sub(/^[ \t]+/, "", v); sub(/[ \t\r]+$/, "", v)
      if (v ~ /^".*"$/) {
        v = substr(v, 2, length(v) - 2); o = ""
        for (i = 1; i <= length(v); i++) {
          c = substr(v, i, 1)
          if (c == "\\" && i < length(v)) {
            n = substr(v, i + 1, 1)
            if (n == "\"" || n == "\\" || n == "/") { o = o n; i++; continue }
          }
          o = o c
        }
        v = o
      } else if (v ~ /^'"'"'.*'"'"'$/) v = substr(v, 2, length(v) - 2)
      print v; exit
    }' "$1"
}

# bp_validate_post <post.md> <out_dir> — prints a reason and returns 1 when malformed.
bp_validate_post() {
  local post="$1" out="$2" key val slug body_lines ref
  if [[ "$(head -n 1 "$post")" != "---" ]]; then
    echo "post.md does not start with a --- frontmatter fence"; return 1
  fi
  if ! awk 'NR > 1 && $0 == "---" { found = 1 } END { exit !found }' "$post"; then
    echo "post.md frontmatter is not closed with ---"; return 1
  fi
  for key in slug title excerpt category; do
    val="$(bp_fm_get "$post" "$key")"
    if [[ -z "$val" ]]; then
      echo "post.md frontmatter is missing '$key'"; return 1
    fi
  done
  slug="$(bp_fm_get "$post" slug)"
  if [[ ! "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
    echo "post.md slug '$slug' must be lowercase letters, digits and -"; return 1
  fi
  body_lines="$(awk 'NR == 1 { next } fence { if (NF) n++; next } $0 == "---" { fence = 1 } END { print n + 0 }' "$post")"
  if [[ "$body_lines" -eq 0 ]]; then
    echo "post.md has no body after the frontmatter"; return 1
  fi
  while IFS= read -r ref; do
    [[ -z "$ref" ]] && continue
    if [[ "$ref" != "/blog-images/$slug/"*.jpg || "$ref" == *".."* ]]; then
      echo "image reference $ref is not /blog-images/$slug/<file>.jpg"; return 1
    fi
    if [[ ! -f "$out/images/${ref##*/}" ]]; then
      echo "image reference $ref has no file in images/"; return 1
    fi
  done < <(grep -o '/blog-images/[^) "]*' "$post" || true)
  return 0
}

# bp_brief_project <context_file> — the draft context's brief.project, trimmed; empty when the
# context has no brief object. Returns 1 when jq cannot read the file. scripts/blog-subjects.ts
# validates the brief (its project must be one of public_projects) before the prompt is built.
bp_brief_project() {
  jq -r 'if (.brief | type) == "object" then ((.brief.project // "") | tostring | gsub("^\\s+|\\s+$"; "")) else "" end' "$1"
}

# bp_draft_prompt <gather_json> <slot> <authored_at> <subjects_json> [context_file] — the one-turn,
# no-tool draft prompt. gather_json is scripts/blog-draft-gather.ts gather output (commits, diff
# summary, listing and screenshots per candidate); subjects_json is scripts/blog-subjects.ts
# candidates output. The voice and truth rules are inlined from the blog-from-git skill. A context
# with a brief object (an owner-commissioned post) adds one paragraph; without one the prompt is
# unchanged. Returns 1 when the context's brief cannot be read.
bp_draft_prompt() {
  local gather="$1" slot="$2" authored_at="$3" subjects="$4" context="${5:-}" brief_note="" brief_project=""
  local skill="$BP_LIB_DIR/../.claude/skills/blog-from-git"
  if [[ -n "$context" ]]; then
    brief_project="$(bp_brief_project "$context")" || { echo "cannot read the brief in draft context $context" >&2; return 1; }
    if [[ -n "$brief_project" ]]; then
      brief_note="

OWNER-COMMISSIONED POST: the draft context has a brief object, so this slot is an owner-commissioned post about ${brief_project}. The brief (the \"brief\" key in the scan input) sets the mode, the angle and the scan range; blog.config.yaml's truth rules, the subject rule and the readability policy still apply.
- Mode: Focused (the SKILL.md mode table, quoted below under \"SKILL.md ## Mode decision\"), on brief.project. Set \"project\": \"${brief_project}\"; scripts/blog-draft.sh refuses a post about any other project.
- Angle: take it from brief.angle.
- Scan range: the scan input already holds brief.sources' range for ${brief_project}; take it from brief.sources, not from the date of the last post.
- Facts: brief.facts are leads, not sources. Verify each one against the scan input before you use it, and leave out any you cannot verify.
- Links: use brief.links for the post's links and its call to action.
- Never make a claim listed in brief.avoid_claims.
Where the brief leaves a field out, follow the skill's default for that step."
    fi
  fi
  cat <<PROMPT
You are drafting one bilko.run blog post for Burrow's blog drafter (scripts/blog-draft.sh). There is NO human present and you have NO tools: everything you may use is in this message. The intended publish slot is ${slot}; Burrow owns the slot and the publishing, you only draft. This run started at ${authored_at}.

Write a short product update (the blog-from-git skill's Draft phase): what the reader can now DO with the project, grounded only in the scan input below. Obey the voice rules and blog.config.yaml's truth rules and readability policy, quoted below. Never state a fact the scan input does not support. Use full https:// links. The quoted files also serve interactive runs: skip any step in them that needs a tool (querying an MCP or database, reading another file, running a script) or writes an artifact (questions, evidence, outline, renditions).

SUBJECT RULE (owner, 2026-11-05; scripts/blog-draft.sh refuses a reply that breaks it): the post is about exactly ONE project from "candidates" below — the projects https://bilko.run/projects shows without admin, minus cooling_off and retired, best first (never covered, then longest since last covered). Spotlight mode takes the FIRST candidate. A post driven by new work may take any candidate with new work in the window. The subject must be one of the scan input's "subjects" (the first candidates); a post about any other candidate is refused. Never write about or link any project outside "public" (admin-only projects such as mindswiffer or sudoku, and untiled ones such as burrow, are never a subject).
Subjects (scripts/blog-subjects.ts): ${subjects}${brief_note}

Scan input (scripts/blog-draft-gather.ts; per candidate: listing, commits since its last post, diff summary, screenshot files):
$(cat "$gather")

Images: you may use 0-3 of the subject's own "screenshots" files, by exact file name. Do not invent file names. The script copies them and places any you do not reference in the body at its end; to place one yourself, write ![alt](/blog-images/<post slug>/<file> "caption"), where <post slug> is the "slug" of your reply, not the project's slug.

REPLY FORMAT: answer with ONE JSON object and nothing else (no prose, no code fence).
Drafted: {"status":"drafted","slug":"<lowercase-words-with-dashes>","title":"...","excerpt":"<one sentence>","category":"product","project":"<candidate slug>","body":"<markdown body, no frontmatter>","images":[{"file":"<screenshot file>","alt":"...","caption":"..."}]}
If no candidate is worth writing about, do not invent a post: {"status":"skipped","reason":"<why>"}

--- voice.md ---
$(cat "$skill/voice.md")

--- ground.md ---
$(cat "$skill/ground.md")

--- SKILL.md ## Mode decision ---
$(bp_skill_section "$skill/SKILL.md" "## Mode decision")

--- blog.config.yaml ---
$(cat "$skill/blog.config.yaml")
PROMPT
}

# bp_skill_section <file> <heading prefix> — one "## " section of a markdown file: the first line
# starting with the prefix through the line before the next "## " heading. Plain code, no model.
bp_skill_section() {
  awk -v h="$2" 'index($0, h) == 1 { on = 1; print; next } on && /^## / { exit } on { print }' "$1"
}

# bp_rewrite_prompt <post.md> <readability_report> — the one-turn, no-tool rewrite prompt after a
# readability failure. scripts/blog-draft.sh decides whether it runs and caps it at one call.
bp_rewrite_prompt() {
  local post="$1" report="$2" skill="$BP_LIB_DIR/../.claude/skills/blog-from-git"
  cat <<PROMPT
You are rewriting one bilko.run blog post draft for Burrow's blog drafter (scripts/blog-draft.sh). There is NO human present and you have NO tools: everything you may use is in this message.

The draft below failed scripts/blog-readability.ts. Rewrite it so it passes: fix every problem the report names (shorter sentences, plainer words, no blocked jargon or marketing words, full https:// links). Keep every fact, link and image reference; add no new facts. Keep the same slug, project and category.

REPLY FORMAT: answer with ONE JSON object and nothing else (no prose, no code fence):
{"status":"drafted","slug":"<same slug>","title":"...","excerpt":"<one sentence>","category":"<same category>","project":"<same project>","body":"<markdown body, no frontmatter>","images":[]}
Leave "images" empty: the body below already places its images; keep those image lines as they are.

--- readability report ---
$(cat "$report")

--- draft post.md ---
$(cat "$post")

--- blog.config.yaml ---
$(cat "$skill/blog.config.yaml")
PROMPT
}

# bp_body <post.md> — the markdown body below the closing frontmatter fence.
bp_body() {
  awk 'NR == 1 { next } fence { print; next } $0 == "---" { fence = 1 }' "$1"
}

# bp_pending_draft_to_bundle <draft.md> <bundle_dir> — turns a pending watchdog draft
# (frontmatter title, slug, category, tone, published_at, authored_*; no excerpt) into a
# blog-seed.sh bundle. published_at is NOT carried over: a stale value would make the cadence
# gate refuse the post forever. A missing excerpt is derived from the first prose line.
# An optional drafts/<slug>/images dir next to the draft is copied in. Returns 1 with a reason.
bp_pending_draft_to_bundle() {
  local draft="$1" bundle="$2" slug title excerpt category tone body images
  slug="$(bp_fm_get "$draft" slug)"; title="$(bp_fm_get "$draft" title)"
  excerpt="$(bp_fm_get "$draft" excerpt)"; category="$(bp_fm_get "$draft" category)"
  tone="$(bp_fm_get "$draft" tone)"; body="$(bp_body "$draft")"
  if [[ -z "$excerpt" ]]; then
    excerpt="$(printf '%s\n' "$body" | awk 'NF && !/^[#!>|`-]/ { print; exit }' | sed -E 's/\[([^]]*)\]\([^)]*\)/\1/g; s/[*_`]//g' | cut -c1-200)"
  fi
  if [[ -z "$slug" || -z "$title" || -z "$category" || -z "$excerpt" || -z "$body" ]]; then
    echo "pending draft is missing slug, title, category, excerpt or body"; return 1
  fi
  mkdir -p "$bundle" || return 1
  {
    echo "---"
    jq -nr --arg v "$slug" '"slug: " + ($v | @json)'
    jq -nr --arg v "$title" '"title: " + ($v | @json)'
    jq -nr --arg v "$excerpt" '"excerpt: " + ($v | @json)'
    jq -nr --arg v "$category" '"category: " + ($v | @json)'
    [[ -n "$tone" ]] && jq -nr --arg v "$tone" '"tone: " + ($v | @json)'
    echo "---"
    printf '%s\n' "$body"
  } > "$bundle/post.md"
  images="$(dirname "$draft")/$slug/images"
  if [[ -d "$images" ]]; then
    mkdir -p "$bundle/images" && cp -r "$images/." "$bundle/images/"
  fi
  return 0
}

# bp_bundle_to_draft <bundle_dir> <draft.md> <published_at> <authored_at> — leaves a reviewable
# draft (title, slug, excerpt, category, published_at, tone, authored_by, authored_at) and copies
# the bundle's images next to it in drafts/<slug>/images for a later conversion back.
bp_bundle_to_draft() {
  local bundle="$1" draft="$2" published_at="$3" authored_at="$4" slug
  slug="$(bp_fm_get "$bundle/post.md" slug)"
  {
    echo "---"
    jq -nr --arg v "$(bp_fm_get "$bundle/post.md" title)" '"title: " + ($v | @json)'
    jq -nr --arg v "$slug" '"slug: " + ($v | @json)'
    jq -nr --arg v "$(bp_fm_get "$bundle/post.md" excerpt)" '"excerpt: " + ($v | @json)'
    jq -nr --arg v "$(bp_fm_get "$bundle/post.md" category)" '"category: " + ($v | @json)'
    echo "published_at: \"$published_at\""
    echo "tone: \"unspecified (blog-draft)\""
    echo "authored_by: blog-cadence-watchdog"
    echo "authored_at: \"$authored_at\""
    echo "---"
    bp_body "$bundle/post.md"
  } > "$draft" || return 1
  if [[ -d "$bundle/images" ]]; then
    mkdir -p "$(dirname "$draft")/$slug/images" && cp -r "$bundle/images/." "$(dirname "$draft")/$slug/images/"
  fi
  return 0
}
