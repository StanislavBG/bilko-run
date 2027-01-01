# Model calls

Portfolio RULE-17 (script drives, model writes): plain code decides what to process, caps, timing, dedup, order and retries. A model is called only to write or judge, through one call site that sends it to Session Manager Tasks (`POST /admin/tasks`) with a pinned `--model`, as one turn, text in and JSON out, with no tools. A call that needs tools or several turns must be on the exception list below, with its reason.

## The one call site

`scripts/claude-task.ts` is the only code that launches the `claude` CLI. Callers pass their claude flags after `--`:

```sh
npx tsx scripts/claude-task.ts --pipeline <p> --step <s> --timeout <sec> [--cwd <dir>] -- \
  -p "<prompt>" --model <model> --effort low|medium|high|xhigh|max [--tools ""] [--max-turns 1] [--output-format text|json]
```

- No `--model`, or an empty one, or no `--effort`, or one outside `low`/`medium`/`high`/`xhigh`/`max`: exit 2, nothing runs.
- Session Manager reachable: `POST /admin/tasks` with the pinned `model` and `effort` (no agent persona; Session Manager records it as agent `task`), the prompt, cwd, the tool runtime (`skipPermissions`, `tools`, `allowedTools`, `maxTurns`, `outputFormat`) and `caller` `{pipeline, step}`. The task's text result goes to stdout. Exit 0 ok, 124 timeout, any other non-zero is an error.
- Session Manager unreachable (no `~/.claude/session-manager/admin-api.json`, or no connection), or `404` with `unknownRoute`: claude runs directly and one import record is appended to `data/sm-task-spool.jsonl` (gitignored). The next successful Task flushes it through `POST /admin/tasks/import`.
- Every other Session Manager refusal (`403 tasks_disabled`, `422 model_unresolved`, `429 usage_held`, …) is an error. It is never bypassed with a direct run.

Never set `ANTHROPIC_API_KEY` in `.env` or in a spawned process: it overrides the `claude` CLI's own sign-in and every run fails. The Academy proxy uses its own name, `ANTHROPIC_API_KEY_ACADEMY`.

Overrides for tests: `BILKO_SM_ADMIN_API` (discovery file) and `BILKO_SM_TASK_SPOOL` (spool file).

## Call sites

| Caller | pipeline / step | Model / effort | What plain code decides | What the model does |
| --- | --- | --- | --- | --- |
| `scripts/blog-draft.sh` (run by Burrow `blog_publish`, `app/pipelines/blog_post/drafter.py`) | `blog_publish` / `draft` | `claude-sonnet-5` / `high` | Slot, subject candidates and cooldown (`scripts/blog-subjects.ts`); the scan input: each candidate's listing (live project list, `scripts/blog-catalog.ts`), commits and diff summary since its last post (`gh api`) and a screenshot of its bilko.run page, leaving out candidates with no listing and no commits (`scripts/blog-draft-gather.ts gather`, via `scripts/blog-video-capture.ts`); timeout; writing `post.md` and `images/` from the reply and re-checking its subject against the candidates (`scripts/blog-draft-gather.ts apply`); guarded paths, post shape, subject check, readability gate, seeding (`scripts/blog-seed.sh`) | One turn, no tools (`--tools ""`, `--output-format json`): answers JSON `{status, slug, title, excerpt, category, project, body, images}` or `{status: "skipped", reason}` |
| `scripts/blog-draft.sh`, only when `scripts/blog-readability.ts` fails the draft | `blog_publish` / `draft-rewrite` | `claude-sonnet-5` / `high` | Whether it runs (readability exit code) and the cap of one call; the prompt (the post plus the checker's report, `bp_rewrite_prompt`); re-applying the reply (`scripts/blog-draft-gather.ts apply`) and re-running the shape, subject and readability checks; a second readability failure is an error | One turn, no tools (`--tools ""`, `--output-format json`): answers the same drafted JSON as `draft` |

`scripts/blog-cadence-watchdog.sh` makes no model call of its own; it runs `blog-draft.sh`. The server makes no model calls through the `claude` CLI.

The model and effort are set in `scripts/blog-pipeline-lib.sh` (`BP_CLAUDE_MODEL`, `BP_CLAUDE_EFFORT`).

## Exception list

None. Every call site is one turn with no tools.
