import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  progressForwarder,
  publishEngine,
  stopLeftoverProcesses,
  type PublishEngineDeps,
} from '../mcp-host-server/src/engine-publish.js';
import type { RegistryProject } from '../mcp-host-server/src/contract/registry.js';

const exec = promisify(execFile);

// Each test runs dozens of real git commands, which passes vitest's 5 s default on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

process.env.GIT_AUTHOR_NAME = 'Test Author';
process.env.GIT_AUTHOR_EMAIL = 'test-author@example.com';
process.env.GIT_COMMITTER_NAME = 'Test Committer';
process.env.GIT_COMMITTER_EMAIL = 'test-committer@example.com';

const DEPENDENCY = '@bilkobibitkov/livescape';
const HEALTH_PATH = '/projects/livescape/api/health';
const OLD = '0.1.3';
const NEW = '0.1.4';

// fastify is on the line right after the engine, so changing it breaks the engine diff's context.
const packageJson = (version: string, fastify = '4.0.0'): string =>
  `${JSON.stringify({ name: 'host', dependencies: { [DEPENDENCY]: version, fastify, a: '1', b: '1', c: '1', zod: '3.0.0' } }, null, 2)}\n`;
const lockfile = (version: string): string =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    `      '${DEPENDENCY}':`,
    `        specifier: ${version}`,
    `        version: ${version}`,
    '',
    'packages:',
    '',
  ].join('\n');

let tmp: string;
let origin: string;
let host: string;
let checkoutDir: string;
let appRepo: string;

let clock: number;
let progress: string[];
let calls: string[];
/** Overrides what /api/health answers. By default the host runs whatever origin's main pins. */
let healthAnswer: (() => Response | Promise<Response>) | undefined;
/** Status the engine's healthPath answers, by running version. */
let appStatus: (version: string) => number;
/** Runs once, on the first healthPath request answered by the new version. */
let onNewVersionHealth: (() => Promise<void>) | undefined;
let onSleep: (() => Promise<void>) | undefined;

const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec('git', args, { cwd })).stdout.trim();
const originGit = (...args: string[]): Promise<string> => git(origin, ...args);
const originFile = (file: string): Promise<string> => originGit('show', `main:${file}`);
const originPin = async (): Promise<string> => JSON.parse(await originFile('package.json')).dependencies[DEPENDENCY];
const subjects = async (): Promise<string[]> => (await originGit('log', '--format=%s', 'main')).split('\n');

/** Another person's push to main. */
async function pushOther(subject: string, files: Record<string, string>): Promise<void> {
  const clone = await mkdtemp(join(tmp, 'other-'));
  await git(tmp, 'clone', '-q', origin, clone);
  for (const [file, text] of Object.entries(files)) await writeFile(join(clone, file), text, 'utf8');
  await git(clone, 'add', ...Object.keys(files));
  await git(clone, 'commit', '-qm', subject);
  await git(clone, 'push', '-q', 'origin', 'main');
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

const fakeFetch = (async (url: string | URL | Request): Promise<Response> => {
  const path = String(url).replace('https://host.test', '');
  calls.push(`fetch ${path}`);
  if (path === '/api/health') return healthAnswer ? healthAnswer() : json({ engines: { livescape: await originPin() } });
  expect(path).toBe(HEALTH_PATH);
  const running = await originPin();
  const status = appStatus(running);
  if (running === NEW && onNewVersionHealth) {
    const hook = onNewVersionHealth;
    onNewVersionHealth = undefined;
    await hook();
  }
  return new Response('x', { status });
}) as typeof fetch;

const fakePin: NonNullable<PublishEngineDeps['pin']> = async (root, slug, version) => {
  calls.push(`pin ${slug} ${version}`);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const previous = pkg.dependencies[DEPENDENCY] as string;
  if (previous === version) return { previous, changed: false };
  await writeFile(join(root, 'package.json'), packageJson(version, pkg.dependencies.fastify), 'utf8');
  await writeFile(join(root, 'pnpm-lock.yaml'), lockfile(version), 'utf8');
  return { previous, changed: true };
};

const project = (slug: string): RegistryProject =>
  ({ slug, host: { kind: 'static-path', path: `/projects/${slug}/`, localPath: appRepo } }) as unknown as RegistryProject;

function publish(
  input: Partial<Parameters<typeof publishEngine>[0]> = {},
  deps: Partial<PublishEngineDeps> = {},
): ReturnType<typeof publishEngine> {
  return publishEngine(
    { slug: 'livescape', callerRepoPath: appRepo, version: NEW, ...input },
    {
      hostRoot: host,
      baseUrl: 'https://host.test/',
      projects: async () => [project('livescape')],
      checkoutDir,
      fetch: fakeFetch,
      sleep: async (ms) => {
        clock += ms;
        vi.advanceTimersByTime(ms);
        await onSleep?.();
      },
      now: () => clock,
      pin: fakePin,
      check: async () => void calls.push('check'),
      onProgress: (message) => void progress.push(message),
      ...deps,
    },
  );
}

const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

/** The run lock as an earlier publish left it, with one file per owner. */
async function leaveLock(...owners: (number | string)[]): Promise<void> {
  await mkdir(`${checkoutDir}.run-lock`, { recursive: true });
  for (const owner of owners) await writeFile(join(`${checkoutDir}.run-lock`, String(owner)), '', 'utf8');
}

const stages = (): string[] => [...new Set(progress.map((m) => m.split(':')[0]))];

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  tmp = await mkdtemp(join(tmpdir(), 'engine-publish-test-'));
  origin = join(tmp, 'origin.git');
  host = join(tmp, 'host');
  checkoutDir = join(tmp, 'state', 'engine-checkout');
  appRepo = join(tmp, 'livescape');
  await mkdir(appRepo);
  await git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(tmp, 'clone', '-q', origin, host);
  await writeFile(join(host, 'package.json'), packageJson(OLD), 'utf8');
  await writeFile(join(host, 'pnpm-lock.yaml'), lockfile(OLD), 'utf8');
  await git(host, 'add', 'package.json', 'pnpm-lock.yaml');
  await git(host, 'commit', '-qm', 'seed');
  await git(host, 'push', '-q', 'origin', 'HEAD:main');
  clock = 0;
  progress = [];
  calls = [];
  healthAnswer = undefined;
  appStatus = () => 200;
  onNewVersionHealth = undefined;
  onSleep = undefined;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

describe('publishEngine: refusals', () => {
  it.each([
    ['a slug with no engine', { slug: 'nope' }, {}, /"nope" has no engine/],
    ['a slug missing from the registry', {}, { projects: async () => [] }, /"livescape" not found in registry/],
    ['a caller that is not the owner', { callerRepoPath: '/somewhere/else' }, {}, /owned by .*caller is \/somewhere\/else/],
    ['an unreadable registry', {}, { projects: async () => Promise.reject(new Error('registry down')) }, /registry down/],
  ])('refuses %s before any git or npm command', async (_name, input, deps, message) => {
    const result = await publish(input, deps);
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(message);
    expect(calls).toEqual([]);
    expect(existsSync(checkoutDir)).toBe(false);
  });

  it.each<[string, () => Response | Promise<Response>, RegExp]>([
    ['is unreachable', () => Promise.reject(new TypeError('fetch failed')), /unreachable.*fetch failed/],
    ['answers a non-200 status', () => json({}, 503), /answered 503/],
    ['has no engines field', () => json({ ok: true }), /no `engines` field/],
    ['has a null engine', () => json({ engines: { livescape: null } }), /engines\.livescape is null/],
    ['lacks the engine', () => json({ engines: {} }), /engines\.livescape is missing/],
  ])('refuses before pushing when /api/health %s', async (_name, answer, message) => {
    healthAnswer = answer;
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(message);
    expect(calls).toEqual(['fetch /api/health']);
    expect(await subjects()).toEqual(['seed']);
  });
});

describe('publishEngine: publish', () => {
  it('pins, checks, pushes, waits for the version and three healthy answers', async () => {
    let polls = 0;
    healthAnswer = async () => {
      // First answer is the precondition; the deploy then takes 9 polls (90 s) and one bad answer.
      polls += 1;
      if (polls === 4) throw new TypeError('restarting');
      return json({ engines: { livescape: polls < 10 ? OLD : NEW } });
    };
    const answers = [200, 200, 503, 200, 200, 200];
    appStatus = () => answers.shift()!;

    const result = await publish(
      {},
      {
        check: async () => {
          calls.push('check');
          vi.advanceTimersByTime(180_000);
        },
      },
    );

    expect(result.text).toContain(`live: livescape ${NEW}`);
    expect(result.ok).toBe(true);
    expect(result.text).toContain(await originGit('rev-parse', 'main'));
    expect(answers).toEqual([]);
    expect(await subjects()).toEqual([`engine: livescape ${NEW}`, 'seed']);
    expect(await originGit('diff', '--name-only', 'main^', 'main')).toBe('package.json\npnpm-lock.yaml');
    expect(calls.filter((c) => !c.startsWith('fetch'))).toEqual([`pin livescape ${NEW}`, 'check']);
    expect(stages()).toEqual(['preconditions', 'pin', 'checks', 'push', 'version wait', 'health']);
    expect(progress.filter((m) => m.startsWith('checks:')).length).toBeGreaterThanOrEqual(4);
    expect(progress.filter((m) => m.startsWith('version wait:')).length).toBeGreaterThanOrEqual(2);
    expect(existsSync(`${checkoutDir}.run-lock`)).toBe(false);
  });

  it('leaves origin unchanged when the pin or the checks fail', async () => {
    const checks = await publish({}, { check: () => Promise.reject(new Error('pnpm build failed')) });
    expect(checks.ok).toBe(false);
    expect(checks.text).toMatch(/checks failed.*nothing was pushed.*pnpm build failed/is);
    expect(checks.text).not.toMatch(/commit/);

    const pin = await publish({}, { pin: () => Promise.reject(new Error('npm does not have it')) });
    expect(pin.ok).toBe(false);
    expect(pin.text).toMatch(/pin failed.*npm does not have it/is);
    expect(await subjects()).toEqual(['seed']);
  });

  it.each<[string, (root: string) => Promise<unknown>, RegExp]>([
    [
      'edits another dependency in package.json',
      (root) => writeFile(join(root, 'package.json'), packageJson(NEW, '6.6.6'), 'utf8'),
      /during the checks: package\.json was edited$/,
    ],
    [
      'edits pnpm-lock.yaml',
      (root) => writeFile(join(root, 'pnpm-lock.yaml'), `${lockfile(NEW)}# edited\n`, 'utf8'),
      /during the checks: pnpm-lock\.yaml was edited$/,
    ],
    [
      'deletes pnpm-lock.yaml',
      (root) => rm(join(root, 'pnpm-lock.yaml')),
      /during the checks: pnpm-lock\.yaml can no longer be read \(ENOENT/,
    ],
    [
      'makes a commit',
      (root) => git(root, 'commit', '-q', '--allow-empty', '-m', 'sneaky'),
      /during the checks: HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}$/,
    ],
  ])('pushes nothing when a check %s', async (_name, check, message) => {
    const before = await originGit('rev-parse', 'main');
    const result = await publish({}, { check: async (root) => void (await check(root)) });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/^checks failed; nothing was pushed\./);
    expect(result.text).toMatch(message);
    expect(await originGit('rev-parse', 'main')).toBe(before);
  });

  it('pins and checks again when main moved once', async () => {
    let checks = 0;
    const seen: boolean[] = [];
    const result = await publish(
      {},
      {
        check: async (root) => {
          seen.push(existsSync(join(root, 'other.txt')));
          if (++checks === 1) await pushOther('other', { 'other.txt': 'x' });
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual([false, true]);
    expect(await subjects()).toEqual([`engine: livescape ${NEW}`, 'other', 'seed']);
  });

  it('gives up with nothing pushed when main moves every time', async () => {
    let checks = 0;
    const result = await publish({}, { check: async () => pushOther(`other ${++checks}`, { 'other.txt': `${checks}` }) });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/main moved.*nothing was pushed/is);
    expect(checks).toBe(3);
    expect(await subjects()).toEqual(['other 3', 'other 2', 'other 1', 'seed']);
  });

  it('does not run the checks again when the push fails and main did not move', async () => {
    await writeFile(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho refused-by-hook >&2\nexit 1\n', { mode: 0o755 });
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/push failed.*nothing was pushed.*refused-by-hook/is);
    expect(calls.filter((c) => c === 'check')).toHaveLength(1);
  });
});

describe('publishEngine: lock', () => {
  it('refuses a second call while one is running', async () => {
    let second: Awaited<ReturnType<typeof publish>> | undefined;
    const first = await publish({}, { check: async () => void (second = await publish()) });
    expect(first.ok).toBe(true);
    expect(second?.ok).toBe(false);
    expect(second?.text).toMatch(/another engine publish is running/);
  });

  it('takes over the lock of a dead process with no checkout folder, and releases it', async () => {
    await leaveLock(deadPid());
    await mkdir(`${checkoutDir}.lock`);
    expect(existsSync(checkoutDir)).toBe(false);
    const result = await publish();
    expect(result.ok).toBe(true);
    expect(existsSync(`${checkoutDir}.run-lock`)).toBe(false);
    expect(existsSync(`${checkoutDir}.lock`)).toBe(false);
    const second = await publish();
    expect(second.text).not.toMatch(/already running|another engine publish/);
    expect(second.ok).toBe(true);
  });
});

describe('publishEngine: processes left in the checkout', () => {
  let sleepers: ChildProcess[];

  /** A process in its own process group, like the children of a check. */
  function sleeper(cwd: string): ChildProcess {
    const child = spawn('sleep', ['300'], { cwd, detached: true, stdio: 'ignore' });
    sleepers.push(child);
    return child;
  }
  const ended = (child: ChildProcess): Promise<boolean> =>
    vi.waitFor(() => {
      if (child.signalCode === null) throw new Error('still running');
      return child.signalCode === 'SIGKILL';
    });
  const runs = (child: ChildProcess): boolean =>
    child.exitCode === null && child.signalCode === null && process.kill(child.pid!, 0);

  beforeEach(async () => {
    sleepers = [];
    await mkdir(join(tmp, 'state'));
    await git(host, 'worktree', 'add', '--detach', checkoutDir);
  });

  afterEach(() => {
    for (const child of sleepers) child.kill('SIGKILL');
  });

  it('stops them, and only them, when it takes over the lock of a dead process', async () => {
    const sibling = `${checkoutDir}-other`;
    const removed = join(checkoutDir, 'removed');
    await mkdir(sibling);
    await mkdir(removed);
    const inside = sleeper(checkoutDir);
    const insideRemoved = sleeper(removed);
    await rm(removed, { recursive: true });
    const outside = sleeper(sibling);
    await leaveLock(deadPid());

    let goneBeforeCheckoutUse = false;
    const result = await publish(
      {},
      {
        pin: async (...args) => {
          goneBeforeCheckoutUse = !runs(inside) && !runs(insideRemoved);
          return fakePin(...args);
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(goneBeforeCheckoutUse).toBe(true);
    expect(await ended(inside)).toBe(true);
    expect(await ended(insideRemoved)).toBe(true);
    expect(runs(outside)).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/stopped 2 leftover/));
  });

  it.each<[string, () => Promise<unknown>, boolean]>([
    ['is free', async () => {}, true],
    ['has no owner', () => leaveLock(), true],
    ['has an unreadable owner', () => leaveLock('not-a-pid'), false],
    ['is held by a live process', () => leaveLock(process.pid), false],
  ])('stops nothing when the lock %s', async (_name, prepareLock, ok) => {
    const inside = sleeper(checkoutDir);
    await prepareLock();
    expect((await publish()).ok).toBe(ok);
    expect(runs(inside)).toBe(true);
  });

  it('ignores a missing proc directory and a missing checkout folder', async () => {
    await expect(stopLeftoverProcesses(checkoutDir, join(tmp, 'no-proc'))).resolves.toBeUndefined();
    await expect(stopLeftoverProcesses(join(tmp, 'nowhere', 'checkout'))).resolves.toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('skips itself and vanished entries, and gives up on what it cannot stop', async () => {
    const proc = join(tmp, 'proc');
    const aboveEveryPid = '2000000000';
    await mkdir(join(proc, '1999999999'), { recursive: true });
    for (const pid of [aboveEveryPid, String(process.pid)]) {
      await mkdir(join(proc, pid));
      await symlink(checkoutDir, join(proc, pid, 'cwd'));
    }
    const kill = vi.spyOn(process, 'kill');
    await stopLeftoverProcesses(checkoutDir, proc);
    expect(new Set(kill.mock.calls.map(([pid]) => pid))).toEqual(new Set([Number(aboveEveryPid)]));
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/1 leftover .*still running/));
  });
});

describe('publishEngine: rollback', () => {
  beforeEach(() => {
    appStatus = (version) => (version === NEW ? 500 : 200);
  });

  it('undoes only the engine commit, keeps a later commit and holds the lock until the end', async () => {
    // Touches package.json too, far enough from the engine line for the undo to apply.
    onNewVersionHealth = () =>
      pushOther('later', { 'package.json': packageJson(NEW).replace('"zod": "3.0.0"', '"zod": "3.9.9"'), 'other.txt': 'x' });
    let second: Awaited<ReturnType<typeof publish>> | undefined;
    healthAnswer = async () => {
      if (stages().includes('rollback') && !second) {
        second = { ok: true, text: '' };
        second = await publish();
      }
      return json({ engines: { livescape: await originPin() } });
    };

    const result = await publish();

    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/answered 500/);
    expect(result.text).toMatch(new RegExp(`live now: ${OLD}`, 'i'));
    expect(result.text).not.toMatch(/already failing/);
    expect(await subjects()).toEqual([
      `engine: roll back livescape to ${OLD}`,
      'later',
      `engine: livescape ${NEW}`,
      'seed',
    ]);
    expect(await originFile('package.json')).toBe(packageJson(OLD).replace('"zod": "3.0.0"', '"zod": "3.9.9"').trim());
    expect(await originFile('other.txt')).toBe('x');
    expect(calls.filter((c) => c.startsWith('pin'))).toEqual([`pin livescape ${NEW}`]);
    expect(stages().at(-1)).toBe('rollback');
    expect(second?.text).toMatch(/another engine publish is running/);
  });

  it('says the app was already failing before the publish', async () => {
    appStatus = () => 502;
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/already failing before.*502/);
  });

  it('rolls back when the host never runs the new version', async () => {
    healthAnswer = () => json({ engines: { livescape: OLD } });
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/15 minutes/);
    expect(await originPin()).toBe(OLD);
  });

  it('pins the earlier version when the undo does not apply', async () => {
    onNewVersionHealth = () => pushOther('bump fastify', { 'package.json': packageJson(NEW, '5.0.0') });
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(calls).toContain(`pin livescape ${OLD}`);
    expect(await originFile('package.json')).toBe(packageJson(OLD, '5.0.0').trim());
  });

  it('goes back to the version that was live, even when main pinned another one', async () => {
    let live: string | undefined = '0.1.2';
    healthAnswer = async () => {
      const answer = live ?? (await originPin());
      live = undefined;
      return json({ engines: { livescape: answer } });
    };
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(await originPin()).toBe('0.1.2');
    expect(result.text).toMatch(/live now: 0\.1\.2/i);
  });

  it('leaves main alone when it no longer pins the failed version', async () => {
    appStatus = () => 500;
    onNewVersionHealth = () =>
      pushOther('newer', { 'package.json': packageJson('0.1.5'), 'pnpm-lock.yaml': lockfile('0.1.5') });
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/main now pins 0\.1\.5/);
    expect((await subjects())[0]).toBe('newer');
  });

  it('says first that the rollback failed', async () => {
    onNewVersionHealth = () =>
      writeFile(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/^ROLLBACK FAILED/);
    expect(result.text).toMatch(new RegExp(`live now: ${NEW}`, 'i'));
    expect(await originPin()).toBe(NEW);
  });
});

describe('publishEngine: repeat call for the version already on main', () => {
  const pinned = { 'package.json': packageJson(NEW), 'pnpm-lock.yaml': lockfile(NEW) };

  it('makes no commit and runs the live check', async () => {
    await pushOther(`engine: livescape ${NEW}`, pinned);
    const result = await publish();
    expect(result.ok).toBe(true);
    expect(result.text).toMatch(/no new commit/);
    expect(await subjects()).toEqual([`engine: livescape ${NEW}`, 'seed']);
    expect(calls).not.toContain('check');
    expect(calls.filter((c) => c === `fetch ${HEALTH_PATH}`)).toHaveLength(4);
  });

  it('rolls back to the version before the engine commit when the check fails', async () => {
    await pushOther(`engine: livescape ${NEW}`, pinned);
    await pushOther('docs', { 'other.txt': 'x' });
    appStatus = (version) => (version === NEW ? 500 : 200);
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(new RegExp(`live now: ${OLD}`, 'i'));
    expect(await subjects()).toEqual([
      `engine: roll back livescape to ${OLD}`,
      'docs',
      `engine: livescape ${NEW}`,
      'seed',
    ]);
  });

  it('changes nothing when a newer commit touched package.json', async () => {
    await pushOther(`engine: livescape ${NEW}`, pinned);
    await pushOther('bump fastify', { 'package.json': packageJson(NEW, '5.0.0') });
    appStatus = (version) => (version === NEW ? 500 : 200);
    const result = await publish();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/not rolled back.*bump fastify/is);
    expect((await subjects())[0]).toBe('bump fastify');
  });
});

describe('progressForwarder', () => {
  it('sends each message with the token and a rising progress number', () => {
    const sent: unknown[] = [];
    const forward = progressForwarder({
      _meta: { progressToken: 0 },
      sendNotification: async (notification) => void sent.push(notification),
    });
    forward?.('pin: one');
    forward?.('checks: two');
    expect(sent).toEqual([
      { method: 'notifications/progress', params: { progressToken: 0, progress: 1, message: 'pin: one' } },
      { method: 'notifications/progress', params: { progressToken: 0, progress: 2, message: 'checks: two' } },
    ]);
  });

  it('does not stop the publish when every notification is rejected', async () => {
    // An unhandled rejection here would fail the vitest run.
    const sendNotification = vi.fn(() => Promise.reject(new Error('client is gone')));
    const onProgress = progressForwarder({ _meta: { progressToken: 'token' }, sendNotification });
    const result = await publish({}, { onProgress });
    expect(result.ok).toBe(true);
    expect(sendNotification).toHaveBeenCalled();
  });

  it.each([undefined, {}])('is undefined when the client gave no progressToken (_meta: %o)', (_meta) => {
    const sendNotification = vi.fn(async () => {});
    expect(progressForwarder({ _meta, sendNotification })).toBeUndefined();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});

describe('the built MCP server', () => {
  it('lists publish_engine with its three required inputs', async () => {
    const server = fileURLToPath(new URL('../mcp-host-server/dist/server.js', import.meta.url));
    const client = new Client({ name: 'engine-publish-test', version: '1.0.0' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], stderr: 'ignore' }));
      const { tools } = await client.listTools();
      const tool = tools.find(({ name }) => name === 'publish_engine');
      expect(tool?.inputSchema.required?.toSorted()).toEqual(['callerRepoPath', 'slug', 'version']);
    } finally {
      await client.close();
    }
  });
});
