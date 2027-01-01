import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { identityHits } from './identity-denylist';

// Exercises the identity guard (docs/identity-boundary.md) in throwaway repos with a
// SYNTHETIC deny-list. The real strings must never appear in this repo, tests included.
const GUARD = join(__dirname, '../scripts/identity-guard.sh');
const EMAIL = 'zz-forbidden-owner@example.invalid';
const SURNAME = 'Qqsurnameqq';
const ZERO = '0'.repeat(40);

describe('identity-guard.sh', () => {
  let dir: string;
  let repo: string;
  let denylist: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8', env: { ...process.env, ...isolatedGit } }).trim();
  const isolatedGit = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

  function guard(args: string[], opts: { input?: string; env?: Record<string, string> } = {}) {
    const r = spawnSync('bash', [GUARD, ...args], {
      cwd: repo,
      input: opts.input,
      encoding: 'utf-8',
      timeout: 15_000,
      env: { ...process.env, ...isolatedGit, BILKO_IDENTITY_DENYLIST: denylist, ...opts.env },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  function commitFile(path: string, body: string, message = `add ${path}`) {
    writeFileSync(join(repo, path), body);
    git('add', path);
    git('commit', '-q', '--no-verify', '-m', message);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'identity-guard-'));
    repo = join(dir, 'repo');
    mkdirSync(repo);
    denylist = join(dir, 'denylist');
    writeFileSync(denylist, `# comment\n${EMAIL}\n\n${SURNAME}\n`);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Bilko');
    git('config', 'user.email', 'bilko@bilko.run');
    commitFile('README.md', 'hello\n', 'init');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('blocks a staged line with a deny-listed string, case-insensitively, without echoing it', () => {
    writeFileSync(join(repo, 'notes.md'), `Requested by the owner (${EMAIL.toUpperCase()})\n`);
    git('add', 'notes.md');
    const r = guard(['pre-commit']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('notes.md: 1 line(s), deny-list entry #1');
    expect(r.out.toLowerCase()).not.toContain(EMAIL);
  });

  it('allows a commit that only removes a deny-listed line', () => {
    commitFile('old.md', `by ${SURNAME}\n`);
    git('rm', '-q', 'old.md');
    expect(guard(['pre-commit']).status).toBe(0);
  });

  it('blocks a deny-listed author identity', () => {
    const r = guard(['pre-commit'], { env: { GIT_AUTHOR_EMAIL: EMAIL } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('identity');
  });

  it('blocks a deny-listed commit message but ignores git comment lines', () => {
    const msg = join(dir, 'msg');
    writeFileSync(msg, `fix\n# ${EMAIL}\n`);
    expect(guard(['commit-msg', msg]).status).toBe(0);
    writeFileSync(msg, `fix for ${SURNAME}\n`);
    expect(guard(['commit-msg', msg]).status).toBe(1);
  });

  it('blocks a push whose new commits add a deny-listed string, even if a later commit removes it', () => {
    git('init', '-q', '--bare', join(dir, 'remote.git'));
    git('remote', 'add', 'origin', join(dir, 'remote.git'));
    git('push', '-q', '--no-verify', 'origin', 'main');
    const base = git('rev-parse', 'HEAD');
    commitFile('leak.md', `${EMAIL}\n`);
    git('rm', '-q', 'leak.md');
    git('commit', '-q', '--no-verify', '-m', 'remove');
    const r = guard(['pre-push', 'origin'], { input: `HEAD ${git('rev-parse', 'HEAD')} refs/heads/main ${base}\n` });
    expect(r.status).toBe(1);
    expect(r.out).toContain('leak.md: 1 line(s), deny-list entry #1');
  });

  it('lets a clean push through and only warns on a deny-listed identity', () => {
    git('init', '-q', '--bare', join(dir, 'remote.git'));
    git('remote', 'add', 'origin', join(dir, 'remote.git'));
    git('push', '-q', '--no-verify', 'origin', 'main');
    const base = git('rev-parse', 'HEAD');
    execFileSync('git', ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'empty'], {
      cwd: repo,
      env: { ...process.env, ...isolatedGit, GIT_AUTHOR_EMAIL: EMAIL },
    });
    const r = guard(['pre-push', 'origin'], { input: `refs/heads/main ${git('rev-parse', 'HEAD')} refs/heads/main ${base}\n` });
    expect(r.status).toBe(0);
    expect(r.out).toContain('warning: 1 pushed commit(s)');
    // A new branch is scanned against everything not already on the remote.
    const fresh = guard(['pre-push', 'origin'], { input: `refs/heads/x ${git('rev-parse', 'HEAD')} refs/heads/x ${ZERO}\n` });
    expect(fresh.status).toBe(0);
  });

  it('tree mode lists matching tracked files and exits 1, and exits 0 on a clean tree', () => {
    const clean = guard(['tree']);
    expect(clean.status).toBe(0);
    // The count is what lets a CI log prove the scan had real entries to check.
    expect(clean.out).toContain('(2 entries checked)');
    commitFile('a.json', `{"by": "${SURNAME.toLowerCase()}"}\n`);
    const r = guard(['tree']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('a.json: 1 line(s), deny-list entry #2');
    expect(guard(['tree', 'HEAD~1']).status).toBe(0);
  });

  it('tree mode reports a binary file that holds a deny-listed string, without echoing it', () => {
    commitFile('photo.png', `\u0000\u0001exif:${EMAIL}\u0000\n`);
    const r = guard(['tree']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('photo.png: 1 line(s), deny-list entry #1');
    expect(r.out.toLowerCase()).not.toContain(EMAIL);
  });

  it('is a no-op without a deny-list, and treats an empty one as no entries', () => {
    writeFileSync(join(repo, 'n.md'), `${EMAIL}\n`);
    git('add', 'n.md');
    expect(guard(['pre-commit'], { env: { BILKO_IDENTITY_DENYLIST: join(dir, 'missing') } }).status).toBe(0);
    writeFileSync(denylist, '\n# only comments\n');
    expect(guard(['pre-commit']).status).toBe(0);
  });

  describe('word: entries', () => {
    const NAME = 'Qqnameqq';
    const LONGER = `${NAME}xy`;

    const staged = (line: string) => {
      writeFileSync(join(repo, 'notes.md'), `${line}\n`);
      git('add', 'notes.md');
      return guard(['pre-commit']);
    };

    beforeEach(() => writeFileSync(denylist, `word:${NAME}\n`));

    it('blocks the name as a whole word in any case, without echoing it', () => {
      for (const line of [NAME, `by ${NAME.toUpperCase()}.`, `${NAME.toLowerCase()}'s kit`, `(${NAME} Persona)`, `${LONGER} and ${NAME}`]) {
        const r = staged(line);
        expect(r.status, line).toBe(1);
        expect(r.out).toContain('notes.md: 1 line(s), deny-list entry #1');
        expect(r.out.toLowerCase()).not.toContain(NAME.toLowerCase());
      }
    });

    it('allows a longer word that contains the name', () => {
      for (const line of [`github.com/${LONGER}/repo`, `x${NAME}`, `${NAME}_x`, `${NAME}9`]) {
        expect(staged(line).status, line).toBe(0);
      }
    });

    it('applies to commit messages and pushes', () => {
      const msg = join(dir, 'msg');
      writeFileSync(msg, `fix ${LONGER}\n`);
      expect(guard(['commit-msg', msg]).status).toBe(0);
      writeFileSync(msg, `fix for ${NAME}\n`);
      expect(guard(['commit-msg', msg]).status).toBe(1);

      git('init', '-q', '--bare', join(dir, 'remote.git'));
      git('remote', 'add', 'origin', join(dir, 'remote.git'));
      git('push', '-q', '--no-verify', 'origin', 'main');
      const base = git('rev-parse', 'HEAD');
      const push = () => guard(['pre-push', 'origin'], { input: `HEAD ${git('rev-parse', 'HEAD')} refs/heads/main ${base}\n` });
      commitFile('ok.md', `${LONGER}\n`);
      expect(push().status).toBe(0);
      commitFile('leak.md', `${NAME}\n`);
      const r = push();
      expect(r.status).toBe(1);
      expect(r.out).toContain('leak.md: 1 line(s), deny-list entry #1');
    });

    it('tree mode reports the whole word only, in text and binary files, but not in wasm', () => {
      commitFile('longer.md', `${LONGER}\n`);
      commitFile('engine.wasm', `\u0000credits ${NAME} Someone\u0000\n`);
      expect(guard(['tree']).status).toBe(0);
      commitFile('a.md', `by ${NAME}\n`);
      commitFile('photo.png', `\u0000exif:${NAME}\u0000\n`);
      const r = guard(['tree']);
      expect(r.status).toBe(1);
      expect(r.out).toContain('a.md: 1 line(s), deny-list entry #1');
      expect(r.out).toContain('photo.png: 1 line(s), deny-list entry #1');
      expect(r.out).not.toContain('longer.md');
      expect(r.out).not.toContain('engine.wasm');
      expect(guard(['tree', 'HEAD~2']).status).toBe(0);
    });

    it('leaves wasm out for word: entries only', () => {
      writeFileSync(denylist, `${EMAIL}\nword:${NAME}\n`);
      commitFile('engine.wasm', `\u0000${EMAIL} ${NAME}\u0000\n`);
      const r = guard(['tree']);
      expect(r.status).toBe(1);
      expect(r.out).toContain('engine.wasm: 1 line(s), deny-list entry #1');
      expect(r.out).not.toContain('entry #2');
    });

    it('drops an empty word: entry instead of matching everything', () => {
      writeFileSync(denylist, `word:\nWORD:  \n${SURNAME}\n`);
      expect(staged('anything').status).toBe(0);
      expect(staged(SURNAME).status).toBe(1);
    });
  });

  describe('pre-push of local main as a whole', () => {
    const MAIN = 'refs/heads/main';
    let base: string;

    const head = () => git('rev-parse', 'HEAD');
    const line = (localRef = MAIN, remoteRef = MAIN, remoteSha = base) => `${localRef} ${head()} ${remoteRef} ${remoteSha}\n`;
    const push = (input: string, env?: Record<string, string>) => guard(['pre-push', 'origin'], { input, env });
    const addCommits = (n: number) => {
      for (let i = 1; i <= n; i++) git('commit', '-q', '--no-verify', '--allow-empty', '-m', `parked ${i}.`);
    };

    beforeEach(() => {
      base = head();
    });

    it('refuses more than one commit, listing them and the way to ship only your own', () => {
      addCommits(2);
      const r = push(line());
      expect(r.status).toBe(1);
      expect(r.out).toContain('2 commits');
      expect(r.out).toContain(`${git('rev-parse', '--short', 'HEAD')} parked 2.`);
      expect(r.out).toContain(`${git('rev-parse', '--short', 'HEAD~1')} parked 1.`);
      expect(r.out).toContain('<sha>:main');
      expect(r.out).toContain('throwaway worktree');
      expect(r.out).toContain('docs/repo-writers.md');
    });

    it('lists at most 20 commits but names the full count', () => {
      addCommits(22);
      const r = push(line());
      expect(r.status).toBe(1);
      expect(r.out).toContain('22 commits');
      expect(r.out.match(/parked \d+\./g)).toHaveLength(20);
    });

    it('refuses when the count cannot be worked out', () => {
      addCommits(1);
      for (const remoteSha of [ZERO, 'd'.repeat(40)]) {
        const r = push(line(MAIN, MAIN, remoteSha));
        expect(r.status, remoteSha).toBe(1);
        expect(r.out).toContain('cannot count');
        expect(r.out).toContain('docs/repo-writers.md');
      }
    });

    it('refuses with no deny-list and with an empty one', () => {
      addCommits(2);
      const missing = { BILKO_IDENTITY_DENYLIST: join(dir, 'missing') };
      expect(push(line(), missing).status).toBe(1);
      expect(push(line('HEAD'), missing).status).toBe(0);
      writeFileSync(denylist, '\n# only comments\n');
      expect(push(line()).status).toBe(1);
      expect(push(line('HEAD')).status).toBe(0);
    });

    it('checks every stdin line, not only the first', () => {
      addCommits(2);
      expect(push(line('refs/heads/x', 'refs/heads/x') + line()).status).toBe(1);
    });

    it('lets BILKO_PUSH_WHOLE_MAIN=1 through with a warning, and no other value', () => {
      addCommits(2);
      const r = push(line(), { BILKO_PUSH_WHOLE_MAIN: '1' });
      expect(r.status).toBe(0);
      expect(r.out).toContain('warning');
      expect(r.out).toContain('BILKO_PUSH_WHOLE_MAIN');
      expect(push(line(MAIN, MAIN, ZERO), { BILKO_PUSH_WHOLE_MAIN: '1' }).status).toBe(0);
      expect(push(line(), { BILKO_PUSH_WHOLE_MAIN: '0' }).status).toBe(1);
    });

    it('still runs the identity checks on every line, override or not', () => {
      const clean = line();
      commitFile('leak.md', `${EMAIL}\n`);
      const one = push(clean + line());
      expect(one.status).toBe(1);
      expect(one.out).toContain('leak.md: 1 line(s), deny-list entry #1');
      addCommits(1);
      const r = push(clean + line(), { BILKO_PUSH_WHOLE_MAIN: '1' });
      expect(r.status).toBe(1);
      expect(r.out).toContain('leak.md: 1 line(s), deny-list entry #1');
    });

    it('allows one new commit, other refs at any count, a deletion and an empty stdin', () => {
      addCommits(1);
      expect(push(line()).status).toBe(0);
      addCommits(2);
      for (const input of [
        line('HEAD'),
        line(head()),
        line('refs/heads/x'),
        line(MAIN, 'refs/heads/x'),
        line('refs/heads/x', 'refs/heads/x', ZERO),
        `(delete) ${ZERO} ${MAIN} ${base}\n`,
        '',
      ]) {
        const r = push(input);
        expect(r.status, input).toBe(0);
        expect(r.out, input).toBe('');
      }
    });

    it('refuses a real `git push origin main` through the installed hook, leaving the remote unchanged', () => {
      const remote = join(dir, 'remote.git');
      git('init', '-q', '--bare', remote);
      git('remote', 'add', 'origin', remote);
      git('push', '-q', '--no-verify', 'origin', 'main');
      mkdirSync(join(repo, 'scripts'));
      for (const f of ['identity-guard.sh', 'install-git-hooks.sh']) {
        copyFileSync(join(__dirname, '../scripts', f), join(repo, 'scripts', f));
      }
      const env = { ...process.env, ...isolatedGit, BILKO_IDENTITY_DENYLIST: denylist };
      const run = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { cwd: repo, encoding: 'utf-8', timeout: 15_000, env });
      expect(run('bash', 'scripts/install-git-hooks.sh').status).toBe(0);
      const remoteMain = () => git('--git-dir', remote, 'rev-parse', MAIN);

      addCommits(2);
      const refused = run('git', 'push', 'origin', 'main');
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('2 commits');
      expect(remoteMain()).toBe(base);

      // The same commits by sha are a deliberate push, and then one more on main is fine.
      expect(run('git', 'push', 'origin', `${head()}:${MAIN}`).status).toBe(0);
      addCommits(1);
      expect(run('git', 'push', 'origin', 'main').status).toBe(0);
      expect(remoteMain()).toBe(head());
    });
  });

  // Runs the real run block from ci.yml with a copy of the real guard. `bash -e` is the shell
  // Actions logs for a step with no shell key: no pipefail, so a pipe would lose a hit's exit 1.
  describe('CI Identity scan step', () => {
    const EVENTS = ['push', 'pull_request'];
    const UNUSABLE = [
      ['comment lines', '# the owner email goes here\n# and the surname\n'],
      ['whitespace', '  \n\t\n \n'],
      ['blank CRLF lines', '\r\n\r\n'],
      ['empty word: lines', 'word:\nWORD:  \n'],
    ];
    const workflow = yaml.load(readFileSync(join(__dirname, '../.github/workflows/ci.yml'), 'utf-8')) as {
      jobs: { check: { steps: { name?: string; run?: string }[] } };
    };
    const { run } = workflow.jobs.check.steps.find((s) => s.name === 'Identity scan')!;

    // GitHub hands a step a missing secret as an empty string.
    function step(event: string, secret: string) {
      const script = join(dir, 'step.sh');
      writeFileSync(script, run!);
      const r = spawnSync('bash', ['-e', script], {
        cwd: repo,
        encoding: 'utf-8',
        timeout: 15_000,
        env: { ...process.env, ...isolatedGit, GITHUB_EVENT_NAME: event, IDENTITY_DENYLIST: secret },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    }

    beforeEach(() => {
      mkdirSync(join(repo, 'scripts'));
      copyFileSync(GUARD, join(repo, 'scripts/identity-guard.sh'));
    });

    it.each(EVENTS.flatMap((event) => UNUSABLE.map(([what, secret]) => [event, what, secret])))(
      'fails %s when the secret holds only %s',
      (event, _what, secret) => {
        const r = step(event, secret);
        expect(r.status).toBe(1);
        expect(r.out).toContain('::error::IDENTITY_DENYLIST has no usable entries');
        expect(r.out).not.toContain('entries checked');
      },
    );

    it('fails a push without the secret, and only warns on a pull request', () => {
      const push = step('push', '');
      expect(push.status).toBe(1);
      expect(push.out).toContain('::error::IDENTITY_DENYLIST secret not set');
      const pr = step('pull_request', '');
      expect(pr.status).toBe(0);
      expect(pr.out).toContain('::warning::IDENTITY_DENYLIST secret not available');
      expect(pr.out).not.toContain('::error::');
    });

    it.each(EVENTS)('passes %s on a clean tree and logs the entry count', (event) => {
      const r = step(event, `# comment\n${EMAIL}\n\n${SURNAME}\n`);
      expect(r.status).toBe(0);
      expect(r.out).toContain('(2 entries checked)');
      expect(r.out).not.toContain('::error::');
    });

    it.each(EVENTS)('fails %s on a tracked match without printing the entry', (event) => {
      commitFile('a.md', `by ${EMAIL.toUpperCase()}\n`);
      const r = step(event, `${EMAIL}\n`);
      expect(r.status).toBe(1);
      expect(r.out).toContain('a.md: 1 line(s), deny-list entry #1');
      expect(r.out.toLowerCase()).not.toContain(EMAIL);
      expect(r.out).not.toContain('no usable entries');
    });
  });
});

describe('identityHits', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reports entry numbers from the CI secret, and treats a word: entry as a substring', () => {
    vi.stubEnv('IDENTITY_DENYLIST', `# comment\n${EMAIL}\n\nword:${SURNAME}\n`);
    expect(identityHits(`to ${EMAIL.toUpperCase()}`)).toEqual([1]);
    expect(identityHits(`${SURNAME.toLowerCase()}xy`)).toEqual([2]);
    expect(identityHits('clean output')).toEqual([]);
  });

  it('falls back to the local deny-list file, and checks nothing without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-hits-'));
    const file = join(dir, 'denylist');
    vi.stubEnv('IDENTITY_DENYLIST', '');
    vi.stubEnv('BILKO_IDENTITY_DENYLIST', file);
    expect(identityHits(EMAIL)).toEqual([]);
    writeFileSync(file, `${EMAIL}\r\n`);
    expect(identityHits(EMAIL)).toEqual([1]);
    rmSync(dir, { recursive: true, force: true });
  });
});
