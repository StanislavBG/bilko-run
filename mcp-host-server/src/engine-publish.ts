/**
 * Publishes one app engine version to bilko.run: pins and checks it in a separate host checkout,
 * pushes, waits until the live host runs it, and puts the earlier version back if it does not
 * become healthy.
 *
 * Engines run inside the bilko.run server process, so the tree that reaches main is always the
 * exact tree that was checked. Pure of the MCP SDK. Progress goes to onProgress and stderr only:
 * stdout is the MCP transport.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { RegistryProject } from './contract/registry.js';
import { ENGINES, checkHost, currentPin, pinEngine, type Engine } from './engine-pin.js';
import { assertCallerOwnsSlug } from './ownership.js';
import { withPublishCheckout, type LocalMainSync } from './publish-checkout.js';

const exec = promisify(execFile);

export interface PublishEngineInput {
  slug: string;
  callerRepoPath: string;
  version: string;
}

export interface PublishEngineDeps {
  hostRoot: string;
  baseUrl: string;
  projects: () => Promise<RegistryProject[]>;
  /** Default ~/.local/state/bilko-host/engine-checkout. Never the page-publish checkout. */
  checkoutDir?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pin?: (root: string, slug: string, version: string) => Promise<{ previous: string; changed: boolean }>;
  check?: (root: string, slug: string) => Promise<void>;
  currentPin?: (root: string, slug: string) => Promise<string>;
  onProgress?: (message: string) => void;
}

export interface PublishEngineResult {
  ok: boolean;
  text: string;
}

/** The part of an MCP tool handler's second argument that progress needs. */
export interface ProgressRequest {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: {
    method: 'notifications/progress';
    params: { progressToken: string | number; progress: number; message: string };
  }) => Promise<void>;
}

/** An onProgress that sends MCP progress notifications, or undefined when the client wants none. */
export function progressForwarder({ _meta, sendNotification }: ProgressRequest): PublishEngineDeps['onProgress'] {
  const progressToken = _meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let progress = 0;
  return (message) => {
    progress += 1;
    // Not awaited, and a failure is dropped: a client that went away must not stop a publish halfway.
    sendNotification({ method: 'notifications/progress', params: { progressToken, progress, message } }).catch(() => {});
  };
}

const PIN_FILES = ['package.json', 'pnpm-lock.yaml'];
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const REQUEST_TIMEOUT_MS = 5 * SECOND_MS;
const VERSION_POLL_MS = 10 * SECOND_MS;
const VERSION_WAIT_MS = 15 * MINUTE_MS;
const HEALTH_POLL_MS = 5 * SECOND_MS;
const HEALTH_WAIT_MS = 2 * MINUTE_MS;
const HEALTHY_IN_A_ROW = 3;
// Under a minute, so a late timer still reports at least once a minute.
const HEARTBEAT_MS = 50 * SECOND_MS;
const CHECKOUT_LOCK_TIMEOUT_MS = 60 * MINUTE_MS;
const GIT_TIMEOUT_MS = 2 * MINUTE_MS;
const MAX_ATTEMPTS = 3;
const LEFTOVER_POLL_MS = 100;
const LEFTOVER_WAIT_MS = 5 * SECOND_MS;

type Stage = 'preconditions' | 'pin' | 'checks' | 'push' | 'version wait' | 'health' | 'rollback';

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'engine-publish-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- The run lock ---------------------------------------------------------------------------

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Ids of the other processes whose current directory is `root` (a real path) or inside it. */
async function processesIn(root: string, procDir: string): Promise<number[]> {
  const entries = await readdir(procDir).catch(() => [] as string[]);
  const found = await Promise.all(
    entries.map(async (name) => {
      if (!/^[1-9]\d*$/.test(name) || Number(name) === process.pid) return [];
      // Fails for another user's process and for one that has ended, also when nobody reaped it yet.
      const link = await readlink(join(procDir, name, 'cwd')).catch(() => '');
      const cwd = link.replace(/ \(deleted\)$/, '');
      return cwd === root || cwd.startsWith(root + sep) ? [Number(name)] : [];
    }),
  );
  return found.flat();
}

/**
 * Kills what a dead publish left running in the checkout: the children of its checks have their
 * own process groups and outlive it. Returns once they have ended, or after LEFTOVER_WAIT_MS.
 * Never throws; what cannot be read or killed is skipped.
 */
export async function stopLeftoverProcesses(checkoutDir: string, procDir = '/proc'): Promise<void> {
  const dir = resolve(checkoutDir);
  // A process can outlive the checkout folder itself, so a missing one is found through its parent.
  const root = await realpath(dir)
    .catch(async () => join(await realpath(dirname(dir)), basename(dir)))
    .catch(() => undefined);
  if (root === undefined) return;

  const seen = new Set<number>();
  const deadline = performance.now() + LEFTOVER_WAIT_MS;
  let running: number[];
  // Looks again every time, so a child started just before its parent was killed is found too.
  while ((running = await processesIn(root, procDir)).length > 0 && performance.now() < deadline) {
    for (const pid of running) {
      seen.add(pid);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone, or not ours to stop.
      }
    }
    await delay(LEFTOVER_POLL_MS);
  }
  if (seen.size === 0) return;
  const stopped = [...seen].filter((pid) => !running.includes(pid)).length;
  const left = running.length > 0 ? `; ${running.length} leftover process(es) still running, continuing` : '';
  console.error(`[publish_engine] stopped ${stopped} leftover process(es) in ${root}${left}`);
}

/**
 * Takes the lock: a directory holding one file named after the owner's process id. The directory
 * is built elsewhere and renamed into place, which fails while another owner's file is in it, so
 * there is never a moment where the lock exists without an owner or two callers both get it.
 * Returns what blocks it, or a function that releases it.
 */
async function takeRunLock(checkoutDir: string): Promise<{ blockedBy: string } | { release: () => Promise<void> }> {
  const lockDir = `${checkoutDir}.run-lock`;
  await mkdir(dirname(lockDir), { recursive: true });
  const ownerFile = String(process.pid);
  const staged = await mkdtemp(`${lockDir}-`);
  try {
    await writeFile(join(staged, ownerFile), '', 'utf8');
    let tookOver = false;
    let foundDeadOwner = false;
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(staged, lockDir);
        break;
      } catch (e: unknown) {
        const { code } = e as NodeJS.ErrnoException;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw e;
      }
      const owners = await readdir(lockDir).catch(() => [] as string[]);
      const live = owners.find((name) => !/^[1-9]\d*$/.test(name) || isAlive(Number(name)));
      if (live !== undefined || attempt === MAX_ATTEMPTS) {
        return { blockedBy: `process ${live ?? 'unknown'}, lock ${lockDir}` };
      }
      // Removes only the dead owner's file: a new owner's file in the same directory survives.
      for (const name of owners) await unlink(join(lockDir, name)).catch(() => {});
      tookOver = true;
      if (owners.length > 0) foundDeadOwner = true;
    }
    if (foundDeadOwner) await stopLeftoverProcesses(checkoutDir);
    // The dead run may have been inside withPublishCheckout; nobody else uses this checkout.
    if (tookOver) await rm(`${checkoutDir}.lock`, { recursive: true, force: true });
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
  return {
    release: async () => {
      await unlink(join(lockDir, ownerFile)).catch(() => {});
      await rmdir(lockDir).catch(() => {});
    },
  };
}

// --- The live host --------------------------------------------------------------------------

type EngineAnswer = { version: string } | { problem: string };

interface LiveHost {
  /** The engine version GET /api/health reports, or why it reports none. */
  engineVersion(): Promise<EngineAnswer>;
  /** undefined when the engine's healthPath answers a healthy status, else what it answered. */
  appProblem(): Promise<string | undefined>;
  /** undefined once the host runs `version`, else the failure after the time limit. */
  waitForVersion(version: string): Promise<string | undefined>;
  /** undefined after enough healthy answers in a row, else the failure after the time limit. */
  waitForHealth(): Promise<string | undefined>;
}

function liveHost(slug: string, engine: Engine, deps: PublishEngineDeps): LiveHost {
  const base = deps.baseUrl.replace(/\/+$/, '');
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const get = (path: string): Promise<Response> =>
    fetchFn(`${base}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

  /** Calls `attempt` until it returns true; false when the next try would be past the limit. */
  const poll = async (everyMs: number, limitMs: number, attempt: () => Promise<boolean>): Promise<boolean> => {
    const deadline = now() + limitMs;
    for (;;) {
      if (await attempt()) return true;
      if (now() + everyMs > deadline) return false;
      await sleep(everyMs);
    }
  };

  const engineVersion = async (): Promise<EngineAnswer> => {
    const url = `${base}/api/health`;
    let body: unknown;
    try {
      const res = await get('/api/health');
      if (res.status !== 200) {
        await res.body?.cancel();
        return { problem: `${url} answered ${res.status}` };
      }
      body = JSON.parse(await res.text());
    } catch (e: unknown) {
      if (e instanceof SyntaxError) return { problem: `${url} did not answer JSON` };
      return { problem: `${url} is unreachable: ${errorText(e)}` };
    }
    const engines = (body as { engines?: unknown } | null)?.engines;
    if (typeof engines !== 'object' || engines === null) return { problem: `${url} has no \`engines\` field` };
    const version = (engines as Record<string, unknown>)[slug];
    if (typeof version === 'string' && version) return { version };
    return { problem: `${url}: engines.${slug} is ${version === undefined ? 'missing' : JSON.stringify(version)}` };
  };

  const appProblem = async (): Promise<string | undefined> => {
    try {
      const res = await get(engine.healthPath);
      await res.body?.cancel();
      return engine.healthyStatuses.includes(res.status) ? undefined : `${engine.healthPath} answered ${res.status}`;
    } catch (e: unknown) {
      return `${engine.healthPath} gave no answer: ${errorText(e)}`;
    }
  };

  return {
    engineVersion,
    appProblem,
    waitForVersion: async (version) => {
      let last = '';
      const found = await poll(VERSION_POLL_MS, VERSION_WAIT_MS, async () => {
        const answer = await engineVersion();
        last = 'version' in answer ? `it runs ${answer.version}` : answer.problem;
        return 'version' in answer && answer.version === version;
      });
      if (found) return undefined;
      return `${base} did not run ${slug} ${version} within ${VERSION_WAIT_MS / MINUTE_MS} minutes (${last})`;
    },
    waitForHealth: async () => {
      let streak = 0;
      let last = '';
      const healthy = await poll(HEALTH_POLL_MS, HEALTH_WAIT_MS, async () => {
        const problem = await appProblem();
        if (problem) last = problem;
        streak = problem ? 0 : streak + 1;
        return streak >= HEALTHY_IN_A_ROW;
      });
      if (healthy) return undefined;
      const limit = `${HEALTHY_IN_A_ROW} healthy answers in a row within ${HEALTH_WAIT_MS / MINUTE_MS} minutes`;
      return `the app did not give ${limit}${last ? ` (last problem: ${last})` : ''}`;
    },
  };
}

// --- The publish ----------------------------------------------------------------------------

/** The engine commit on main, and the version to go back to if it turns out bad. */
interface EngineCommit {
  sha: string;
  previous: string;
}

type RollbackOutcome =
  | { kind: 'done'; version: string }
  /** main was deliberately not changed. */
  | { kind: 'left'; reason: string }
  | { kind: 'failed'; error: string };

interface Context {
  slug: string;
  version: string;
  hostRoot: string;
  checkoutDir: string;
  live: LiveHost;
  pin: NonNullable<PublishEngineDeps['pin']>;
  check: NonNullable<PublishEngineDeps['check']>;
  currentPin: NonNullable<PublishEngineDeps['currentPin']>;
  stage: (stage: Stage, detail: string) => void;
}

const engineSubject = (slug: string, version: string): string => `engine: ${slug} ${version}`;

function localMainNote(localMain: LocalMainSync | undefined): string[] {
  return localMain && !localMain.synced ? [`note: the host's local main was not caught up: ${localMain.detail}`] : [];
}

type PushOutcome =
  | { kind: 'pushed'; commit: EngineCommit; notes: string[] }
  | { kind: 'already-on-main' }
  | { kind: 'refused'; text: string };

/**
 * What the checks changed in the checkout, as readable lines; empty when nothing did. They run the
 * engine's own code, which must not get anything but its own pin onto main.
 *
 * Limit: this catches edits to the two pin files and new commits. It is not a sandbox: git hooks
 * or processes left behind by a check are not covered.
 */
async function changesSincePin(root: string, pinTexts: string[], base: string): Promise<string[]> {
  const changes: string[] = [];
  for (const [i, file] of PIN_FILES.entries()) {
    try {
      if ((await readFile(join(root, file), 'utf8')) !== pinTexts[i]) changes.push(`${file} was edited`);
    } catch (e: unknown) {
      changes.push(`${file} can no longer be read (${errorText(e)})`);
    }
  }
  const head = await git(root, 'rev-parse', 'HEAD');
  if (head !== base) changes.push(`HEAD moved from ${base} to ${head}`);
  return changes;
}

/** Pins, checks and pushes. Starts over from the new main when main moved during the checks. */
async function pinCheckPush(ctx: Context): Promise<PushOutcome> {
  const { slug, version, checkoutDir } = ctx;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const again = attempt === 1 ? '' : ` (main moved, attempt ${attempt} of ${MAX_ATTEMPTS})`;
    let step: 'pin' | 'checks' | 'push' = 'pin';
    let base = '';
    let previous = '';
    const outcome = await withPublishCheckout(
      { hostRoot: ctx.hostRoot, checkoutDir, lockTimeoutMs: CHECKOUT_LOCK_TIMEOUT_MS, noRebase: true },
      async (root) => {
        ctx.stage('pin', `setting ${slug} to ${version}${again}`);
        base = await git(root, 'rev-parse', 'HEAD');
        const pinned = await ctx.pin(root, slug, version);
        previous = pinned.previous;
        const message = engineSubject(slug, version);
        if (!pinned.changed) return { result: undefined, paths: [], message };
        const pinTexts = await Promise.all(PIN_FILES.map((file) => readFile(join(root, file), 'utf8')));
        step = 'checks';
        ctx.stage('checks', `building and testing the host with ${slug} ${version}`);
        await ctx.check(root, slug);
        const changes = await changesSincePin(root, pinTexts, base);
        if (changes.length > 0) throw new Error(`changed during the checks: ${changes.join('; ')}`);
        step = 'push';
        ctx.stage('push', `pushing ${message}`);
        return { result: undefined, paths: PIN_FILES, message };
      },
    );
    if (outcome.ok) {
      if (!outcome.committed || !outcome.sha) return { kind: 'already-on-main' };
      return { kind: 'pushed', commit: { sha: outcome.sha, previous }, notes: localMainNote(outcome.localMain) };
    }
    if (outcome.stage === 'lock' || outcome.stage === 'sync') {
      return { kind: 'refused', text: `could not prepare the engine checkout; nothing was pushed.\n${outcome.error}` };
    }
    if (outcome.stage === 'commit') {
      return { kind: 'refused', text: `${step} failed; nothing was pushed.\n${outcome.error}` };
    }

    // A rejected push. Our commit is still the checkout's HEAD, so main itself tells what happened.
    let head: string;
    let tip: string;
    let landed: boolean;
    try {
      await git(checkoutDir, 'fetch', 'origin', 'main');
      head = await git(checkoutDir, 'rev-parse', 'HEAD');
      tip = await git(checkoutDir, 'rev-parse', 'FETCH_HEAD');
      landed = (await git(checkoutDir, 'merge-base', head, tip)) === head;
    } catch (e: unknown) {
      const unknown = 'push failed, and main could not be read to see whether it landed; call again to find out.';
      return { kind: 'refused', text: `${unknown}\n${outcome.error}\n${errorText(e)}` };
    }
    if (landed) return { kind: 'pushed', commit: { sha: head, previous }, notes: [] };
    if (tip === base) return { kind: 'refused', text: `push failed; nothing was pushed.\n${outcome.error}` };
  }
  return { kind: 'refused', text: `main moved during the checks ${MAX_ATTEMPTS} times; nothing was pushed. Try again later.` };
}

/**
 * The engine commit to undo on a repeat call, or why there is none. Only the newest commit that
 * touched package.json qualifies, so a later change by someone else is never undone.
 */
async function findEngineCommit(ctx: Context, root: string): Promise<EngineCommit | { reason: string }> {
  const [sha, subject] = (await git(root, 'log', '-1', '--format=%H%n%s', '--', 'package.json')).split('\n');
  const wanted = engineSubject(ctx.slug, ctx.version);
  if (subject !== wanted) {
    return { reason: `the newest commit that touched package.json is "${subject}", not "${wanted}"` };
  }
  const previous = await withTempDir(async (dir) => {
    for (const file of PIN_FILES) await writeFile(join(dir, file), `${await git(root, 'show', `${sha}^:${file}`)}\n`, 'utf8');
    return ctx.currentPin(dir, ctx.slug);
  });
  return { sha, previous };
}

/** Puts the earlier version in the checkout's package.json and pnpm-lock.yaml. */
async function undoPin(ctx: Context, root: string, commit: EngineCommit): Promise<void> {
  const undone = await withTempDir(async (dir) => {
    const patch = join(dir, 'engine.patch');
    // Fixed prefixes, so the user's git config cannot make a patch that `git apply` cannot read.
    const format = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
    await git(root, 'diff', ...format, `--output=${patch}`, `${commit.sha}^`, commit.sha, '--', ...PIN_FILES);
    await git(root, 'apply', '-R', patch);
    // main may have pinned another version than the live host ran; the one that ran is the goal.
    return (await ctx.currentPin(root, ctx.slug)) === commit.previous;
  }).catch(() => false);
  if (undone) return;
  await git(root, 'checkout', 'HEAD', '--', ...PIN_FILES);
  await ctx.pin(root, ctx.slug, commit.previous);
}

/** Undoes the engine commit on main and waits for the earlier version. Never throws. */
async function rollBack(ctx: Context, pushed: EngineCommit | undefined): Promise<RollbackOutcome> {
  const { slug, version } = ctx;
  ctx.stage('rollback', `${slug} ${version} failed; putting the earlier version back`);
  let commit = pushed;
  let error = '';
  try {
    // A push can fail because main changed the same lines; a fresh look at main settles that.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const outcome = await withPublishCheckout<{ leave?: string }>(
        { hostRoot: ctx.hostRoot, checkoutDir: ctx.checkoutDir, lockTimeoutMs: CHECKOUT_LOCK_TIMEOUT_MS },
        async (root) => {
          // A conflicting rebase from an earlier push leaves its state behind; fails when there is none.
          await git(root, 'rebase', '--quit').catch(() => {});
          const pinned = await ctx.currentPin(root, slug);
          if (pinned !== version) {
            // Our own rollback push can land and still be reported as failed.
            const ours = attempt > 1 && pinned === commit?.previous;
            return { result: ours ? {} : { leave: `main now pins ${pinned}` }, paths: [], message: '' };
          }
          if (!commit) {
            const found = await findEngineCommit(ctx, root);
            if ('reason' in found) return { result: { leave: found.reason }, paths: [], message: '' };
            commit = found;
          }
          await undoPin(ctx, root, commit);
          return { result: {}, paths: PIN_FILES, message: `engine: roll back ${slug} to ${commit.previous}` };
        },
      );
      if (outcome.ok) {
        if (outcome.result.leave) return { kind: 'left', reason: outcome.result.leave };
        if (!commit) throw new Error('no engine commit to undo');
        ctx.stage('rollback', `waiting for ${slug} ${commit.previous}`);
        const problem = await ctx.live.waitForVersion(commit.previous);
        if (problem) return { kind: 'failed', error: `main pins ${commit.previous} again, but ${problem}` };
        return { kind: 'done', version: commit.previous };
      }
      error = outcome.error;
      if (outcome.stage !== 'push') break;
    }
  } catch (e: unknown) {
    error = errorText(e);
  }
  return { kind: 'failed', error: `main may still pin ${slug} ${version}; put the earlier version back by hand.\n${error}` };
}

async function publishUnderRunLock(ctx: Context): Promise<PublishEngineResult> {
  const { slug, version, live } = ctx;
  ctx.stage('preconditions', `reading the live host before publishing ${slug} ${version}`);
  const before = await live.engineVersion();
  if ('problem' in before) return { ok: false, text: `refused, nothing was pushed: ${before.problem}` };
  // Not a reason to refuse: a fix for a broken engine must be publishable.
  const problemBefore = await live.appProblem();

  const push = await pinCheckPush(ctx);
  if (push.kind === 'refused') return { ok: false, text: push.text };
  let commit: EngineCommit | undefined;
  let notes: string[] = [];
  if (push.kind === 'pushed') {
    notes = push.notes;
    // The host can already run `version` when main had been moved off it; then main's pin is the
    // earlier one.
    const previous = before.version === version ? push.commit.previous : before.version;
    commit = { sha: push.commit.sha, previous };
  }

  ctx.stage('version wait', `waiting for the live host to run ${slug} ${version}`);
  let failure = await live.waitForVersion(version);
  if (!failure) {
    ctx.stage('health', `checking that ${slug} ${version} is healthy`);
    failure = await live.waitForHealth();
  }
  if (!failure) {
    const source = commit ? `commit: ${commit.sha}` : `no new commit: main already pinned ${version}`;
    return { ok: true, text: [`live: ${slug} ${version}`, source, ...notes].join('\n') };
  }

  const rollback = await rollBack(ctx, commit);
  const after = await live.engineVersion();
  const lines = [`${slug} ${version} failed its live check: ${failure}`];
  if (problemBefore) lines.push(`The app was already failing before this publish: ${problemBefore}.`);
  if (rollback.kind === 'failed') lines.unshift(`ROLLBACK FAILED: ${rollback.error}`);
  if (rollback.kind === 'left') lines.push(`Not rolled back, main was left alone: ${rollback.reason}.`);
  if (rollback.kind === 'done') lines.push(`Rolled back to ${rollback.version}.`);
  lines.push(`Live now: ${'version' in after ? after.version : `unknown (${after.problem})`}`, ...notes);
  return { ok: false, text: lines.join('\n') };
}

/** Expected failures come back as ok: false; this never throws. */
export async function publishEngine(input: PublishEngineInput, deps: PublishEngineDeps): Promise<PublishEngineResult> {
  const { slug, callerRepoPath, version } = input;
  let release: (() => Promise<void>) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    if (!Object.hasOwn(ENGINES, slug)) {
      return { ok: false, text: `"${slug}" has no engine; apps with one: ${Object.keys(ENGINES).join(', ')}` };
    }
    const entry = (await deps.projects()).find((p) => p.slug === slug);
    if (!entry) return { ok: false, text: `slug "${slug}" not found in registry.` };
    assertCallerOwnsSlug(entry, callerRepoPath);

    const checkoutDir = deps.checkoutDir ?? resolve(homedir(), '.local/state/bilko-host/engine-checkout');
    const lock = await takeRunLock(checkoutDir);
    if ('blockedBy' in lock) {
      return { ok: false, text: `another engine publish is running (${lock.blockedBy}); try again when it is done.` };
    }
    release = lock.release;

    const report = (message: string): void => {
      console.error(`[publish_engine] ${message}`);
      try {
        deps.onProgress?.(message);
      } catch {
        // A broken progress listener must not stop a publish halfway.
      }
    };
    let current: Stage = 'preconditions';
    heartbeat = setInterval(() => report(`${current}: still running`), HEARTBEAT_MS);

    return await publishUnderRunLock({
      slug,
      version,
      hostRoot: deps.hostRoot,
      checkoutDir,
      live: liveHost(slug, ENGINES[slug], deps),
      pin: deps.pin ?? pinEngine,
      check: deps.check ?? checkHost,
      currentPin: deps.currentPin ?? currentPin,
      stage: (stage, detail) => {
        current = stage;
        report(`${stage}: ${detail}`);
      },
    });
  } catch (e: unknown) {
    return { ok: false, text: errorText(e) };
  } finally {
    clearInterval(heartbeat);
    await release?.();
  }
}
