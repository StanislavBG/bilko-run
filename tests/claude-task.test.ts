import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { tsxNodeArgs } from './helpers/tsx-node';

// Runs scripts/claude-task.ts against a fake Session Manager (in-process HTTP server) and a
// fake claude on PATH. Never calls the live SM or the real claude.
const SCRIPT = join(__dirname, '..', 'scripts/claude-task.ts');

const FAKE_CLAUDE = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_DIR/claude-args.txt"
[ "$FAKE_CLAUDE_MODE" = slow ] && sleep 5
[ "$FAKE_CLAUDE_MODE" = fail ] && { echo "boom"; exit 3; }
echo "direct output"
`;

type Handler = (path: string, body: any) => { status: number; body: unknown };

describe('claude-task.ts', () => {
  let tmp: string;
  let bin: string;
  let server: Server | null;
  let requests: { path: string; auth: string | undefined; body: any }[];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'claude-task-'));
    bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
    server = null;
    requests = [];
  });
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    rmSync(tmp, { recursive: true, force: true });
  });

  async function fakeSm(handler: Handler) {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ path: req.url!, auth: req.headers.authorization, body });
        const out = handler(req.url!, body);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    writeFileSync(join(tmp, 'admin-api.json'), JSON.stringify({ port, token: 'tok-123' }));
  }

  const spool = () => join(tmp, 'spool.jsonl');
  const spooled = () => (existsSync(spool()) ? readFileSync(spool(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

  function run(claudeArgs: string[], extra: Record<string, string> = {}, own = ['--pipeline', 'blog_publish', '--step', 'draft', '--timeout', '30', '--cwd', tmp]) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, tsxNodeArgs(SCRIPT, ...own, '--', ...claudeArgs), {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: tmp,
          FAKE_DIR: bin,
          BILKO_SM_ADMIN_API: join(tmp, 'admin-api.json'),
          BILKO_SM_TASK_SPOOL: spool(),
          ...extra,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => done({ status, stdout, stderr }));
    });
  }
  const ARGS = ['-p', 'write it', '--model', 'claude-sonnet-5', '--effort', 'high', '--dangerously-skip-permissions', '--output-format', 'text'];

  it.each([
    ['missing', ['-p', 'x', '--dangerously-skip-permissions']],
    ['empty', ['-p', 'x', '--model', '']],
  ])('--model %s: exit 2, nothing called', async (_n, args) => {
    await fakeSm(() => ({ status: 200, body: {} }));
    const r = await run(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--model');
    expect(requests).toHaveLength(0);
    expect(existsSync(join(bin, 'claude-args.txt'))).toBe(false);
  });

  it('SM ok: posts the strict task body and prints the text result', async () => {
    await fakeSm(() => ({ status: 200, body: { taskId: 't1', status: 'ok', exitCode: 0, stdout: 'DRAFT_RESULT: drafted', model: 'claude-sonnet-5' } }));
    const r = await run(ARGS);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('DRAFT_RESULT: drafted\n');
    expect(requests).toHaveLength(1);
    const { path, auth, body } = requests[0];
    expect(path).toBe('/admin/tasks');
    expect(auth).toBe('Bearer tok-123');
    expect(body).toMatchObject({
      model: 'claude-sonnet-5',
      effort: 'high',
      missionId: 'blog_publish/draft',
      prompt: 'write it',
      timeoutSec: 30,
      priority: 'batch',
      caller: { pipeline: 'blog_publish', step: 'draft', attempt: 0 },
      runtime: { outputFormat: 'text', skipPermissions: true, cwd: tmp },
    });
    expect(body).not.toHaveProperty('agent');
    expect(existsSync(join(bin, 'claude-args.txt'))).toBe(false);
  });

  it.each([
    ['timeout', { status: 'timeout', stdout: 'partial' }, 124],
    ['error', { status: 'error', exitCode: 5, stdout: '' }, 5],
  ])('SM task %s maps to exit %s', async (_n, reply, code) => {
    await fakeSm(() => ({ status: 200, body: { taskId: 't', ...reply } }));
    expect((await run(ARGS)).status).toBe(code);
  });

  it('SM refusal (403 tasks_disabled) is an error, never a direct run', async () => {
    await fakeSm(() => ({ status: 403, body: { error: 'tasks_disabled' } }));
    const r = await run(ARGS);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('tasks_disabled');
    expect(existsSync(join(bin, 'claude-args.txt'))).toBe(false);
    expect(spooled()).toHaveLength(0);
  });

  it('SM unreachable: runs claude directly with the pinned argv and spools a record', async () => {
    const r = await run(ARGS); // no admin-api.json
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('direct output');
    expect(readFileSync(join(bin, 'claude-args.txt'), 'utf8')).toContain('--model\nclaude-sonnet-5');
    const recs = spooled();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      model: 'claude-sonnet-5', effort: 'high', missionId: 'blog_publish/draft',
      caller: { pipeline: 'blog_publish', step: 'draft' }, status: 'ok', exitCode: 0, prompt: 'write it',
    });
    expect(recs[0]).not.toHaveProperty('agent');
    expect(recs[0].importId).toMatch(/^bilko-blog_publish-draft-/);
  });

  it('SM 404 unknownRoute: direct run + spool; a direct timeout exits 124', async () => {
    await fakeSm(() => ({ status: 404, body: { error: 'not_found', unknownRoute: '/admin/tasks' } }));
    const r = await run(ARGS, { FAKE_CLAUDE_MODE: 'slow' }, ['--pipeline', 'p', '--step', 's', '--timeout', '1']);
    expect(r.status).toBe(124);
    expect(spooled()[0]).toMatchObject({ status: 'timeout', exitCode: null });
  });

  it.each([
    [['--effort', 'inherit']],
    [['--effort', 'auto']],
    [[]],
  ])('effort %j: exit 2, nothing called', async (effortArgs) => {
    await fakeSm(() => ({ status: 200, body: {} }));
    const r = await run(['-p', 'x', '--model', 'claude-sonnet-5', ...effortArgs]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--effort');
    expect(requests).toHaveLength(0);
  });

  it('--agent is no longer an option: exit 2', async () => {
    const r = await run(ARGS, {}, ['--pipeline', 'p', '--step', 's', '--agent', 'a', '--timeout', '1']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--agent');
  });

  it('a plain 404 (not unknownRoute) is a refusal, not a bypass', async () => {
    await fakeSm(() => ({ status: 404, body: { error: 'not_found' } }));
    const r = await run(ARGS);
    expect(r.status).toBe(1);
    expect(existsSync(join(bin, 'claude-args.txt'))).toBe(false);
  });

  it('a later successful task flushes the spool through /admin/tasks/import', async () => {
    await run(ARGS, { FAKE_CLAUDE_MODE: 'fail' }); // unreachable -> spooled, exit 3
    expect(spooled()).toHaveLength(1);
    await fakeSm((path) => (path === '/admin/tasks/import'
      ? { status: 200, body: { imported: 1, alreadyImported: 0, rejected: [] } }
      : { status: 200, body: { taskId: 't', status: 'ok', exitCode: 0, stdout: 'ok' } }));
    expect((await run(ARGS)).status).toBe(0);
    const imp = requests.find((q) => q.path === '/admin/tasks/import');
    expect(imp?.body.records).toHaveLength(1);
    expect(imp?.body.records[0]).toMatchObject({ status: 'error', exitCode: 3 });
    expect(spooled()).toHaveLength(0);
  });

  it('a no-tool JSON call: --tools "" maps to an empty tool list, no skipPermissions', async () => {
    await fakeSm(() => ({ status: 200, body: { taskId: 't2', status: 'ok', exitCode: 0, stdout: '{"type":"result","result":"{}"}' } }));
    const r = await run(['-p', 'write it', '--model', 'claude-sonnet-5', '--effort', 'high', '--tools', '', '--max-turns', '1', '--output-format', 'json']);
    expect(r.status).toBe(0);
    const task = requests.find((q) => q.path === '/admin/tasks');
    expect(task?.body.runtime).toMatchObject({ tools: [], maxTurns: 1, outputFormat: 'json' });
    expect(task?.body.runtime.skipPermissions).toBeUndefined();
  });
});
