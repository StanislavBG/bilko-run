#!/usr/bin/env tsx
/**
 * Plain-code halves of scripts/blog-draft.sh around its one no-tool model call (RULE-17).
 *
 *   gather --root <repo> --subjects <plan.json> --out <dir> [--context <file>] [--slot <ISO>]
 *     For up to MAX_SUBJECTS candidates: the project's listing (the live project list, else the
 *     registry file), its commits since its last post and a diff summary (gh api), and one
 *     screenshot of its bilko.run page (scripts/blog-video-capture.ts). A candidate with no listing
 *     and no commits is left out and the next one takes its place (never the brief's project).
 *     Writes <dir>/gather.json and <dir>/shots/<slug>-home.jpg, and rewrites <plan.json> without the
 *     left-out candidates, naming them in no_facts. A gh or capture failure is recorded as a note,
 *     never fatal. Exit 3 (reason on stdout) when no candidate has facts.
 *   apply --reply <stdout file> --subjects <plan.json> --gather <dir> --out <out dir>
 *     Parses the model's JSON reply (its category must be listed in blog.config.yaml) and, for a
 *     draft, writes <out>/post.md, <out>/images/*.jpg and <out>/artifacts/draft-meta.json. Exit 0 drafted, 3 skipped (reason on stdout),
 *     1 error (message on stdout), 2 bad arguments.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml';
import { loadCatalog, type CatalogEntry } from './blog-catalog.js';
import { CONFIG_REL, type Candidate, type SubjectPlan } from './blog-subjects.js';

const DEFAULT_CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', CONFIG_REL);
const MAX_SUBJECTS = 3;
const MAX_COMMITS = 25;
const MAX_FILES = 40;
const MAX_IMAGES = 3;
const MAX_REASON_CHARS = 300;
export const MAX_IMAGE_BYTES = 220_000;
const GH_TIMEOUT_MS = 30_000;
const CAPTURE_TIMEOUT_MS = 180_000;
const DEFAULT_WINDOW_DAYS = 14;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const IMAGE_RE = /^[a-z0-9][a-z0-9-]*\.jpg$/;

export interface SubjectInput {
  slug: string;
  name: string;
  last_covered: string | null;
  since: string;
  page_url: string;
  listing: unknown;
  repo: string | null;
  commits: { sha: string; date: string; message: string }[];
  diff_summary: { files: { file: string; status: string; additions: number; deletions: number }[]; total_files: number } | null;
  screenshots: string[];
  notes: string[];
}

export interface GatherResult {
  subjects: SubjectInput[];
  brief: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function gh(apiPath: string): unknown {
  const r = spawnSync('gh', ['api', apiPath], { encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) throw new Error(`gh: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`gh api ${apiPath} exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}`);
  return JSON.parse(r.stdout);
}

/** "github.com/Owner/repo" (or a full https URL) -> "Owner/repo"; null when not a GitHub repo. */
export function repoOf(source: unknown): string | null {
  if (typeof source !== 'string') return null;
  const m = source.match(/^(?:https?:\/\/)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function registryEntry(root: string, slug: string): Record<string, unknown> | null {
  try {
    const reg = JSON.parse(readFileSync(path.join(root, 'src/data/standalone-projects.json'), 'utf8'));
    const list: unknown[] = Array.isArray(reg) ? reg : isObj(reg) && Array.isArray(reg.projects) ? reg.projects : [];
    return (list.find((p) => isObj(p) && p.slug === slug) as Record<string, unknown>) ?? null;
  } catch {
    return null;
  }
}

const hasText = (v: unknown) => typeof v === 'string' && v.trim() !== '';

/** What the prompt may say about a project: the live list's entry, else the registry file's. */
export function listingOf(live: CatalogEntry | undefined, entry: Record<string, unknown> | null): Record<string, unknown> | null {
  if (live) {
    const { slug: _slug, url: _url, share_image_url: _image, offers: _offers, ...listing } = live;
    if (hasText(listing.detail) || hasText(listing.tagline)) return listing;
  }
  if (!entry) return null;
  const { name, tagline, category, status, listing } = entry;
  return hasText(tagline) || (isObj(listing) && hasText(listing.detail)) ? { name, tagline, category, status, listing } : null;
}

const hasFacts = (s: SubjectInput) => s.listing !== null || s.commits.length > 0;

function ref(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9._\/-]{1,100}$/.test(v) && !v.includes('..') ? v : null;
}

function gatherSubject(root: string, c: Candidate, live: CatalogEntry | undefined, brief: Record<string, unknown> | null, slot: string): SubjectInput {
  const entry = registryEntry(root, c.slug);
  const host = entry && isObj(entry.host) ? entry.host : {};
  const notes: string[] = [];
  const coveredMs = c.last_covered ? Date.parse(`${c.last_covered.slice(0, 10)}T00:00:00Z`) : NaN;
  const slotMs = Number.isNaN(Date.parse(slot)) ? Date.now() : Date.parse(slot);
  const since = new Date(Number.isNaN(coveredMs) ? slotMs - DEFAULT_WINDOW_DAYS * 86_400_000 : coveredMs).toISOString();
  const input: SubjectInput = {
    slug: c.slug,
    name: c.name,
    last_covered: c.last_covered,
    since,
    // The card's own link; the capture script only opens bilko.run pages.
    page_url: live?.url.startsWith('https://bilko.run/') ? live.url : `https://bilko.run/projects/${c.slug}/`,
    listing: listingOf(live, entry),
    repo: repoOf(host.sourceRepo),
    commits: [],
    diff_summary: null,
    screenshots: [],
    notes,
  };
  // A brief's sources name the repo and range; otherwise: the registry repo since the last post.
  const sources = brief && brief.project === c.slug && Array.isArray(brief.sources) ? brief.sources.filter(isObj) : [];
  const sourceRepo = (s: Record<string, unknown>) => repoOf(s.repo) ?? repoOf(`github.com/${String(s.repo)}`);
  const src = sources.find((s) => sourceRepo(s));
  const repo = src ? sourceRepo(src) : input.repo;
  input.repo = repo;
  if (!repo) {
    notes.push('no GitHub repo in the registry entry; no commits gathered');
    return input;
  }
  try {
    const from = src ? ref(src.from_ref) : null;
    const to = src ? ref(src.to_ref) ?? (from ? 'HEAD' : null) : null;
    if (from && to) {
      const cmp = gh(`repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`);
      setCompare(input, cmp);
      const commits = isObj(cmp) && Array.isArray(cmp.commits) ? cmp.commits : [];
      input.commits = commits.slice(-MAX_COMMITS).reverse().map(commitOf);
      input.since = `${from}..${to}`;
    } else {
      const list = gh(`repos/${repo}/commits?since=${encodeURIComponent(since)}&per_page=${MAX_COMMITS}`);
      input.commits = Array.isArray(list) ? list.map(commitOf) : [];
      if (input.commits.length > 0) {
        const oldest = input.commits[input.commits.length - 1].sha;
        const newest = input.commits[0].sha;
        try {
          setCompare(input, gh(`repos/${repo}/compare/${oldest}~1...${newest}`));
        } catch (e) {
          notes.push(`diff summary unavailable: ${(e as Error).message}`);
        }
      }
    }
  } catch (e) {
    notes.push(`commits unavailable: ${(e as Error).message}`);
  }
  return input;
}

function commitOf(raw: unknown) {
  const r = isObj(raw) ? raw : {};
  const commit = isObj(r.commit) ? r.commit : {};
  const author = isObj(commit.author) ? commit.author : {};
  return {
    sha: String(r.sha ?? '').slice(0, 12),
    date: String(author.date ?? ''),
    message: String(commit.message ?? '').split('\n').slice(0, 4).join('\n').slice(0, 300),
  };
}

function setCompare(input: SubjectInput, cmp: unknown) {
  const files = isObj(cmp) && Array.isArray(cmp.files) ? cmp.files.filter(isObj) : [];
  input.diff_summary = {
    total_files: files.length,
    files: files.slice(0, MAX_FILES).map((f) => ({
      file: String(f.filename ?? ''),
      status: String(f.status ?? ''),
      additions: Number(f.additions ?? 0),
      deletions: Number(f.deletions ?? 0),
    })),
  };
}

/** One screenshot per subject through the stable capture script; failures become notes. */
function capture(root: string, all: SubjectInput[], shotsDir: string) {
  // blog-video-capture.ts rejects the whole shot list when one name breaks its NAME_RE.
  const shotName = (s: SubjectInput) => `${s.slug}-home`.slice(0, 40);
  const subjects = all.filter((s) => {
    if (/^[a-z0-9-]{1,40}$/.test(shotName(s))) return true;
    s.notes.push('no screenshot: slug is not a valid shot name');
    return false;
  });
  if (subjects.length === 0) return;
  mkdirSync(shotsDir, { recursive: true });
  const shotsFile = path.join(shotsDir, 'shots.json');
  writeFileSync(shotsFile, JSON.stringify(subjects.map((s) => ({ name: shotName(s), url: s.page_url, waitMs: 1500 }))));
  const r = spawnSync('npx', ['tsx', path.join(root, 'scripts/blog-video-capture.ts'), '--shots', shotsFile, '--out', shotsDir, '--max-bytes', String(MAX_IMAGE_BYTES)], {
    cwd: root, encoding: 'utf8', timeout: CAPTURE_TIMEOUT_MS,
  });
  for (const s of subjects) {
    const file = shotName(s) + '.jpg';
    const p = path.join(shotsDir, file);
    if (existsSync(p) && statSync(p).size <= MAX_IMAGE_BYTES) s.screenshots.push(file);
    else s.notes.push(`no screenshot captured (capture exit ${r.status ?? r.error?.message ?? 'unknown'})`);
  }
}

export function gather(opts: {
  root: string; plan: SubjectPlan; catalog: CatalogEntry[]; outDir: string; contextFile?: string; slot: string;
}): { result: GatherResult; noFacts: string[] } {
  let brief: Record<string, unknown> | null = null;
  if (opts.contextFile) {
    const ctx = JSON.parse(readFileSync(opts.contextFile, 'utf8'));
    if (isObj(ctx) && isObj(ctx.brief)) brief = ctx.brief;
  }
  const subjects: SubjectInput[] = [];
  const noFacts: string[] = [];
  for (const c of opts.plan.candidates) {
    if (subjects.length === MAX_SUBJECTS) break;
    const s = gatherSubject(opts.root, c, opts.catalog.find((p) => p.slug === c.slug), brief, opts.slot);
    if (hasFacts(s) || c.slug === opts.plan.brief_project) subjects.push(s);
    else noFacts.push(c.slug);
  }
  capture(opts.root, subjects, path.join(opts.outDir, 'shots'));
  const result: GatherResult = { subjects, brief };
  writeFileSync(path.join(opts.outDir, 'gather.json'), JSON.stringify(result, null, 2) + '\n');
  return { result, noFacts };
}

// ── apply ────────────────────────────────────────────────────────────────────

export class ReplyError extends Error {}

export interface DraftReply {
  status: 'drafted';
  slug: string;
  title: string;
  excerpt: string;
  category: string;
  project: string;
  body: string;
  images: { file: string; alt: string; caption: string }[];
}
export type Reply = DraftReply | { status: 'skipped'; reason: string };

/** The model's text: claude's --output-format json envelope's `result`, or the raw stdout. */
export function replyText(stdout: string): string {
  const trimmed = stdout.trim();
  try {
    const env = JSON.parse(trimmed);
    if (isObj(env) && env.type === 'result') {
      if (env.is_error === true || typeof env.result !== 'string') throw new ReplyError(`claude returned an error result: ${String(env.subtype ?? env.result ?? '')}`.slice(0, 300));
      return env.result;
    }
  } catch (e) {
    if (e instanceof ReplyError) throw e;
  }
  return trimmed;
}

const line = (v: unknown, key: string, max = 300): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ReplyError(`reply '${key}' must be a non-empty string`);
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length > max) throw new ReplyError(`reply '${key}' is longer than ${max} characters`);
  return s;
};

/** A skip is a valid answer however long its reason: shorten it, never refuse it. */
const skipReason = (v: unknown): string => {
  const s = line(v, 'reason', Infinity);
  if (s.length <= MAX_REASON_CHARS) return s;
  console.error(`[blog-draft] full skip reason: ${s}`);
  return `${s.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`;
};

/** The `categories:` list of blog.config.yaml: the only categories a post may use. */
export function loadCategories(configPath: string): string[] {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`cannot read ${configPath}: ${(e as Error).message}`);
  }
  let config: unknown;
  try {
    config = loadYaml(text, { schema: JSON_SCHEMA });
  } catch (e) {
    throw new Error(`${configPath} is not valid YAML: ${(e as Error).message}`);
  }
  const list: unknown = isObj(config) ? config.categories : undefined;
  if (!Array.isArray(list) || list.length === 0 || !list.every((c): c is string => typeof c === 'string' && c.trim() !== '')) {
    throw new Error(`${configPath}: categories must be a non-empty list of names`);
  }
  return list;
}

export function parseReply(text: string, categories: readonly string[]): Reply {
  const unfenced = text.replace(/^\s*```(?:json)?\s*\n/, '').replace(/\n```\s*$/, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end < start) throw new ReplyError('reply has no JSON object');
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced.slice(start, end + 1));
  } catch (e) {
    throw new ReplyError(`reply is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new ReplyError('reply is not a JSON object');
  if (raw.status === 'skipped') return { status: 'skipped', reason: skipReason(raw.reason) };
  if (raw.status !== 'drafted') throw new ReplyError(`reply status must be "drafted" or "skipped", got ${JSON.stringify(raw.status)}`);
  const slug = line(raw.slug, 'slug', 80);
  if (!SLUG_RE.test(slug)) throw new ReplyError(`reply slug '${slug}' must be lowercase letters, digits and -`);
  if (typeof raw.body !== 'string' || !raw.body.trim()) throw new ReplyError("reply 'body' must be non-empty markdown");
  const imagesRaw = raw.images ?? [];
  if (!Array.isArray(imagesRaw) || imagesRaw.length > MAX_IMAGES) throw new ReplyError(`reply 'images' must be a list of at most ${MAX_IMAGES}`);
  const images = imagesRaw.map((im, i) => {
    if (!isObj(im)) throw new ReplyError(`reply images[${i}] is not an object`);
    const file = line(im.file, `images[${i}].file`, 60);
    if (!IMAGE_RE.test(file)) throw new ReplyError(`reply images[${i}].file '${file}' is not a <name>.jpg`);
    return { file, alt: line(im.alt, `images[${i}].alt`), caption: typeof im.caption === 'string' ? im.caption.replace(/\s+/g, ' ').trim() : '' };
  });
  const category = line(raw.category, 'category', 60);
  if (!categories.includes(category)) throw new ReplyError(`reply category '${category}' is not one of: ${categories.join(', ')}`);
  return {
    status: 'drafted',
    slug,
    title: line(raw.title, 'title', 200),
    excerpt: line(raw.excerpt, 'excerpt', 400),
    category,
    project: line(raw.project, 'project', 80),
    body: raw.body.replace(/\r\n/g, '\n').trim(),
    images,
  };
}

/** Refuses a subject outside the pre-call candidates (and the brief's project, when there is one). */
export function checkSubject(project: string, plan: SubjectPlan): void {
  if (plan.brief_project && project !== plan.brief_project) {
    throw new ReplyError(`subject refused: commissioned post is about ${project}, not the brief's project ${plan.brief_project}`);
  }
  if (!plan.candidates.some((c) => c.slug === project)) {
    throw new ReplyError(`subject refused: ${project} is not one of the candidates (${plan.candidates.map((c) => c.slug).join(', ')})`);
  }
}

const mdEscape = (s: string) => s.replace(/[[\]\\]/g, (c) => `\\${c}`);

export function writeDraft(reply: DraftReply, gathered: GatherResult, gatherDir: string, out: string): void {
  const subject = gathered.subjects.find((s) => s.slug === reply.project);
  const allowed = new Set(subject?.screenshots ?? []);
  mkdirSync(path.join(out, 'images'), { recursive: true });
  const addImage = (file: string) => {
    const src = path.join(gatherDir, 'shots', file);
    if (!existsSync(src) || statSync(src).size > MAX_IMAGE_BYTES) throw new ReplyError(`image ${file} is missing or over ${MAX_IMAGE_BYTES} bytes`);
    copyFileSync(src, path.join(out, 'images', file));
  };
  const refOf = (file: string) => `/blog-images/${reply.slug}/${file}`;
  // The model often writes the project's slug as the folder. The file name decides: a gathered
  // screenshot gets the post's folder; any other reference stays as is for bp_validate_post to refuse.
  let body = reply.body.replace(/\/blog-images\/[^) "\n]*/g, (found) => {
    const file = path.posix.basename(found);
    if (!allowed.has(file)) return found;
    addImage(file);
    return refOf(file);
  });
  for (const im of reply.images) {
    if (!allowed.has(im.file)) throw new ReplyError(`image ${im.file} is not a screenshot gathered for ${reply.project}`);
    addImage(im.file);
    const ref = refOf(im.file);
    if (!body.includes(ref)) {
      const title = im.caption ? ` "${im.caption.replace(/"/g, "'")}"` : '';
      body += `\n\n![${mdEscape(im.alt)}](${ref}${title})`;
    }
  }
  const q = (v: string) => JSON.stringify(v);
  const post = [
    '---',
    `slug: ${reply.slug}`,
    `title: ${q(reply.title)}`,
    `excerpt: ${q(reply.excerpt)}`,
    `category: ${q(reply.category)}`,
    `project: ${reply.project}`,
    '---',
    body,
    '',
  ].join('\n');
  writeFileSync(path.join(out, 'post.md'), post);
  mkdirSync(path.join(out, 'artifacts'), { recursive: true });
  const { slug, title, excerpt, category, project } = reply;
  writeFileSync(path.join(out, 'artifacts', 'draft-meta.json'), JSON.stringify({ slug, title, excerpt, category, project }) + '\n');
}

export function apply(opts: { replyFile: string; plan: SubjectPlan; gatherDir: string; out: string }): Reply {
  const reply = parseReply(replyText(readFileSync(opts.replyFile, 'utf8')), loadCategories(DEFAULT_CONFIG));
  if (reply.status === 'skipped') return reply;
  checkSubject(reply.project, opts.plan);
  if (!SLUG_RE.test(reply.project)) throw new ReplyError(`subject refused: bad project slug ${reply.project}`);
  let gathered: GatherResult;
  try {
    gathered = JSON.parse(readFileSync(path.join(opts.gatherDir, 'gather.json'), 'utf8'));
  } catch (e) {
    throw new ReplyError(`cannot read gather.json: ${(e as Error).message}`);
  }
  // Only the first MAX_SUBJECTS candidates were gathered; a post about another has no scan input.
  if (!Array.isArray(gathered.subjects) || !gathered.subjects.some((s) => s.slug === reply.project)) {
    throw new ReplyError(`subject refused: ${reply.project} has no scan input (gathered: ${(gathered.subjects ?? []).map((s) => s.slug).join(', ')})`);
  }
  writeDraft(reply, gathered, opts.gatherDir, opts.out);
  return reply;
}

async function main(): Promise<number> {
  const [cmd, ...args] = process.argv.slice(2);
  const get = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const usage = () => {
    console.error('usage: blog-draft-gather.ts gather --root <repo> --subjects <plan.json> --out <dir> [--context <file>] [--slot <ISO>]\n'
      + '       blog-draft-gather.ts apply --reply <file> --subjects <plan.json> --gather <dir> --out <dir>');
    return 2;
  };
  const subjectsFile = get('--subjects');
  if (!subjectsFile) return usage();
  let plan: SubjectPlan;
  try {
    plan = JSON.parse(readFileSync(subjectsFile, 'utf8'));
    if (!isObj(plan) || !Array.isArray(plan.candidates)) throw new Error('no candidates list');
  } catch (e) {
    console.log(`cannot read the subject plan: ${(e as Error).message}`);
    return 1;
  }
  if (cmd === 'gather') {
    const root = get('--root');
    const outDir = get('--out');
    if (!root || !outDir) return usage();
    try {
      mkdirSync(outDir, { recursive: true });
      const { result, noFacts } = gather({
        root, plan, catalog: await loadCatalog(), outDir, contextFile: get('--context'), slot: get('--slot') ?? new Date().toISOString(),
      });
      if (noFacts.length > 0) {
        const candidates = plan.candidates.filter((c) => !noFacts.includes(c.slug));
        writeFileSync(subjectsFile, JSON.stringify({ ...plan, candidates, no_facts: noFacts }) + '\n');
      }
      if (result.subjects.length === 0) {
        console.log(`no candidate has a listing or new commits: ${noFacts.join(', ')}`);
        return 3;
      }
      return 0;
    } catch (e) {
      console.log(`gather failed: ${(e as Error).message}`);
      return 1;
    }
  }
  if (cmd === 'apply') {
    const replyFile = get('--reply');
    const gatherDir = get('--gather');
    const out = get('--out');
    if (!replyFile || !gatherDir || !out) return usage();
    try {
      const r = apply({ replyFile, plan, gatherDir, out });
      if (r.status === 'skipped') {
        console.log(r.reason);
        return 3;
      }
      console.log(r.project);
      return 0;
    } catch (e) {
      console.log((e as Error).message);
      return 1;
    }
  }
  return usage();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => process.exit(code));
