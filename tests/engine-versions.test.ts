import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ENGINE_PACKAGES, engineVersions } from '../server/engine-versions.js';

const repoRoot = resolve(__dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'bilko-engine-versions-'));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writePackageJson(root: string, dependency: string, content: string): void {
  const dir = join(root, 'node_modules', dependency);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), content);
}

describe('engineVersions', () => {
  it('maps each app slug to its engine package', () => {
    expect(ENGINE_PACKAGES).toEqual({
      livescape: '@bilkobibitkov/livescape',
      'git-viewer': '@bilkobibitkov/git-viewer',
      threewinds: '@threewinds/engine',
    });
  });

  it('reports the version each installed engine has in node_modules', () => {
    const expected = Object.fromEntries(
      Object.entries(ENGINE_PACKAGES).map(([slug, dependency]) => {
        const raw = readFileSync(join(repoRoot, 'node_modules', dependency, 'package.json'), 'utf8');
        return [slug, (JSON.parse(raw) as { version: string }).version];
      }),
    );
    expect(engineVersions()).toEqual(expected);
  });

  it('gives null for a missing package without throwing', () => {
    expect(engineVersions({ gone: '@bilkobibitkov/not-a-real-package' })).toEqual({ gone: null });
  });

  it('gives null for an unreadable package.json or one with no version', () => {
    writePackageJson(scratch, 'broken', '{ not json');
    writePackageJson(scratch, 'versionless', '{}');
    writePackageJson(scratch, 'nothing', 'null');
    expect(
      engineVersions({ a: 'broken', b: 'versionless', c: 'nothing' }, scratch),
    ).toEqual({ a: null, b: null, c: null });
  });

  it('finds the package from any folder depth, nearest node_modules first', () => {
    const deep = join(scratch, 'app/dist-server/server');
    mkdirSync(deep, { recursive: true });
    writePackageJson(scratch, 'engine', '{"version":"1.0.0"}');
    expect(engineVersions({ e: 'engine' }, deep)).toEqual({ e: '1.0.0' });
    writePackageJson(join(scratch, 'app'), 'engine', '{"version":"2.0.0"}');
    expect(engineVersions({ e: 'engine' }, deep)).toEqual({ e: '2.0.0' });
  });

  it('reads the installed versions once per process', () => {
    expect(engineVersions()).toBe(engineVersions());
  });
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done, fail) => probe.once('error', fail).listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

describe('GET /api/health', () => {
  let child: ChildProcess;
  let base: string;
  let output = '';

  beforeAll(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    // node --import tsx, not the tsx CLI: the CLI wraps the server in a second process.
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(port),
        BILKO_SQLITE_PATH: join(scratch, 'health.db'),
        TURSO_DATABASE_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (chunk: Buffer): void => { output += chunk.toString(); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && child.exitCode === null) {
      const up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
      if (up) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`server did not become healthy:\n${output.slice(-2000)}`);
  }, 60_000);

  afterAll(async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((done) => child.once('exit', done));
    child.kill('SIGKILL');
    await exited;
  });

  it('reports the engine versions next to the existing fields', async () => {
    const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    expect(body.engines).toEqual(engineVersions());
    expect(body.status).toBe('alive');
    expect(body.uptime).toBeTypeOf('number');
    for (const field of ['gitViewer', 'forum', 'appBackends']) {
      expect(body[field], field).toBeTypeOf('object');
    }
  });
});
