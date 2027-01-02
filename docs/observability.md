# Observability: adopting the common toolkit

Every project on bilko.run reports into one shared pipeline, so one visitor's trip across the host and any number of sibling apps reads as a single **session**. This doc is the process to adopt it. The admin view is `/admin/observability`.

Code of record: `server/session-identity.ts`, `server/click-beacon.ts`, `packages/host-kit/src/telemetry.ts`, `server/routes/telemetry.ts`, `server/routes/admin-sessions.ts`, `server/traffic-filters.ts`, `mcp-host-server/src/server.ts`, `mcp-host-server/src/report-tools.ts`, `mcp-host-server/src/errors-report.ts`, `mcp-host-server/src/git-viewer-report.ts`.

## Contents

- [1. What you get for free](#1-what-you-get-for-free)
- [2. Identity contract](#2-identity-contract)
- [3. Tagging](#3-tagging)
- [4. SDK (`host-kit`)](#4-sdk-host-kit)
- [5. Primary-flow checklist for a new app](#5-primary-flow-checklist-for-a-new-app)
- [6. PII rules](#6-pii-rules)
- [7. Verify](#7-verify)
- [8. Rollout](#8-rollout)
- [9. Tagging taxonomy](#9-tagging-taxonomy)
- [10. Public telemetry beacons (endpoints, limits, retention)](#10-public-telemetry-beacons-endpoints-limits-retention)
- [11. Reading your numbers through the bilko-host MCP](#11-reading-your-numbers-through-the-bilko-host-mcp)
- [12. When the AI tools stop working](#12-when-the-ai-tools-stop-working)

## 1. What you get for free

Zero code, zero config. The host injects a small beacon script (`BEACON_JS`, `server/click-beacon.ts`) into the HTML it serves: the SPA shell and every static-path app under `/projects/<slug>/`. Blog videos and attachments are skipped.

- **Pageviews** on load and on every SPA navigation (`pushState`, `replaceState`, `popstate`) → `POST /api/analytics/pageview`. Routes under `/admin` are skipped.
- **Clicks** on `a`, `button`, `[role=button]`, `summary`, `input[type=submit|button]` and anything with `data-track` → `POST /api/analytics/click`. Each click records path, tag, element id, label, href (query and hash stripped) and the `data-track` name.
- **Server page hits.** The server also logs each HTML request itself (`page_hits`), so even a page where scripts fail shows up. API responses of app backends (`/projects/<slug>/api/*`, forwarded or answered in process) are not page hits.
- All of it is stitched into one session by the `bilko_vid` / `bilko_sid` cookies (section 2).

Labels are scrubbed in the browser: emails become `[email]`, runs of 6+ digits become `#`, labels are cut at 80 characters.

## 2. Identity contract

| Cookie | Meaning | Lifetime |
|---|---|---|
| `bilko_vid` | visitor UUID | Max-Age 1 year |
| `bilko_sid` | session UUID | 30-minute **sliding** idle window |

- Both are first-party, `Path=/`, `SameSite=Lax` (+`Secure` on https), and deliberately **not** HttpOnly so client JS can read them.
- The whole site is one origin, so every tab and every app shares them. Two tabs open at once are one session. Each qualifying page load, beacon call or SDK call re-stamps `bilko_sid`, so the window slides; 30 minutes with no activity in any tab ends the session, and the next activity starts a new one.
- A valid id is a UUID. Anything else counts as absent and is never stored.
- The server mints missing ids on HTML responses. The beacon and the SDK also mint and refresh them client-side. The cookie alone decides the visitor id, so clearing cookies gives a fresh one, as `/privacy` promises. A copy is written to `localStorage` (`bilko_vid`) only because published apps that bundle host-kit 0.13.0 or older read it before the cookie; the beacon overwrites it on every page load. Never read it back.
- On the wire the fields are `visitor_id` and `session_id`. The cookie wins over any id in the body, and `/api/telemetry/*` stamps the cookie ids onto every record, so you never manage ids yourself.
- Storage: `session_id` on `page_views`, `page_hits`, `click_events`, `funnel_events`, `app_logs`, `app_errors`; `client_vid` and `track_name` on `click_events`; `client_vid` on `page_hits`.

## 3. Tagging

```html
<button data-track="pricing-buy-pro">Buy Pro</button>
```

- `data-track="<kebab-name>"`: names the click. It lands in `click_events.track_name` (max 60 chars) and shows in the session timeline. Unique per app. Put it on the clickable element or any ancestor.
- `data-track-redact`: put it on an element (or ancestor) whose label could hold personal text; the click is recorded with an empty label.

Naming convention: see section 9.

## 4. SDK (`host-kit`)

For anything the beacon cannot see: flows, errors, logs.

```ts
import { initTelemetry, track, trackFlow, log, logError } from 'host-kit';

initTelemetry({ app: 'my-app', version: '1.2.0' });   // once, at boot

track('screen_view', { screen: 'results' });            // one event
trackFlow('checkout', 'click-buy', { product: 'pro' }); // one step of a flow
log.warn('quota near limit', { used: 9 });              // structured log
try { await save(); } catch (e) { logError(e as Error, { where: 'save' }); }
```

- `initTelemetry({ app, version })`: idempotent. Also installs `window.error` and `unhandledrejection` capture. `app` is your slug. Optional `sampleInfo` (default 0.1) and `endpoint`.
- `env`: host-kit 0.11.0+ stamps every event, log and error with `env`, resolved once at init: `prod` on bilko.run and www.bilko.run (automation there included; the bot filters handle it), otherwise `test` when the browser reports `navigator.webdriver` (Playwright, Selenium) and `dev` for everything else (localhost, LAN addresses, any other host). `initTelemetry({ app, version, env })` overrides it; any value but `prod`, `dev` or `test` is ignored. The host counts a record without `env` as prod, and host-kit before 0.11.0 sends none, so its local runs land in production numbers until you upgrade. `flows_report` and `errors_report` read `env=prod` by default (section 11).
- `track(name, props)` → `POST /api/telemetry/event` → `funnel_events`. Each record carries the `version` from `initTelemetry` (stored as `funnel_events.version`). Auto-inits (app from `/projects/<slug>/`, version `unknown`) if you never called `initTelemetry`. `props.path` defaults to the current pathname.
- `trackFlow(flow, step, props)`: sugar for `track('<flow>.<step>', { ...props, flow, step })`. Both parts must match `^[a-z0-9][a-z0-9-]{0,39}$`; otherwise the call is silently dropped.
- `log.info|warn|error(msg, fields)` → `/api/telemetry/log` → `app_logs`. `info` is sampled (10% by default); `warn` and `error` are kept; `error` flushes immediately.
- `logError(err, context)` → `/api/telemetry/error` → `app_errors`. 100% captured, de-duplicated at 3 per minute per fingerprint. Needs `initTelemetry` first.
- Batched: one request per channel per 5 s, flushed on page hide. `flush()` forces it. Never throws.
- Sending: each batch goes by `navigator.sendBeacon`; when that is missing, throws or returns `false` (queue full), the SDK sends the same batch with `fetch` (`keepalive: true`). A relative endpoint sends `application/json` with same-origin credentials. A cross-origin endpoint sends `text/plain;charset=UTF-8` (a CORS-safelisted type, so no preflight) with credentials omitted; the server parses it as JSON (section 10, CORS).
- Default endpoint is relative (`/api/telemetry`) on bilko.run and `https://bilko.run/api/telemetry` elsewhere (local dev).

## 5. Primary-flow checklist for a new app

1. Pick 3-5 primary flows (the things a visitor came to do: score a thing, buy, download, finish a lesson).
2. Name each flow and its steps in kebab-case (`score`, `start`, `results-shown`).
3. Emit a **start** step when the visitor commits (`click-run`) and a **success** step when the outcome lands (`results-shown`). Add a failure step if there is one.
4. Add `data-track` to the buttons that begin each flow.
5. Call `initTelemetry` once; wrap risky calls with `logError`.
6. Verify (section 7).

Keep it small: five flows with clean start/success pairs beat thirty loose events.

## 6. PII rules

- No emails, tokens, passwords or free text in `props`, `fields` or `context`. Use ids, enums, counts and booleans.
- Never put user-typed text, document contents, or prompts in an event.
- Never attach price amounts to a person.
- The server scrubs emails and PII-named keys at any depth on ingest (section 10), and `stripPII` in the browser is a first pass. Both are a safety net, not a licence. In the browser, any prop key matching `/(email|password|token|key|ssn|card|cvv|apikey)/i` has its value replaced with `[redacted]` before sending. Values are not inspected, so don't rely on it for free text under an innocent key.
- Use `data-track-redact` where a button label can carry personal text.

## 7. Verify

1. Open your app on bilko.run in a fresh tab and click through a flow.
2. Open `/admin/observability` (admin sign-in).
3. In module **02 Sessions · journeys**, find your session (filter by app or path). The journey shows pageviews, clicks (with your `data-track` names), events, logs and errors in order.
4. In module **03 App health**, click your app's tile to open the detail sheet and check the `<flow>` funnel step counts.

No rows? Check that the request hit bilko.run (not localhost), that `flow` and `step` are kebab-case, and that the `/api/telemetry/*` calls in DevTools return 200. A 429 is a limit (section 10); the browser SDK retries nothing, so slow down.

## 8. Rollout

1. In your app, bump the host-kit dependency (`"host-kit": "file:../Bilko/packages/host-kit"` for local siblings, or the current `^` release).
2. `pnpm install`.
3. Add `initTelemetry`, the `data-track` attributes and `trackFlow` calls.
4. Rebuild and republish via the bilko-host MCP (`publish_static_project`).
5. Verify (section 7).

If the host-kit source changed, refresh each app as the [host-kit README](../packages/host-kit/README.md#install) says (build, `pnpm install`, and the Vite dependency cache).

## 9. Tagging taxonomy

Every app follows these conventions.

- **Pages.** Every route is auto-captured. Screens that do not change the URL emit `track('screen_view', { screen: '<kebab>' })`.
- **Buttons.** Every primary button/link gets `data-track="<area>-<action>"` (kebab, unique per app). Monetization buttons use the prefix `buy-` / `tip-` / `subscribe-`; download buttons use `download-`.
- **Monetization flow.** `trackFlow('checkout', step)` with steps `view-offer`, `click-buy`, `checkout-redirect`, `success`, `cancel` and props `{ product, plan? }`. Never price amounts tied to a person, never emails. The server also writes `checkout.success` and `checkout.cancel` rows from the Stripe webhook (`server/routes/stripe.ts` `recordCheckoutFlowStep`), carrying the `session_id` / `visitor_id` of the originating checkout (its `checkout_start` row, else the `bilko_sid` / `bilko_vid` checkout metadata), so the client and server success land in one session in the flows report. A redelivered webhook adds no second row.
- **Legacy endpoint.** `POST /api/analytics/event` (`server/routes/analytics.ts`) is legacy: it still accepts its allowlisted event names (`ALLOWED_EVENTS`) and answers `400` for any other. New tracking uses `track` / `trackFlow` (`/api/telemetry/event`).
- **Download flow.** `trackFlow('download', step)` with steps `click-download`, `download-started`, `download-failed` and props `{ artifact, version, platform }`.
- **Tip flow.** `trackFlow('tip', step)` with steps `click-tip`, `checkout-redirect`, `success`.
- **Plain-HTML pages without a bundler** may post straight to the endpoint:

```js
navigator.sendBeacon('/api/telemetry/event', new Blob([JSON.stringify({
  batch: [{ app: '<slug>', name: '<flow>.<step>', ts: Date.now(),
            props: { flow: '<flow>', step: '<step>', path: location.pathname } }],
})], { type: 'application/json' }));
```

The server stamps `session_id` / `visitor_id` from the cookies. `/api/telemetry/*` parses a JSON body sent as `application/json` or as `text/plain`, so a bare string passed to `sendBeacon` is ingested too.

## 10. Public telemetry beacons (endpoints, limits, retention)

Unauthenticated POST endpoints on bilko.run that any app (a browser bundle, a CLI, an Electron desktop app on a stranger's laptop) can report into with nothing configured. Code: `server/routes/telemetry.ts`, registered in `server/index.ts` via `registerTelemetryRoutes(app)`.

| Route | Table | Shape | Per-IP limit |
|---|---|---|---|
| `POST /api/telemetry/event` | `funnel_events` | `{ batch: [{ name, app, props, visitor_id, session_id, ts }] }` | 1200/min |
| `POST /api/telemetry/log` | `app_logs` | `{ batch: [{ app, version, level, msg, visitor_id, session_id, fields, ts }] }` | 600/min |
| `POST /api/telemetry/error` | `app_errors` | `{ batch: [{ app, version, name, msg, stack, url, ua, visitor_id, session_id, context, ts }] }` | 300/min |
| `POST /api/telemetry/install` | `app_installs` | single object (machine profile + optional `seeds`), upsert keyed on `install_id` | 60/min |
| `POST /api/analytics/pageview` | `page_views` | `{ path, referrer, screen, visitor_id, session_id, utm_* }` (injected beacon) | event-rate limiter |
| `POST /api/analytics/click` | `click_events` | `{ path, tag, id, label, href, visitor_id, session_id, track }` (injected beacon; `track` is the `data-track` name) | event-rate limiter |

`MAX_BATCH` is 50 records; the server body limit is 2 MB (`server/index.ts`); stacks clamp at 16 KB, other strings at their column widths. Session columns are listed in section 2.

- **Event time.** The `ts` (epoch ms) of an event, log or error becomes its `created_at` when it is a number, not in the future and at most 30 days old. Anything else, or no `ts`, is dated by server time. A desktop client that flushes its queue at the next boot still has its events counted on the day they happened.
- **PII scrub.** Every event, log and error record is scrubbed at ingest (`server/routes/telemetry.ts` `scrubPII`), at any depth: an email inside any string becomes `[email]`, a value under a PII-named key (`email`, `password`, `token`, `apikey`, `api_key`, `ssn`, `cvv`, camelCase included) becomes `[redacted]`, and anything nested deeper than 8 levels becomes `[truncated]`.
- **Resends.** A `recordId` string (`[A-Za-z0-9._:-]`, up to 80 chars) in an event's `props`, a log's `fields` or an error's `context` is stored as `record_id`. A partial UNIQUE index per app makes the insert skip a record whose id is already stored, so a retried flush or a replayed backlog never adds a second row. A record with no valid id is always inserted.

### Design constraint: zero user-facing auth

There is no API key, no OAuth, no account. A first run must succeed, so every abuse control is identity-free. Responses:

- **Malformed request:** `400`, currently only `install` with no `install_id`.
- **Per-IP limit exceeded** (the per-route limits in the table above): `429 { error: "rate_limited" }` with no `Retry-After` header and no `retryAfterSec`. The window is one minute, so back off and retry.
- **Quota exceeded** (the per-install limits and the per-app daily ceiling below): `429 { error: "quota_exceeded", retryAfterSec }` with a `Retry-After` header (`sendThrottled`). The quota check is all-or-nothing per request and consumes no budget when it refuses, so a retried batch never double-inserts.
- Both are `429`, never a `200`: a `200` would tell a desktop client the batch was delivered, so it would drop the batch from its queue and lose a boot backlog or crash burst. Clients back off and retry on `429` and do not treat it as "stop reporting".
- **Records that can never be valid** (an `app` that is not slug-shaped, a `/log` record with an invalid level): dropped silently inside a `200 { ok: true }`, never charged.
- Nothing answers `403` for throttling.

### Abuse controls

- **Per-install (`visitor_id`) limits:** 200/hour and 2000/day per install UUID on `event`, `log` and `error`; `install` charges 1 per POST against the same 2000/day, keyed on `install_id`. Records with no `visitor_id` are exempt (per-IP and the app ceiling still cover them).
- **Shape rejection before any INSERT:** `app` must match `/^[a-z0-9][a-z0-9._-]{0,59}$/i`. There is no hardcoded app allowlist.
- **Per-app daily ceiling:** 250 000 records/day per `app`, across all four routes.
- **Beacon tag:** clients may send `X-SM-Beacon: <client>/<version>`. It is not a secret and not authentication. It only gives recognised client traffic its own per-IP bucket. Untagged traffic is never dropped for being untagged.

### Retention

Pruned opportunistically on the write path (at most every 10 min per process), plus a daily scheduled prune:

| Table | Retention |
|---|---|
| `app_logs` | 30 days, capped at 200 000 rows |
| `app_errors` | 90 days, capped at 100 000 rows |
| `funnel_events` | 180 days (daily prune; only rows that carry an `env` or `version`) |
| `page_hits` | 90 days (`server/page-hits.ts`) |
| `app_installs` | 365 days since `last_seen_at` (daily prune) |

### No PII

`app_installs` carries the anonymous install UUID and a machine profile (platform, arch, cpu count, memory, versions, locale, timezone, first-run setup outcomes). It has no column that can hold an email, username or hostname, and must not gain one; `tests/telemetry.test.ts` asserts this.

### First-run setup outcomes

An install POST may carry `seeds`: the client's first-run setup steps and how each one ended. Session Manager sends `{ "devPlugin": "done", "schedulerMcp": "failed", "agentPersonas": "pending" }`. Step names belong to the client. The server keeps a step only when its name is slug-shaped (the `app` pattern, after clamping to 60 chars) and its value is `done`, `pending`, `failed` or `exhausted`, and keeps at most 20 steps. Anything else is dropped, never a 4xx. `app_installs.seeds` holds the kept steps as JSON, or NULL when none are left. Every upsert overwrites it, so a POST without `seeds` clears it.

### CORS

`@fastify/cors` restricts browser origins to bilko.run in production. It does not reject requests with no `Origin` header, so a desktop main process or CLI POSTs successfully.

- A cross-origin browser POST with content-type `text/plain` to `/api/telemetry/*` needs no preflight, so the host ingests it, but the response carries no CORS allow header and the page cannot read it. host-kit sends this way off bilko.run (section 4).
- A cross-origin `application/json` request needs a preflight, which the host does not answer for other origins, so the browser never sends it.

### Admin surface

`GET /api/admin/observability/installs?app=<slug>` returns installs, 7-day actives, platform/arch splits, installs per setup step and outcome (`installs.bySeed`), and an errors-by-version rollup. Admin-only. `GET /api/admin/session-manager/usage` has the same per-step rollup as `installs.seeds` and each machine's steps as `perInstall[].seeds`.

## 11. Reading your numbers through the bilko-host MCP

From your own repo, read your app's numbers with the `bilko-host` MCP report tools. They need the admin key (`mcp-host-server/README.md`). The visitor reports (`flows_report`, `sessions_report`, `traffic_report`, `funnel_report`) count **real visitors by default**, so the owner and automation are left out unless you opt in.

| Tool | Admin API | Default | Opt-out |
|---|---|---|---|
| `flows_report` | `GET /api/admin/flows` | `mine=exclude&bots=exclude&env=prod` | `includeMine: true` sends `mine=include`; `includeBots: true` sends `bots=include`; `env: 'dev'`, `'test'` or `'all'` sends that `env` |
| `sessions_report` | `GET /api/admin/sessions` (`/:id` for timelines) | `mine=exclude&bots=exclude` | `includeMine` / `includeBots`, as `flows_report`; no `env` filter |
| `checkout_starts_report` | `GET /api/admin/checkout-starts` (`/api/admin/sessions/:id` for timelines) | `days=7`; every checkout start listed, newest first, each with its `label` (human, automated or unlabeled) and `labelReasons`, `counted`, `mine` marks (`mineReasons`), its `session` or a `sessionNote` saying why there is none, and for agent-buy starts a `hit`: the `/buy/<offer>` page hit matched by IP hash and time, never the IP or user agent | `days` (1–90), `limit` (1–1000); `timeline: true` adds each start's session timeline (at most 50 sessions) |
| `mcp_usage_report` | `GET /api/admin/mcp-usage` | `days=7`; the endpoint JSON unchanged: `daily` rows with `mcpRequests`, `mcpClients`, `clients`, `toolCalls` and `callers` (`{ tool, ua, clientClass, internal, count }`, the caller's self-reported User-Agent per tool) each labeled by `clientClass` and `internal`, plus `totals`; nothing filtered | `days` (1–90) |
| `traffic_report` | `GET /api/admin/traffic` | `mine=exclude&bots=include` | `excludeSelf: false` sends `mine=include`; `includeBots: false` sends `bots=exclude`; `path` sends `path=` |
| `funnel_report` | `GET /api/admin/funnel` | owner and bot sessions excluded (the host's defaults) | none |
| `errors_report` | `GET /api/admin/observability/errors` | `days=1&env=prod`; errors grouped by app + signature, with counts, first/last seen, versions and a sample | `days`, `app`, `limit`; `env: 'dev'`, `'test'` or `'all'` sends that `env` |
| `error_detail` | `GET /api/admin/observability/errors/:id` | one `app_errors` row by `id` | none |
| `usage_report` | `GET /api/admin/egress` | `days=7`; per-project static egress (bytes, requests, bytes per request) plus `/api/*` route patterns, measured at the origin, not Render billing | `days` |
| `git_viewer_report` | `GET /api/admin/git-viewer/profiles` | hosted Git Viewer portfolios and `git_viewer` subscriptions, with totals; the showcase logins are left out of the totals | none |

**Telemetry env (`env=prod`)**, `flows_report` and `errors_report`. Both send `env`, `prod` by default, so local dev and automated test runs stay out of your numbers:

- `prod` counts rows tagged `prod` and rows with no `env` (host-kit before 0.11.0 and other clients). `dev` and `test` rows are left out.
- host-kit 0.11.0+ tags a run `dev` on localhost and any other non-bilko.run host, and `test` there when the browser reports `navigator.webdriver` (section 4). Automation on bilko.run itself stays `prod`; the bot filters handle it.
- `env: 'dev'` or `env: 'test'` counts only that env; `env: 'all'` turns the filter off.
- It covers telemetry events, errors and flow steps. Page views and clicks carry no `env`: only the bilko.run beacon writes them.

**The owner (`mine=exclude`)** means:

- rows flagged `is_admin` (requests made while signed in as admin);
- every device seen signed in as admin in the last 30 days, including its signed-out visits: its `bilko_vid` cookie id, and for page hits and clicks its IP+user-agent hash;
- every device marked as the owner's on `/admin/secrets`, however long ago it last signed in (`POST`/`DELETE /api/admin/internal-device` mark or unmark the requesting browser's cookie id, or any id given as a UUID in `body.visitorId`, such as a desktop install's telemetry `visitor_id`);
- rows sent with the `bilko_internal=1` marker cookie (the owner's automation): see [Internal traffic marker](host-contract.md#internal-traffic-marker).

`flows_report` also drops events and errors from any session with an admin or marked page view. `sessions_report` drops the whole session.

**Bots (`bots=exclude`)** means UA-flagged automation:

- page views and clicks whose user agent is a crawler, script, AI agent or API client, HeadlessChrome and Playwright included;
- page views and clicks from a browser that reported `navigator.webdriver`. Headed Playwright and agent browsers keep a normal Chrome user agent, so this flag is their tell. It also re-flags that device's last 24 hours;
- telemetry events and errors whose request user agent is not a person's browser (the telemetry UA class, flagged at ingest).
- page views from a visitor (IP + user agent) with 20 or more page loads inside a minute: that visitor is counted as a script from 24 hours before to 24 hours after the burst, hits already written included (`server/page-hits.ts`);
- a session that clicks two different targets on one page within 300 ms: no person does that, so its visitor is marked like a secret-file probe (below).

`flows_report` also drops events and errors from any session with a bot-flagged page view. `sessions_report` drops every session with a bot-flagged page view, event or error.

`traffic_report` keeps `bots=include` by default because its human numbers (visitors, hits, pages, referrers, countries, devices) exclude bot hits either way. `bots=exclude` only trims `byClass` and `topPagesByClass` to the non-bot classes.

`funnel_report` has no opt-out. It drops sessions with an admin or bot-flagged page view, sessions from the owner's devices (seen signed in as admin in the last 30 days, or marked), the owner's own checkout and free-hour events, and anything under an admin email. `checkout_starts_report` excludes nothing: it lists every checkout start, the owner's and automation's included, and marks each one instead (`counted: false` for owner-flagged starts, `label: automated` with its `labelReasons`, and `mine` with its `mineReasons`).

**Secret-file probes are bots.** A page hit on a probe path (`server/non-page-paths.ts` `isProbePath`: a dotfile segment such as `/.env` or `/.git/HEAD` except `/.well-known`, a scanner extension such as `.php`, `.bak` or `.sql`, or a config filename such as `config.json`) is recorded as class `script`, whatever its user agent (`server/page-hits.ts`). Its IP+user-agent visitor is marked too: every hit from that visitor from 24 hours before to 24 hours after its first probe becomes a bot hit, including hits already written.

**Not caught:** automation that shows a normal browser user agent without `navigator.webdriver`, never probes a secret file, loads fewer than 20 pages a minute, never clicks two targets at once, and runs on a device never signed in as admin or marked, still counts as a visitor unless it sends the [internal traffic marker](host-contract.md#internal-traffic-marker). If it never runs the beacon and never keeps the `bilko_vid` cookie, it is counted in `visitors.human` but lands in `visitors.unverified`, not `visitors.confirmed` (below).

`flows_report`, `sessions_report` and `traffic_report` return the host's `filters` echo (`{ mine, bots }`, plus `env` from `flows_report` and `mineHits` from `traffic_report`), so you can see what was applied.

### Visitor classes

`classifyVisitor` (`server/services/analytics.ts`) tags every page hit with one of six classes, checked in this order:

| Class | Who |
|---|---|
| `api_client` | MCP calls and requests carrying a known bot id |
| `ai_user_agent` | An AI assistant fetching on behalf of a user (ChatGPT-User, Claude-User, Perplexity-User, ...) |
| `ai_crawler` | AI training/indexing crawlers (GPTBot, ClaudeBot, CCBot, ...) |
| `search_crawler` | Search engines and link unfurlers (Googlebot, Bingbot, Slackbot, ...); also hits from known link-fetcher IP ranges (Brandwatch, 185.25.35.0/25) that send a browser UA |
| `script` | Empty user agent, any user agent that does not start with `Mozilla/`, curl/wget/HTTP libraries, headless browsers, generic bot/spider/crawler |
| `human` | Everything else (undeclared bots with browser UAs land here) |

They show up in the admin traffic panel (`/admin/observability`, backed by `GET /api/admin/traffic`) and in `traffic_report` (`byClass`, `topPagesByClass`). Hits to `/mcp`, `/llms.txt`, `/api/offers` and `/buy/*` are recorded as page hits so agent interest is measurable.

### UTM revenue funnel

`GET /api/admin/funnel?utm_source=<src>&since=YYYY-MM-DD` (`requireAdmin`, so read-only `bka_` keys work; `since` defaults to 7 days ago) returns `{since, utm_source, visits, sign_ins, checkout_start, paid, booked, free_hours_booked, free_hours_booked_mcp}` as integers. A visitor counts when one of their sessions since `since` landed with that `utm_source` (case-insensitive) or later viewed a page tagged with it. Sessions keep their landing source, so an in-site link such as the Session Manager pages' free-hour links (`/book?utm_source=session-manager&utm_medium=header|product-page|manual`) is attributed through its page view. `visits` counts sessions; `sign_ins`, `checkout_start` and `paid` count visitors; `booked` counts paid service bookings; `free_hours_booked` counts free-hour bookings, never part of `booked`; `free_hours_booked_mcp` counts free-hour bookings made through the MCP (booking intake `via: 'mcp'`) since `since`, independent of `utm_source`, since agent bookings carry no UTM visit. The free-hour route writes a `free_hour_booked` funnel event with the cookie ids and the booking id (never the cancel token). Web-product `checkout_start` rows carry the `bilko_vid`/`bilko_sid` cookies and the Stripe checkout session id, which is how orders and bookings join back to the visit (or by the visitor's signed-in email). Admin and bot traffic are excluded unless `exclude_self=0` / `include_bots=1`. Burrow consumes it; the `bilko-host` MCP exposes it as `funnel_report`.

### Confirmed vs unverified visitors

`visitors.human` counts a salted IP+user-agent hash per server page hit. It needs no JavaScript, so a crawler with a browser user agent counts the same as a person. To tell them apart, `GET /api/admin/traffic` returns `totals.confirmedVisitors` (`server/routes/admin-observability.ts`). A human visitor is **confirmed** when at least one of its human page hits in the window has:

- a `bilko_vid` cookie id (`client_vid`) that appears in `page_views` (the pageview beacon ran), in `click_events` (the click beacon ran), or on 2 or more `page_hits` that all carry the same user agent (the browser kept the cookie across requests). A cookie returned under several user agents is a crawler's shared cookie jar and confirms nobody; or
- a `bilko_sid` session id that appears in `page_views`.

Those lookups reach back 30 days before the window start, so a returning visitor confirmed last week stays confirmed. The count is capped at `totals.visitors`.

`traffic_report` maps this to `visitors.confirmed` and `visitors.unverified` (`human - confirmed`, never below 0). Unverified visitors are no-JS clients, crawlers with a browser user agent, and people whose ad blocker stops the beacon.

The dashboard's UNIQUE VISITORS tile (`src/pages/admin/command/useCommandData.ts` `deriveKpis`) shows the confirmed count, with the sub-line `of N fetched`, where N is `totals.visitors`.

### Weekly visitors (byWeek)

`GET /api/admin/traffic` returns `byWeek`: 4 rows `{start, end, visitors}`, oldest first, for the rolling 7-day windows `[now-7(k+1)d, now-7kd)` (k = 3..0; the newest also includes `now`). Each row is `COUNT(DISTINCT COALESCE(visitor_id, visitor_hash))` under the same filter as `totals.visitors` (human, status < 400, `slug`, `path`, `mine`). The rows ignore `days`, and the newest equals `totals.visitors` of the `days=7` report. Use it for "human visitors per week": summing `byDay.visitors` counts a visitor once per day, and the `visitors` list stops at 100 rows. `traffic_report` passes it through as `byWeek`.

`path=<page path>` (or `path` on `traffic_report`) scopes every page_hits and click_events aggregate (totals, byDay, byWeek, topPages, topClicks, quality, visitors) to one exact page, such as `/products/session-manager`. It matches the path with and without a trailing slash, never as a prefix, and can combine with `slug`. Max 200 characters and must start with `/` (else 400). The response echoes it as `filters.path` (null without the param); a host without the filter omits `filters.path`, so a caller that needs the filter checks the echo.

### Why visitors can exceed sessions

Sessions are created only by the pageview beacon (`POST /api/analytics/pageview`, section 1). A server page hit alone counts a visitor but makes no session. So UNIQUE VISITORS can be well above the session count, and is never a session count. Visitors with no session include:

- crawlers and scripts that fetch HTML but never run its JavaScript;
- `/blog-videos/` pages: they run under a sandboxed, no-network policy and the host injects no beacon there, by design;
- people using uBlock Origin or AdGuard. EasyPrivacy, their default privacy list, has a rule for `/analytics/pageview` that blocks the beacon. The host deliberately does not work around it (no renamed or proxied endpoint). These people count as visitors, usually unverified, but never as sessions.

### 404s count real missing pages

Paths that are not pages answer `404` with the site shell instead of a `200` SPA page (`server/index.ts` `setNotFoundHandler`, `server/non-page-paths.ts` `isNonPagePath`). That covers dotfile segments (except `/.well-known`), probe extensions and filenames, and any last segment with a file extension the static server did not serve (`/assets/missing.js`). So a scanner probe or a missing file is never counted as a working page. The 404s tile counts only non-bot hits with status 404, and probe hits are bots, so the tile counts real missing pages and files that people asked for.


`sessions_report` never returns an email. Its fields are allowlisted, event `props` lose every email-named key at any depth, and an email address inside any string becomes `[email]`.

## 12. When the AI tools stop working

The host's AI tools call Gemini with `GEMINI_API_KEY`. Code: `server/services/ai-health.ts`.

- **Report:** every failed Gemini call is an `app_errors` row under the app `ai-tools`, so `errors_report` lists it. The name is `gemini.no_credit`, `gemini.refused` (key or model refused, or no key set), `gemini.<status>` or `gemini.no_response`. The context holds the tool and status, never what the visitor typed.
- **Alert:** `no_credit` and `refused` open one `ai_tools_down` alert, shown on `/admin/cost`. It stays open until a Gemini call succeeds, so repeated failures add no alerts.
- **Notification:** production sends no mail. `scripts/ai-alert-notify.ts` runs every 15 minutes on the owner's computer (`bilko-ai-alert.timer`, a systemd user timer) and shows one desktop notification per alert. It needs `~/.config/bilko-host/admin-key`.
- **Visitors** get a 503 saying the tool is temporarily unavailable. Credits are refunded and no free use is counted. Nothing pauses the tools, so they work again on the first request after the credit or key is repaired.

Detection is passive: an outage is noticed when someone uses a tool. Livescape uses its own key and engine and is not covered.
