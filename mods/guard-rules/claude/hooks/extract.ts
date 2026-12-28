import { REAL, UNKNOWN, type Flow, type Possible } from './flow'
import { INFRA_TOOLS, parseGh, parseGit, parseInfra, SECRET_PLACEHOLDER, type Call, type InfraTool } from './calls'
import { REDIRECT_MARK, tokenize, type Simple } from './lex'
import { basename, hasVariable } from './paths'
import { applyAssign, applyCd, applyDeclare, applyExport, applyPopd, applyPushd, applySet, applyUnset, dirOf, move, newProcState, UNSET, type ProcState } from './state'
import { IDENTITY_ENV, isDataWord, mayName, READ_ENV, TOOLS, toolWords } from './words'
import { SHELLS, shellScript, unwrap } from './wrappers'

// `opaque` lists constructs the guard does not model anywhere in the command (unparsed when the text names a
// tool); `local` lists commands it does not model that name a tool among their own words (unparsed by themselves).
export type Local = { why: string; tools: string[] }
// `remote` holds the calls of a literal `ssh host command`, which act on a repository the guard cannot look up.
export type Parsed = { calls: Call[]; ok: boolean; opaque: string[]; local: Local[]; remote: Call[] }

// A command the guard does not look through that names one of these later runs it in a way the guard cannot follow
// (xargs, flock, `find -exec`, `su -c '...'`), unless the head only prints or searches text.
const OPAQUE_TOOLS = new Set(['git', 'gh', 'glab', 'tea', 'fj', 'kubectl', 'helm', 'terraform', 'tofu', ...SHELLS])
// `cat` only copies its input, so a commit message heredoc (`"$(cat <<'EOF' ...)"`) that names a tool stays data.
const TEXT_HEADS = new Set(['echo', 'printf', 'man', 'which', 'type', 'grep', 'rg', 'cat'])
const DATA_HEADS = new Set(['ls', 'mkdir', 'rmdir', 'touch', 'cp', 'mv', 'rm', 'head', 'tail', 'wc', 'tee', 'curl', 'basename', 'dirname', 'realpath', 'readlink', 'file', 'stat', 'du', 'df', 'cut', 'uniq', 'diff', 'cmp'])
const INPUT_EXECUTORS = new Set(['xargs', ...SHELLS, 'awk', 'gawk', 'mawk', 'perl', 'ruby', 'node', 'env', 'parallel', 'watch', 'script', 'ssh', 'php', 'lua', 'tclsh', 'at', 'crontab', 'batch'])
// ssh options that take a value, and its single-letter flags that do not.
const SSH_VALUE_OPTS = new Set('BbcDEeFIiJLlmOopQRSWw')
const SSH_FLAG_OPTS = new Set('46AaCfGgKkMNnqsTtVvXxYy')
const SSH_COMMAND_OPTS = /^[\s="']*(?:proxycommand|localcommand|knownhostscommand|remotecommand)\b/i
// Any word that names one of those options, at any position: `-o X`, `-oX`, before or after the host.
const SSH_COMMAND_WORD = /(?:proxy|local|knownhosts|remote)command/i
// A token is safe as an argument or `host:port` piece; anything else (`g%h`, `"g"%h`, `%L`) can build a word.
const SSH_SAFE_TOKEN = /(?<=[\s:])%[hnrp%](?=$|[\s:])/g
// A token that starts the value or follows a separator is the command word itself, so the host or user word runs.
const SSH_TOKEN_COMMAND = /(?:^|[=;&|({`'"]|\$\()\s*%[A-Za-z%]/
// HostName, User and -l change what the tokens expand to.
const SSH_ALIAS = /^-l|(?:^|[\s'"=-])(?:hostname|user)\s*=/i
const SED_FLAGS = new Set(['-n', '--quiet', '--silent', '-E', '-r', '--regexp-extended'])
// Shell constructs the guard does not follow: code defined here and run later, or a branch it does not model.
const STRUCTURES: Record<string, string> = {
  case: 'a case statement',
  select: 'a select loop',
  coproc: 'a coprocess',
  trap: 'a trap',
  alias: 'an alias',
  function: 'a function definition',
  hash: 'a changed command hash table',
  enable: 'a changed shell builtin',
}
// Commands the guard models that only test or iterate: their words name tools as data.
const FLOW_HEADS = new Set(['[', '[[', 'test', 'for', 'true', 'false', ':'])
const SINGLE_PIPE = /(?:^|[^|])\|(?:[^|]|$)/
// Words that open and close a group or compound command, and those with the words that may stand before one.
const OPENERS = new Set(['{', 'if', 'while', 'until', 'for', 'select', 'case'])
const CLOSERS = new Set(['}', 'fi', 'done', 'esac'])
// Group words after which the first command always runs when the group does.
const STRAIGHT_WORDS = new Set(['{', 'do', 'then', 'else'])
const GROUP_WORDS = new Set([...OPENERS, ...CLOSERS, 'do', 'then', 'else', 'elif', '!', 'time'])
const NO_WORDS: readonly string[] = []
// Commands that never read their stdin.
const NO_STDIN = new Set(['echo', 'printf', 'true', ':', 'pwd', 'ls'])
// Commands that read it only when an argument says so (`-`, `--stdin`, `-it`, `find -exec`), and the git verbs that do not.
const STDIN_ARGUMENT = /(?:^|=)-$|^-[A-Za-z]-$|stdin|^-(?:i|it|ti)$|^-(?:exec|ok|files0-from)|^(?:ssh|console)$/
const STDIN_ON_REQUEST = new Set(['date', 'find', 'gh', 'glab', 'tea', 'fj', ...INFRA_TOOLS])
const GIT_NO_STDIN = new Set(['add', 'branch', 'checkout', 'clone', 'describe', 'diff', 'fetch', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base', 'pull', 'push', 'remote', 'restore', 'rev-parse', 'show', 'stash', 'status', 'switch', 'tag', 'worktree'])
const SINGLE_AMP = /(?:^|[^&])&(?:[^&]|$)/
const MAX_FANOUT = 16
const MAX_QUEUE = 4000
const DECLARES = new Set(['declare', 'typeset', 'local', 'readonly'])
const SUBST_TEXT = /[$<>]\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|`[^`]*`/g
// Variables that change how the shell or git reads every later word.
const SHELL_ENV = new Set(['IFS', 'BASH_ENV', 'ENV', 'GIT_CONFIG_PARAMETERS'])
// Values these programs can interpret as commands or command options, including exported settings.
const EXEC_ENV = /^(?:PAGER|MANPAGER|LESS(?:OPEN|CLOSE)?|EDITOR|VISUAL|BROWSER|MANOPT|SHELL|GIT_.*|.*_(?:PAGER|EDITOR|BROWSER))$/
const DYNAMIC = 'built from a variable, substitution or glob'
const PLAIN_WORD = /^[\w./+@%:,=~-]+$/
// Commands that switch the kube context, or rewrite what a context points at, in a kubeconfig the guard read before
// the command ran: each row is the words that must all appear after the command name (empty: any arguments).
// A pipe separates documented aliases for one word. These are conservative matches, not full CLI parsers.
const KUBE_SWITCHERS: Record<string, string[][]> = {
  kubectx: [[]],
  'kubectl-ctx': [[]],
  kubens: [[]],
  aws: [['eks', 'update-kubeconfig']],
  gcloud: [['get-credentials'], ['container', 'clusters', 'create|create-auto']],
  az: [['aks|fleet|aksarc', 'get-credentials'], ['connectedk8s', 'proxy']],
  doctl: [['kubernetes|kube|k8s|k', 'cluster|clusters|c', 'kubeconfig|kubecfg|k8scfg|config|cfg', 'save|s'], ['kubernetes|kube|k8s|k', 'cluster|clusters|c', 'create']],
  oc: [['login'], ['project'], ['new-project'], ['config']],
  kind: [['export', 'kubeconfig'], ['create', 'cluster']],
  minikube: [['update-context'], ['start'], ['profile']],
  k3d: [['kubeconfig', 'merge|write'], ['cluster', 'create']],
  eksctl: [['create', 'cluster'], ['utils', 'write-kubeconfig']],
  tsh: [['kube', 'login']],
  vcluster: [['connect|create']],
  talosctl: [['kubeconfig']],
  scw: [['k8s', 'kubeconfig', 'install']],
  ibmcloud: [['ks', 'cluster', 'config']],
  civo: [['kubernetes', 'config']],
}
const KUBECTX_READ = new Set(['-c', '--current', '-h', '--help'])
const OC_CONFIG_READ = new Set(['view', 'get-contexts', 'current-context', 'get-clusters', 'get-users'])
// Operand paths are conservative: even a source can name a file whose lookup may become stale.
const FILE_WRITERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'tee', 'truncate', 'dd', 'scp', 'sponge'])
const INPLACE_WRITERS = new Set(['sed', 'perl', 'yq', 'sops'])
const FILE_OUTPUT_OPTIONS: Record<string, string[]> = {
  cp: ['-t', '--target-directory', '--target'],
  mv: ['-t', '--target-directory', '--target'],
  ln: ['-t', '--target-directory', '--target'],
  install: ['-t', '--target-directory', '--target'],
  curl: ['-o', '--output'],
  wget: ['-O', '--output-document'],
  sops: ['--output'],
  gpg: ['-o', '--output'],
  age: ['-o', '--output'],
}
const KUBE_FILE = /(?:^|\/)\.kube(?:\/|$)|kubeconfig/i
const WORKSPACE_FILE = /(?:^|\/)\.terraform(?:\/environment)?\/?$/

// The walk over the queued commands: `chain` and `depth` follow the connectors, `loops` the open `do` bodies.
// `kube` and `workspace` are set once an earlier command may have switched the kube context or terraform workspace
// out of the guard's sight; `written` holds the base names of files earlier commands wrote.
type Walk = {
  queue: Simple[]
  calls: Call[]
  remote: Call[]
  st: ProcState
  opaque: string[]
  local: Local[]
  chain: number
  joinNext: boolean
  depth: number
  loops: number[]
  kube: boolean
  workspace: boolean
  written: Set<string>
  // What `inheritedWords` found per queue index, valid while the queue has `size` entries.
  inherited: { size: number; words: Map<number, string[]> }
}

// One command after unwrapping, with how surely it runs.
type Step = {
  cmd: Simple
  idx: number
  u: ReturnType<typeof unwrap>
  argv: string[]
  dyn: boolean[]
  name: string
  sure: boolean
  loop: boolean
  effect: Flow
  here: (d: Possible<string>) => string | null
}

// Privilege wrappers may reset HOME and target variables under host policy. Inspect only the stripped prefix;
// an env -S prefix can contain several words in one argument. Do not guess sudoers or doas configuration.
function resetsInfraEnv(s: Step): boolean {
  const at = s.cmd.argv.indexOf(s.argv[0] ?? '')
  const prefix = at === -1 ? s.cmd.argv : s.cmd.argv.slice(0, at)
  return prefix.some((a) => /(?:^|[\s/])(?:sudo|doas)(?:\s|$)/.test(a))
}

function mark(w: Walk, why: string): void {
  if (!w.opaque.includes(why)) w.opaque.push(why)
}

// Follows the connector before `cmd`: a new chain at anything but `&&` (and `then`), and the subshell depth.
function advance(w: Walk, cmd: Simple): void {
  const raw = cmd.argv[0]
  // `then` runs only when the condition succeeded, so it continues the condition's chain like `&&`. A pipeline
  // stage runs whenever the stage before it started, so it stays in that chain too.
  if (cmd.op !== '&&' && cmd.op !== '|' && cmd.op !== '|&' && cmd.op !== '$(' && raw !== 'then' && !w.joinNext) w.chain++
  w.joinNext = raw === 'then' && cmd.argv.length === 1
  if (cmd.op !== '$(') for (const ch of cmd.op) w.depth = Math.max(0, w.depth + (ch === '(' ? 1 : ch === ')' ? -1 : 0))
}

// At `done`, queues the loop body once more for the back edge: it runs again after any state it changed. The condition
// of a `while` or `until` loop is read again too, without its opening word, when an `exec` may have changed its stdin.
function expandLoop(w: Walk, cmd: Simple, idx: number): void {
  const raw = cmd.argv[0]
  if (raw === 'do') w.loops.push(idx)
  if (raw !== 'done' || !w.loops.length) return
  const body = w.loops.pop()!
  let start = body
  const opener = conditionStart(w, body)
  const at = opener !== undefined && w.queue.slice(opener, idx).some((c) => c.argv.includes('exec')) ? opener : undefined
  const head = w.queue[at ?? start]!
  const drop = at === undefined ? 0 : head.argv.findLastIndex((a, i) => (a === 'while' || a === 'until') && i < groupWords(head).length) + 1
  if (at !== undefined) start = at
  // The substitutions of the first command stand before it, and are read again too.
  const lead = start
  while (start > 0 && isSub(w.queue[start - 1]!, head.script)) start--
  if (cmd.again || cmd.replay) return
  if (w.queue.length < MAX_QUEUE) w.queue.splice(idx + 1, 0, ...w.queue.slice(start, idx + 1).map((c, i) => ({
    ...c, again: true, ...(start + i < body ? { reread: true } : {}), ...(i === lead - start ? { op: ';', argv: c.argv.slice(drop), ...(c.dyn ? { dyn: c.dyn.slice(drop) } : {}) } : {}),
  })))
  else mark(w, 'a loop too large to follow')
}

// The command that opens the `while` or `until` loop whose `do` stands at `idx`; undefined for other loops.
function conditionStart(w: Walk, idx: number): number | undefined {
  let depth = 1
  for (let j = idx - 1; j >= 0; j--) {
    const cmd = w.queue[j]!
    if (cmd.again !== w.queue[idx]!.again || (cmd.script ?? '') !== (w.queue[idx]!.script ?? '') || isSub(cmd, cmd.script)) continue
    for (const word of [...groupWords(cmd)].reverse()) {
      if (CLOSERS.has(word)) depth++
      else if (OPENERS.has(word) && !--depth) return word === 'while' || word === 'until' ? j : undefined
    }
  }
  return undefined
}

function flowOf(w: Walk, cmd: Simple, idx: number): Step {
  const u = unwrap(cmd)
  let nextOp = ''
  for (let j = idx + 1; j < w.queue.length; j++) {
    if (w.queue[j]!.op === '$(') continue
    nextOp = w.queue[j]!.op
    break
  }
  const loop = w.loops.length > 0
  // A call after `||`, inside a substitution, negated, in a pipeline, in the background or in a loop may not
  // run, or may run while its failure lets the chain go on.
  const sure = !cmd.op.includes('||') && cmd.op !== '$(' && !u.negated && !SINGLE_PIPE.test(cmd.op) && !SINGLE_PIPE.test(nextOp) && !SINGLE_AMP.test(nextOp) && !loop
  // Process state does not leak out of a `( ... )` subshell.
  const effect: Flow = { chain: w.chain, certain: sure && w.depth === 0, loop }
  // The directory this command runs in (`env -C` moves it); a call in an unknown one is judged at the start directory and fails closed.
  const here = (d: Possible<string>) => u.chdir.reduce<string | null>((from, t) => move(w.st, from, t, true), dirOf(w.st, d))
  return { cmd, idx, u, argv: u.argv, dyn: u.dyn, name: u.argv.length ? basename(u.argv[0]!) : '', sure, loop, effect, here }
}

// Shell builtins that change the process state; false when `s` is not one.
function applyBuiltin(w: Walk, s: Step): boolean {
  const { argv, name, effect } = s
  if (name === 'export') applyExport(w.st, argv, effect)
  else if (name === 'unset') applyUnset(w.st, argv, effect)
  else if (DECLARES.has(name)) {
    const why = applyDeclare(w.st, argv, s.dyn, effect)
    if (why) mark(w, why)
  }
  else if (name === 'cd') applyCd(w.st, argv, s.here, s.loop, effect, s.u.assigns)
  else if (name === 'pushd') applyPushd(w.st, argv, s.here, s.loop, effect)
  else if (name === 'popd') applyPopd(w.st, argv, s.dyn, effect)
  else if (name === 'set') applySet(w.st, argv, effect)
  // A sourced script is not read; one the shell makes up or reads from stdin is not even a file.
  else if (name === 'source' || name === '.') mark(w, 'a sourced script the guard cannot read')
  else return false
  return true
}

// One call per possible directory and value of each multi-valued variable; fanned-out calls are never certain.
function emitToolCalls(w: Walk, s: Step): void {
  const { argv, name, u } = s
  const dirs = w.st.proc.get('dir')
  let combos = dirs.map((d) => ({ here: s.here(d), env: {} as Record<string, string>, unknown: false, gone: [] as string[] }))
  for (const n of w.st.names) {
    // Only the variables the guard reads can change a verdict, so the others do not multiply the calls.
    if (!READ_ENV.test(n) && !IDENTITY_ENV.test(n)) continue
    if (u.clear || u.unset.has(n) || Object.hasOwn(u.assigns, n)) continue
    const values = w.st.proc.get(`env:${n}`)
    combos = combos.flatMap((c) =>
      values.map((v) => (v === REAL ? c : v === UNKNOWN ? { ...c, unknown: true } : v === UNSET ? { ...c, gone: [...c.gone, n] } : { ...c, env: { ...c.env, [n]: v } })),
    )
    if (combos.length > MAX_FANOUT) {
      mark(w, 'more than 16 combinations of directory and variables')
      combos = combos.slice(0, MAX_FANOUT)
    }
  }
  const flow: Flow = { chain: w.chain, certain: s.sure && combos.length === 1, loop: s.loop, loaded: u.loaded }
  const slot = (why: string) => mark(w, why)
  for (const { here, env, unknown, gone } of combos) {
    const simple: Simple = { argv, assigns: { ...env, ...u.assigns }, op: s.cmd.op, unset: [...u.unset, ...gone], clear: u.clear }
    const at = here ?? w.st.startDir
    if (name === 'git') {
      const r = parseGit(simple, argv, s.dyn, at, w.st.home, flow, slot)
      const why = !r.ok ? 'a git option or repository the guard cannot follow' : unknown ? 'a variable the guard cannot tell' : undefined
      if (r.call && why) r.call.opaque = why
      if (r.call && here === null) r.call.unresolvedDir = true
      if (r.call) w.calls.push(r.call)
    } else if (name === 'gh' || name === 'glab' || name === 'tea' || name === 'fj') {
      const call = parseGh(argv, s.dyn, name, at, flow, slot)
      if (call) w.calls.push(call)
    } else {
      const call = parseInfra(simple, argv, s.dyn, name as InfraTool, at, w.st.home, flow, slot)
      if (call && resetsInfraEnv(s)) call.custom = true
      // Terraform is classified by its directory, and a relative kubeconfig path depends on it.
      const located = name === 'terraform' || name === 'tofu' || Boolean(call?.kubeconfig || simple.assigns.KUBECONFIG)
      // A `..` left for the OS to resolve hides the directory names terraform is classified by.
      const opaque = call !== null && call.dir.split('/').includes('..')
      // An earlier command may have switched the context or workspace, or written the kubeconfig the guard reads.
      const files = call?.kubeconfig ? [call.kubeconfig] : (simple.assigns.KUBECONFIG || '').split(':').filter(Boolean)
      const switched = name === 'kubectl' || name === 'helm' ? w.kube || files.some((f) => w.written.has(basename(f))) : w.workspace
      if (call && ((here === null && located) || unknown || (opaque && located) || switched)) call.custom = true
      if (call) w.calls.push(call)
    }
  }
}

// `bash -c`, `eval` and `secret-box exec --` scripts are queued in the wrapper's place in the chain.
function inlineScript(w: Walk, s: Step): void {
  const { argv, name, u } = s
  let script: string | undefined
  let from = argv.length
  if (name === 'secret-box') {
    // `secret-box exec [--scrub] -- SCRIPT` runs SCRIPT through a shell.
    if (argv[1] === 'exec') {
      const separator = argv[2] === '--scrub' ? 3 : 2
      if (argv[separator] === '--' && argv[separator + 1] !== undefined) script = argv.slice((from = separator + 1)).filter((a) => !isProcessRedirect(a)).join(' ')
      else mark(w, 'a secret-box exec without a script')
    }
  } else if (name === 'eval') {
    script = argv.slice((from = 1)).filter((a) => !isProcessRedirect(a)).join(' ')
  } else {
    // A script read from stdin (pipe, here-string, heredoc) is not followed: the call is unparsed.
    const r = shellScript(argv)
    if (!r.ok) mark(w, 'a shell option the guard does not know')
    else if (r.stdin) mark(w, 'a shell reading its script from stdin')
    script = r.script
    if (r.at !== undefined && script !== undefined) from = r.at
    // A shell running a script it builds or reads from a process substitution is a local marker under its own name.
    if (r.at !== undefined && s.dyn[r.at]) {
      w.local.push({ why: `a ${name} script ${DYNAMIC}`, tools: [name] })
      return
    }
  }
  if (script === undefined) return
  if (argv.some((a, i) => i >= from && s.dyn[i] && !isProcessRedirect(a))) {
    mark(w, `a ${name} script ${DYNAMIC}`)
    return
  }
  if (w.queue.length >= MAX_QUEUE) {
    mark(w, 'too many commands to follow')
    return
  }
  const inner = tokenize(script, 1)
  if (!inner.ok) mark(w, 'a quote or substitution that does not close, or nesting deeper than 4')
  for (const why of inner.opaque) mark(w, why)
  // The wrapper's own assignments and `env -u`/`-i` apply to the inner script, which runs in the wrapper's place in the chain.
  const outer = u.assigns
  const drop = { unset: [...u.unset], clear: u.clear || resetsInfraEnv(s), chdir: u.chdir, loaded: u.loaded }
  const fed = stdinWords(w, s)
  const path = `${s.cmd.script ?? ''}${name === 'eval' ? 'e' : 's'}${s.idx}/`
  // The connectors of the script hide that it stands in a substitution, so the entries carry that along.
  const subs = isSub(s.cmd, s.cmd.script) ? path : s.cmd.subs
  w.queue.splice(s.idx + 1, 0, ...inner.cmds.map((c) => ({ ...c, op: c.op === '' ? s.cmd.op : c.op, ...(c.op === '' ? { joined: true } : {}), ...(fed.length ? { fed } : {}), script: path, ...(s.cmd.again || s.cmd.replay ? { replay: true } : {}), ...(s.cmd.reread ? { reread: true } : {}), ...(subs ? { subs } : {}), ...(c.argv.length ? { assigns: { ...outer, ...c.assigns }, ...drop } : {}) })))
}

// A command the guard does not model that names a tool among its arguments runs it out of sight.
// `rg --pre` runs a program on every file, so it is not a text head.
// Follows the commands that change the kube context or terraform workspace on disk, and the files a command writes;
// once either may have happened, the lookups (taken before the command runs) are stale for every later call,
// whether or not the command surely ran.
function markSwitch(w: Walk, s: Step): void {
  const words = s.argv.slice(1)
  const inPlace = INPLACE_WRITERS.has(s.name) && words.some((a) => /^-[a-zA-Z]*i|^--in-?place(?:=|$)/.test(a))
  const awkInPlace = s.name === 'gawk' && words.some((a, i) =>
    ((a === '-i' || a === '--include') && words[i + 1] === 'inplace') || a === '-iinplace' || a === '--include=inplace')
  const options = Object.hasOwn(FILE_OUTPUT_OPTIONS, s.name) ? FILE_OUTPUT_OPTIONS[s.name]! : []
  const outputOption = (a: string) => options.find((opt) => a === opt || a.startsWith(opt + (opt.startsWith('--') ? '=' : '')))
  const writes = FILE_WRITERS.has(s.name) || inPlace || awkInPlace || words.some((a) => outputOption(a) !== undefined)
  const targets = (s.cmd.outputs ?? []).map((path) => ({ path, dynamic: hasVariable(path) || SECRET_PLACEHOLDER.test(path) }))
  if (writes) for (let i = 1; i < s.argv.length; i++) {
    const a = s.argv[i]!
    const opt = outputOption(a)
    let path = a
    if (a.startsWith('-')) {
      if (a.startsWith('--') && a.includes('=')) path = a.slice(a.indexOf('=') + 1)
      else {
        if (opt === undefined || a === opt) continue
        path = a.slice(opt.length)
      }
    } else if (s.name === 'dd') {
      if (!a.startsWith('of=')) continue
      path = a.slice(3)
    }
    targets.push({ path, dynamic: Boolean(s.dyn[i]) || hasVariable(path) || SECRET_PLACEHOLDER.test(path) })
  }
  for (const { path: f, dynamic } of targets) {
    if (dynamic) {
      w.kube = w.workspace = true
      continue
    }
    w.written.add(basename(f))
    if (KUBE_FILE.test(f)) w.kube = true
    if (WORKSPACE_FILE.test(f)) w.workspace = true
  }
  const rows = Object.hasOwn(KUBE_SWITCHERS, s.name) ? KUBE_SWITCHERS[s.name]! : []
  if (!rows.some((row) => row.every((r) => r.split('|').some((alias) => words.includes(alias))))) return
  if ((s.name === 'kubectx' || s.name === 'kubens' || s.name === 'kubectl-ctx') && words.every((a) => KUBECTX_READ.has(a))) return
  if (s.name === 'oc' && words[0] === 'config' && OC_CONFIG_READ.has(words[1] ?? '')) return
  w.kube = true
}

// Only known sed options can separate scripts from files. Any `e` in a script keeps all words visible:
// this deliberately includes harmless occurrences rather than trying to parse sed's execution syntax.
function sedFileSlots(s: Step): Set<number> | null {
  const files = new Set<number>()
  const scripts: string[] = []
  let options = true
  for (let i = 1; i < s.argv.length; i++) {
    const a = s.argv[i]!
    if (s.dyn[i]) return null
    if (options && a === '--') options = false
    else if (options && SED_FLAGS.has(a)) continue
    else if (options && (a === '-e' || a === '--expression')) {
      const script = s.argv[++i]
      if (script === undefined || s.dyn[i]) return null
      scripts.push(script)
    } else if (options && a.startsWith('-')) return null
    else if (!scripts.length) scripts.push(a)
    else files.add(i)
  }
  return !scripts.length || scripts.some((script) => script.includes('e')) ? null : files
}

// The literal words a command may print.
function outputWords(cmd: Simple): string[] {
  const u = unwrap(cmd)
  const name = basename(u.argv[0] ?? '')
  // A modeled tool call is already checked; its executable name is not evidence about its output.
  const modeled = name === 'git' || name === 'gh' || name === 'glab' || name === 'tea' || name === 'fj' || INFRA_TOOLS.has(name)
  return [...u.argv.slice(modeled ? 1 : 0), ...Object.values(u.assigns), ...(cmd.input ?? [])]
}

// Whether a queue entry belongs to a substitution, seen from a command of the wrapper script `reader`. The first
// command of a script repeats the wrapper's `$(`, but is no substitution for the rest of that script.
function isSub(cmd: Simple, reader = ''): boolean {
  return (cmd.op === '$(' && !cmd.joined) || (cmd.subs ?? '').length > reader.length
}

// Whether a queue entry only repeats a loop that `reader` is not in the repetition of.
const repeats = (cmd: Simple, reader: Simple) => !!(cmd.again || cmd.replay) && !(reader.again || reader.replay)

// Literal words are evidence about piped text, not an evaluation of the producer's output. Include all
// stages through pass-through commands; substitutions are queued separately and do not break a pipeline.
function pipedWords(w: Walk, s: Pick<Step, 'cmd' | 'idx'>): string[] {
  const words: string[] = []
  let cmd = s.cmd
  let idx = s.idx
  // A nested input executor may consume the enclosing command's stdin (for example tee >(xargs env)).
  if (cmd.op === '$(') {
    const nestedAt = (k: number) => w.queue[k]!.op === '$(' || !!w.queue[k]!.subs
    while (idx > 0 && nestedAt(idx - 1)) idx--
    while (idx < w.queue.length - 1 && nestedAt(idx)) {
      const nested = w.queue[idx++]!
      words.push(...nested.argv, ...Object.values(nested.assigns), ...(nested.input ?? []))
    }
    cmd = w.queue[idx]!
    words.push(...(cmd.input ?? []))
  }
  const reader = cmd
  let { op } = cmd
  while (SINGLE_PIPE.test(op)) {
    do { idx-- } while (idx >= 0 && (isSub(w.queue[idx]!, reader.script) || repeats(w.queue[idx]!, reader)))
    if (idx < 0) break
    // Every command of a wrapper script (`bash -c 'a; b' | ...`) prints into the pipe.
    const inner = op.includes(')') ? [] : scriptEntries(w, idx, reader)
    if (inner.length) {
      // A group or a variable in it may print what any command before it set.
      const open = inner.some((c) => CLOSERS.has(c.argv[0] ?? '') || c.op.includes(')') || c.dyn?.some(Boolean))
      if (open) return [...words, ...earlierWords(w, idx)]
      words.push(...inner.flatMap(outputWords))
      idx -= inner.length
      words.push(...scriptArguments(w.queue[idx]!))
      op = w.queue[idx]!.op
      continue
    }
    const stage = pipeStage(w, idx, op, reader)
    if (!stage) return w.queue.flatMap(literalWords)
    // Group output is not evaluated: a group may print a variable or file set by any command before it.
    if (stage.grouped) return [...words, ...earlierWords(w, idx)]
    words.push(...outputWords(w.queue[idx]!))
    idx = stage.start
    op = stage.op
  }
  return words
}

const literalWords = (cmd: Simple): string[] => [...cmd.argv, ...Object.values(cmd.assigns), ...(cmd.input ?? [])]

// The literal words of every command up to `idx`. The commands of a followed script stand after their wrapper, so the
// wrapper adds only the arguments and input it gives them.
function earlierWords(w: Walk, idx: number): string[] {
  return w.queue.slice(0, idx + 1).flatMap((cmd, k) => {
    const next = w.queue[k + 1]
    const followed = next?.joined && (next.script ?? '').length > (cmd.script ?? '').length
    return followed ? [...scriptArguments(cmd), ...Object.values(cmd.assigns), ...(cmd.input ?? [])] : literalWords(cmd)
  })
}

// The pipeline stage that ends at `idx`: a single command, or a group up to its opening word or parenthesis. `op` is the
// connector after it, and the returned `op` the one before it. Undefined when the group words do not match up.
function pipeStage(w: Walk, idx: number, op: string, reader: Simple): { start: number; op: string; grouped: boolean } | undefined {
  const script = reader.script ?? ''
  let depth = [...op.split('|')[0]!].filter((c) => c === ')').length
  for (let j = idx; j >= 0; j--) {
    const cmd = w.queue[j]!
    if (isSub(cmd, script) || repeats(cmd, reader) || (cmd.script ?? '').length > script.length) continue
    if ((cmd.script ?? '') !== script) return undefined
    const group = groupWords(cmd)
    for (let k = group.length - 1; k >= 0; k--) {
      if (CLOSERS.has(group[k]!)) depth++
      else if (OPENERS.has(group[k]!) && depth && !--depth) {
        return { start: j, op: group.slice(0, k).some((a) => OPENERS.has(a)) ? '' : cmd.op, grouped: true }
      }
    }
    if (!depth && !(cmd.op.endsWith(')') && cmd.argv.every(isDescriptorWord))) return { start: j, op: cmd.op, grouped: false }
    if (cmd.joined) return undefined
    for (let k = cmd.op.length - 1; k >= 0; k--) {
      if (cmd.op[k] === ')') depth++
      else if (cmd.op[k] === '(' && depth && !--depth) return { start: j, op: cmd.op.slice(0, k).includes('(') ? '' : cmd.op.slice(0, k), grouped: true }
    }
  }
  return undefined
}

// The queue entries up to `idx` that come from a wrapper script which `reader` is not in. The wrapper stands before them.
function scriptEntries(w: Walk, idx: number, reader: Simple): Simple[] {
  const outer = reader.script ?? ''
  const wrapper = (cmd: Simple) => /^[es]\d+\//.exec((cmd.script ?? '').slice(outer.length))?.[0]
  const last = w.queue[idx]!
  const first = (last.script ?? '').startsWith(outer) ? wrapper(last) : undefined
  if (!first) return []
  let from = idx
  while (from > 0 && (w.queue[from - 1]!.script ?? '').startsWith(outer + first)) from--
  return w.queue.slice(from, idx + 1)
}

// The positional arguments `bash -c script name args` gives its script, which can print them.
function scriptArguments(wrapper: Simple): string[] {
  const { argv } = unwrap(wrapper)
  if (!SHELLS.has(basename(argv[0] ?? ''))) return []
  const { at } = shellScript(argv)
  return at === undefined ? [] : argv.slice(at + 1)
}

// The group words a command starts with: `do { ssh host` gives `{`, and `} } <<< text` gives both braces.
function groupWords(cmd: Simple): readonly string[] {
  const end = cmd.argv.findIndex((a, i, all) => !GROUP_WORDS.has(a) && !((a === '-p' && all[i - 1] === 'time') || (a === '--' && /^(?:time|-p)$/.test(all[i - 1] ?? ''))))
  return end === 0 ? NO_WORDS : cmd.argv.slice(0, end === -1 ? undefined : end)
}

// The queue entry after `idx` that is not one of the substitutions of the next command.
function nextOp(w: Walk, idx: number): string {
  let k = idx + 1
  while (w.queue[k] && isSub(w.queue[k]!, w.queue[idx]!.script)) k++
  return w.queue[k]?.op ?? ''
}

// The literal words of the input redirects of the command at `idx`, on any descriptor. `pipe` adds what a process
// substitution reads from the pipe before the command; callers that read that pipe themselves leave it out.
function redirectWords(w: Walk, idx: number, pipe = true): string[] {
  const cmd = w.queue[idx]!
  const words = [...(cmd.input ?? [])]
  if (!cmd.process) return words
  let passes = false
  let dynamic = false
  for (let k = idx - 1; k >= 0 && isSub(w.queue[k]!, cmd.script); k--) {
    dynamic ||= !!w.queue[k]!.dyn?.some(Boolean)
    // The commands of a followed script stand after it and are read on their own.
    const next = w.queue[k + 1]!
    if (next.joined && (next.script ?? '').length > (w.queue[k]!.script ?? '').length) continue
    words.push(...outputWords(w.queue[k]!))
    passes ||= passesStdin(w, k)
  }
  // It may print a variable set by any command before it.
  if (dynamic) words.push(...earlierWords(w, idx - 1))
  // The substitution itself reads what the command would read without its redirects.
  if (passes) {
    const stage = pipe ? pipeStage(w, idx, '', cmd) : undefined
    words.push(...inheritedWords(w, idx, true))
    if (stage) words.push(...pipedWords(w, { cmd: { ...w.queue[stage.start]!, op: stage.op }, idx: stage.start }))
  }
  return words
}

// Whether the command at `idx` may print what it reads from stdin.
function passesStdin(w: Walk, idx: number): boolean {
  const cmd = w.queue[idx]!
  if (CLOSERS.has(cmd.argv[0] ?? '') || nextOp(w, idx).includes(')')) return true
  const { argv } = unwrap(cmd)
  const name = basename(argv[0] ?? '')
  if (name === 'cat') return !namesOnlyFiles(argv.slice(1))
  const step = { name, argv, dyn: (cmd.dyn ?? []).slice(-argv.length) }
  if (awkIgnoresStdin(step) || (name === 'ssh' && sshIgnoresStdin(step))) return false
  if (STDIN_ON_REQUEST.has(name) || (name === 'git' && GIT_NO_STDIN.has(argv[argv[1] === '-C' ? 3 : 1] ?? ''))) {
    return argv.some((a) => STDIN_ARGUMENT.test(a))
  }
  return !NO_STDIN.has(name)
}

// A redirect that certainly replaces the stdin of the groups around the command.
function replacesStdin(cmd: Simple): boolean {
  return cmd.stdin === 'text' || cmd.stdin === 'null' || cmd.stdin === 'file' || cmd.stdin === 'process'
}

// What the lexer leaves in `argv` of `3<<< text`, `{name}<file` and `< <(...)`.
const isProcessRedirect = (word: string) => word.startsWith(REDIRECT_MARK)
const isDescriptorWord = (word: string) => isProcessRedirect(word) || /^(?:\d+|\{[A-Za-z_]\w*(?:\[[^\]]*\])?\})$/.test(word)

// `exec` without a command, which redirects the shell itself.
function isBareExec(cmd: Simple): boolean {
  const words = cmd.argv.slice(groupWords(cmd).length)
  // `command exec` and `builtin -- exec` are the same.
  const at = words.findIndex((a) => a !== 'command' && a !== 'builtin' && a !== '--')
  const [name, ...rest] = words.slice(at)
  return name === 'exec' && rest.every((a, i) => isDescriptorWord(a) || (a === '--' && !rest.slice(0, i).includes(a)))
}

// The `exec` that certainly set the stdin of the command at `idx`, or -1. Only straight-line code counts: plain commands
// in the same group and script, joined by `;`, newlines or `&&`. `exec < file` may fail, and then only `&&` stops there.
// With `opener`, the search starts before the outermost group that opens at `idx`.
function certainExec(w: Walk, idx: number, opener = false): number {
  const own = w.queue[idx]!
  const first = groupWords(own)[0]
  if (own.joined || (first !== undefined && !(opener && OPENERS.has(first)))) return -1
  let op = opener ? own.op.replace(/\(+$/, '') : own.op
  let onlyAnd = true
  for (let j = idx - 1; j >= 0; j--) {
    const cmd = w.queue[j]!
    if (isSub(cmd, own.script)) continue
    if (!/^(?:&&|;|\n)\n*$/.test(op)) return -1
    if (!op.startsWith('&&')) onlyAnd = false
    if ((cmd.script ?? '') !== (own.script ?? '') || cmd.again !== own.again) return -1
    const group = groupWords(cmd)
    if (isBareExec(cmd) && replacesStdin(cmd)) {
      if (!onlyAnd && cmd.stdin !== 'text' && cmd.stdin !== 'null') return -1
      const starts = cmd.joined || group.length ? group.every((a) => STRAIGHT_WORDS.has(a)) : /^(?:;?\n*|.*\()$/s.test(cmd.op) || (onlyAnd && /^&&\n*$/.test(cmd.op))
      return starts ? j : -1
    }
    // Any of these may change the stdin of the shell again.
    if (group.length || cmd.joined || !cmd.argv.length || cmd.dyn?.[0] || cmd.argv.some((a) => /^(?:exec|eval|source|\.)$/.test(a))) return -1
    op = cmd.op
  }
  return -1
}

// What a pipeline stage may pass on from the stdin of the stages before it.
function previousStage(w: Walk, idx: number): string[] {
  let p = idx - 1
  while (p >= 0 && (isSub(w.queue[p]!, w.queue[idx]!.script) || repeats(w.queue[p]!, w.queue[idx]!))) p--
  if (p < 0) return []
  // A wrapper script passes on what any of its commands print, and so does a substitution in the stage's words.
  let from = p - Math.max(scriptEntries(w, p, w.queue[idx]!).length - 1, 0)
  while (from > 0 && isSub(w.queue[from - 1]!, w.queue[idx]!.script)) from--
  const words: string[] = []
  for (let k = p; k >= from; k--) if (passesStdin(w, k)) words.push(...inheritedWords(w, k))
  return words
}

// Literal words that the command at `idx` may read from the stdin of the groups, loops and wrapper scripts around it:
// `{ ssh host; } <<< text`, `echo text | while read x; do ssh host; done`. The search goes outward and stops at the
// first level with a redirect or pipe, which replaces what lies further out.
// With `before`, it is what the command would read without redirects of its own, as its substitutions do.
function inheritedWords(w: Walk, idx: number, before = false): string[] {
  if (w.inherited.size !== w.queue.length) {
    w.inherited = { size: w.queue.length, words: new Map() }
    // The search recurses once per pipeline stage. Answers for earlier commands first keep the stack flat.
    for (let j = 0; j < idx; j += 100) inheritedWords(w, j)
  }
  const key = before ? -1 - idx : idx
  const known = w.inherited.words.get(key)
  if (known) return known
  w.inherited.words.set(key, [])
  // The words are only searched for names, so one copy of each is enough and keeps long pipelines cheap.
  const words = [...new Set(findInherited(w, idx, before))]
  w.inherited.words.set(key, words)
  return words
}

function findInherited(w: Walk, idx: number, before: boolean): string[] {
  const own = w.queue[idx]!
  const ownStdin = before ? undefined : own.stdin
  if (isSub(own, own.script)) {
    // A substitution shares the stdin of the command that holds it, which follows it in the queue.
    // Its pipes are not kept, so a redirect inside it does not rule that stdin out.
    let owner = idx
    while (owner < w.queue.length - 1 && isSub(w.queue[owner]!, own.script)) owner++
    return isSub(w.queue[owner]!, own.script) ? [] : [...(w.queue[owner]!.input ?? []), ...inheritedWords(w, owner, true)]
  }
  // A pipe before `| ( {` feeds the outermost of the groups that open there, or the command when none does.
  const piped = (cmd: Simple, op = cmd.op) => !cmd.joined && SINGLE_PIPE.test(op) && !/\([^|]*$/.test(op)
  const opensGroup = (cmd: Simple) => groupWords(cmd).some((a) => OPENERS.has(a))
  // `<&3` may read what any group around it opened, not only the closest source of stdin.
  let anySource = ownStdin === 'copy'
  const ownPipe = piped(own) && !opensGroup(own)
  // zsh joins a command's pipe with its redirects, so the redirect replaces only what lies further out.
  if (!before && replacesStdin(own)) return [...(own.process ? redirectWords(w, idx, false) : []), ...(ownPipe ? previousStage(w, idx) : [])]
  if (ownPipe && !anySource) return previousStage(w, idx)

  const exec = ownStdin ? -1 : certainExec(w, idx)
  if (exec !== -1) return redirectWords(w, exec)

  const script = own.script ?? ''
  const inside = (cmd: Simple) => (cmd.script ?? '').startsWith(script)
  // A substitution has its own groups, and a repeated loop body has no opening word.
  const skip = (cmd: Simple) => isSub(cmd, script) || cmd.again === true || (cmd.replay === true && !own.replay)
  // A pipeline stage or background job runs in a process of its own.
  const forked = (j: number) => SINGLE_PIPE.test(nextOp(w, j)) || SINGLE_AMP.test(nextOp(w, j))
  // Whether an `eval` around a command, inside the script of `own`, keeps the stdin changes in it: the connector after
  // the script forks it, or a redirect of its own makes the shell restore stdin.
  const contained = (j: number): boolean => {
    let last = j
    let first = j
    for (let path = w.queue[j]!.script ?? ''; path.length > script.length; path = path.replace(/[^/]*\/$/, '')) {
      while ((w.queue[last + 1]?.script ?? '').startsWith(path)) last++
      while (first > 0 && (w.queue[first]!.script ?? '').startsWith(path)) first--
      if (forked(last) || w.queue[first]!.stdin) return true
    }
    return false
  }
  // The enclosing groups from the inside out, and the `exec <<< text` words set in each; the last entry is outside all.
  const openers: { piped: boolean; j: number }[] = []
  const execs: string[][] = [[]]
  // Groups that closed before the command, with the exec words they leave behind unless `forked`.
  const closed: { forked: boolean; words: string[] }[] = []
  // A repeated loop body stands after its loop. Its first copy is checked in place, so only the exec words that the
  // loop leaves for the next round count here.
  let loopWords: string[] | undefined
  const ownGroup = CLOSERS.has(own.argv[0] ?? '')
  for (let j = idx; j >= 0 && !loopWords; j--) {
    const cmd = w.queue[j]!
    if ((j !== idx || own.again) && skip(cmd)) continue
    if (!inside(cmd)) break
    // zsh runs the last stage of a pipeline in the shell itself, so `true | exec <<< text` counts.
    if (j !== idx && isBareExec(cmd) && !forked(j) && !contained(j) && !(cmd.script ?? '').slice(script.length).includes('s')) {
      (closed.at(-1)?.words ?? execs.at(-1)!).push(...redirectWords(w, j))
    }
    const opens = (fromPipe: boolean): boolean => {
      const group = closed.pop()
      if (group && own.again && !closed.length) loopWords = group.words
      if (!group) {
        openers.push({ piped: fromPipe, j })
        execs.push([])
      } else if (ownGroup && !closed.length && !openers.length && fromPipe) {
        return true
      } else if (!group.forked && !fromPipe) {
        (closed.at(-1)?.words ?? execs.at(-1)!).push(...group.words)
      }
      return false
    }
    for (const [k, word] of [...groupWords(cmd)].reverse().entries()) {
      // The shell restores its stdin after a group with a redirect of its own.
      if (CLOSERS.has(word)) closed.push({ forked: forked(j) || (k === 0 && !!cmd.stdin), words: [] })
      else if (OPENERS.has(word) && opens(piped(cmd) && !groupWords(cmd).slice(0, -k - 1).some((a) => OPENERS.has(a))) && j !== idx) return previousStage(w, j)
    }
    if (cmd.joined) continue
    for (let k = cmd.op.length - 1; k >= 0; k--) {
      if (cmd.op[k] === ')') closed.push({ forked: true, words: [] })
      else if (cmd.op[k] === '(') opens(piped(cmd, cmd.op.slice(0, k)))
    }
  }

  if (own.again) return loopWords ?? []

  // What the end of each enclosing group redirects: a heredoc, a here-string, `< file` or `< <(...)`. Text on another
  // descriptor (`3<<< text`) counts, but does not replace the stdin of the groups further out.
  const redirects: { words: string[]; replaces: boolean; copies: boolean; other: boolean }[] = []
  let opened = 0
  for (let j = idx + 1; j < w.queue.length && redirects.length < openers.length; j++) {
    const cmd = w.queue[j]!
    if (skip(cmd)) continue
    if (!inside(cmd)) break
    const closes = (last: boolean) => {
      if (opened) {
        opened--
        return
      }
      redirects.push({ words: last ? redirectWords(w, j) : [], replaces: last && replacesStdin(cmd), copies: last && cmd.stdin === 'copy', other: last && cmd.stdin === 'other' })
    }
    if (!cmd.joined) for (let k = 0; k < cmd.op.length; k++) {
      if (cmd.op[k] === '(') opened++
      else if (cmd.op[k] === ')') closes(cmd.argv.every(isDescriptorWord) && k === cmd.op.length - 1)
    }
    const group = groupWords(cmd)
    group.forEach((word, k) => {
      if (OPENERS.has(word)) opened++
      else if (CLOSERS.has(word)) closes(k === group.length - 1)
    })
  }

  const words: string[] = []
  // `< "$f"` may name a saved descriptor, which an `exec` does not replace.
  let named = ownStdin === 'other'
  for (const [k, opener] of openers.entries()) {
    words.push(...execs[k]!)
    const redirect = redirects[k]
    words.push(...(redirect?.words ?? []))
    if (redirect?.copies) anySource = true
    if (redirect?.other) named = true
    if (opener.piped) {
      words.push(...pipedWords(w, { cmd: w.queue[opener.j]!, idx: opener.j }), ...previousStage(w, opener.j))
      if (!anySource) return words
    }
    if (redirect?.replaces && !anySource) return words
    if (!anySource && !named && openers[k + 1]?.j !== opener.j) {
      const before = certainExec(w, opener.j, true)
      if (before !== -1) return [...words, ...redirectWords(w, before)]
    }
  }
  return [...words, ...execs.at(-1)!, ...(own.fed ?? [])]
}

// Everything literal that may reach a command's stdin: its own input, its pipe and what surrounds it.
function stdinWords(w: Walk, s: Step): string[] {
  return [...new Set([...redirectWords(w, s.idx), ...pipedWords(w, s), ...inheritedWords(w, s.idx)])]
}

// `ssh [options] host command...` runs the command on the host. A literal command is followed like `bash -c`, but its
// calls go to `remote`, not `calls`: they act on a repository and branch the guard cannot look up, so a write there is
// unparsed and a read passes. Input fed to ssh, a dynamic or unknown option, or a dynamic word keeps the whole-text scan.
// The host is a name, not a word to scan; only `-o` values can run a local command (ProxyCommand, LocalCommand).
function followSsh(w: Walk, s: Step): boolean {
  // A substitution (`tee >(ssh host)`) may be fed by the enclosing command's pipe, so it keeps the scan too.
  if (SINGLE_PIPE.test(s.cmd.op) || s.cmd.op === '$(' || s.cmd.input?.length) return false
  const { argv, dyn } = s
  const local: string[] = []
  let i = 1
  for (; i < argv.length; i++) {
    const a = argv[i]!
    if (dyn[i]) return false
    if (a === '--') {
      i++
      break
    }
    if (!a.startsWith('-') || a === '-') break
    if (SSH_VALUE_OPTS.has(a[1]!)) {
      const value = a.length > 2 ? a.slice(2) : argv[++i]
      if (value === undefined || dyn[i]) return false
      // These run a command; the whole-text scan covers them, because ssh expands `%h`/`%r` in them to the host or user word.
      if (a[1] === 'o') {
        if (SSH_COMMAND_OPTS.test(value)) return false
        local.push(value)
      }
    } else if (![...a.slice(1)].every((c) => SSH_FLAG_OPTS.has(c))) return false
  }
  const words = argv.slice(i + 1)
  // OpenSSH reads options after the host too, so a leading `-` is not yet the command.
  if (argv[i] === undefined || dyn[i] || words[0]?.startsWith('-') || dyn.slice(i + 1).some(Boolean)) return false
  const tools = toolWords(local.join(' '), { shells: true })
  if (tools.length) w.local.push({ why: `ssh with ${tools.join(', ')} among its options`, tools })
  if (!words.length) return true
  const inner = extractCalls(words.join(' '), '/', '/')
  for (const why of inner.opaque) mark(w, why)
  w.local.push(...inner.local)
  w.remote.push(...inner.calls, ...inner.remote)
  return true
}

// ssh runs the value of ProxyCommand, LocalCommand, KnownHostsCommand and RemoteCommand through a shell, after its own
// quote handling and after expanding `%h`, `%n` and `%r` to the host or user word, so quotes, tokens, variables and
// globs can build a tool name that the words never show. This runs for every command that carries such an option
// word (`ssh`, `scp`, `rsync -e`, ...), wherever the word sits.
function sshCommandOptions(w: Walk, s: Step): void {
  const aliased = s.argv.some((a) => SSH_ALIAS.test(a))
  for (const a of s.argv) {
    if (!SSH_COMMAND_WORD.test(a)) continue
    const bare = a.replace(/["'\\]/g, '')
    const tools = toolWords(bare, { shells: true })
    if (tools.length) w.local.push({ why: `a command option naming ${tools.join(', ')}`, tools })
    const globbed = bare.split(/[\s;&|()=]+/).flatMap((piece) => mayName(piece, [...OPAQUE_TOOLS]))
    if (globbed.length) w.local.push({ why: 'a command option with a glob or brace that may name a tool', tools: globbed })
    if (/[$`]/.test(bare)) w.local.push({ why: 'a command option with a variable or substitution', tools: [...TOOLS] })
    if (/%[A-Za-z]/.test(a.replace(SSH_SAFE_TOKEN, '')) || SSH_TOKEN_COMMAND.test(a) || (aliased && /%[hnr]/.test(a))) {
      w.local.push({ why: 'a command option that builds a word from a percent token', tools: [...TOOLS] })
    }
  }
}

// `ssh -n`, `ssh -f` and `ssh -o StdinNull=yes` read /dev/null instead of stdin. ssh takes options before and after the
// host, up to the command or `--`, and keeps the first `StdinNull`.
function sshIgnoresStdin(s: Pick<Step, 'argv' | 'dyn'>): boolean {
  let host = false
  let configured = false
  for (let i = 1; i < s.argv.length; i++) {
    const a = s.argv[i]!
    if (s.dyn[i]) return false
    if (!a.startsWith('-')) {
      if (host) return false
      host = true
      continue
    }
    const letters = [...a.slice(1)]
    const end = letters.findIndex((c) => c === 'n' || c === 'f' || !SSH_FLAG_OPTS.has(c))
    if (end === -1) continue
    if (letters[end] === 'n' || letters[end] === 'f') return true
    if (!SSH_VALUE_OPTS.has(letters[end]!)) return false
    const value = end < letters.length - 1 ? letters.slice(end + 1).join('') : s.argv[++i] ?? ''
    if (letters[end] !== 'o' || configured) continue
    if (!s.dyn[i] && /^\s*stdinnull(?:\s*=\s*|\s+)(["']?)(?:yes|true)\1\s*$/i.test(value)) return true
    // Any other spelling, or a value from a variable, may be the `no` that comes first.
    configured = s.dyn[i] === true || /stdinnull/i.test(value)
  }
  return false
}

// `awk 'program' file` reads the file instead of stdin. Only a literal program that names no other input and runs no
// command counts, after `-F` and `-v` options only.
function awkIgnoresStdin(s: Pick<Step, 'name' | 'argv' | 'dyn'>): boolean {
  if (!/^[gm]?awk$/.test(s.name) || s.dyn.some(Boolean)) return false
  let i = 1
  for (; i < s.argv.length && s.argv[i]!.startsWith('-'); i++) {
    const a = s.argv[i]!
    if (a === '--') {
      i++
      break
    }
    if (a === '-F' || a === '-v') i++
    else if (!/^-[Fv]/.test(a)) return false
  }
  // No pipe, function, special variable or special file that could read stdin or start a command.
  if (/[|@]|getline|system|SYMTAB|FUNCTAB|ARG[CV]|\/(?:dev|proc)\//.test(s.argv[i] ?? '')) return false
  return namesOnlyFiles(s.argv.slice(i + 1))
}

// Every operand is a plain file name, so the command does not read stdin. A bare number may be the descriptor of
// `3<<< text`, which the lexer leaves as a word, and so is `{name}`; `x=1` is an assignment for awk.
function namesOnlyFiles(files: string[]): boolean {
  return files.length > 0 && files.every((a) => /^[\w./~][\w./~+-]*$/.test(a) && !/^\d+$/.test(a) && (a === '/dev/null' || !/(?:^|\/)(?:dev|proc|fd|stdin)(?:\/|$)/.test(a)))
}

function markOpaque(w: Walk, s: Step): void {
  sshCommandOptions(w, s)
  if (s.u.clear || s.u.unset.has('PATH')) mark(w, 'a cleared PATH for an unmodeled command')
  const bare = s.argv[0] === s.name
  if (s.name === 'ssh') {
    // A literal remote command is still followed; the shell it leaves reading stdin runs these words.
    const fed = sshIgnoresStdin(s) ? [] : toolWords(inheritedWords(w, s.idx).join(' '), { shells: true })
    if (fed.length) w.local.push({ why: `ssh with ${fed.join(', ')} in the input of the group, loop or script around it`, tools: fed })
  }
  if (bare && s.name === 'ssh' && followSsh(w, s)) return
  const executableOption = s.name === 'rg' ? s.argv.some((a) => a === '--pre' || a.startsWith('--pre='))
    : s.name === 'man' && s.argv.slice(1).some((a) => /^-[^-]*[PH]|^--(?:pager|html)(?:=|$)/.test(a))
  if (bare && (FLOW_HEADS.has(s.name) || (TEXT_HEADS.has(s.name) && !executableOption))) return
  const sedFiles = s.name === 'sed' ? sedFileSlots(s) : new Set<number>()
  const data = bare && (DATA_HEADS.has(s.name) || (s.name === 'brew' && s.argv[1] === 'install'))
  const executor = INPUT_EXECUTORS.has(s.name) || /^python[\d.]*$/.test(s.name) || (s.name === 'sed' && sedFiles === null)
  // Substitutions are followed as calls of their own, so their text is not this command's words. A command word
  // that is not a plain name or path (`"git push" origin main`) counts among them.
  const words = s.argv.slice(1).map((a, i) => {
    if (data) return ''
    if (executor) return a
    if (s.dyn[i + 1]) return a.replace(SUBST_TEXT, ' ')
    if (s.name === 'man') return a.replace(/^-[^-]*?[PH]/, ' ')
    return bare && s.name === 'sed' && sedFiles?.has(i + 1) && isDataWord(a) ? '' : a
  })
  if (!PLAIN_WORD.test(s.argv[0]!)) words.push(s.argv[0]!)
  const input = s.name === 'sed' && sedFiles !== null ? [] : [...(s.cmd.input ?? []), ...(executor ? pipedWords(w, s) : []), ...(executor && s.name !== 'ssh' && !awkIgnoresStdin(s) ? inheritedWords(w, s.idx) : [])]
  const tools = toolWords([...words, ...input].join(' '), { shells: true })
  if (tools.length) w.local.push({ why: `${s.name} with ${tools.join(', ')} among its words`, tools })
}

export function extractCalls(src: string, startDir: string, home: string): Parsed {
  const first = tokenize(src)
  const w: Walk = {
    queue: [...first.cmds], calls: [], remote: [], st: newProcState(startDir, home), opaque: [], local: [], chain: 0, joinNext: false, depth: 0, loops: [],
    kube: false, workspace: false, written: new Set(), inherited: { size: 0, words: new Map() },
  }
  if (!first.ok) mark(w, 'a quote or substitution that does not close, or nesting deeper than 4')
  for (const why of first.opaque) mark(w, why)
  let budget = 2000
  for (let idx = 0; idx < w.queue.length; idx++) {
    const cmd = w.queue[idx]!
    if (budget-- <= 0) {
      mark(w, 'too many commands to follow')
      break
    }
    if (cmd.reread) {
      // Only what the command may read counts. Following its effects would move the directory of a loop that never repeats.
      const s = flowOf(w, cmd, idx)
      if (SHELLS.has(s.name) || s.name === 'eval' || s.name === 'secret-box') inlineScript(w, s)
      else if (s.argv.length && !s.dyn[0] && !TOOLS.includes(s.name)) markOpaque(w, s)
      continue
    }
    // The `)` that ends a condition closes nothing in the copy.
    advance(w, cmd.again && w.queue[idx - 1]?.reread ? { ...cmd, op: ';' } : cmd)
    expandLoop(w, cmd, idx)
    w.st.proc.step(w.chain)
    const s = flowOf(w, cmd, idx)
    for (const why of s.u.opaque) mark(w, why)
    const assigned = [...Object.keys(s.u.assigns), ...(s.name === 'export' || DECLARES.has(s.name) ? s.argv.slice(1).map((a) => a.split('=')[0]!) : [])]
    for (const k of assigned) if (SHELL_ENV.has(k)) mark(w, `an assignment to ${k}`)
    // PATH tokens can change command resolution through any builtin, including `{PATH}` redirections.
    if ([...cmd.argv, ...Object.entries(s.u.assigns).flat(), ...(cmd.outputs ?? [])].some((a) => /\bPATH\b|^-vPATH\b/.test(a))) mark(w, 'a possible write to PATH')
    const settings = Object.entries(s.u.assigns)
    if (s.name === 'export' || DECLARES.has(s.name)) for (const a of s.argv.slice(1)) {
      const eq = a.indexOf('=')
      if (eq > 0) settings.push([a.slice(0, eq), a.slice(eq + 1)])
    }
    for (const [key, value] of settings) {
      if (!EXEC_ENV.test(key)) continue
      const tools = toolWords(value, { shells: key !== 'SHELL' || !isDataWord(value), commands: true })
      if (tools.length) w.local.push({ why: `an assignment to ${key} with ${tools.join(', ')} among its words`, tools })
    }
    if (s.dyn[0]) {
      const tools = mayName(s.argv[0]!, [...OPAQUE_TOOLS])
      if (tools.length) w.local.push({ why: `a command word that may expand to ${tools.join(', ')}`, tools })
      else mark(w, `a command word ${DYNAMIC}`)
      continue
    }
    // The shell opens a command's redirections before it runs.
    markSwitch(w, s)
    if (!s.argv.length) {
      if (s.u.bare) applyAssign(w.st, s.u.assigns, s.effect)
      continue
    }
    if (Object.hasOwn(STRUCTURES, s.name)) {
      mark(w, STRUCTURES[s.name]!)
      continue
    }
    if (applyBuiltin(w, s)) continue
    // zsh runs `=git` as git, and a case-insensitive file system finds `GIT`.
    const spelled = s.name.replace(/^=/, '').toLowerCase()
    if (spelled !== s.name && TOOLS.includes(spelled)) {
      w.local.push({ why: `the command word ${s.name}, which some shells and file systems run as ${spelled}`, tools: [spelled] })
      continue
    }
    if (s.name === 'git' || s.name === 'gh' || s.name === 'glab' || s.name === 'tea' || s.name === 'fj' || INFRA_TOOLS.has(s.name)) emitToolCalls(w, s)
    else if (SHELLS.has(s.name) || s.name === 'eval' || s.name === 'secret-box') inlineScript(w, s)
    else markOpaque(w, s)
  }
  return { calls: w.calls, ok: !w.opaque.length && !w.local.length && !w.remote.length, opaque: w.opaque, local: w.local, remote: w.remote }
}
