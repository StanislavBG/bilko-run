# Model calls

Portfolio RULE-17 (script drives, model writes): plain code decides what to process, caps, timing, dedup, order and retries. A model is called only to write or judge, through one call site that sends it to Session Manager Tasks (`POST /admin/tasks`) with a pinned `--model`, as one turn, text in and JSON out, with no tools. A call that needs tools or several turns must be on the exception list below, with its reason.

## Call sites

The repo has one `claude -p` call site: `scripts/blog-draft.sh`. The server makes no model calls through the `claude` CLI. `scripts/blog-cadence-watchdog.sh` makes none of its own; it runs `blog-draft.sh`.

| Call site | Caller | Model | What plain code decides | What the model does |
| --- | --- | --- | --- | --- |
| `scripts/blog-draft.sh` | Burrow `blog_publish` (`app/pipelines/blog_post/drafter.py`) | `BP_CLAUDE_MODEL` in `scripts/blog-pipeline-lib.sh` | Slot, subject candidates and cooldown (`scripts/blog-subjects.ts`), timeout, guarded paths, post shape, subject check, readability gate, seeding (`scripts/blog-seed.sh`) | Scans the subject's git history, writes `post.md`, captures 0-3 screenshots, or answers skipped |

The call does not yet go through Session Manager Tasks; it runs `claude -p` directly.

## Exception list

| Call site | Breaks | Reason |
| --- | --- | --- |
| `scripts/blog-draft.sh` | Uses tools (`gh`, file reads and writes, browser screenshots) over many turns | Drafting needs the subject's real git history and screenshots of the live app. Until plain code gathers those and passes them in as text, the model gathers them itself. |
