#!/usr/bin/env tsx
/**
 * Bilko's one model call site: every `claude -p` run goes through Session Manager's Task API
 * so its spend lands in SM's Task ledger (Portfolio RULE-17).
 *
 * Usage:
 *   npx tsx scripts/claude-task.ts --pipeline <p> --step <s> --timeout <sec> \
 *     [--cwd <dir>] -- -p <prompt> --model <model> --effort <e> [--output-format text|json|stream-json] \
 *     [--dangerously-skip-permissions] [--tools <list>] [--allowedTools <list>] [--max-turns <n>]
 *
 * - No (or an empty) --model after `--`: exit 2 before anything is called.
 * - SM reachable: POST /admin/tasks (discovery file ~/.claude/session-manager/admin-api.json,
 *   override BILKO_SM_ADMIN_API) with the pinned model and effort; no agent persona.
 * - SM unreachable, or 404 unknownRoute: run claude directly and append an import record to the
 *   spool (data/sm-task-spool.jsonl, override BILKO_SM_TASK_SPOOL). A later SM run flushes it
 *   through POST /admin/tasks/import. Every other SM refusal is an error; it is never bypassed.
 * Exit: the run's exit code (0 ok), 124 timeout, 1 SM refusal / spawn failure, 2 bad arguments.
 * Contract: session-manager-operations/architecture/tasks.md in the session-manager repo.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SLOT_WAIT_SEC = 600; // batch priority
const MAX_TIMEOUT_SEC = 3600;
const HTTP_SLACK_SEC = 60;
const MAX_RECORDS = 500;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const BATCH = 100;
const MAX_TEXT_BYTES = 1024 * 1024;
const LABEL_MAX = 200;

export class UsageError extends Error {}

export interface TaskArgs {
  pipeline: string;
  step: string;
  timeoutSec: number;
  cwd: string;
  claudeArgv: string[];
  prompt: string;
  model: string;
  effort: string;
  runtime: Record<string, unknown>;
}

const ARITY: Record<string, number> = {
  '-p': 0,
  '--print': 0,
  '--model': 1,
  '--effort': 1,
  '--output-format': 1,
  '--dangerously-skip-permissions': 0,
  '--tools': 1,
  '--allowedTools': 1,
  '--max-turns': 1,
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const toolList = (v: string) => v.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);

export function parseArgs(argv: string[]): TaskArgs {
  const sep = argv.indexOf('--');
  if (sep < 0) throw new UsageError('missing `--` before the claude arguments');
  const own = argv.slice(0, sep);
  const claudeArgv = argv.slice(sep + 1);
  const opts: Record<string, string> = {};
  for (let i = 0; i < own.length; i += 2) {
    const k = own[i];
    if (!['--pipeline', '--step', '--timeout', '--cwd'].includes(k)) throw new UsageError(`unknown option ${k}`);
    if (i + 1 >= own.length) throw new UsageError(`${k} needs a value`);
    opts[k] = own[i + 1];
  }

  let prompt: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  const runtime: Record<string, unknown> = { outputFormat: 'text' };
  for (let i = 0; i < claudeArgv.length; i++) {
    const tok = claudeArgv[i];
    if (!(tok in ARITY)) throw new UsageError(`claude flag ${tok} has no Task mapping`);
    let value: string | undefined;
    if (ARITY[tok] === 1) {
      if (i + 1 >= claudeArgv.length) throw new UsageError(`${tok} needs a value`);
      value = claudeArgv[++i];
    }
    switch (tok) {
      case '-p':
      case '--print':
        if (i + 1 < claudeArgv.length && !claudeArgv[i + 1].startsWith('-')) prompt = claudeArgv[++i];
        break;
      case '--model': model = value; break;
      case '--effort': effort = value; break;
      case '--output-format':
        if (!['text', 'json', 'stream-json'].includes(value!)) throw new UsageError(`--output-format ${value} is not supported`);
        runtime.outputFormat = value;
        break;
      case '--dangerously-skip-permissions': runtime.skipPermissions = true; break;
      case '--tools': runtime.tools = toolList(value!); break;
      case '--allowedTools': runtime.allowedTools = toolList(value!); break;
      case '--max-turns': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 200) throw new UsageError('--max-turns must be 1-200');
        runtime.maxTurns = n;
        break;
      }
    }
  }
  // Checked first among the claude flags' meanings: an unpinned call never runs (core rule).
  if (!model || !model.trim()) throw new UsageError('--model is required and must not be empty');
  // SM refuses model without effort (400), so require it here instead of failing at SM.
  if (!effort || !EFFORTS.includes(effort)) throw new UsageError(`--effort is required, one of ${EFFORTS.join('/')}`);
  if (!prompt) throw new UsageError('no prompt: pass -p <prompt>');
  for (const k of ['--pipeline', '--step']) {
    const v = opts[k];
    if (!v || v.length > LABEL_MAX) throw new UsageError(`${k} must be 1-${LABEL_MAX} chars`);
  }
  const timeoutSec = Number(opts['--timeout'] ?? 600);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) {
    throw new UsageError(`--timeout must be an integer 1-${MAX_TIMEOUT_SEC}`);
  }
  const cwd = resolve(opts['--cwd'] ?? process.cwd());
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new UsageError(`--cwd ${cwd} is not a directory`);
  runtime.cwd = cwd;
  return {
    pipeline: opts['--pipeline'], step: opts['--step'], timeoutSec, cwd,
    claudeArgv, prompt, model, effort, runtime,
  };
}

export function buildTaskBody(a: TaskArgs): Record<string, unknown> {
  const body: Record<string, unknown> = {
    cwd: REPO_ROOT,
    model: a.model,
    effort: a.effort,
    missionId: `${a.pipeline}/${a.step}`.slice(0, LABEL_MAX),
    prompt: a.prompt,
    timeoutSec: a.timeoutSec,
    slotWaitSec: SLOT_WAIT_SEC,
    priority: 'batch',
    caller: { pipeline: a.pipeline, step: a.step, attempt: 0 },
    runtime: a.runtime,
  };
  return body;
}

// ── SM discovery + HTTP ──────────────────────────────────────────────────────

interface SmInfo { port: number; token: string }

function discover(): SmInfo | null {
  const path = process.env.BILKO_SM_ADMIN_API || join(homedir(), '.claude', 'session-manager', 'admin-api.json');
  try {
    const d = JSON.parse(readFileSync(path, 'utf8'));
    if (!d || typeof d !== 'object') return null;
    if (!Number.isInteger(d.port) || d.port <= 0 || d.port >= 65536) return null;
    if (typeof d.token !== 'string' || !d.token) return null;
    return { port: d.port, token: d.token };
  } catch {
    return null;
  }
}

export class SmUnreachable extends Error {}

type Reply = { status: number; body: Record<string, unknown> };

async function send(info: SmInfo, path: string, payload: unknown, timeoutMs: number): Promise<Reply | 'conn'> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`Session Manager did not answer ${path} in time`);
    return 'conn';
  }
  let body: unknown = {};
  try {
    const text = await res.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  return { status: res.status, body: body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {} };
}

/** One call; re-reads the discovery file once after a connection error or 401 (SM restarted). */
async function call(path: string, payload: unknown, timeoutMs: number): Promise<Reply> {
  let info = discover();
  if (!info) throw new SmUnreachable('Session Manager admin-api.json is missing or unreadable');
  let r = await send(info, path, payload, timeoutMs);
  if (r !== 'conn' && r.status !== 401) return r;
  info = discover();
  if (!info) throw new SmUnreachable('Session Manager admin-api.json is missing or unreadable');
  r = await send(info, path, payload, timeoutMs);
  if (r === 'conn') throw new SmUnreachable(`cannot connect to Session Manager on 127.0.0.1:${info.port}`);
  return r;
}

export const isUnknownRoute = (r: Reply) => r.status === 404 && 'unknownRoute' in r.body;

// ── spool ────────────────────────────────────────────────────────────────────

const spoolPath = () => process.env.BILKO_SM_TASK_SPOOL || join(REPO_ROOT, 'data', 'sm-task-spool.jsonl');

function cut(text: string): string {
  const raw = Buffer.from(text, 'utf8');
  return raw.length <= MAX_TEXT_BYTES ? text : raw.subarray(0, MAX_TEXT_BYTES).toString('utf8').replace(/�$/, '');
}

function readSpool(): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(spoolPath(), 'utf8');
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch {
      /* drop an unparseable line */
    }
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  return out.filter((r) => Date.parse(String(r.startedAt)) >= cutoff).slice(-MAX_RECORDS);
}

function rewriteSpool(records: Record<string, unknown>[]): void {
  const path = spoolPath();
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, records.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
  renameSync(tmp, path);
}

export function appendSpool(record: Record<string, unknown>): void {
  const path = spoolPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600 });
}

/** Posts up to 100 spooled records to /admin/tasks/import; removes them when SM answers 200. */
export async function flushSpool(): Promise<number> {
  const batch = readSpool().slice(0, BATCH);
  if (!batch.length) return 0;
  let r: Reply;
  try {
    r = await call('/admin/tasks/import', { cwd: REPO_ROOT, records: batch }, 60_000);
  } catch {
    return 0;
  }
  if (r.status !== 200) {
    process.stderr.write(`[claude-task] spool import answered HTTP ${r.status}; keeping records\n`);
    return 0;
  }
  const done = new Set(batch.map((b) => b.importId));
  const current = readSpool();
  const keep = current.filter((c) => !done.has(c.importId));
  rewriteSpool(keep);
  return current.length - keep.length;
}

// ── runs ─────────────────────────────────────────────────────────────────────

/** Runs claude directly (stdout to stdout, stderr to stderr), then spools an import record. */
async function runDirect(a: TaskArgs, reason: string): Promise<number> {
  process.stderr.write(`[claude-task] ${reason}; running claude directly and spooling the run\n`);
  const startedAt = new Date();
  const t0 = Date.now();
  let output = '';
  const { code, status } = await new Promise<{ code: number | null; status: string }>((done) => {
    const child = spawn('claude', a.claudeArgv, {
      cwd: a.cwd,
      stdio: ['ignore', 'pipe', 'inherit'],
      detached: true, // own process group, so a timeout kills claude's children too
    });
    const killGroup = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    process.once('SIGTERM', () => {
      killGroup();
      process.exit(143);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, a.timeoutSec * 1000);
    child.stdout.on('data', (d: Buffer) => {
      process.stdout.write(d);
      if (output.length < MAX_TEXT_BYTES * 2) output += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      done({ code: null, status: 'spawn_failed' });
    });
    child.on('close', (c) => {
      clearTimeout(timer);
      if (timedOut) done({ code: null, status: 'timeout' });
      else done({ code: c ?? 1, status: c === 0 ? 'ok' : 'error' });
    });
  });
  try {
    const rec: Record<string, unknown> = {
      importId: `bilko-${a.pipeline}-${a.step}`.slice(0, 160) + `-${randomUUID()}`,
      model: a.model,
      effort: a.effort,
      missionId: `${a.pipeline}/${a.step}`.slice(0, LABEL_MAX),
      caller: { pipeline: a.pipeline, step: a.step, attempt: 0 },
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - t0,
      status,
      exitCode: code,
      prompt: cut(a.prompt),
      output: cut(output),
    };
    appendSpool(rec);
  } catch (e) {
    process.stderr.write(`[claude-task] spool append failed: ${(e as Error).message}\n`);
  }
  if (status === 'timeout') return 124;
  if (status === 'spawn_failed') {
    process.stderr.write('[claude-task] claude could not be spawned\n');
    return 127;
  }
  return code ?? 1;
}

export async function runTask(a: TaskArgs): Promise<number> {
  const body = buildTaskBody(a);
  let r: Reply;
  try {
    r = await call('/admin/tasks', body, (SLOT_WAIT_SEC + a.timeoutSec + HTTP_SLACK_SEC) * 1000);
  } catch (e) {
    if (e instanceof SmUnreachable) return runDirect(a, e.message);
    process.stderr.write(`[claude-task] error: ${(e as Error).message}\n`);
    return 1;
  }
  if (isUnknownRoute(r)) return runDirect(a, 'Session Manager has no Tasks route');
  if (r.status === 200) await flushSpool();
  const b = r.body;
  const stdout = typeof b.stdout === 'string' ? b.stdout : '';
  if (r.status !== 200) {
    process.stderr.write(`[claude-task] Session Manager refused the task: ${String(b.error ?? 'unknown_error')}${b.hint ? `: ${String(b.hint)}` : ''} (HTTP ${r.status})\n`);
    return 1;
  }
  if (typeof b.model === 'string' && b.model !== a.model) {
    process.stderr.write(`[claude-task] warning: the task ran ${b.model}, not the pinned ${a.model}\n`);
  }
  if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : stdout + '\n');
  const exitCode = typeof b.exitCode === 'number' ? b.exitCode : null;
  switch (b.status) {
    case 'ok': return exitCode ?? 0;
    case 'error':
    case 'rate_limited': return exitCode || 1;
    case 'timeout': return 124;
    case 'spawn_failed':
      process.stderr.write(`[claude-task] task spawn_failed: ${String(b.stderrTail ?? b.error ?? '')}\n`);
      return 1;
    default:
      process.stderr.write(`[claude-task] unknown task status ${String(b.status)}\n`);
      return 1;
  }
}

async function main(): Promise<number> {
  let a: TaskArgs;
  try {
    a = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[claude-task] error: ${(e as Error).message}\n`);
    return 2;
  }
  return runTask(a);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => {
    process.stderr.write(`[claude-task] error: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
