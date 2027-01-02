import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINES, checkHost, currentPin, pinEngine, runCommand, type Run } from '../mcp-host-server/src/engine-pin.js';
import { ENGINE_PACKAGES } from '../server/engine-versions.js';

interface Call {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const ALLOWED_ENV = ['CI', 'HOME', 'LANG', 'PATH', 'TMPDIR'];

let root: string;
let calls: Call[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'engine-pin-test-'));
  calls = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (call: Call): string => [call.cmd, ...call.args].join(' ');

/** What runCommand rejects with. */
function exitError(code: number | undefined, output: string, reason = `exit code ${code}`): Error {
  return Object.assign(new Error(`cmd failed (${reason})`), { code, stdout: output, stderr: '', output });
}

function expectSafeEnv(): void {
  for (const call of calls) {
    for (const key of Object.keys(call.env)) expect(ALLOWED_ENV, line(call)).toContain(key);
    expect(call.env.CI).toBe('1');
  }
}

describe('ENGINES', () => {
  it('matches the engine packages the server reports in /api/health', () => {
    const dependencies = Object.fromEntries(Object.entries(ENGINES).map(([slug, e]) => [slug, e.dependency]));
    expect(dependencies).toEqual(ENGINE_PACKAGES);
  });

  it('holds the npm name, export and health check of each engine', () => {
    expect(ENGINES).toEqual({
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
        healthyStatuses: [200, 409],
      },
    });
  });
});

describe('pinEngine', () => {
  const PACKAGE = `${JSON.stringify(
    {
      name: 'host',
      dependencies: {
        '@bilkobibitkov/git-viewer': '^0.1.1',
        '@bilkobibitkov/livescape': '0.1.3',
        '@threewinds/engine': 'npm:@bilkobibitkov/threewinds-engine@0.1.2',
        stripe: '^14.21.0',
      },
    },
    null,
    2,
  )}\n`;
  const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@bilkobibitkov/git-viewer':
        specifier: ^0.1.1
        version: 0.1.4
      '@bilkobibitkov/livescape':
        specifier: 0.1.3
        version: 0.1.3(stripe@14.25.0)
      '@threewinds/engine':
        specifier: npm:@bilkobibitkov/threewinds-engine@0.1.2
        version: '@bilkobibitkov/threewinds-engine@0.1.2'
      stripe:
        specifier: ^14.21.0
        version: 14.25.0

  mcp-host-server:
    dependencies:
      '@bilkobibitkov/livescape':
        specifier: 0.0.9
        version: 0.0.9

packages:

  stripe@14.25.0:
    resolution: {integrity: sha512-old}
`;

  const files = async (): Promise<string[]> => [
    await readFile(join(root, 'package.json'), 'utf8'),
    await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'),
  ];

  beforeEach(async () => {
    await writeFile(join(root, 'package.json'), PACKAGE);
    await writeFile(join(root, 'pnpm-lock.yaml'), LOCK);
  });

  /** npm has every version asked for, git HEAD is the seed state, pnpm install edits the lockfile. */
  function runner(install: (lock: string) => string, npmView?: () => string): Run {
    return async (cmd, args, { env }) => {
      calls.push({ cmd, args, env });
      if (cmd === 'npm') {
        return { stdout: npmView ? npmView() : JSON.stringify(args[1].slice(args[1].lastIndexOf('@') + 1)), stderr: '' };
      }
      if (cmd === 'git') return { stdout: args[1] === 'HEAD:package.json' ? PACKAGE : LOCK, stderr: '' };
      await writeFile(join(root, 'pnpm-lock.yaml'), install(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')));
      return { stdout: '', stderr: '' };
    };
  }

  const pinLivescape = (lock: string): string =>
    lock
      .replace('specifier: 0.1.3\n        version: 0.1.3(', 'specifier: 0.2.0\n        version: 0.2.0(')
      .replace('sha512-old', 'sha512-new');

  it('changes only that dependency, and allows transitive changes outside importers', async () => {
    await expect(pinEngine(root, 'livescape', '0.2.0', runner(pinLivescape))).resolves.toEqual({
      previous: '0.1.3',
      changed: true,
    });
    expect(await files()).toEqual([PACKAGE.replace('"0.1.3"', '"0.2.0"'), pinLivescape(LOCK)]);
    expect(calls.map(line)).toContain('npm view @bilkobibitkov/livescape@0.2.0 version --json');
    expect(calls.map(line)).toContain('pnpm install --lockfile-only --no-frozen-lockfile');
    expectSafeEnv();
    for (const call of calls) expect(call.env.HOME).toBe(process.env.HOME);
    await expect(currentPin(root, 'livescape')).resolves.toBe('0.2.0');
  });

  it('keeps the npm alias form for threewinds', async () => {
    const install = (lock: string): string => lock.replaceAll('threewinds-engine@0.1.2', 'threewinds-engine@0.2.0-rc.1');
    await expect(pinEngine(root, 'threewinds', '0.2.0-rc.1', runner(install))).resolves.toEqual({
      previous: '0.1.2',
      changed: true,
    });
    expect(JSON.parse((await files())[0]).dependencies['@threewinds/engine']).toBe(
      'npm:@bilkobibitkov/threewinds-engine@0.2.0-rc.1',
    );
  });

  it.each([
    '', ' ', '^0.2.0', '~0.2.0', '0.2', '0.x', '>=0.2.0', '0.2.0 || 0.3.0', 'latest', 'v0.2.0', '-0.2.0', '--global',
    '0.2.0\n', ' 0.2.0', '00.2.0', 'https://example.com/a.tgz', 'npm:evil@1.0.0', 'file:../evil',
  ])('refuses %j before running any command', async (version) => {
    await expect(pinEngine(root, 'livescape', version, runner(pinLivescape))).rejects.toThrow(/exact version/);
    expect(calls).toEqual([]);
  });

  it.each(['unknown', 'constructor'])('refuses the slug %s before running any command', async (slug) => {
    await expect(pinEngine(root, slug, '0.2.0', runner(pinLivescape))).rejects.toThrow(/has no engine/);
    expect(calls).toEqual([]);
  });

  it.each<[string, () => string]>([
    ['an E404', () => { throw exitError(1, '{"error": {"code": "E404", "summary": "No match found"}}'); }],
    ['empty output', () => ''],
    ['another version', () => '"0.1.3"'],
  ])('refuses a version npm does not have (%s)', async (_name, npmView) => {
    await expect(pinEngine(root, 'livescape', '0.2.0', runner(pinLivescape, npmView))).rejects.toThrow(
      'npm does not have @bilkobibitkov/livescape@0.2.0',
    );
    expect(await files()).toEqual([PACKAGE, LOCK]);
  });

  it('passes on any other npm failure and changes nothing', async () => {
    const offline = exitError(1, '{"error": {"code": "ENOTFOUND", "summary": "registry unreachable"}}');
    const run = runner(pinLivescape, () => { throw offline; });
    await expect(pinEngine(root, 'livescape', '0.2.0', run)).rejects.toBe(offline);
    expect(await files()).toEqual([PACKAGE, LOCK]);
    expect(calls).toHaveLength(1);
  });

  it('leaves both files alone when the lockfile already resolves to that version', async () => {
    await expect(currentPin(root, 'git-viewer')).resolves.toBe('0.1.4');
    await expect(pinEngine(root, 'git-viewer', '0.1.4', runner(pinLivescape))).resolves.toEqual({
      previous: '0.1.4',
      changed: false,
    });
    expect(await files()).toEqual([PACKAGE, LOCK]);
    expect(calls.some((c) => c.cmd === 'pnpm')).toBe(false);
  });

  it('pins a version that only the package.json range text names', async () => {
    const install = (lock: string): string =>
      lock.replace('specifier: ^0.1.1\n        version: 0.1.4', 'specifier: 0.1.1\n        version: 0.1.1');
    await expect(pinEngine(root, 'git-viewer', '0.1.1', runner(install))).resolves.toEqual({
      previous: '0.1.4',
      changed: true,
    });
  });

  it('fails when package.json already differs from HEAD elsewhere', async () => {
    await writeFile(join(root, 'package.json'), PACKAGE.replace('^14.21.0', '^15.0.0'));
    await expect(pinEngine(root, 'livescape', '0.2.0', runner(pinLivescape))).rejects.toThrow(/package\.json differs/);
  });

  it.each<[string, (lock: string) => string]>([
    ['another dependency', (lock) => lock.replace('version: 14.25.0', 'version: 14.26.0')],
    ['the same dependency of another workspace package', (lock) => lock.replaceAll('0.0.9', '0.2.0')],
  ])('fails and restores both files when the install also moves %s', async (_name, extra) => {
    const run = runner((lock) => extra(pinLivescape(lock)));
    await expect(pinEngine(root, 'livescape', '0.2.0', run)).rejects.toThrow(/importers section/);
    expect(await files()).toEqual([PACKAGE, LOCK]);
  });

  it('fails when the install did not move the lockfile', async () => {
    await expect(pinEngine(root, 'livescape', '0.2.0', runner((lock) => lock))).rejects.toThrow(/did not take/);
    expect(await files()).toEqual([PACKAGE, LOCK]);
  });
});

describe('checkHost', () => {
  const FILES = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts'];
  const INSTALL = 'pnpm install --frozen-lockfile';

  interface Shard {
    /** Report entries; null leaves no report. Default: the shard's one file passed. */
    report?: Record<string, string> | null;
    error?: Error;
  }
  interface Plan {
    shards?: Record<number, Shard>;
    fail?: (call: Call) => Error | undefined;
  }

  let events: string[];
  let homes: string[];

  function runner({ shards = {}, fail }: Plan = {}): Run {
    return async (cmd, args, { cwd, env }) => {
      const call = { cmd, args, env };
      calls.push(call);
      expect(cwd).toBe(root);
      const name = line(call);
      events.push(`start ${name}`);
      if (name !== INSTALL) {
        homes.push(env.HOME!);
        expect(await readdir(env.HOME!)).toEqual([]);
      }
      if (name === 'pnpm build') {
        expect(existsSync(join(root, 'dist'))).toBe(false);
        expect(existsSync(join(root, 'dist-server'))).toBe(false);
      }
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${name}`);

      const listFile = args.find((a) => a.startsWith('--json='))?.slice('--json='.length);
      if (listFile) await writeFile(listFile, JSON.stringify(FILES.map((f) => ({ file: join(root, f) }))));
      const shard = /--shard=(\d)\/4/.exec(name);
      if (shard) {
        const index = Number(shard[1]);
        const { report = { [FILES[index - 1]]: 'passed' }, error } = shards[index] ?? {};
        const reportFile = args.find((a) => a.startsWith('--outputFile.json='))!.slice('--outputFile.json='.length);
        expect(reportFile.startsWith(root)).toBe(false);
        if (report) {
          const testResults = Object.entries(report).map(([f, status]) => ({ name: join(root, f), status }));
          await writeFile(reportFile, JSON.stringify({ testResults }));
        }
        if (error) throw error;
      }
      const failure = fail?.(call);
      if (failure) throw failure;
      return { stdout: '', stderr: '' };
    };
  }

  const reruns = (): string[] => calls.map(line).filter((l) => /^pnpm exec vitest run tests\//.test(l));
  const oneFailed: Shard = { report: { [FILES[1]]: 'failed' }, error: exitError(1, '1 failed') };

  beforeEach(async () => {
    events = [];
    homes = [];
    for (const dir of ['dist', 'dist-server']) {
      await mkdir(join(root, dir));
      await writeFile(join(root, dir, 'stale.js'), '');
    }
  });

  it('installs, deletes old output, builds, then runs the checks at the same time', async () => {
    await checkHost(root, 'threewinds', runner());
    expect(events.slice(0, 4)).toEqual([
      `start ${INSTALL}`, `end ${INSTALL}`, 'start pnpm build', 'end pnpm build',
    ]);
    const together = events.slice(4);
    expect(together).toHaveLength(14);
    expect(together.slice(0, 7).every((e) => e.startsWith('start '))).toBe(true);
    for (const wanted of ['pnpm typecheck', '--shard=1/4', '--shard=4/4', '@threewinds/engine threeWindsRoomModule']) {
      expect(together.slice(0, 7).some((e) => e.includes(wanted)), wanted).toBe(true);
    }
    expect(reruns()).toEqual([]);
  });

  it('gives children a bare env, and engine code an empty HOME that is removed afterwards', async () => {
    await checkHost(root, 'livescape', runner());
    expectSafeEnv();
    expect(calls[0].env.HOME).toBe(process.env.HOME);
    expect(homes).toHaveLength(8);
    for (const home of homes) {
      expect(home).not.toBe(process.env.HOME);
      expect(existsSync(home)).toBe(false);
    }
  });

  it('stops at a failed build', async () => {
    const run = runner({ fail: (c) => (line(c) === 'pnpm build' ? exitError(2, 'TS2305') : undefined) });
    await expect(checkHost(root, 'livescape', run)).rejects.toThrow(/^pnpm build failed \(exit code 2\)\nTS2305$/);
    expect(calls.map(line)).toEqual([INSTALL, 'pnpm build']);
  });

  it('reports the command and the last 40 lines of output', async () => {
    const output = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');
    const run = runner({ fail: (c) => (line(c) === 'pnpm typecheck' ? exitError(1, output) : undefined) });
    const error: Error = await checkHost(root, 'livescape', run).then(() => { throw new Error('passed'); }, (e) => e);
    const lines = error.message.split('\n');
    expect(lines[0]).toBe('pnpm typecheck failed (exit code 1)');
    expect(lines.slice(1)).toEqual(output.split('\n').slice(20));
    expect(events.filter((e) => e.startsWith('end '))).toHaveLength(9);
  });

  it.each(['--input-type=module', 'list'])('fails when the %s step fails', async (arg) => {
    const run = runner({ fail: (c) => (c.args.includes(arg) ? exitError(1, 'nope') : undefined) });
    await expect(checkHost(root, 'livescape', run)).rejects.toThrow(/nope/);
  });

  it('fails when a test file is in no report', async () => {
    const run = runner({ shards: { 3: { report: {} } } });
    await expect(checkHost(root, 'livescape', run)).rejects.toThrow('1 test file(s) never ran: tests/c.test.ts');
  });

  it('accepts a failed file that passes on its own', async () => {
    await checkHost(root, 'livescape', runner({ shards: { 2: oneFailed } }));
    expect(reruns()).toEqual(['pnpm exec vitest run tests/b.test.ts']);
  });

  it('fails when the file fails again, after one rerun', async () => {
    const run = runner({
      shards: { 2: oneFailed },
      fail: (c) => (c.args.at(-1) === FILES[1] ? exitError(1, 'still broken') : undefined),
    });
    await expect(checkHost(root, 'livescape', run)).rejects.toThrow(
      /^pnpm exec vitest run tests\/b\.test\.ts failed \(exit code 1\)\nstill broken$/,
    );
    expect(reruns()).toHaveLength(1);
  });

  it.each<[string, Shard]>([
    ['left no report', { report: null, error: exitError(1, 'crashed') }],
    ['exited 0 without a report', { report: null }],
    ['named no failed file', { error: exitError(1, 'crashed') }],
    ['had an unhandled error', { ...oneFailed, error: exitError(1, 'Vitest caught 1 unhandled error during') }],
    ['timed out', { ...oneFailed, error: exitError(undefined, 'slow', 'timed out after 900s') }],
  ])('fails without a rerun when a shard %s', async (_name, shard) => {
    await expect(checkHost(root, 'livescape', runner({ shards: { 2: shard } }))).rejects.toThrow(/--shard=2\/4/);
    expect(reruns()).toEqual([]);
  });
});

describe('runCommand', () => {
  const opts = { timeoutMs: 20_000, env: { PATH: process.env.PATH, SECRET_FREE: 'yes' } };

  it('passes arguments without a shell and only the given env', async () => {
    const script = 'console.log(JSON.stringify([process.argv[1], process.env.HOME, process.env.SECRET_FREE]))';
    const { stdout } = await runCommand('node', ['-e', script, '$(id); *'], { ...opts, cwd: root });
    expect(JSON.parse(stdout)).toEqual(['$(id); *', null, 'yes']);
  });

  it('rejects with the exit code and output, and when the command does not exist', async () => {
    const script = 'console.error("bad"); process.exitCode = 3';
    await expect(runCommand('node', ['-e', script], { ...opts, cwd: root })).rejects.toMatchObject({
      code: 3,
      output: 'bad\n',
    });
    await expect(runCommand('no-such-command', [], { ...opts, cwd: root })).rejects.toThrow(/ENOENT/);
  });

  it('stops the child and its own children on a timeout', async () => {
    const beat = join(root, 'beat');
    const grandchild = `setInterval(() => require('fs').appendFileSync(${JSON.stringify(beat)}, '.'), 20)`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`;
    await expect(runCommand('node', ['-e', script], { ...opts, cwd: root, timeoutMs: 1500 })).rejects.toThrow(
      /timed out after 1\.5s/,
    );
    const size = (await readFile(beat, 'utf8')).length;
    expect(size).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200));
    expect((await readFile(beat, 'utf8')).length).toBe(size);
  });
});
