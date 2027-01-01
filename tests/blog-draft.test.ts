import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeTsxShim } from './helpers/tsx-node';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml';
import { ReplyError, loadCategories, parseReply } from '../scripts/blog-draft-gather';
import { CONFIG_REL } from '../scripts/blog-subjects';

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
// Read here without loadCategories, so the tests do not check the loader against itself.
const CATEGORIES = (loadYaml(readFileSync(join(ROOT, CONFIG_REL), 'utf8'), { schema: JSON_SCHEMA }) as { categories: string[] }).categories;
const SLOT = '2026-10-13T16:00:00Z';
// Burrow's draft context: the public set and the posts already covered.
const CONTEXT = {
  schema_version: 1,
  slot_at: SLOT,
  public_projects: [{ slug: 'public-one', name: 'Public One' }, { slug: 'public-two', name: 'Public Two' }],
  blog_posts: [],
};
// The live project list (GET /api/projects), passed as a data: URL so no test uses the network.
const listed = (slug: string) => ({ slug, name: slug, tagline: `About ${slug}`, url: `https://bilko.run/projects/${slug}/`, detail: `Listing text of ${slug}.` });
const catalogUrl = (...slugs: string[]) => `data:application/json,${encodeURIComponent(JSON.stringify({ projects: slugs.map(listed) }))}`;
const BRIEF = {
  project: 'public-one',
  angle: 'The v2 release.',
  sources: [{ repo: 'owner/public-one', from_ref: 'v1', to_ref: 'v2' }],
  facts: ['v2 shipped on Nov 13.'],
  avoid_claims: ['It is a hosted service.'],
};

// The fake claude answers the way `claude -p --output-format json` does: one result envelope.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
const env = process.env;
const argv = process.argv.slice(2);
fs.writeFileSync(env.FAKE_DIR + '/claude-args.json', JSON.stringify(argv));
fs.writeFileSync(env.FAKE_DIR + '/claude-args.txt', argv.join(' '));
fs.appendFileSync(env.FAKE_DIR + '/claude-calls.log', argv[argv.indexOf('-p') + 1].slice(0, 60).replace(/\\n/g, ' ') + '\\n');
const mi = argv.indexOf('--model');
if (argv[mi + 1] !== 'claude-sonnet-5') { process.stderr.write('no model pin'); process.exit(9); }
const rewriting = argv[argv.indexOf('-p') + 1].startsWith('You are rewriting');
const mode = rewriting && env.FAKE_REWRITE_MODE ? env.FAKE_REWRITE_MODE : env.FAKE_MODE;
if (mode === 'fail') { process.stderr.write('boom'); process.exit(3); }
if (mode === 'touch-drafts') { fs.mkdirSync(env.FAKE_DRAFTS, { recursive: true }); fs.writeFileSync(env.FAKE_DRAFTS + '/rogue.md', 'x'); }
if (mode === 'touch-content') fs.writeFileSync(env.FAKE_ROOT + '/content/blog/zz-rogue.md', 'x');
const draft = (project, extra) => JSON.stringify(Object.assign({
  status: 'drafted', slug: 'shipped-it', title: 'We shipped it', excerpt: 'A "short" note.',
  category: 'product', project, body: 'Body text.',
  images: [{ file: 'public-one-home.jpg', alt: 'The home page', caption: 'Home' }],
}, extra || {}));
const text = {
  drafted: draft('public-one'), 'touch-drafts': draft('public-one'), 'touch-content': draft('public-one'),
  fenced: '\\x60\\x60\\x60json\\n' + draft('public-one') + '\\n\\x60\\x60\\x60',
  nonpublic: draft('admin-only', { images: [] }),
  newslug: draft('public-one', { slug: 'other-slug' }),
  newcategory: draft('public-one', { category: 'deep-dive' }),
  badcategory: draft('public-one', { category: 'Product Update' }),
  noimage: draft('public-one', { images: [] }),
  wrongfolder: draft('public-one', { body: 'Body text.\\n\\n![Home](/blog-images/public-one/public-one-home.jpg "Home")' }),
  wrongfolderunlisted: draft('public-one', { images: [], body: 'Body text.\\n\\n![Home](/blog-images/public-one/public-one-home.jpg)' }),
  unknownfile: draft('public-one', { body: 'Body text.\\n\\n![Home](/blog-images/public-one/made-up.jpg)' }),
  keepref: draft('public-one', { images: [], body: 'Body text.\\n\\n![Home](/blog-images/shipped-it/public-one-home.jpg)' }),
  badslug: draft('public-one', { slug: 'Bad Slug' }),
  foreignimage: draft('public-one', { images: [{ file: 'public-two-home.jpg', alt: 'x', caption: '' }] }),
  skipped: JSON.stringify({ status: 'skipped', reason: 'all projects on cooldown' }),
  longskip: JSON.stringify({ status: 'skipped', reason: 'No facts to write from. ' + 'x'.repeat(400) }),
  malformed: '{"status": "drafted", "slug": ',
  nojson: 'I could not decide.',
}[mode];
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text ?? '' }) + '\\n');
`;

// Stands in for gh: no network in tests, so every gh call fails and gather records a note.
const FAKE_GH = '#!/bin/sh\necho "gh: offline in tests" >&2\nexit 1\n';

// npx: blog-subjects.ts, blog-draft-gather.ts and claude-task.ts run for real; the screenshot capture
// writes a tiny fake jpg per shot name; anything else stands in for blog-readability.ts.
const FAKE_NPX = `#!/bin/sh
case "$2" in
  *blog-subjects.ts|*claude-task.ts|*blog-draft-gather.ts) shift; exec "$REAL_TSX" "$@" ;;
  *blog-video-capture.ts)
    [ -n "$FAKE_NO_SHOTS" ] && exit 1
    shots=""; outd=""
    while [ $# -gt 0 ]; do case "$1" in --shots) shots="$2"; shift 2 ;; --out) outd="$2"; shift 2 ;; *) shift ;; esac; done
    for n in $(grep -o '"name":"[^"]*"' "$shots" | sed 's/"name":"//; s/"$//'); do printf 'jpg' > "$outd/$n.jpg"; done
    exit 0 ;;
esac
# FAKE_READABILITY_SEQ: space-separated exit codes, one per readability run (default 0).
if [ -n "$FAKE_READABILITY_SEQ" ]; then
  n=$(cat "$FAKE_DIR/readability-n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/readability-n"
  rc=$(echo "$FAKE_READABILITY_SEQ" | cut -d' ' -f"$n"); echo "report: run $n long sentences"; exit "\${rc:-0}"
fi
exit "\${FAKE_READABILITY_RC:-0}"
`;

// Each run starts several node processes, which passes vitest's 5 s default on a loaded machine.
describe('blog-draft.sh', { timeout: 30_000 }, () => {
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
    writeFileSync(join(fake, 'gh'), FAKE_GH, { mode: 0o755 });
    writeFileSync(join(fake, 'npx'), FAKE_NPX, { mode: 0o755 });
    writeFileSync(join(tmp, 'context.json'), JSON.stringify(CONTEXT));
    writeFileSync(join(fake, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });
  // spawnSync blocks the event loop. Without a turn between tests, vitest's worker never reads its
  // RPC replies and fails the run after 60 s (Timeout calling "onTaskUpdate").
  afterEach(() => new Promise<void>((done) => { setImmediate(done); }));
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(join(ROOT, 'content/blog/zz-rogue.md'), { force: true });
    rmSync(join(DRAFTS, 'rogue.md'), { force: true });
  });

  // Default: no SM discovery file, so claude-task.ts runs the fake claude directly and spools.
  const envArgs = (mode: string, extra: Record<string, string>, withFake: boolean) => [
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
        ...('BLOG_CATALOG_URL' in extra ? [] : [`BLOG_CATALOG_URL=${catalogUrl('public-one', 'public-two')}`]),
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
  // A fake Session Manager: answers POST /admin/tasks with `reply` (stdout = claude's JSON envelope).
  async function fakeSm(reply: { status: number; body: Record<string, unknown> }) {
    const tasks: any[] = [];
    sm = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        if (req.url === '/admin/tasks') tasks.push(JSON.parse(raw));
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => sm!.listen(0, '127.0.0.1', r));
    writeFileSync(join(tmp, 'admin-api.json'), JSON.stringify({ port: (sm.address() as AddressInfo).port, token: 't' }));
    return tasks;
  }
  const envelope = (result: unknown) =>
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(result) });

  // CI regression: uutils env (newer Ubuntu runners) rejects a repeated flag with exit 125
  // before bash starts, while GNU env accepts it; every run then read 125.
  it('env harness passes each flag once, so a strict env never exits 125', () => {
    const args = envArgs('drafted', {}, true);
    const flags = args.filter((a) => a.startsWith('-'));
    expect(new Set(flags).size).toBe(flags.length);
    const r = run('drafted', ['--bogus']);
    expect(r.status).not.toBe(125);
    expect(r.status).toBe(2);
  });

  it('SM ok: one no-tool Task with the gathered scan input; claude is never launched', async () => {
    const tasks = await fakeSm({ status: 200, body: { taskId: 't1', status: 'ok', exitCode: 0, stdout: envelope({
      status: 'drafted', slug: 'shipped-it', title: 'We shipped it', excerpt: 'A note.', category: 'product',
      project: 'public-one', body: 'Body text.', images: [{ file: 'public-one-home.jpg', alt: 'Home', caption: 'Home' }],
    }) } });
    const r = await runAsync('drafted');
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', slug: 'shipped-it', project: 'public-one' });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      model: 'claude-sonnet-5',
      effort: 'high',
      caller: { pipeline: 'blog_publish', step: 'draft' },
      runtime: { tools: [], maxTurns: 1, outputFormat: 'json', cwd: ROOT },
    });
    expect(tasks[0]).not.toHaveProperty('agent');
    expect(tasks[0].runtime.skipPermissions).toBeUndefined();
    expect(tasks[0].prompt).toContain('you have NO tools');
    expect(tasks[0].prompt).toContain('"screenshots": [\n        "public-one-home.jpg"');
    expect(tasks[0].prompt).toContain('no GitHub repo in the registry entry');
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
    expect(spooled()).toHaveLength(0);
  });

  it('SM unreachable: claude runs directly and the run is spooled for import', () => {
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result().status).toBe('drafted');
    const recs = spooled();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ model: 'claude-sonnet-5', effort: 'high', caller: { pipeline: 'blog_publish', step: 'draft' }, status: 'ok' });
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
      category: 'product',
      project: 'public-one',
    });
    expect(existsSync(join(out, 'post.md'))).toBe(true);
    expect(readFileSync(join(out, 'post.md'), 'utf8')).toContain('![The home page](/blog-images/shipped-it/public-one-home.jpg "Home")');
    expect(existsSync(join(out, 'images/public-one-home.jpg'))).toBe(true);
    const argv: string[] = JSON.parse(readFileSync(join(fake, 'claude-args.json'), 'utf8'));
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    expect(argv[argv.indexOf('--output-format') + 1]).toBe('json');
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
    expect(prompt).toContain('"project": "public-one"');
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
    const gatherFile = join(tmp, 'gather.json');
    writeFileSync(gatherFile, '{"subjects":[]}');
    const prompt = () => {
      const r = spawnSync('bash', ['-c', 'source "$1" && bp_draft_prompt "$4" "$2" 2026-10-13T15:00:00Z "{}" "$3"', '_',
        join(ROOT, 'scripts/blog-pipeline-lib.sh'), SLOT, file, gatherFile], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      return r.stdout;
    };
    writeFileSync(file, JSON.stringify(CONTEXT));
    const plain = prompt();
    writeFileSync(file, JSON.stringify({ ...CONTEXT, brief: BRIEF }));
    const briefed = prompt();
    const start = briefed.indexOf('\n\nOWNER-COMMISSIONED POST:');
    const end = briefed.indexOf('\n\nScan input');
    expect(plain).not.toContain('OWNER-COMMISSIONED');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(briefed.slice(0, start) + briefed.slice(end)).toBe(plain);
  });

  it('bp_draft_prompt: the example reply uses a category from blog.config.yaml', () => {
    const gatherFile = join(tmp, 'gather.json');
    writeFileSync(gatherFile, '{"subjects":[]}');
    const r = spawnSync('bash', ['-c', 'source "$1" && bp_draft_prompt "$2" "$3" 2026-10-13T15:00:00Z "{}"', '_',
      join(ROOT, 'scripts/blog-pipeline-lib.sh'), gatherFile, SLOT], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const example = r.stdout.split('\n').find((l) => l.startsWith('Drafted: {')) ?? '';
    expect(CATEGORIES).toContain(JSON.parse(example.slice('Drafted: '.length)).category);
  });

  it('off-candidate subject: refused after the call, no post.md', () => {
    const r = run('nonpublic');
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toContain('subject refused: admin-only is not one of the candidates');
    expect(result().slug).toBeUndefined();
    expect(existsSync(join(out, 'post.md'))).toBe(false);
  });

  it('a category outside blog.config.yaml: error naming it, no post.md', () => {
    const r = run('badcategory');
    expect(r.status).not.toBe(0);
    expect(result().status).toBe('error');
    expect(result().error).toContain('Product Update');
    expect(result().error).toContain(CATEGORIES.join(', '));
    expect(existsSync(join(out, 'post.md'))).toBe(false);
  });

  it('a fenced JSON reply is accepted', () => {
    const r = run('fenced');
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', slug: 'shipped-it' });
  });

  it('no screenshots captured: a reply naming one is refused', () => {
    const r = run('drafted', undefined, { FAKE_NO_SHOTS: '1' });
    expect(r.status).toBe(1);
    expect(result().error).toContain('image public-one-home.jpg is not a screenshot gathered for public-one');
  });

  it.each(['wrongfolder', 'wrongfolderunlisted'])('%s: a known image under the project slug is moved to the post slug', (mode) => {
    const r = run(mode);
    expect(r.status, r.stderr).toBe(0);
    const post = readFileSync(join(out, 'post.md'), 'utf8');
    expect(post.match(/\/blog-images\/[^) "]*/g)).toEqual(['/blog-images/shipped-it/public-one-home.jpg']);
    expect(readdirSync(join(out, 'images'))).toEqual(['public-one-home.jpg']);
  });

  it('an unknown image file in the body is still refused', () => {
    const r = run('unknownfile');
    expect(r.status).toBe(1);
    expect(result().error).toContain('image reference /blog-images/public-one/made-up.jpg is not');
  });

  it('skipped: exit 0, reason recorded, no post.md', () => {
    const r = run('skipped');
    expect(r.status).toBe(0);
    expect(result()).toEqual({ status: 'skipped', reason: 'all projects on cooldown' });
    expect(existsSync(join(out, 'post.md'))).toBe(false);
  });

  it('a skip reason over 300 characters is shortened and stays a skip', () => {
    const r = run('longskip');
    expect(r.status).toBe(0);
    expect(result().status).toBe('skipped');
    expect(result().reason).toMatch(/^No facts to write from\. x+…$/);
    expect(result().reason).toHaveLength(300);
  });

  it('a project missing from the registry file gets its listing from the live list', () => {
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(claudeArgs()).toContain('Listing text of public-one.');
  });

  it('a first candidate with no listing and no commits is left out; the next one is offered', () => {
    writeFileSync(join(tmp, 'context.json'), JSON.stringify({
      ...CONTEXT, public_projects: [{ slug: 'empty-one', name: 'Empty One' }, ...CONTEXT.public_projects],
    }));
    const r = run('drafted');
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', project: 'public-one' });
    expect(claudeArgs()).toContain('"candidates":[{"slug":"public-one"');
    expect(claudeArgs()).toContain('"no_facts":["empty-one"]');
  });

  it('no candidate with facts: skipped naming them, claude never runs', () => {
    const r = run('drafted', undefined, { BLOG_CATALOG_URL: catalogUrl() });
    expect(r.status).toBe(0);
    expect(result()).toEqual({ status: 'skipped', reason: 'no candidate has a listing or new commits: public-one, public-two' });
    expect(existsSync(join(fake, 'claude-args.txt'))).toBe(false);
  });

  it.each([
    ['claude non-zero', 'fail', {}],
    ['malformed JSON', 'malformed', {}],
    ['no JSON in the reply', 'nojson', {}],
    ['bad slug', 'badslug', {}],
    ['another subject\'s screenshot', 'foreignimage', {}],
    ['readability failure', 'drafted', { FAKE_READABILITY_RC: '1' }],
  ])('error: %s -> non-zero exit and error result.json', (_n, mode, extra) => {
    const r = run(mode, undefined, extra);
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toBeTruthy();
  });

  const calls = () => existsSync(join(fake, 'claude-calls.log'))
    ? readFileSync(join(fake, 'claude-calls.log'), 'utf8').trim().split('\n') : [];
  const spoolSteps = () => readFileSync(join(tmp, 'spool.jsonl'), 'utf8').trim().split('\n')
    .map((l) => JSON.stringify(JSON.parse(l))).map((l) => (l.match(/"step":"([^"]+)"/) ?? [])[1]);

  it('readability passes first time: one call, drafted', () => {
    const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '0' });
    expect(r.status).toBe(0);
    expect(result().status).toBe('drafted');
    expect(calls()).toHaveLength(1);
  });

  it('readability fails then passes: one rewrite call (draft-rewrite), drafted', () => {
    const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '1 0' });
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', slug: 'shipped-it', project: 'public-one' });
    expect(calls()).toHaveLength(2);
    expect(calls()[1]).toContain('You are rewriting');
    expect(spoolSteps()).toEqual(['draft', 'draft-rewrite']);
    const argv: string[] = JSON.parse(readFileSync(join(fake, 'claude-args.json'), 'utf8'));
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-sonnet-5');
    expect(argv[argv.indexOf('-p') + 1]).toContain('report: run 1 long sentences');
    expect(argv[argv.indexOf('-p') + 1]).toContain('Body text.');
  });

  it('readability fails twice: two calls, error with the report', () => {
    const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '1 1' });
    expect(r.status).toBe(1);
    expect(result().status).toBe('error');
    expect(result().error).toContain('report: run 2 long sentences');
    expect(calls()).toHaveLength(2);
  });

  it.each([['newslug', 'changed the slug'], ['newcategory', 'changed the category']])(
    'rewrite reply %s: error naming the change', (rewriteMode, message) => {
      const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '1 0', FAKE_REWRITE_MODE: rewriteMode });
      expect(r.status).toBe(1);
      expect(result().error).toContain(message);
    });

  it('a rewrite that drops an image leaves no unreferenced image behind', () => {
    const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '1 0', FAKE_REWRITE_MODE: 'noimage' });
    expect(r.status).toBe(0);
    expect(existsSync(join(out, 'images', 'public-one-home.jpg'))).toBe(false);
  });

  it('a rewrite that keeps an image reference but omits the image restores the first draft\'s file', () => {
    const r = run('drafted', undefined, { FAKE_READABILITY_SEQ: '1 0', FAKE_REWRITE_MODE: 'keepref' });
    expect(r.status).toBe(0);
    expect(result()).toMatchObject({ status: 'drafted', slug: 'shipped-it' });
    expect(readFileSync(join(out, 'post.md'), 'utf8')).toContain('/blog-images/shipped-it/public-one-home.jpg');
    expect(existsSync(join(out, 'images', 'public-one-home.jpg'))).toBe(true);
    expect(readdirSync(join(out, 'images'))).toEqual(['public-one-home.jpg']);
  });

  it.each(['fail', 'malformed', 'nonpublic'])('%s: error with no rewrite call', (mode) => {
    const r = run(mode, undefined, { FAKE_READABILITY_SEQ: '1 1' });
    expect(r.status).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('the prompt from the real skill files carries ground.md and only the Mode decision section, under the cap', () => {
    const gatherFile = join(tmp, 'gather.json');
    writeFileSync(gatherFile, '{"subjects":[]}');
    writeFileSync(join(tmp, 'c.json'), JSON.stringify({ ...CONTEXT, brief: BRIEF }));
    const r = spawnSync('bash', ['-c', 'source "$1" && bp_draft_prompt "$2" "$3" 2026-10-13T15:00:00Z "{}" "$4"', '_',
      join(ROOT, 'scripts/blog-pipeline-lib.sh'), gatherFile, SLOT, join(tmp, 'c.json')], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const ground = readFileSync(join(ROOT, '.claude/skills/blog-from-git/ground.md'), 'utf8').trim();
    expect(r.stdout).toContain(ground);
    expect(r.stdout).toContain('SKILL.md mode table, quoted below');
    expect(r.stdout).toContain('## Mode decision');
    expect(r.stdout).toContain('**Focused**');
    expect(r.stdout).not.toContain('## Final self-check');
    expect(r.stdout).not.toContain('## The pipeline');
    expect(Buffer.byteLength(r.stdout)).toBeLessThan(120000);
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

describe('blog-draft-gather.ts categories', () => {
  const reply = (category: string) => JSON.stringify({
    status: 'drafted', slug: 'shipped-it', title: 'T', excerpt: 'E', category, project: 'public-one', body: 'Body.',
  });

  it('parseReply accepts every listed category', () => {
    expect(CATEGORIES.length).toBeGreaterThan(0);
    for (const c of CATEGORIES) expect(parseReply(reply(c), CATEGORIES)).toMatchObject({ status: 'drafted', category: c });
  });

  it.each(['Product Update', 'Product'])('parseReply refuses %s, naming it and the allowed list', (category) => {
    const parse = () => parseReply(reply(category), ['product', 'lessons']);
    expect(parse).toThrow(ReplyError);
    expect(parse).toThrow(`'${category}' is not one of: product, lessons`);
  });

  describe('loadCategories', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'blog-config-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('reads the real config', () => {
      expect(loadCategories(join(ROOT, CONFIG_REL))).toEqual(CATEGORIES);
    });

    it('names a file it cannot read', () => {
      const file = join(dir, 'missing.yaml');
      expect(() => loadCategories(file)).toThrow(`cannot read ${file}`);
    });

    it.each([
      ['invalid YAML', 'categories: [product', 'is not valid YAML'],
      ['an empty file', '', 'non-empty list'],
      ['no categories key', 'rotation: {}', 'non-empty list'],
      ['an empty list', 'categories: []', 'non-empty list'],
      ['a plain string', 'categories: product', 'non-empty list'],
      ['a non-string entry', 'categories: [product, 3]', 'non-empty list'],
    ])('refuses %s', (_n, yaml, message) => {
      const file = join(dir, 'blog.config.yaml');
      writeFileSync(file, yaml);
      expect(() => loadCategories(file)).toThrow(message);
      expect(() => loadCategories(file)).toThrow(file);
    });
  });
});
