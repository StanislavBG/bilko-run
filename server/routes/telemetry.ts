import type { FastifyInstance, FastifyReply } from 'fastify';
import { dbRun, dbGet, dbAll } from '../db.js';
import { readSessionIds, isValidId } from '../session-identity.js';
import { isAutomationVisitor } from '../page-hits.js';
import { internalFlag } from '../internal-traffic.js';
import { beaconTag, isBotRequest } from '../services/analytics.js';

const MAX_BATCH = 50;
const MAX_FIELD_BYTES = 4_000;
const MAX_STACK_BYTES = 16_000;
const ALLOWED_LEVELS = new Set(['info', 'warn', 'error']);

// Per-IP rate limiter (same dual-window pattern as analytics.ts).
const _counts = new Map<string, { count: number; windowStart: number }>();
const WINDOW_MS = 60_000;

function bumpAndCheck(key: string, limit: number): boolean {
  const now = Date.now();
  const e = _counts.get(key);
  if (!e || now - e.windowStart > WINDOW_MS) {
    _counts.set(key, { count: 1, windowStart: now });
    // Evict stale entries when map gets large.
    if (_counts.size > 5000) {
      for (const [k, v] of _counts) {
        if (now - v.windowStart > WINDOW_MS) _counts.delete(k);
      }
    }
    return true;
  }
  e.count += 1;
  return e.count <= limit;
}

// funnel_events / app_errors is_bot comes from the request's own headers
// (isBotRequest: browser automation and crawlers only). The body's `ua` field is
// client-written; the headers are what actually made the request.

function ipKey(req: { ip?: string; headers: Record<string, string | string[] | undefined> }): string {
  // The leftmost X-Forwarded-For entry is caller-controlled, so it is never read.
  // Render's Cloudflare edge overwrites cf-connecting-ip; use it only when it is
  // one non-empty value (not 'unknown'), else fall back to req.ip.
  const cf = req.headers['cf-connecting-ip'];
  const cfIp = typeof cf === 'string' ? cf.trim() : '';
  // Node joins a repeated header with ', ', so a comma means more than one value.
  const single = cfIp !== '' && !cfIp.includes(',') && cfIp.toLowerCase() !== 'unknown';
  const raw = single ? cfIp : (req.ip ?? '');
  const tag = beaconTag(req.headers);
  return `tel:${tag}:${raw}`;
}

// --- Abuse controls that do not know who the caller is ---------------------
// These beacons are deliberately unauthenticated: a fresh install on a stranger's
// machine must be able to POST successfully the first time it runs, with nothing
// configured. So every control below is identity-free.
//
// Quota throttling answers 429 + Retry-After, never a 200: a 200 tells the
// desktop client the batch was delivered, so it drops it from its queue and a
// boot backlog replay or crash burst is lost for good. Both callers treat 429
// as "back off and retry" (session-manager's telemetryClient requeues the batch
// with exponential backoff; host-kit's browser SDK is fire-and-forget), and
// neither treats it as the "contract is broken, stop reporting" 4xx. The quota
// check is all-or-nothing per request and consumes no budget when it refuses,
// so a retried batch never double-inserts the part that would have fit.
//
// Records that can never be valid (an `app` that is not slug-shaped, a /log
// record with an invalid level) are still dropped silently and never charged:
// retrying them would never succeed.

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// Per-install limits. A stable anonymous install UUID (`visitor_id`) is the only
// identity we have, and it catches what per-IP misses in both directions: one
// looping install behind CGNAT shares an IP with thousands of innocents, and an
// office of five real installs shares one IP with each other.
const VISITOR_HOURLY_LIMIT = 200;
const VISITOR_DAILY_LIMIT = 2_000;

// Per-app ceiling, so a single pathological release cannot fill the DB overnight
// even if it rotates install UUIDs and IPs. Counted in records, not requests.
const APP_DAILY_LIMIT = 250_000;

// `app` is free-form (any sibling may ingest under its own slug), so there is no
// allowlist to maintain — but a value that is not slug-shaped is not one of ours,
// and is rejected before the record reaches the DB.
const APP_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,59}$/i;

type Bucket = { count: number; windowStart: number };

type Quota = { map: Map<string, Bucket>; key: string; windowMs: number; limit: number; n: number };

const _visitorHour = new Map<string, Bucket>();
const _visitorDay = new Map<string, Bucket>();
const _appDay = new Map<string, Bucket>();

/** Seconds until `q` would fit, or 0 when it fits now. Never mutates. */
function quotaWait(q: Quota, now: number): number {
  const e = q.map.get(q.key);
  if (!e || now - e.windowStart > q.windowMs) return 0;
  if (e.count + q.n <= q.limit) return 0;
  return Math.max(1, Math.ceil((e.windowStart + q.windowMs - now) / 1000));
}

function quotaConsume(q: Quota, now: number): void {
  const e = q.map.get(q.key);
  if (!e || now - e.windowStart > q.windowMs) {
    q.map.set(q.key, { count: q.n, windowStart: now });
    if (q.map.size > 20_000) {
      for (const [k, v] of q.map) if (now - v.windowStart > q.windowMs) q.map.delete(k);
    }
    return;
  }
  e.count += q.n;
}

/**
 * All-or-nothing: either every quota fits and all are charged, or none is
 * charged and the caller gets the longest wait among the ones that do not fit.
 */
function chargeQuotas(quotas: Quota[]): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  let wait = 0;
  for (const q of quotas) wait = Math.max(wait, quotaWait(q, now));
  if (wait > 0) return { ok: false, retryAfterSec: wait };
  for (const q of quotas) quotaConsume(q, now);
  return { ok: true };
}

type Admitted =
  | { ok: true; records: Record<string, unknown>[] }
  | { ok: false; retryAfterSec: number };

// Shape + quota gate applied to every batch, before any INSERT. Malformed
// records are dropped; if what survives does not fit the per-app or
// per-install budget, the whole batch is refused so the client keeps it.
// Records with no visitor_id are exempt from the per-install quota (browser SDK
// traffic often has none on a first hit); they are still covered by the per-IP
// limiter and the per-app ceiling.
function admit(batch: unknown[], valid: (rec: Record<string, unknown>) => boolean = () => true): Admitted {
  const records: Record<string, unknown>[] = [];
  const perApp = new Map<string, number>();
  const perVisitor = new Map<string, number>();
  for (const r of batch) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const rec = r as Record<string, unknown>;
    const appName = typeof rec.app === 'string' ? rec.app : '';
    if (!APP_SLUG_RE.test(appName)) continue;
    if (!valid(rec)) continue;
    records.push(rec);
    perApp.set(appName, (perApp.get(appName) ?? 0) + 1);
    const visitorId = typeof rec.visitor_id === 'string' ? rec.visitor_id.slice(0, 80) : '';
    if (visitorId) perVisitor.set(visitorId, (perVisitor.get(visitorId) ?? 0) + 1);
  }
  const quotas: Quota[] = [];
  for (const [key, n] of perApp) quotas.push({ map: _appDay, key, windowMs: DAY_MS, limit: APP_DAILY_LIMIT, n });
  for (const [key, n] of perVisitor) {
    quotas.push({ map: _visitorHour, key, windowMs: HOUR_MS, limit: VISITOR_HOURLY_LIMIT, n });
    quotas.push({ map: _visitorDay, key, windowMs: DAY_MS, limit: VISITOR_DAILY_LIMIT, n });
  }
  const charged = chargeQuotas(quotas);
  return charged.ok ? { ok: true, records } : charged;
}

// Browser records carry the same-origin bilko_vid/bilko_sid cookie ids when present, so
// sibling apps still sending per-tab body ids join the site-wide session. Stamped before
// admit() so the per-install quota is charged against the id that is actually stored.
// Desktop clients send no cookie and keep their body ids.
function batchOf(req: { body?: unknown; headers: { cookie?: string } }): unknown[] {
  const body = req.body as { batch?: unknown[] } | null;
  const batch = Array.isArray(body?.batch) ? body!.batch!.slice(0, MAX_BATCH) : [];
  const ids = readSessionIds(req.headers.cookie);
  return batch.map((r) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
    const rec = { ...(r as Record<string, unknown>) };
    if (ids.sessionId) rec.session_id = ids.sessionId;
    if (ids.visitorId) rec.visitor_id = ids.visitorId;
    // A body id that is not a UUID is never stored: no cookie id means NULL.
    if (rec.session_id !== undefined && !isValidId(rec.session_id)) delete rec.session_id;
    if (rec.visitor_id !== undefined && !isValidId(rec.visitor_id)) delete rec.visitor_id;
    return rec;
  });
}

function sendThrottled(reply: FastifyReply, retryAfterSec: number) {
  return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'quota_exceeded', retryAfterSec });
}

// Per-record deployment environment, as the client resolved it. Anything else
// (including absent) is stored as NULL; read paths treat NULL as prod so rows
// written before clients sent it, and browser-SDK rows, still count.
const ALLOWED_ENVS = new Set(['prod', 'dev', 'test']);

function envOf(rec: Record<string, unknown>): string | null {
  return typeof rec.env === 'string' && ALLOWED_ENVS.has(rec.env) ? rec.env : null;
}

export type EnvSelector = 'prod' | 'dev' | 'test' | 'all';

/** Parse a `?env=` query value; anything unrecognised means the prod default. */
export function parseEnvSelector(raw: unknown): EnvSelector {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v === 'all' || (typeof v === 'string' && ALLOWED_ENVS.has(v)) ? (v as EnvSelector) : 'prod';
}

/**
 * SQL predicate for read paths over telemetry tables. `column` is a trusted
 * literal (e.g. `env` or `e.env`), never user input; the selector value is
 * always bound. NULL counts as prod (see ALLOWED_ENVS above).
 */
export function envPredicate(sel: EnvSelector, column = 'env'): { sql: string; args: string[] } {
  if (sel === 'all') return { sql: '1 = 1', args: [] };
  if (sel === 'prod') return { sql: `COALESCE(${column}, 'prod') = 'prod'`, args: [] };
  return { sql: `${column} = ?`, args: [sel] };
}

// X-SM-Beacon (beaconTag, server/services/analytics.ts) is a public build-constant
// tag, not authentication. Here it gives recognised client traffic its own per-IP
// bucket, so a scanner hammering a public POST route cannot exhaust the budget of
// a real install that happens to share an egress IP with it. Untagged traffic is
// never dropped for being untagged — the browser SDK does not send it.
//
// The desktop client also sends `X-SM-Beacon-Key`. It is deliberately ignored:
// its value is a public fallback constant compiled into the npm package, so
// checking it would authenticate nothing.

function clamp(s: unknown, n: number): string {
  return typeof s === 'string' ? s.slice(0, n) : String(s ?? '').slice(0, n);
}

/** A validated id (batchOf already dropped invalid ones), or NULL when absent. */
function idOrNull(v: unknown): string | null {
  return isValidId(v) ? v : null;
}

function clampInt(v: unknown, max: number): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(Math.floor(n), max));
}

// Clients send the app version either top-level (`version`) or nested in the
// props blob (`appVersion`, which is where the desktop SDK puts it). Accept
// both; NULL rather than '' when neither is present, so `WHERE version IS NULL`
// means "caller does not report a version" (every browser-app caller).
function eventVersion(e: Record<string, unknown>): string | null {
  const props = e.props as Record<string, unknown> | undefined;
  const raw = e.version ?? props?.appVersion ?? props?.version;
  const v = clamp(raw, 20).trim();
  return v || null;
}

/**
 * JSON for a metadata blob, always valid and at most maxBytes chars. Over the cap it
 * keeps only flow/step (strings, 40 chars each) and marks the blob _truncated.
 */
// Bounded quantifiers (RFC lengths) keep backtracking linear in input size.
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
// Strings are cut to this length BEFORE the email pattern runs (security boundary).
const SCRUB_MAX_STRING = 16384;
const PII_KEY_RE = /(^|[^a-z])(email|password|token|apikey|api_key|ssn|cvv)($|[^a-z])/i;
const SCRUB_MAX_DEPTH = 8;

function isPIIKey(key: string): boolean {
  return PII_KEY_RE.test(key.replace(/([a-z])([A-Z])/g, '$1_$2'));
}

/** Server-side PII scrub at ingest: emails in any string become [email], PII-named keys
 *  become [redacted], anything nested deeper than depth 8 becomes [truncated]. */
export function scrubPII(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    const s = value.length > SCRUB_MAX_STRING ? value.slice(0, SCRUB_MAX_STRING) : value;
    return s.replace(EMAIL_RE, '[email]');
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= SCRUB_MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => scrubPII(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isPIIKey(k) ? '[redacted]' : scrubPII(v, depth + 1);
  }
  return out;
}

export function safeMeta(val: unknown, maxBytes: number): string {
  let s: string | undefined;
  try { s = JSON.stringify(val ?? {}); } catch { s = undefined; }
  if (typeof s === 'string' && s.length <= maxBytes) return s;
  const out: { flow?: string; step?: string; _truncated: true } = { _truncated: true };
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const v = val as Record<string, unknown>;
    if (typeof v.flow === 'string') out.flow = v.flow.slice(0, 40);
    if (typeof v.step === 'string') out.step = v.step.slice(0, 40);
  }
  const t = JSON.stringify(out);
  return t.length <= maxBytes ? t : '{}';
}

// --- Client time and record identity -----------------------------------------
// Desktop clients queue records and flush them on a cadence (boot, daily, quit),
// so an event can arrive days after it happened. Its own `ts` (epoch ms) dates
// it when plausible: not in the future and not older than EVENT_TS_MAX_AGE_MS.
// Anything else, including no ts at all, falls back to server time.
const EVENT_TS_MAX_AGE_MS = 30 * DAY_MS;

/** funnel_events.created_at ('YYYY-MM-DD HH:MM:SS', UTC) for an incoming event. */
export function eventCreatedAt(ts: unknown, nowMs: number = Date.now()): string {
  const plausible = typeof ts === 'number' && Number.isFinite(ts)
    && ts <= nowMs && ts >= nowMs - EVENT_TS_MAX_AGE_MS;
  return new Date(plausible ? ts : nowMs).toISOString().slice(0, 19).replace('T', ' ');
}

/** app_logs/app_errors created_at (integer epoch seconds), same plausibility test as eventCreatedAt. */
export function recordCreatedAtSec(ts: unknown, nowMs: number = Date.now()): number {
  const plausible = typeof ts === 'number' && Number.isFinite(ts)
    && ts <= nowMs && ts >= nowMs - EVENT_TS_MAX_AGE_MS;
  return Math.floor((plausible ? ts : nowMs) / 1000);
}

// Clients stamp every record with a recordId inside its JSON blob (props for
// events, fields for logs, context for errors) and may resend it: a retried
// flush or a replayed backlog. The id is stored in record_id, which has a
// partial UNIQUE index per app (server/db.ts), and every insert is
// ON CONFLICT DO NOTHING, so a resend never becomes a second row. A missing or
// malformed id is stored as NULL and never deduplicated.
const RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

/** The record's recordId from its props/fields/context blob, or null. */
export function recordIdOf(blob: unknown): string | null {
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return null;
  const id = (blob as Record<string, unknown>).recordId;
  return typeof id === 'string' && RECORD_ID_RE.test(id) ? id : null;
}

// --- Install seeds -----------------------------------------------------------
// A desktop client's first-run setup steps and how each one ended, sent as
// `seeds` in its install profile (Session Manager sends devPlugin, schedulerMcp
// and agentPersonas). Step names are the client's own, so any app can report
// its own steps. app_installs must never hold PII (docs/observability.md),
// so nothing free-form is kept: a step name must be slug-shaped (the `app`
// shape, after clamping to 60 chars) and its value one of SEED_STATUSES.
// Anything else is dropped, never a 400.
const SEED_STATUSES = ['done', 'pending', 'failed', 'exhausted'] as const;
type SeedStatus = (typeof SEED_STATUSES)[number];
export type Seeds = Record<string, SeedStatus>;
const SEED_STATUS_SET = new Set<string>(SEED_STATUSES);
const MAX_SEEDS = 20;
const MAX_SEED_NAME = 60;

/** The valid part of a `seeds` value, or null when no valid step is left. Never throws. */
function sanitizeSeeds(raw: unknown): Seeds | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = new Map<string, SeedStatus>();
  for (const [k, v] of Object.entries(raw)) {
    if (out.size >= MAX_SEEDS) break;
    const name = k.slice(0, MAX_SEED_NAME);
    if (APP_SLUG_RE.test(name) && SEED_STATUS_SET.has(v as string)) out.set(name, v as SeedStatus);
  }
  return out.size > 0 ? Object.fromEntries(out) : null;
}

/** Reads a stored app_installs.seeds value; anything unreadable is null. */
export function parseStoredSeeds(raw: unknown): Seeds | null {
  if (typeof raw !== 'string') return null;
  try { return sanitizeSeeds(JSON.parse(raw)); } catch { return null; }
}

export type SeedRollup = { seed: string } & Record<SeedStatus, number>;

/**
 * Installs per setup step and outcome, one row per step, sorted by step name.
 * `filter` is a trusted predicate over unqualified app_installs columns (e.g.
 * envPredicate), its values always bound.
 */
export async function seedRollup(app: string, filter: { sql: string; args: unknown[] }): Promise<SeedRollup[]> {
  const rows = await dbAll<{ seed: string; status: string; n: number }>(
    `SELECT s.key AS seed, s.value AS status, COUNT(*) AS n
       FROM app_installs, json_each(app_installs.seeds) AS s
      WHERE app = ? AND ${filter.sql}
      GROUP BY s.key, s.value`,
    app, ...filter.args,
  );
  const bySeed = new Map<string, SeedRollup>();
  for (const r of rows) {
    if (!SEED_STATUS_SET.has(r.status)) continue;
    let row = bySeed.get(r.seed);
    if (!row) {
      row = { seed: r.seed, done: 0, pending: 0, failed: 0, exhausted: 0 };
      bySeed.set(r.seed, row);
    }
    row[r.status as SeedStatus] += Number(r.n);
  }
  return [...bySeed.values()].sort((a, b) => a.seed.localeCompare(b.seed));
}

// --- Retention -------------------------------------------------------------
// app_logs / app_errors are unbounded ingest tables with no external scheduler
// to sweep them, and desktop crash reports arrive in correlated bursts (one
// OOM-killed machine can emit thousands of rows in a minute). So the prune is
// opportunistic, on the same request path that writes: at most once every
// PRUNE_EVERY_MS per process, delete anything past the age cap, then trim the
// oldest rows back to the row cap. Cheap (two bounded DELETEs), and it cannot
// let a burst grow the table without bound the way a nightly job would.
//
// That path alone is not enough: an app that stops reporting never triggers it,
// and funnel_events / app_installs have no cap at all. So a daily in-process
// timer (plus one run 5 minutes after boot, since Render restarts reset
// in-process clocks and a daily interval alone might never fire) also calls
// pruneTelemetryScheduled(). funnel_events is shared with web analytics and
// web-product checkout metrics, which must never be pruned; telemetry ingest
// always writes env and/or version, so only rows with one of them set qualify.
const LOG_RETENTION_DAYS = 30;
const ERROR_RETENTION_DAYS = 90;
const MAX_LOG_ROWS = 200_000;
const MAX_ERROR_ROWS = 100_000;
const PRUNE_EVERY_MS = 10 * 60_000;
const EVENT_RETENTION_DAYS = 180;
const INSTALL_RETENTION_DAYS = 365;
const SCHEDULED_PRUNE_EVERY_MS = DAY_MS;
const SCHEDULED_PRUNE_FIRST_MS = 5 * 60_000;

let _lastPruneAt = 0;

export async function pruneTelemetry(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await dbRun('DELETE FROM app_logs WHERE created_at < ?', now - LOG_RETENTION_DAYS * 86_400);
  await dbRun('DELETE FROM app_errors WHERE created_at < ?', now - ERROR_RETENTION_DAYS * 86_400);

  for (const [table, cap] of [['app_logs', MAX_LOG_ROWS], ['app_errors', MAX_ERROR_ROWS]] as const) {
    const row = await dbGet<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    const excess = (row?.n ?? 0) - cap;
    if (excess > 0) {
      await dbRun(
        `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ORDER BY created_at ASC LIMIT ?)`,
        excess,
      );
    }
  }
}

async function maybePrune(): Promise<void> {
  const now = Date.now();
  if (now - _lastPruneAt < PRUNE_EVERY_MS) return;
  _lastPruneAt = now;
  // Never let a retention failure fail an ingest — the write already landed.
  try { await pruneTelemetry(); } catch { /* best-effort */ }
}

export async function pruneTelemetryScheduled(): Promise<void> {
  await pruneTelemetry();
  const eventCutoff = new Date(Date.now() - EVENT_RETENTION_DAYS * DAY_MS)
    .toISOString().slice(0, 19).replace('T', ' ');
  await dbRun(
    'DELETE FROM funnel_events WHERE created_at < ? AND (env IS NOT NULL OR version IS NOT NULL)',
    eventCutoff,
  );
  const installCutoff = Math.floor(Date.now() / 1000) - INSTALL_RETENTION_DAYS * 86_400;
  await dbRun('DELETE FROM app_installs WHERE last_seen_at < ?', installCutoff);
}

function startScheduledPrune(app: FastifyInstance): void {
  const run = () => {
    pruneTelemetryScheduled().catch(err => app.log.warn({ err }, 'scheduled telemetry prune failed'));
  };
  const first = setTimeout(run, SCHEDULED_PRUNE_FIRST_MS);
  const timer = setInterval(run, SCHEDULED_PRUNE_EVERY_MS);
  first.unref();
  timer.unref();
  app.addHook('onClose', async () => {
    clearTimeout(first);
    clearInterval(timer);
  });
}

export function registerTelemetryRoutes(app: FastifyInstance, opts: { scheduledPrune?: boolean } = {}): void {
  if (opts.scheduledPrune !== false) startScheduledPrune(app);
  // Encapsulated so the text/plain parser below applies to /api/telemetry/* only.
  app.register(async (scope) => registerTelemetryScope(scope));
}

// Cross-origin browser beacons (host-kit sendBeacon) send text/plain to stay a
// CORS simple request; the body is JSON. No bodyLimit here: the app's applies.
function registerTelemetryScope(app: FastifyInstance): void {
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    const text = body as string;
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch (e) {
      (e as { statusCode?: number }).statusCode = 400;
      done(e as Error, undefined);
    }
  });
  // Alias endpoint — writes to the same funnel_events table as /api/analytics/event.
  // No ALLOWED_EVENTS check; apps may track any event name via the SDK.
  app.post('/api/telemetry/event', async (req, reply) => {
    if (!bumpAndCheck(ipKey(req as any), 1200)) return reply.code(429).send({ error: 'rate_limited' });
    // Records with an empty name (after trimming) are dropped before any quota charge.
    const admitted = admit(batchOf(req), (e) => typeof e.name === 'string' && e.name.trim() !== '');
    if (!admitted.ok) return sendThrottled(reply, admitted.retryAfterSec);
    // A known automation visitor (own bilko_vid cookie) is a bot too.
    const isBotUa = isBotRequest(req.headers)
      || await isAutomationVisitor(readSessionIds(req.headers.cookie).visitorId) ? 1 : 0;
    for (const raw of admitted.records) {
      const e = scrubPII(raw) as Record<string, unknown>;
      await dbRun(
        `INSERT INTO funnel_events (event, tool, metadata, session_id, visitor_id, path, version, env, is_bot, is_internal,
                                    created_at, record_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        clamp(e.name, 80),
        clamp(e.app, 60),
        safeMeta(e.props, MAX_FIELD_BYTES),
        idOrNull(e.session_id),
        idOrNull(e.visitor_id),
        clamp((e.props as Record<string, unknown> | undefined)?.path, 200),
        eventVersion(e),
        envOf(e),
        isBotUa,
        internalFlag(req),
        eventCreatedAt(e.ts),
        recordIdOf(e.props),
      );
    }
    return { ok: true, ingested: admitted.records.length };
  });

  app.post('/api/telemetry/log', async (req, reply) => {
    if (!bumpAndCheck(ipKey(req as any), 600)) return reply.code(429).send({ error: 'rate_limited' });
    // Invalid levels are dropped silently, before they are charged to any quota.
    const admitted = admit(
      batchOf(req),
      (l) => ALLOWED_LEVELS.has(String(l.level)),
    );
    if (!admitted.ok) return sendThrottled(reply, admitted.retryAfterSec);
    for (const raw of admitted.records) {
      const l = scrubPII(raw) as Record<string, unknown>;
      await dbRun(
        `INSERT INTO app_logs (app, version, level, msg, visitor_id, session_id, fields_json, created_at, env, record_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        clamp(l.app, 60),
        clamp(l.version, 20),
        String(l.level),
        clamp(l.msg, 500),
        idOrNull(l.visitor_id),
        idOrNull(l.session_id),
        safeMeta(l.fields, MAX_FIELD_BYTES),
        recordCreatedAtSec(l.ts),
        envOf(l),
        recordIdOf(l.fields),
      );
    }
    await maybePrune();
    return { ok: true, ingested: admitted.records.length };
  });

  app.post('/api/telemetry/error', async (req, reply) => {
    if (!bumpAndCheck(ipKey(req as any), 300)) return reply.code(429).send({ error: 'rate_limited' });
    const admitted = admit(batchOf(req));
    if (!admitted.ok) return sendThrottled(reply, admitted.retryAfterSec);
    const isBotUa = isBotRequest(req.headers) ? 1 : 0;
    for (const raw of admitted.records) {
      const e = scrubPII(raw) as Record<string, unknown>;
      await dbRun(
        `INSERT INTO app_errors (app, version, name, msg, stack, url, ua, visitor_id, session_id, context_json, created_at, env, is_bot,
                                 record_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        clamp(e.app, 60),
        clamp(e.version, 20),
        clamp(e.name, 60),
        clamp(e.msg, 500),
        clamp(e.stack, MAX_STACK_BYTES),
        clamp(e.url, 500),
        clamp(e.ua, 200),
        idOrNull(e.visitor_id),
        idOrNull(e.session_id),
        safeMeta(e.context, MAX_FIELD_BYTES),
        recordCreatedAtSec(e.ts),
        envOf(e),
        isBotUa,
        recordIdOf(e.context),
      );
    }
    await maybePrune();
    return { ok: true, ingested: admitted.records.length };
  });

  // Durable install record. Unlike its three siblings this is an upsert keyed on
  // install_id, not an append: a desktop install is a slowly-changing dimension.
  // first_seen_at is preserved, last_seen_at/seen_count advance, and every other
  // profile field is overwritten so a version or OS upgrade is reflected.
  app.post('/api/telemetry/install', async (req, reply) => {
    if (!bumpAndCheck(ipKey(req as any), 60)) return reply.code(429).send({ error: 'rate_limited' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const installId = clamp(b.install_id, 80);
    // A missing install_id is a genuinely malformed body, not throttling — the
    // one case on this route that still earns a 4xx.
    if (!installId) return reply.code(400).send({ error: 'install_id_required' });
    const appName = clamp(b.app, 60);
    if (!APP_SLUG_RE.test(appName)) return { ok: true };
    const charged = chargeQuotas([
      { map: _appDay, key: appName, windowMs: DAY_MS, limit: APP_DAILY_LIMIT, n: 1 },
      { map: _visitorDay, key: `install:${installId}`, windowMs: DAY_MS, limit: VISITOR_DAILY_LIMIT, n: 1 },
    ]);
    if (!charged.ok) return sendThrottled(reply, charged.retryAfterSec);
    const now = Math.floor(Date.now() / 1000);
    const seeds = sanitizeSeeds(b.seeds);

    await dbRun(
      `INSERT INTO app_installs (
         install_id, app, app_version, platform, os_release, arch, cpu_count,
         total_mem_mb, node_version, electron_version, install_channel, locale,
         timezone, env, seeds, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(install_id) DO UPDATE SET
         app              = excluded.app,
         app_version      = excluded.app_version,
         platform         = excluded.platform,
         os_release       = excluded.os_release,
         arch             = excluded.arch,
         cpu_count        = excluded.cpu_count,
         total_mem_mb     = excluded.total_mem_mb,
         node_version     = excluded.node_version,
         electron_version = excluded.electron_version,
         install_channel  = excluded.install_channel,
         locale           = excluded.locale,
         timezone         = excluded.timezone,
         env              = excluded.env,
         seeds            = excluded.seeds,
         last_seen_at     = excluded.last_seen_at,
         seen_count       = app_installs.seen_count + 1`,
      installId,
      appName,
      clamp(b.app_version, 20),
      clamp(b.platform, 20),
      clamp(b.os_release, 80),
      clamp(b.arch, 20),
      clampInt(b.cpu_count, 4096),
      clampInt(b.total_mem_mb, 8_388_608),
      clamp(b.node_version, 20),
      clamp(b.electron_version, 20),
      clamp(b.install_channel, 20),
      clamp(b.locale, 20),
      clamp(b.timezone, 60),
      envOf(b),
      seeds ? JSON.stringify(seeds) : null,
      now,
      now,
    );

    return { ok: true };
  });
}
