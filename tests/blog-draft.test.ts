import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeTsxShim } from './helpers/tsx-node';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs scripts/blog-draft.sh with fake claude/npx/pnpm stubs on a minimal PATH.
// Never calls the network or the real claude.
const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/blog-draft.sh');
const DRAFTS = join(ROOT, '.claude/skills/blog-from-git/drafts');
// The fake claude writes into drafts/ under .claude/skills, which some sandboxes mount read-only.
const draftsParentWritable = (() => {
  try {
    accessSync(join(ROOT, '.claude/skills/blog-from-git'), constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();
const SLOT = '2026-10-13T16:00:00Z';
// Burrow's draft context: the public set and the posts already covered.
const CONTEXT = {
  schema_version: 1,
  slot_at: SLOT,
  public_projects: [{ slug: 'public-one', name: 'Public One' }, { slug: 'public-two', name: 'Public Two' }],
  blog_posts: [],
};
const BRIEF = {
  project: 'public-one',
  angle: 'The v2 release.',
  sources: [{ repo: 'owner/public-one', from_ref: 'v1', to_ref: 'v2' }],
  facts: ['v2 shipped on Nov 13.'],
  avoid_claims: ['It is a hosted service.'],
};

const FAKE_CLAUDE = `#!/bin/bash
echo "$@" > "$FAKE_DIR/claude-args.txt"
case " $* " in *" --model claude-sonnet-5 "*) ;; *) echo "no model pin" >&2; exit 9 ;; esac
case "$FAKE_MODE" in
  drafted|nonpublic|badfm|touch-drafts|touch-content)
    mkdir -p "$FAKE_OUT/images" "$FAKE_OUT/artifacts"
    if [ "$FAKE_MODE" = badfm ]; then
      printf -- '---\\ntitle: No slug here\\n---\\nBody text.\\n' > "$FAKE_OUT/post.md"
    else
      PROJECT=public-one; [ "$FAKE_MODE" = nonpublic ] && PROJECT=admin-only
      printf -- '---\\nslug: shipped-it\\ntitle: "We shipped it"\\nexcerpt: A "short" note.\\ncategory: Product Update\\nproject: %s\\n---\\nBody text.\\n\\n![shot](/blog-images/shipped-it/home.jpg "Home")\\n' "$PROJECT" > "$FAKE_OUT/post.md"
      printf 'jpg' > "$FAKE_OUT/images/home.jpg"
    fi
    [ "$FAKE_MODE" = touch-drafts ] && { mkdir -p "$FAKE_DRAFTS"; echo x > "$FAKE_DRAFTS/rogue.md"; }
    [ "$FAKE_MODE" = touch-content ] && echo x > "$FAKE_ROOT/content/blog/zz-rogue.md"
    echo "DRAFT_RESULT: drafted" ;;
  skipped) echo 'DRAFT_RESULT: skipped reason="all projects on cooldown"' ;;
  nopost) echo "done" ;;
  fail) echo "boom" >&2; exit 3 ;;
esac
exit 0
`;

describe('blog-draft.sh', () => {
  let tmp: string;
  let fake: string;
  let out: string;
  let realTsx: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'blog-draft-'));
    fake = join(tmp, 'bin');
    out = join(tmp, 'out');
    mkdirSync(fake);
    // node_modules/.bin/tsx execs `node` from PATH. CI's setup-node installs it outside
    // /usr/bin, so link just the running node binary into the stub dir.
    symlinkSync(process.execPath, join(fake, 'node'));
    realTsx = writeTsxShim(fake);
    writeFileSync(join(fake, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
    // npx stands in for `npx tsx scripts/blog-readability.ts`; blog-subjects.ts and claude-task.ts run for real.
    // pnpm only needs to resolve.
    writeFileSync(
      join(fake, 'npx'),
      '#!/bin/sh\ncase "$2" in *blog-subjects.ts|*claude-task.ts) shift; exec "$REAL_TSX" "$@" ;; esac\nexit "${FAKE_READABILITY_RC:-0}"\n',
      { mode: 0o755 },
    );
    writeFileSync(join(tmp, 'context.json'), JSON.stringify(CONTEXT));
    writeFileSync(join(fake, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(join(ROOT, 'content/blog/zz-rogue.md'), { force: true });
    rmSync(join(DRAFTS, 'rogue.md'), { force: true });
  });

  // Default: no SM discovery file, so claude-task.ts runs the fake claude directly and spools.
  const envArgs = (mode: string, extra: Record<string, string>, withFake: boolean) => [
        '-i',
        '-i',
        `HOME=${tmp}`,
        `TMPDIR=${tmpdir()}`,
        `PATH=${withFake ? `${fake}:` : ''}/usr/bin:/bin`,
        `FAKE_MODE=${mode}`,
        `FAKE_DIR=${fake}`,
        `FAKE_OUT=${out}`,
        `FAKE_ROOT=${ROOT}`,
        `FAKE_DRAFTS=${DRAFTS}`,
        `REAL_TSX=${realTsx}`,
        `BLOG_DRAFT_CONTEXT=${join(tmp, 'context.json')}`,
        `BILKO_SM_ADMIN_API=${join(tmp, 'admin-api.json')}`,
        `BILKO_SM_TASK_SPOOL=${join(tmp, 'spool.jsonl')}`,
        ...Object.entries(extra).map(([k, v]) => `${k}=${v}`),
  ];
  function run(mode: string, args: string[] = ['--out', out, '--slot', SLOT], extra: Record<string, string> = {}, withFake = true) {
    return spawnSync('env', [...envArgs(mode, extra, withFake), 'bash', SCRIPT, ...args], { encoding: 'utf8', cwd: tmp });
  }
  function runAsync(mode: string) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn('env', [...envArgs(mode, {}, true), 'bash', SCRIPT, '--out', out, '--slot', SLOT], { cwd: tmp });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => done({ status, stdout, stderr }));
    });
  }
  const result = () => JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
  const claudeArgs = () => readFileSync(join(fake, 'claude-args.txt'), 'utf8');
  const withBrief = (brief: unknown) =>
    writeFileSync(join(tmp, 'context.json'), JSON.stringify({ ...CONTEXT, brief }));
  const draftsListing = () => (existsSync(DRAFTS) ? readdirSync(DRAFTS).sort() : []);

  const spooled = () => {
    const p = join(tmp, 'spool.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  let sm: Server | null = null;
  afterEach(async () => {
    if (sm) await new Promise((r) => sm!.close(r));
    sm = null;
  });
  // A fake Session Manager: answers POST /admin/tasks with `reply`; on 200 ok it writes post.md
  // the way the real run would, so the rest of blog-draft.sh runs unchanged.
  async function fakeSm(reply: { status: number; body: Record<string, unknown> }) {
    const tasks: any[] = [];
    sm = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        if (req.url === '/admin/tasks') {
          tasks.push(JSON.parse(raw));
          if (reply.status === 200) {
            mkdirSync(join(out, 'images'), { recursive: true });
            writeFileSync(join(out, 'post.md'), '---\nslug: shipped-it\ntitle: "We shipped it"\nexcerpt: A note.\ncategory: Product Update\nproject: public-one\n---\nBody text.\n\n![shot](/blog-images/shipped-it/home.jpg "Home")\n');
            writeFileSync(join(out, 'images/home.jpg'), 'jpg');
          }
        }
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => sm!.listen(0, '127.0.0.1', r));
    writeFileSync(join(tmp, 'admin-api.json'), JSON.stringify({ port: (sm.address() as AddressInfo).port, token: 't' }));
    return tasks;
  }

  it('SM ok: the draft runs as a Session Manager Task and claude is never launched', async () => {
    const tasks = await fakeSm({ status: 200, body: { taskId: 't1', status: 'ok', exitCode: 0, stdout: 'DRAFT_RESULT: drafted' } });
    const r = await runAsync('drafted');
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', slug: 'shipped-it', project: 'public-one' });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      agent: 'bilko-blog-drafter',
      timeoutSec: 2400,
      caller: { pipeline: 'blog_publish', step: 'draft' },
      runtime: { skipPermissions: true, outputFormat: 'text', cwd: ROOT },
    });
    expect(tasks[0].prompt).toContain('blog-from-git');
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
    expect(spooled()).toHaveLength(0);
  });

  it('SM unreachable: claude runs directly and the run is spooled for import', () => {
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result().status).toBe('drafted');
    const recs = spooled();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ model: 'claude-sonnet-5', caller: { pipeline: 'blog_publish', step: 'draft' }, status: 'ok' });
  });

  it('SM refusal: error result.json, no direct run, nothing spooled', async () => {
    await fakeSm({ status: 429, body: { error: 'usage_held' } });
    const r = await runAsync('drafted');
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
    expect(spooled()).toHaveLength(0);
  });

  it('drafts: exit 0, exact result.json, post.md and images, model pinned', () => {
    const before = draftsListing();
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result()).toEqual({
      status: 'drafted',
      slug: 'shipped-it',
      title: 'We shipped it',
      excerpt: 'A "short" note.',
      category: 'Product Update',
      project: 'public-one',
    });
    expect(existsSync(join(out, 'post.md'))).toBe(true);
    expect(existsSync(join(out, 'images/home.jpg'))).toBe(true);
    expect(claudeArgs()).toContain('--model claude-sonnet-5');
    expect(claudeArgs()).not.toContain('OWNER-COMMISSIONED');
    expect(claudeArgs()).not.toContain('brief_project');
    expect(draftsListing()).toEqual(before);
  });

  it('a brief: the prompt commissions a focused post on brief.project from brief.sources', () => {
    withBrief(BRIEF);
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', project: 'public-one' });
    const prompt = claudeArgs();
    expect(prompt).toContain('owner-commissioned post about public-one');
    expect(prompt).toContain('Mode: Focused');
    expect(prompt).toContain('project: public-one');
    expect(prompt).toContain('take it from brief.sources');
    expect(prompt).toContain('brief.facts are leads');
    expect(prompt).toContain('Never make a claim listed in brief.avoid_claims');
    expect(prompt).toContain('"candidates":[{"slug":"public-one"');
    expect(prompt).not.toContain('"slug":"public-two","name":"Public Two","last_covered"');
    expect(prompt).toContain('"brief_project":"public-one"');
  });

  it("a brief: refuses a post about another project, naming both", () => {
    withBrief({ ...BRIEF, project: 'public-two' });
    const r = run('drafted');
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toContain("subject refused: commissioned post is about public-one, not the brief's project public-two");
  });

  it('a brief whose project is not in public_projects: blog-subjects exits 2 and claude never runs', () => {
    withBrief({ ...BRIEF, project: 'admin-only' });
    const r = run('drafted');
    expect(r.status).toBe(1);
    expect(result().error).toContain('could not compute blog subjects (exit 2)');
    expect(result().error).toContain('brief project is not in public_projects: admin-only');
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
  });

  it('a brief on a cooling-off project: skipped with a reason naming it', () => {
    writeFileSync(join(tmp, 'context.json'), JSON.stringify({
      ...CONTEXT,
      blog_posts: [{ slot_at: '2026-10-10T16:00:00Z', slug: 'last-one', project: 'public-one' }],
      brief: BRIEF,
    }));
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result()).toEqual({ status: 'skipped', reason: 'the commissioned project public-one is cooling off or retired' });
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
  });

  it('bp_draft_prompt: a brief adds exactly one paragraph; without one the prompt is unchanged', () => {
    const file = join(tmp, 'prompt-context.json');
    const prompt = () => {
      const r = spawnSync('bash', ['-c', 'source "$1" && bp_draft_prompt /tmp/out "$2" 2026-10-13T15:00:00Z "{}" "$3"', '_',
        join(ROOT, 'scripts/blog-pipeline-lib.sh'), SLOT, file], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      return r.stdout;
    };
    writeFileSync(file, JSON.stringify(CONTEXT));
    const plain = prompt();
    writeFileSync(file, JSON.stringify({ ...CONTEXT, brief: BRIEF }));
    const briefed = prompt();
    const start = briefed.indexOf('\n\nOWNER-COMMISSIONED POST:');
    const end = briefed.indexOf('\n\nContent DAG:');
    expect(plain).not.toContain('OWNER-COMMISSIONED');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(briefed.slice(0, start) + briefed.slice(end)).toBe(plain);
  });

  it('refuses a post whose project is not public: non-zero exit, error result.json', () => {
    const r = run('nonpublic');
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toContain('subject refused');
    expect(result().error).toContain('admin-only');
    expect(result().slug).toBeUndefined();
  });

  it('skipped: exit 0, reason recorded, no post.md', () => {
    const r = run('skipped');
    expect(r.status).toBe(0);
    expect(result()).toEqual({ status: 'skipped', reason: 'all projects on cooldown' });
    expect(existsSync(join(out, 'post.md'))).toBe(false);
  });

  it.each([
    ['claude non-zero', 'fail', {}],
    ['missing post.md', 'nopost', {}],
    ['malformed frontmatter', 'badfm', {}],
    ['readability failure', 'drafted', { FAKE_READABILITY_RC: '1' }],
  ])('error: %s -> non-zero exit and error result.json', (_n, mode, extra) => {
    const r = run(mode, undefined, extra);
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toBeTruthy();
  });

  it('error: names the missing binary', () => {
    const r = run('drafted', undefined, {}, false);
    expect(r.status).toBe(1);
    expect(result().error).toContain('claude');
  });

  it.skipIf(!draftsParentWritable)('fails and leaves drafts/ listing unchanged when claude writes into drafts/ is detected', () => {
    const r = run('touch-drafts');
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toContain('guarded paths');
  });

  it('fails when claude writes into content/blog/', () => {
    const r = run('touch-content');
    expect(r.status).toBe(1);
    expect(result().error).toContain('guarded paths');
  });

  it.each([
    ['missing --out', ['--slot', SLOT]],
    ['relative --out', ['--out', 'rel/dir', '--slot', SLOT]],
    ['unparseable --slot', ['--out', '/tmp/x-blog-draft', '--slot', 'tomorrow']],
    ['missing --slot', ['--out', '/tmp/x-blog-draft']],
    ['unknown flag', ['--bogus']],
  ])('bad args: %s exits 2 with usage', (_n, args) => {
    const r = run('drafted', args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: bash scripts/blog-draft.sh');
  });
});
