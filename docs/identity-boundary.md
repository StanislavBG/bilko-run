# Identity boundary

This repository is public. Bilko is the only identity that may appear in it. The owner's
real name and personal email must never appear in a tracked file, a commit message or a
commit's author or committer. Write "the owner" instead. This is the owner's identity
policy.

Do not quote the forbidden strings in this file or anywhere else in the repo. That
includes the guard, its tests and its error messages. A test that must prove a string
stays out of its output calls `identityHits` from `tests/identity-denylist.ts`. It reads
the strings at run time, from the CI secret or the local deny-list, and reports entry
numbers.

## What is not tracked

`session-manager-operations/` is gitignored. It holds Session Manager's
Epic records, chat transcripts and `exchanges.jsonl`, which can quote the owner's
identity. The files stay on disk in the main checkout, where Session Manager reads and
writes them. Do not commit a deletion of those paths: Session Manager lands an Epic with
`git merge` in the main checkout, and that merge would delete the clean copies and abort
on the dirty ones.

## The guard

`scripts/identity-guard.sh` reads the forbidden strings from a local deny-list that is
never committed. The path is `$BILKO_IDENTITY_DENYLIST`, default
`~/.config/bilko/identity-denylist`, mode 600, one string per line. Matching is
case-insensitive. Identity output names files and entry numbers, never the matched text.

An entry written `word:<string>` matches only as a whole word, so a longer word that
contains the string stays allowed. The tree scan leaves `*.wasm` out of these entries,
because compiled engines ship third-party credit lists where someone else can share the
name. The deny-list holds the owner's email, surname and first name. The first name is a
`word:` entry.

| Hook | Blocks |
|---|---|
| `pre-commit` | staged added lines, and an author or committer identity, that match |
| `commit-msg` | a commit message that matches |
| `pre-push` | pushed commits whose added lines or messages match. Matching identities only warn, because commits made before the persona identity carry the personal email. Also a push of local `main` to the remote `main` with more than one new commit, or with a count git cannot work out. |

The `main` check in `pre-push` is not about identity: it stops a push from publishing work
other plans parked on local `main`. It runs without a deny-list too. Pushes of `HEAD:main`,
`<sha>:main` and other branches skip it, and `BILKO_PUSH_WHOLE_MAIN=1` turns the refusal
into a warning. See [`repo-writers.md`](repo-writers.md), rule 1.

To set up a machine:

1. Write the deny-list file.
2. Run `pnpm hooks:install` (`scripts/install-git-hooks.sh`). Hooks live in the shared
   hooks dir, so this covers every worktree. The hooks run a copy of the guard, so a
   change to `scripts/identity-guard.sh` takes effect only after you re-run
   `scripts/install-git-hooks.sh`.

To audit the tree, run `pnpm identity:scan`. It checks binary files as well as text and
exits 1 on any hit. Its pass line gives the number of deny-list entries it checked.

CI runs the same scan on every push to `main` and every pull request. It reads the
strings from the `IDENTITY_DENYLIST` repo secret (one string per line). A pass line with an entry count in the Identity scan step shows the run used
real values.

Without the secret, a push to `main` fails. A pull request only warns and skips, because
GitHub withholds secrets from fork pull requests. The push that lands it still scans.

A secret with no usable entries fails on every event, pull requests included. That means
it holds only blank lines, lines that start with `#`, or empty `word:` lines. The guard
exits 0 when it has nothing to check, which is right for a git hook, so the step requires
the pass line instead of trusting the exit code.

The secret is a copy of the deny-list file. After you change the file, update the secret:

```bash
gh secret set IDENTITY_DENYLIST --repo StanislavBG/bilko-run < ~/.config/bilko/identity-denylist
```

`--no-verify` bypasses the hooks. Do not use it to get past the guard.

## Commit identity

This repo's local git config sets the commit identity to `Bilko <bilko@bilko.run>`. All
worktrees share that config. That address is a commit persona only: it has no mailbox,
and it is not the contact address the site publishes (`BILKO_CONTACT_EMAIL` in
`shared/bilko-profile.ts`).

## Older revisions

The current tree is clean, but older revisions on `origin` still contain the forbidden
strings:

- files under `session-manager-operations/prompt-sessions/`, from before it was gitignored
- the author and committer email of commits made before the persona identity
- the first name, in files that have since been scrubbed

The `pre-push` hook only warns about those identities, so pushing a branch that includes
them still works. Only a history rewrite removes them, using `git filter-repo` plus a
force-push of `main`. A rewrite changes every SHA, and the owner decides whether to do it.

A rewrite does not reach npm. Published tarballs do not change, so `host-kit` 0.9.0 and
older, and the legacy `@bilkobibitkov/host-kit`, keep the first name.
