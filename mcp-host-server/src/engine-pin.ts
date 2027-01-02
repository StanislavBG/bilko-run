/**
 * Pins one app engine package to an exact version in a given host checkout, and checks that the
 * host still builds and passes its tests there.
 *
 * Engines run inside the bilko.run server process, so a caller must push nothing unless both
 * pinEngine and checkHost succeed. This module does no git writes, no pushes and no deploy checks.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export interface Engine {
  /** Key in the host's package.json dependencies. */
  dependency: string;
  /** Name on npm. Differs from `dependency` when the host installs it under an alias. */
  npmName: string;
  /** The export the host calls. */
  exportName: string;
  /** Path on bilko.run that the engine itself answers. */
  healthPath: string;
  healthyStatuses: readonly number[];
}

/** App slug -> engine. Must match ENGINE_PACKAGES in server/engine-versions.ts. */
export const ENGINES: Readonly<Record<string, Engine>> = {
  livescape: {
    dependency: '@bilkobibitkov/livescape',
    npmName: '@bilkobibitkov/livescape',
    exportName: 'createLivescape',
    healthPath: '/projects/livescape/api/health',
    healthyStatuses: [200],
  },
  'git-viewer': {
    dependency: '@bilkobibitkov/git-viewer',
    npmName: '@bilkobibitkov/git-viewer',
    exportName: 'buildPortfolio',
    healthPath: '/api/health',
    healthyStatuses: [200],
  },
  threewinds: {
    dependency: '@threewinds/engine',
    npmName: '@bilkobibitkov/threewinds-engine',
    exportName: 'threeWindsRoomModule',
    healthPath: '/api/rooms/tiers?app=threewinds',
    // 409 rooms_closed is the answer while the ROOMS_CLOSED switch is on.
    healthyStatuses: [200, 409],
  },
};

export type Run = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

/** What a failed Run rejects with. `code` is a number only when the child exited on its own. */
type RunFailure = Error & { code?: unknown; stdout?: string; stderr?: string; output?: string };

const SHORT_TIMEOUT_MS = 60 * 1000;
const STEP_TIMEOUT_MS = 15 * 60 * 1000;
const KILL_GRACE_MS = 2000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const OUTPUT_TAIL_LINES = 40;
const SHARDS = 4;

// The official semver pattern (semver.org): one exact version, no range, tag or leading "v".
const EXACT_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// Loads the engine the way the host does, then exits so an open handle cannot keep it alive.
const IMPORT_CHECK = [
  'const [dependency, name] = process.argv.slice(1);',
  'const mod = await import(dependency);',
  'const found = (mod[name] ?? mod.default?.[name]) !== undefined;',
  'if (!found) console.error(`${dependency} has no export named ${name}`);',
  'process.exit(found ? 0 : 1);',
].join(' ');

function engineFor(slug: string): Engine {
  if (!Object.hasOwn(ENGINES, slug)) {
    throw new Error(`"${slug}" has no engine; apps with one: ${Object.keys(ENGINES).join(', ')}`);
  }
  return ENGINES[slug];
}

/** The only variables a child gets, so none of this process's keys reach engine code. */
function childEnv(home: string = process.env.HOME ?? homedir()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, CI: '1' };
  for (const name of ['PATH', 'LANG', 'TMPDIR']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function failureMessage(cmd: string, args: string[], reason: string, output: string): string {
  const tail = stripVTControlCharacters(output).trimEnd().split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
  return `${[cmd, ...args].join(' ')} failed (${reason})${tail ? `\n${tail}` : ''}`;
}

/** The real Run: no shell, and a timeout stops the child together with its own children. */
export const runCommand: Run = (cmd, args, { cwd, timeoutMs, env }) =>
  new Promise((resolvePromise, reject) => {
    // detached puts the child in its own process group, which is what lets us stop all of it.
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const all: Buffer[] = [];
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let stopped: string | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, reason?: string): void => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0 && !reason) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const output = Buffer.concat(all).toString('utf8');
      const message = failureMessage(cmd, args, reason ?? `exit code ${code}`, output);
      reject(Object.assign(new Error(message), { code: reason ? undefined : code, stdout, stderr, output }));
    };
    const stop = (reason: string): void => {
      if (stopped) return;
      stopped = reason;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
      // A grandchild that left the group can hold the pipes open, so do not wait for 'close' forever.
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null, reason);
      }, KILL_GRACE_MS);
    };
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      if (stopped) return;
      into.push(chunk);
      all.push(chunk);
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop('more than 64 MiB of output');
    };
    const timer = setTimeout(() => stop(`timed out after ${timeoutMs / 1000}s`), timeoutMs);
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code, signal) => finish(code, stopped ?? (signal ? `killed by ${signal}` : undefined)));
  });

interface LockEntry {
  specifier: string;
  version: string;
  /** The whole importers section without this entry's specifier and version lines. */
  rest: string;
}

/** Finds the host's own (root importer) entry for one dependency in pnpm-lock.yaml text. */
function lockEntry(lockfile: string, dependency: string): LockEntry {
  const importers = /^importers:\n([\s\S]*?)^packages:$/m.exec(lockfile)?.[1];
  if (importers === undefined) throw new Error('pnpm-lock.yaml has no importers section');
  const unquote = (text: string): string => text.trim().replace(/^(['"])(.*)\1$/, '$2');
  let importer = '';
  let group = '';
  let entry = '';
  const found: { specifier?: string; version?: string } = {};
  const rest = importers.split('\n').filter((line) => {
    const key = /^( {2}| {4}| {6})(\S.*):$/.exec(line);
    if (key?.[1].length === 2) [importer, group, entry] = [unquote(key[2]), '', ''];
    else if (key?.[1].length === 4) [group, entry] = [key[2], ''];
    else if (key) entry = unquote(key[2]);
    if (importer !== '.' || group !== 'dependencies' || entry !== dependency) return true;
    const field = /^ {8}(specifier|version): (.+)$/.exec(line);
    if (!field) return true;
    found[field[1] as 'specifier' | 'version'] = unquote(field[2]);
    return false;
  });
  if (!found.specifier || !found.version) {
    throw new Error(`pnpm-lock.yaml has no entry for ${dependency} in the host's dependencies`);
  }
  return { specifier: found.specifier, version: found.version, rest: rest.join('\n') };
}

/** '0.1.3(stripe@14.25.0)' -> '0.1.3'; '@scope/name@0.1.2' (an alias) -> '0.1.2'. */
function resolvedVersion(engine: Engine, lockfile: string): string {
  const version = lockEntry(lockfile, engine.dependency).version.replace(/\(.*$/, '');
  const aliasPrefix = `${engine.npmName}@`;
  return version.startsWith(aliasPrefix) ? version.slice(aliasPrefix.length) : version;
}

/** The engine version the checkout's lockfile resolves to, which is what the host installs. */
export async function currentPin(root: string, slug: string): Promise<string> {
  const engine = engineFor(slug);
  return resolvedVersion(engine, await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'));
}

type PackageJson = { dependencies?: Record<string, string> };

function withDependency(packageJson: string, dependency: string, value: string): string {
  const pkg = JSON.parse(packageJson) as PackageJson;
  if (!pkg.dependencies || !Object.hasOwn(pkg.dependencies, dependency)) {
    throw new Error(`package.json has no dependency ${dependency}`);
  }
  pkg.dependencies[dependency] = value;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

interface PinFiles {
  packageJson: string;
  lockfile: string;
}

/** Throws unless this one dependency is the only thing that differs between the two states. */
function assertOnlyDependencyChanged(dependency: string, head: PinFiles, now: PinFiles): void {
  if (withDependency(head.packageJson, dependency, '') !== withDependency(now.packageJson, dependency, '')) {
    throw new Error(`package.json differs from HEAD in more than ${dependency}`);
  }
  if (lockEntry(head.lockfile, dependency).rest !== lockEntry(now.lockfile, dependency).rest) {
    throw new Error(`the importers section of pnpm-lock.yaml differs from HEAD in more than ${dependency}`);
  }
}

/** Throws when npm does not have that version, and rethrows any other npm failure unchanged. */
async function assertOnNpm(root: string, npmName: string, version: string, run: Run): Promise<void> {
  const missing = `npm does not have ${npmName}@${version}`;
  let stdout: string;
  try {
    ({ stdout } = await run('npm', ['view', `${npmName}@${version}`, 'version', '--json'], {
      cwd: root,
      timeoutMs: SHORT_TIMEOUT_MS,
      env: childEnv(),
    }));
  } catch (e: unknown) {
    const { stdout: out = '', stderr = '' } = e as RunFailure;
    if (/"code":\s*"E404"/.test(out) || /^npm (?:error|ERR!) code E404\s*$/m.test(stderr)) throw new Error(missing);
    throw e;
  }
  // Older npm versions exit 0 and print nothing for a version that does not exist.
  if (stdout.trim() === '' || JSON.parse(stdout) !== version) throw new Error(missing);
}

/**
 * Sets one engine to an exact version in package.json and pnpm-lock.yaml. On any failure both
 * files are put back as they were.
 */
export async function pinEngine(
  root: string,
  slug: string,
  version: string,
  run: Run = runCommand,
): Promise<{ previous: string; changed: boolean }> {
  const { dependency, npmName } = engineFor(slug);
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`${JSON.stringify(version)} is not one exact version such as 1.2.3`);
  }
  await assertOnNpm(root, npmName, version, run);

  const packagePath = join(root, 'package.json');
  const lockPath = join(root, 'pnpm-lock.yaml');
  const readFiles = async (): Promise<PinFiles> => ({
    packageJson: await readFile(packagePath, 'utf8'),
    lockfile: await readFile(lockPath, 'utf8'),
  });
  const showHead = async (file: string): Promise<string> =>
    (await run('git', ['show', `HEAD:${file}`], { cwd: root, timeoutMs: SHORT_TIMEOUT_MS, env: childEnv() })).stdout;

  const before = await readFiles();
  const head: PinFiles = {
    packageJson: await showHead('package.json'),
    lockfile: await showHead('pnpm-lock.yaml'),
  };
  assertOnlyDependencyChanged(dependency, head, before);
  const previous = resolvedVersion(ENGINES[slug], before.lockfile);
  if (previous === version) return { previous, changed: false };

  const specifier = dependency === npmName ? version : `npm:${npmName}@${version}`;
  try {
    await writeFile(packagePath, withDependency(before.packageJson, dependency, specifier), 'utf8');
    // CI=1 makes pnpm default to a frozen lockfile, hence the explicit flag.
    await run('pnpm', ['install', '--lockfile-only', '--no-frozen-lockfile'], {
      cwd: root,
      timeoutMs: STEP_TIMEOUT_MS,
      env: childEnv(),
    });
    const after = await readFiles();
    assertOnlyDependencyChanged(dependency, head, after);
    const pinned = (JSON.parse(after.packageJson) as PackageJson).dependencies?.[dependency];
    const locked = lockEntry(after.lockfile, dependency).specifier;
    const resolved = resolvedVersion(ENGINES[slug], after.lockfile);
    if (pinned !== specifier || locked !== specifier || resolved !== version) {
      throw new Error(
        `pinning ${dependency} to ${specifier} did not take: package.json has ${pinned}, ` +
          `pnpm-lock.yaml has ${locked} resolved to ${resolved}`,
      );
    }
  } catch (e: unknown) {
    await writeFile(packagePath, before.packageJson, 'utf8');
    await writeFile(lockPath, before.lockfile, 'utf8');
    throw e;
  }
  return { previous, changed: true };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

interface VitestReport {
  testResults: { name: string; status: string }[];
}

interface ShardResult {
  reported: string[];
  failed: string[];
}

/** Runs one shard. Returns its failed test files; throws on a failure a rerun could not explain. */
async function runShard(root: string, index: number, reportFile: string, step: Step): Promise<ShardResult> {
  // The json reporter alone hides unhandled errors, so the default one runs beside it.
  const args = [
    'exec',
    'vitest',
    'run',
    `--shard=${index}/${SHARDS}`,
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${reportFile}`,
  ];
  let failure: RunFailure | undefined;
  try {
    await step('pnpm', args);
  } catch (e: unknown) {
    failure = e as RunFailure;
    // No exit code: it timed out or was killed, so its report says nothing reliable.
    if (typeof failure.code !== 'number') throw failure;
    if (/Vitest caught \d+ unhandled error/.test(stripVTControlCharacters(failure.output ?? ''))) throw failure;
  }

  let report: VitestReport;
  try {
    report = JSON.parse(await readFile(reportFile, 'utf8')) as VitestReport;
    if (!Array.isArray(report.testResults)) throw new Error('it has no testResults');
  } catch (e: unknown) {
    throw failure ?? new Error(`pnpm ${args.join(' ')} left no readable report: ${(e as Error).message}`);
  }
  const files = report.testResults.map(({ name, status }) => ({ file: resolve(root, name), status }));
  const failed = files.filter(({ status }) => status !== 'passed').map(({ file }) => file);
  if (failure && failed.length === 0) throw failure;
  return { reported: files.map(({ file }) => file), failed };
}

/** Runs one checkHost command; rejects with the command, its last output lines and its exit code. */
type Step = (cmd: string, args: string[]) => Promise<void>;

/**
 * Installs, builds, type-checks and tests the host in `root`, and loads the engine. Throws on the
 * first problem. A test file that fails gets one more run on its own, because a busy machine makes
 * some of them time out.
 */
export async function checkHost(root: string, slug: string, run: Run = runCommand): Promise<void> {
  const { dependency, exportName } = engineFor(slug);

  const runStep = async (cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> => {
    try {
      await run(cmd, args, { cwd: root, timeoutMs: STEP_TIMEOUT_MS, env });
    } catch (e: unknown) {
      const failure = e as RunFailure;
      const output = failure.output ?? `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
      // runCommand's message repeats the command and output; its first line ends with the reason.
      const reason = typeof failure.code === 'number' ? `exit code ${failure.code}` : failureReason(failure);
      throw Object.assign(new Error(failureMessage(cmd, args, reason, output)), { code: failure.code, output });
    }
  };
  // Engine code runs in these steps. An empty HOME keeps it from finding key files there.
  const isolatedStep: Step = (cmd, args) =>
    withTempDir('engine-check-home-', (home) => runStep(cmd, args, childEnv(home)));

  await runStep('pnpm', ['install', '--frozen-lockfile'], childEnv());
  for (const dir of ['dist', 'dist-server']) await rm(join(root, dir), { recursive: true, force: true });
  await isolatedStep('pnpm', ['build']);

  await withTempDir('engine-check-reports-', async (reports) => {
    const listFile = join(reports, 'files.json');
    const shards: Promise<ShardResult>[] = [];
    for (let i = 1; i <= SHARDS; i++) shards.push(runShard(root, i, join(reports, `shard-${i}.json`), isolatedStep));
    const others = [
      isolatedStep('pnpm', ['typecheck']),
      isolatedStep('node', ['--input-type=module', '-e', IMPORT_CHECK, dependency, exportName]),
      isolatedStep('pnpm', ['exec', 'vitest', 'list', '--filesOnly', `--json=${listFile}`]),
    ];
    // Wait for every one before throwing: none may still be running in the checkout afterwards.
    await Promise.allSettled([...others, ...shards]);
    await Promise.all(others);
    const results = await Promise.all(shards);

    const expected = (JSON.parse(await readFile(listFile, 'utf8')) as { file: string }[]).map(({ file }) =>
      resolve(root, file),
    );
    if (expected.length === 0) throw new Error('vitest list found no test files');
    const reported = new Set(results.flatMap((r) => r.reported));
    const missing = expected.filter((file) => !reported.has(file));
    if (missing.length > 0) {
      throw new Error(
        `${missing.length} test file(s) never ran: ${missing.map((file) => relative(root, file)).join(', ')}`,
      );
    }

    for (const file of new Set(results.flatMap((r) => r.failed))) {
      await isolatedStep('pnpm', ['exec', 'vitest', 'run', relative(root, file)]);
    }
  });
}

/** Why a command ended without an exit code, such as "timed out after 900s". */
function failureReason(failure: RunFailure): string {
  const firstLine = failure.message.split('\n')[0];
  return / failed \((.*)\)$/.exec(firstLine)?.[1] ?? firstLine;
}
