import type { Call, GitCall } from './calls'
import type { Env, Mode, Violation } from './rules'

// Work git never stored: changes in the index or the working tree, and untracked files. A command that discards
// them has no undo, while discarded commits stay in the reflog. The tree is read before the command runs, so an
// earlier `git stash` or `git commit` in the same command counts as having saved it.
export type Saved = Map<string, { added: boolean; tracked: boolean; untracked: boolean }>

// What a call discards: changes against the index or HEAD (in the paths it names, or everywhere), or untracked files.
type Loss = { what: string } & ({ base: 'index' | 'HEAD'; paths: string[] } | { clean: string[] })

// Pathspecs for everything below the current directory or the repository. A command that names files or
// directories is a deliberate choice, and undoing one's own edit that way is normal work.
const EVERYTHING = new Set(['.', './', '*', ':/', ':/.', ':/*', ':', ':(top)', ':(top).'])
const CLEAN_VALUE = new Set(['-e', '--exclude'])
const RESTORE_VALUE = new Set(['-s', '--source', '--conflict', '--pathspec-from-file', '-U', '--unified', '--inter-hunk-context'])

const before = (args: string[]): string[] => (args.includes('--') ? args.slice(0, args.indexOf('--')) : args)
const after = (args: string[]): string[] => (args.includes('--') ? args.slice(args.indexOf('--') + 1) : [])
// A one-letter flag on its own or in a cluster (`-fd`).
const short = (opts: string[], letter: string): boolean => opts.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter))
const broad = (paths: string[]): string[] => paths.filter((p) => EVERYTHING.has(p))

function cleans(call: GitCall): Loss | null {
  const opts: string[] = []
  let force = call.overrides['clean.requireforce'] === 'false'
  const own = before(call.args)
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!
    if (CLEAN_VALUE.has(a)) {
      opts.push(a, own[++i] ?? '')
      continue
    }
    if (a === '--dry-run' || a === '--interactive' || a === '-X') return null
    if (a === '--force') force = true
    if (!/^-[A-Za-z]/.test(a)) {
      if (a !== '--quiet') opts.push(a)
      continue
    }
    // In a cluster `e` takes the rest as its pattern, or the next word.
    const cut = a.indexOf('e')
    const letters = cut === -1 ? a.slice(1) : a.slice(1, cut)
    if (/[niX]/.test(letters)) return null
    if (letters.includes('f')) force = true
    // `q` would hide the list, and `x` would add ignored files, which are mostly build output.
    const kept = letters.replace(/[qx]/g, '')
    if (kept) opts.push(`-${kept}`)
    if (cut !== -1) opts.push('-e', a.slice(cut + 1) || (own[++i] ?? ''))
  }
  if (!force) return null
  const paths = after(call.args)
  return { what: 'git clean', clean: [...opts, ...(paths.length ? ['--', ...paths] : [])] }
}

function lossOf(call: GitCall): Loss | null {
  const { sub, args } = call
  const opts = before(args)
  if (sub === 'clean') return cleans(call)
  if (sub === 'reset') return opts.includes('--hard') ? { what: 'git reset --hard', base: 'HEAD', paths: [] } : null
  if (sub === 'switch') {
    return short(opts, 'f') || opts.includes('--force') || opts.includes('--discard-changes') ? { what: 'git switch --discard-changes', base: 'HEAD', paths: [] } : null
  }
  if (opts.includes('--patch') || short(opts, 'p')) return null
  if (sub === 'checkout') {
    // `--ours` and `--theirs` settle a conflict.
    if (opts.includes('--ours') || opts.includes('--theirs')) return null
    const words = opts.filter((a) => !a.startsWith('-'))
    const named = args.includes('--') ? after(args) : words
    const paths = broad(named)
    // With a commit before the paths, staged changes are replaced too.
    if (paths.length) return { what: `git checkout ${paths[0]}`, base: words.some((w) => !EVERYTHING.has(w)) ? 'HEAD' : 'index', paths }
    const forced = opts.includes('--force') || short(opts, 'f')
    return forced && !args.includes('--') ? { what: 'git checkout --force', base: 'HEAD', paths: [] } : null
  }
  if (sub !== 'restore' || opts.includes('--ours') || opts.includes('--theirs')) return null
  const staged = opts.includes('--staged') || short(opts, 'S')
  // `--staged` alone only unstages; the file keeps its content.
  if (staged && !(opts.includes('--worktree') || short(opts, 'W'))) return null
  const words = opts.filter((a, i) => !a.startsWith('-') && !RESTORE_VALUE.has(opts[i - 1] ?? ''))
  const paths = broad([...words, ...after(args)])
  const source = opts.some((a) => a === '-s' || a === '--source' || a.startsWith('--source=') || /^-s./.test(a))
  return paths.length ? { what: `git restore ${paths[0]}`, base: staged || source ? 'HEAD' : 'index', paths } : null
}

// Records what a `git stash`, `git add` or `git commit` keeps. A partial stash saves only what it names.
export function trackSaved(saved: Saved, call: GitCall): void {
  const { sub, args } = call
  const state = saved.get(call.dir) ?? { added: false, tracked: false, untracked: false }
  if (sub === 'stash') {
    const verb = args[0] === undefined || args[0].startsWith('-') ? 'push' : args[0]
    if (verb === 'pop' || verb === 'apply') saved.delete(call.dir)
    const opts = before(args)
    if ((verb !== 'push' && verb !== 'save') || after(args).length || opts.some((a) => ['-p', '--patch', '-S', '--staged'].includes(a))) return
    const all = ['--include-untracked', '--all'].some((o) => opts.includes(o)) || short(opts, 'u') || short(opts, 'a')
    saved.set(call.dir, { ...state, tracked: true, untracked: state.untracked || all })
  } else if (sub === 'add' && args.some((a) => a === '-A' || a === '--all' || EVERYTHING.has(a))) {
    saved.set(call.dir, { ...state, added: true })
  } else if (sub === 'commit') {
    saved.set(call.dir, { ...state, tracked: true, untracked: state.untracked || state.added })
  }
}

const SHOWN = 3

// Files the call would discard for good. Null when git could not be run at all; a directory that is no repository
// (or does not exist yet) has nothing to lose. Runs from the session directory, which always exists.
async function lost(loss: Loss, call: GitCall, env: Env): Promise<string[] | null> {
  const args = 'clean' in loss
    ? ['clean', '-n', ...loss.clean]
    : ['diff', '--name-only', '--ignore-submodules=all', ...(loss.base === 'HEAD' ? ['HEAD'] : []), ...(loss.paths.length ? ['--', ...loss.paths] : [])]
  const r = await env.run(env.cwd, ['git', '--no-optional-locks', '-C', call.dir, ...args])
  if (r.failed) return null
  return r.ok ? r.out.split('\n').filter(Boolean) : []
}

// After `cd X; git reset --hard` the call is listed for X and for the session directory, where it runs if the cd
// fails. A cd to a directory that exists works, so the session directory is not the one at risk.
async function leftBehind(call: GitCall, calls: Call[], env: Env): Promise<boolean> {
  if (call.dir !== env.cwd || !env.exists) return false
  // The possible directories of one command share its flow.
  const others = calls.filter((c) => c.flow === call.flow && c.dir !== call.dir)
  for (const c of others) if (!(await env.exists(c.dir))) return false
  return others.length > 0
}

export async function lostWorkViolations(call: GitCall, calls: Call[], mode: Mode, env: Env, saved: Saved): Promise<Violation[]> {
  // A repository the guard cannot locate cannot be looked up either.
  if (mode === 'off' || call.opaque || call.unresolvedDir) return []
  const loss = lossOf(call)
  if (!loss) return []
  const kept = saved.get(call.dir)
  if ('clean' in loss ? kept?.untracked : kept?.tracked) return []
  if (await leftBehind(call, calls, env)) return []
  const files = await lost(loss, call, env)
  if (files === null) {
    return [{
      rule: 'lost-work',
      mode,
      message: `lost-work: git could not be run in ${call.dir} to check what ${loss.what} would discard (it failed or timed out), so the command was blocked. Retry it.`,
    }]
  }
  if (!files.length) return []
  // `git clean -n` words its lines "Would remove X".
  const names = files.slice(0, SHOWN).map((f) => f.replace(/^Would remove /, '')).join(', ')
  const more = files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ''
  const untracked = 'clean' in loss
  return [{
    rule: 'lost-work',
    mode,
    message:
      `lost-work: ${loss.what} in ${call.dir} would discard ${untracked ? 'untracked files' : 'uncommitted changes'} that git cannot bring back (${names}${more}). ` +
      `They may be the user's. Commit them or run \`git stash push${untracked ? ' --include-untracked' : ''}\` there first, then retry; in a merge or rebase, use its --abort instead.`,
  }]
}
