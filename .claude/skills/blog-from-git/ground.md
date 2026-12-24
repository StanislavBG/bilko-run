# Sub-skill: ground (Part 2.5) — feature-value from the project's OWN live state

Diffs tell you *what changed*; they don't tell you what the feature is *worth* right now. For
that, query the project's own runtime surface during composing. A "feature value" claim backed by
a live number from the system is the difference between a build log and a press release.

**This file matters MORE, not less, under `blog.config.yaml`'s `grounding:` policy.** Git selects
which project and window to write about; it does not supply the post's subject matter — the post's
subject is the project's value and how a reader uses it. Shifting the post's weight away from
engineering narrative does not mean value claims can go unsourced: every one still needs a real
artifact or number, and this file is the sanctioned way to get one (MCP read, scorecard, KPI
script, DB query) instead of writing an ungrounded marketing sentence.

**A project may expose any of these — check for them before writing a focused post:**

| Surface | How to find it | What it grounds |
|---|---|---|
| An **MCP server** | `find <repo> -iname '*.mcp.json'` / `<repo>/data/mcp/` | live reads of the project's actual knowledge/state |
| A **scorecard / KPI script** | `<repo>/scripts/*scorecard*.py`, `--json`; KPI doc in `<repo>/docs/` or its `CLAUDE.md` North-Star section | the real metric the feature moves |
| **Operational DBs** | `<repo>/downloads/*.db`, `orchestrator.db`, `scraper.db` | counts, runs, coverage — real, not invented |

**Rule:** every feature-value number in a post must trace to a scorecard, an MCP read, a DB query,
or a KPI doc. If you can't source it, don't print it (bot-tell #6). State where each number came
from, the same way the `signal-builder` post sources its 337 test count.

## Community signal (burrow-brain), high-quality only

Burrow is a source here, never a post's subject: it is not public on `/projects`.

Optional. Use the `burrow-brain` MCP to find real reader pain or real praise that backs **who the
project helps**. It never supplies the post's subject; git and the story unit do that.

- `search_distilled` with `filters.min_upvotes` set to `pipeline.community.min_upvotes` (default 25).
- `search_adhoc` with `min_quality` set to `pipeline.community.min_quality` (default 0.7).
- Record `upvotes` (distilled) or `quality` (ad hoc) on the evidence item, with `source_kind: "community"`
  (shape in `dag.md` 3b; checked by `scripts/blog-pipeline-check.ts`).

Rules:

1. Below-floor results are discarded, never cited.
2. Community evidence is used only to back a value or who claim.
3. If the MCP is not connected, the post skips community evidence and does not substitute anything for it.
