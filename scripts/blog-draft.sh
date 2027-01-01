#!/usr/bin/env bash
# Usage: bash scripts/blog-draft.sh --out <abs_dir> --slot <ISO-8601 UTC>
#
# Entrypoint for Burrow's blog drafter. Plain code gathers, the model writes (Portfolio RULE-17):
#   1 scripts/blog-subjects.ts picks the candidates (public, off cooldown).
#   2 scripts/blog-draft-gather.ts gather: each candidate's listing (live project list), commits and
#     diff summary since its last post (gh api) and a screenshot of its bilko.run page, into
#     <abs_dir>/artifacts/gather/. Candidates with no listing and no commits are left out.
#   3 one pinned, no-tool claude call (a Session Manager Task via scripts/claude-task.ts) answers JSON.
#   4 scripts/blog-draft-gather.ts apply: re-checks the subject against the candidates and writes
#     post.md and images/ from the reply; then the post shape, subject and readability checks run.
#   5 on a readability failure only: one more no-tool call (step draft-rewrite) with the post and the
#     checker's report; its reply is applied and every check re-runs. A second failure is an error.
# Writes ONLY into <abs_dir>:
#   result.json  {"status":"drafted","slug","title","excerpt","category","project"}
#                {"status":"skipped","reason"} | {"status":"error","error"}
#   post.md      frontmatter (slug,title,excerpt,category,project) + markdown body
#   images/*.jpg referenced as /blog-images/<slug>/<file>, each at most 220 KB
#   artifacts/   gather input, the model reply, draft-meta.json
# When the env var BLOG_DRAFT_CONTEXT names Burrow's draft-context JSON, its public_projects and
# blog_posts are used. A context with a brief object is an owner-commissioned slot: the post must be
# about brief.project, and the prompt gains one paragraph (bp_draft_prompt).
# Exit 0 = drafted or skipped, 1 = error, 2 = bad arguments.
# Never touches content/blog/, public/blog-images/, blog-ledger.md, drafts/ or git history;
# those are verified after the claude call.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 1
# shellcheck source=blog-pipeline-lib.sh
source "$REPO_ROOT/scripts/blog-pipeline-lib.sh"

CLAUDE_TIMEOUT=900
GATHER_TIMEOUT=600
# One argv string: Linux caps a single argument at 128 KiB.
MAX_PROMPT_BYTES=120000
READABILITY_TIMEOUT=120
DRAFTS_DIR=".claude/skills/blog-from-git/drafts"
GUARDED_PATHS=(content/blog public/blog-images .claude/skills/blog-from-git/blog-ledger.md)

usage() {
  echo "usage: bash scripts/blog-draft.sh --out <abs_dir> --slot <ISO-8601 UTC>" >&2
}

OUT="" SLOT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 || { usage; exit 2; } ;;
    --slot) SLOT="${2:-}"; shift 2 || { usage; exit 2; } ;;
    *) usage; exit 2 ;;
  esac
done
if [[ -z "$OUT" || "$OUT" != /* ]]; then
  echo "error: --out must be an absolute directory path" >&2; usage; exit 2
fi
if [[ ! "$SLOT" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-]00:?00)$ ]] \
  || ! date -u -d "$SLOT" >/dev/null 2>&1; then
  echo "error: --slot must be an ISO-8601 UTC timestamp (e.g. 2026-10-13T16:00:00Z)" >&2; usage; exit 2
fi

OUT="${OUT%/}"
CAN_WRITE=0
if mkdir -p "$OUT" 2>/dev/null && [[ -w "$OUT" ]]; then
  CAN_WRITE=1
  rm -f "$OUT/result.json" "$OUT/post.md"
fi

fail() {
  echo "[blog-draft] error: $1" >&2
  if [[ $CAN_WRITE -eq 1 ]]; then
    printf '{"status":"error","error":"%s"}\n' "$(bp_json_escape "$1")" > "$OUT/result.json"
  fi
  exit 1
}

MISSING="$(bp_missing_binaries)"
[[ -z "$MISSING" ]] || fail "missing required binaries: $MISSING"

guard_snapshot() {
  {
    git status --porcelain --untracked-files=all -- "${GUARDED_PATHS[@]}" 2>&1
    echo "HEAD $(git rev-parse HEAD 2>&1)"
    echo "INDEX $(git diff --cached --name-only 2>&1 | sort | tr '\n' ' ')"
    echo "DRAFTS"
    ls -A "$DRAFTS_DIR" 2>/dev/null
    echo "ENDDRAFTS"
  }
}
BEFORE="$(guard_snapshot)"

SUBJECT_ARGS=(--root "$REPO_ROOT" --slot "$SLOT")
if [[ -n "${BLOG_DRAFT_CONTEXT:-}" ]]; then
  [[ -f "$BLOG_DRAFT_CONTEXT" ]] || fail "BLOG_DRAFT_CONTEXT is set but $BLOG_DRAFT_CONTEXT is not a file"
  SUBJECT_ARGS+=(--context "$BLOG_DRAFT_CONTEXT")
fi
SUBJECTS="$(timeout "$READABILITY_TIMEOUT" npx tsx scripts/blog-subjects.ts candidates "${SUBJECT_ARGS[@]}" 2>&1)"
RC=$?
if [[ $RC -eq 3 ]]; then
  REASON="every public bilko.run/projects project is cooling off or retired"
  if [[ -n "${BLOG_DRAFT_CONTEXT:-}" ]]; then
    BRIEF_PROJECT="$(bp_brief_project "$BLOG_DRAFT_CONTEXT" 2>/dev/null)" || BRIEF_PROJECT=""
    [[ -n "$BRIEF_PROJECT" ]] && REASON="the commissioned project $BRIEF_PROJECT is cooling off or retired"
  fi
  printf '{"status":"skipped","reason":"%s"}\n' "$(bp_json_escape "$REASON")" > "$OUT/result.json"
  echo "[blog-draft] skipped: $REASON"
  exit 0
fi
[[ $RC -eq 0 ]] || fail "could not compute blog subjects (exit $RC): $SUBJECTS"

ART="$OUT/artifacts"
GATHER_DIR="$ART/gather"
[[ $CAN_WRITE -eq 1 ]] || fail "cannot write to $OUT"
rm -rf "$OUT/images" "$GATHER_DIR" && mkdir -p "$GATHER_DIR" || fail "cannot create $GATHER_DIR"
printf '%s\n' "$SUBJECTS" > "$ART/subjects.json"
GATHER_ARGS=(--root "$REPO_ROOT" --subjects "$ART/subjects.json" --out "$GATHER_DIR" --slot "$SLOT")
[[ -n "${BLOG_DRAFT_CONTEXT:-}" ]] && GATHER_ARGS+=(--context "$BLOG_DRAFT_CONTEXT")
GATHER_OUT="$(timeout "$GATHER_TIMEOUT" npx tsx scripts/blog-draft-gather.ts gather "${GATHER_ARGS[@]}" 2> "$ART/gather-stderr.txt")"
RC=$?
cat "$ART/gather-stderr.txt" >&2
if [[ $RC -eq 3 ]]; then
  printf '{"status":"skipped","reason":"%s"}\n' "$(bp_json_escape "$GATHER_OUT")" > "$OUT/result.json"
  echo "[blog-draft] skipped: $GATHER_OUT"
  exit 0
fi
[[ $RC -eq 0 ]] || fail "could not gather the scan input (exit $RC): $GATHER_OUT $(tail -c 1000 "$ART/gather-stderr.txt")"
# gather takes candidates without facts out of the plan; the prompt must not offer them.
SUBJECTS="$(cat "$ART/subjects.json")"
[[ -f "$GATHER_DIR/gather.json" ]] || fail "gather wrote no gather.json"

AUTHORED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PROMPT="$(bp_draft_prompt "$GATHER_DIR/gather.json" "$SLOT" "$AUTHORED_AT" "$SUBJECTS" "${BLOG_DRAFT_CONTEXT:-}")" \
  || fail "could not build the draft prompt from ${BLOG_DRAFT_CONTEXT:-}"
(( $(printf '%s' "$PROMPT" | wc -c) <= MAX_PROMPT_BYTES )) || fail "draft prompt is over $MAX_PROMPT_BYTES bytes"

echo "[blog-draft] slot=$SLOT out=$OUT — one no-tool claude call via Session Manager Tasks"
# scripts/claude-task.ts owns the claude call (SM Task, or a direct run spooled for import);
# it enforces CLAUDE_TIMEOUT itself (exit 124). The outer timeout only covers SM's slot wait.
# No tools: --tools "" and no --dangerously-skip-permissions. stdout is claude's JSON envelope.
REPLY="$ART/reply.json"
timeout "$((CLAUDE_TIMEOUT + 720))" npx tsx scripts/claude-task.ts \
  --pipeline blog_publish --step draft \
  --timeout "$CLAUDE_TIMEOUT" --cwd "$REPO_ROOT" -- \
  -p "$PROMPT" \
  --model "$BP_CLAUDE_MODEL" \
  --effort "$BP_CLAUDE_EFFORT" \
  --tools "" \
  --max-turns 1 \
  --output-format json > "$REPLY" 2> "$ART/claude-stderr.txt"
CLAUDE_RC=$?
cat "$ART/claude-stderr.txt" >&2

AFTER="$(guard_snapshot)"
if [[ "$BEFORE" != "$AFTER" ]]; then
  fail "guarded paths changed during the run (content/blog, public/blog-images, blog-ledger.md, drafts/, or git history/index)"
fi
if [[ $CLAUDE_RC -eq 124 ]]; then
  fail "claude timed out after ${CLAUDE_TIMEOUT}s"
elif [[ $CLAUDE_RC -ne 0 ]]; then
  fail "claude exited with status $CLAUDE_RC"
fi

# apply_reply <reply.json> — writes post.md from a reply. Exit 3 = the model skipped.
apply_reply() {
  APPLY_OUT="$(timeout "$READABILITY_TIMEOUT" npx tsx scripts/blog-draft-gather.ts apply \
    --reply "$1" --subjects "$ART/subjects.json" --gather "$GATHER_DIR" --out "$OUT" 2> "$ART/apply-stderr.txt")"
  local rc=$?
  cat "$ART/apply-stderr.txt" >&2
  return $rc
}

# check_post — post shape and subject (fail on either), then readability: returns its exit code,
# with its output in $ART/readability.txt.
check_post() {
  local reason
  reason="$(bp_validate_post "$OUT/post.md" "$OUT")" || fail "malformed post.md: $reason"
  PROJECT="$(timeout "$READABILITY_TIMEOUT" npx tsx scripts/blog-subjects.ts check --post "$OUT/post.md" "${SUBJECT_ARGS[@]}" 2>&1)" \
    || fail "subject refused: $PROJECT"
  timeout "$READABILITY_TIMEOUT" npx tsx scripts/blog-readability.ts "$OUT/post.md" > "$ART/readability.txt" 2>&1
  local rc=$?
  cat "$ART/readability.txt" >&2
  return $rc
}

apply_reply "$REPLY"
RC=$?
if [[ $RC -eq 3 ]]; then
  printf '{"status":"skipped","reason":"%s"}\n' "$(bp_json_escape "${APPLY_OUT:-nothing worth writing}")" > "$OUT/result.json"
  echo "[blog-draft] skipped: ${APPLY_OUT:-nothing worth writing}"
  exit 0
fi
[[ $RC -eq 0 ]] || fail "bad model reply: $APPLY_OUT"

check_post
RC=$?
if [[ $RC -ne 0 ]]; then
  # Plain code decides: one rewrite call on a readability failure, never more (Portfolio RULE-17).
  echo "[blog-draft] readability check failed (exit $RC) — one rewrite call"
  REWRITE_PROMPT="$(bp_rewrite_prompt "$OUT/post.md" "$ART/readability.txt")" || fail "could not build the rewrite prompt"
  (( $(printf '%s' "$REWRITE_PROMPT" | wc -c) <= MAX_PROMPT_BYTES )) || fail "rewrite prompt is over $MAX_PROMPT_BYTES bytes"
  REWRITE_REPLY="$ART/rewrite-reply.json"
  timeout "$((CLAUDE_TIMEOUT + 720))" npx tsx scripts/claude-task.ts \
    --pipeline blog_publish --step draft-rewrite \
    --timeout "$CLAUDE_TIMEOUT" --cwd "$REPO_ROOT" -- \
    -p "$REWRITE_PROMPT" \
    --model "$BP_CLAUDE_MODEL" \
    --effort "$BP_CLAUDE_EFFORT" \
    --tools "" \
    --max-turns 1 \
    --output-format json > "$REWRITE_REPLY" 2> "$ART/rewrite-stderr.txt"
  CLAUDE_RC=$?
  cat "$ART/rewrite-stderr.txt" >&2
  [[ "$(guard_snapshot)" == "$BEFORE" ]] \
    || fail "guarded paths changed during the run (content/blog, public/blog-images, blog-ledger.md, drafts/, or git history/index)"
  if [[ $CLAUDE_RC -eq 124 ]]; then
    fail "rewrite claude timed out after ${CLAUDE_TIMEOUT}s"
  elif [[ $CLAUDE_RC -ne 0 ]]; then
    fail "rewrite claude exited with status $CLAUDE_RC"
  fi
  FIRST_SLUG="$(jq -r .slug "$ART/draft-meta.json")"
  FIRST_CATEGORY="$(jq -r .category "$ART/draft-meta.json")"
  # The rewrite reply names its own images. Set the first draft's aside so none is left
  # unreferenced, then restore only those the rewritten post.md still points to but the reply
  # did not send again (a rewrite often keeps the reference and omits the image).
  FIRST_IMAGES="$ART/first-draft-images"
  rm -rf "$FIRST_IMAGES"
  if [[ -d "$OUT/images" ]]; then
    mv "$OUT/images" "$FIRST_IMAGES" || fail "cannot set the first draft's images aside"
  fi
  apply_reply "$REWRITE_REPLY"
  RC=$?
  [[ $RC -eq 0 ]] || fail "bad rewrite reply: ${APPLY_OUT:-skipped}"
  [[ "$(jq -r .slug "$ART/draft-meta.json")" == "$FIRST_SLUG" ]] \
    || fail "rewrite changed the slug ($FIRST_SLUG -> $(jq -r .slug "$ART/draft-meta.json")); it must keep it"
  while IFS= read -r ref; do
    file="${ref##*/}"
    [[ "$ref" == "/blog-images/$FIRST_SLUG/$file" && "$file" == *.jpg && "$file" != .* ]] || continue
    if [[ ! -f "$OUT/images/$file" && -f "$FIRST_IMAGES/$file" ]]; then
      mkdir -p "$OUT/images" && cp "$FIRST_IMAGES/$file" "$OUT/images/$file" \
        || fail "cannot restore the first draft's image $file"
    fi
  done < <(grep -o '/blog-images/[^) "]*' "$OUT/post.md" || true)
  rm -rf "$FIRST_IMAGES"
  [[ "$(jq -r .category "$ART/draft-meta.json")" == "$FIRST_CATEGORY" ]] \
    || fail "rewrite changed the category ($FIRST_CATEGORY -> $(jq -r .category "$ART/draft-meta.json")); it must keep it"
  check_post
  RC=$?
  if [[ $RC -ne 0 ]]; then
    fail "readability check failed after one rewrite (exit $RC): $(tail -c 4000 "$ART/readability.txt")"
  fi
fi

jq -c --arg p "$PROJECT" '{status: "drafted", slug, title, excerpt, category, project: $p}' "$ART/draft-meta.json" > "$OUT/result.json.tmp" \
  && mv "$OUT/result.json.tmp" "$OUT/result.json" || fail "could not write result.json"
echo "[blog-draft] drafted $(jq -r .slug "$ART/draft-meta.json")"
exit 0
