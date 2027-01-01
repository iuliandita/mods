import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseConfig } from '../claude/hooks/rules'
import { checkCommand } from './check'
import { nodeEnv } from './env'

// Real repositories: what these commands discard is git's answer, so a fake one would only test itself.
let root: string
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' })

type Tree = 'clean' | 'unstaged' | 'staged' | 'untracked' | 'ignored' | 'dirty'

function repo(name: string, tree: Tree): void {
  const dir = join(root, name)
  mkdirSync(join(dir, 'sub'), { recursive: true })
  git(dir, 'init', '-q', '-b', 'work')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  writeFileSync(join(dir, 'sub/b.txt'), 'b\n')
  writeFileSync(join(dir, '.gitignore'), 'build/\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  const all = tree === 'dirty'
  if (all || tree === 'staged') {
    writeFileSync(join(dir, 'sub/b.txt'), 'staged\n')
    git(dir, 'add', '-A')
  }
  if (all || tree === 'unstaged') writeFileSync(join(dir, 'a.txt'), 'changed\n')
  if (all || tree === 'untracked') writeFileSync(join(dir, 'new file.txt'), 'new\n')
  if (all || tree === 'ignored') {
    mkdirSync(join(dir, 'build'))
    writeFileSync(join(dir, 'build/out.js'), 'x\n')
  }
}

const check = (command: string, tree: string, mode = 'on', cwd = join(root, tree)) => checkCommand(command, parseConfig({ modeLostWork: mode }), nodeEnv(cwd, () => ({})))

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'guard-lost-'))
  for (const tree of ['clean', 'unstaged', 'staged', 'untracked', 'ignored', 'dirty'] as const) repo(tree, tree)
  mkdirSync(join(root, 'plain'))
  repo('stashed', 'dirty')
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

const DENIED: [tree: Tree, command: string][] = [
  ['unstaged', 'git reset --hard'],
  ['staged', 'git reset --hard origin/work'],
  ['unstaged', 'rtk git reset -q --hard HEAD~1'],
  ['unstaged', 'git fetch && git reset --hard origin/work'],
  ['unstaged', "bash -c 'git reset --hard'"],
  ['unstaged', 'cd sub && git reset --hard'],
  ['unstaged', 'git checkout -- .'],
  ['unstaged', 'git checkout .'],
  ['unstaged', 'cd sub && git checkout :/'],
  ['staged', 'git checkout HEAD -- .'],
  ['staged', 'git checkout HEAD .'],
  ['unstaged', 'git checkout -f work'],
  ['staged', 'git checkout --force'],
  ['unstaged', 'git switch -f work'],
  ['staged', 'git switch --discard-changes work'],
  ['unstaged', 'git restore .'],
  ['unstaged', 'git restore -- .'],
  ['staged', 'git restore --staged --worktree .'],
  ['staged', 'git restore -SW .'],
  ['staged', 'git restore --source=HEAD~0 .'],
  ['staged', 'git restore -s HEAD .'],
  ['untracked', 'git clean -f'],
  ['untracked', 'git clean -fdx'],
  ['untracked', 'git clean -d --force'],
  ['untracked', 'git clean -qfd .'],
  ['untracked', 'git clean -fde "*.log"'],
  ['untracked', 'git -c clean.requireForce=false clean -d'],
  // A plain stash and a commit without `git add -A` leave untracked files; `stash pop` brings the changes back.
  ['dirty', 'git stash && git clean -fd'],
  ['dirty', 'git commit -qm x && git clean -fd'],
  ['dirty', 'git stash -u && git pull && git stash pop && git reset --hard'],
  ['dirty', 'git stash push -- a.txt && git reset --hard'],
  // A cd that fails leaves the reset in the starting directory; one that works takes it to the new one.
  ['unstaged', 'cd missing; git reset --hard'],
  ['unstaged', 'git reset --hard; cd ../plain'],
  ['unstaged', 'cd sub; git reset --hard'],
]

test('denies a command that would discard work, and names a file', async () => {
  for (const [tree, command] of DENIED) {
    const r = await check(command, tree)
    expect([command, r.deny]).toEqual([command, expect.stringMatching(/^guard-rules: lost-work: .*(?:a\.txt|b\.txt|new file\.txt).*git stash push/)])
  }
})

test('a clean tree passes every one of them, without a notice', async () => {
  for (const [, command] of DENIED) expect([command, await check(command, 'clean')]).toEqual([command, {}])
})

const ALLOWED: [tree: string, command: string][] = [
  // Nothing of the kind the command discards.
  ['untracked', 'git reset --hard'],
  ['untracked', 'git checkout -- .'],
  ['staged', 'git checkout -- .'],
  ['staged', 'git restore .'],
  ['unstaged', 'git clean -fd'],
  ['ignored', 'git clean -fdx'],
  ['dirty', 'git clean -fdX'],
  ['untracked', 'git clean -fd -e "new*"'],
  ['unstaged', 'cd sub && git checkout -- .'],
  // Discards nothing.
  ['dirty', 'git reset'],
  ['dirty', 'git reset --soft HEAD~1'],
  ['dirty', 'git clean -n'],
  ['dirty', 'git clean -nfd'],
  ['dirty', 'git clean -fd --dry-run'],
  ['dirty', 'git restore --staged .'],
  ['dirty', 'git checkout -b other'],
  ['dirty', 'git checkout -p .'],
  ['dirty', 'git checkout --theirs .'],
  ['dirty', 'echo "git reset --hard"'],
  ['dirty', 'git commit -m "explain git reset --hard"'],
  // A named file or directory is a deliberate choice.
  ['dirty', 'git checkout -- a.txt'],
  ['dirty', 'git restore sub'],
  // Saved earlier in the same command.
  ['dirty', 'git stash && git reset --hard'],
  ['dirty', 'git stash push -u -m wip && git clean -fd && git reset --hard'],
  ['dirty', 'git add -A && git commit -qm x && git clean -fd && git reset --hard HEAD~1'],
  // The cd works, so the clean repository is the one that is reset.
  ['dirty', 'cd ../clean\ngit reset --hard'],
  ['dirty', 'cd ../clean; git clean -fd; git checkout -- .'],
  // Not a repository, or not there yet.
  ['plain', 'git reset --hard'],
  ['dirty', 'git clone -q /srv/x fresh && cd fresh && git reset --hard v1'],
  // Not looked up: the repository is elsewhere or unknown.
  ['dirty', 'ssh host "git -C /srv/app reset --hard"'],
  ['dirty', 'cd "$DIR" && git reset --hard'],
]

test('passes commands that lose nothing git cannot bring back', async () => {
  for (const [tree, command] of ALLOWED) expect([command, (await check(command, tree)).deny]).toEqual([command, undefined])
})

test('the command it suggests makes the retry pass', async () => {
  const dir = join(root, 'stashed')
  for (const command of ['git reset --hard', 'git clean -fd']) expect((await check(command, 'stashed')).deny).toContain('lost-work')
  git(dir, 'stash', 'push', '--include-untracked')
  for (const command of ['git reset --hard', 'git clean -fd']) expect(await check(command, 'stashed')).toEqual({})
})

test('checking changes nothing in the repository', async () => {
  const status = () => execFileSync('git', ['-C', join(root, 'dirty'), 'status', '--porcelain', '--ignored'], { encoding: 'utf8' })
  const seen = status()
  for (const [, command] of DENIED) await check(command, 'dirty')
  expect(status()).toBe(seen)
})

test('dry only reports, off is silent, and git that cannot run is a deny with its own message', async () => {
  const dry = await check('git reset --hard', 'dirty', 'dry')
  expect(dry.deny).toBeUndefined()
  expect(dry.notice).toContain('lost-work')
  expect(await check('git reset --hard', 'dirty', 'off')).toEqual({})
  const env = { ...nodeEnv(join(root, 'dirty'), () => ({})), run: async () => ({ ok: false, out: '', failed: true }) }
  expect((await checkCommand('git reset --hard', parseConfig({}), env)).deny).toContain('git could not be run')
})
