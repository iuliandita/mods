# guard-rules

Stops six kinds of mistakes in Bash commands before they run, and tells the model why so it can
fix the command and retry.

- **attribution**: no `Co-Authored-By:` or `Claude-Session:` trailers, "Generated with ... Claude"
  lines, claude.ai session links, Claude Code links, or robot-emoji lines in `git commit`, `git merge`,
  `git revert`, annotated `git tag`, `gh pr`, `gh issue` and `gh release` commands, and the
  equivalent `glab` (`mr`, `issue`, `release`), `tea` (`pulls`, `issues`, `releases`) and `fj`
  (`pr`, `issue`, `release`) commands (heredoc bodies included). The verbs that carry text are covered,
  including the `new` alias of `create` and a `close` or `reopen` with a comment. A body file named in a `gh` or
  `glab` call (`-F`, `--body-file`, `--notes-file`, `--description-file`) is read and scanned too.
  Both raw text and decoded argument words are scanned, including adjacent quotes, ANSI-C escapes and backslash splits.
- **protected branches** (default `develop,main`): no `git commit`, `merge`, `cherry-pick`,
  `revert`, `am` or `rebase` while on one, and no `git push` that targets one (`origin main`,
  `HEAD:main`, `--all`, `--branches`, the matching refspec `:`, a wildcard destination, an implicit push from
  `develop`). An implicit push also honors `push.default` (`matching` counts as `--all`,
  `upstream` checks the upstream branch) and configured `remote.<name>.push` refspecs, which are
  read for every remote and also apply to a push that names only a source. `git send-pack` is judged
  like a push with explicit refspecs. A branch renamed onto a protected name (`git branch -M main`) or a
  worktree of a protected branch added and entered earlier in the same command counts as being on that
  branch. The first commit of
  an empty repository, a detached HEAD, `git merge --ff-only`, `git push --tags` and a bare
  `--abort` or `--quit` of `merge`, `cherry-pick`, `revert`, `am` or `rebase` are allowed.
- **identity** (off until configured): a repository under a configured path prefix must commit as
  that prefix's email (author and committer); a repository under no prefix is blocked. This catches commits that silently
  use the global default identity.
- **context**: no `kubectl`, `helm`, `terraform` or `tofu` command that changes something (`apply`,
  `delete`, `upgrade`, `destroy`, `rollout restart`, `state rm`, ...) on a protected or unclassified
  environment. The environment is the kubectl/helm context, or for terraform the workspace plus the
  names of the working directory and its parent. Names are matched case-insensitively against the
  protected and relaxed patterns, and a name in neither list is blocked until you classify it.
  Only known reads (`get`, `describe`, `diff`, `auth can-i`, `template`, `plan`, `init`,
  `workspace select`, ...) and real dry runs pass; any other verb or plugin counts as a change, as
  do `init -migrate-state`, `-force-copy` and `-reconfigure`, and `workspace select -or-create`.
- **selfkill**: no `pkill -f` whose pattern matches the command that contains it. The shell that runs a
  Bash call carries the whole command in its own command line, so `pkill -f 'vite --host'` matches that
  shell and kills it (the tool reports exit 144). Exact (`-x`), anchored (`^...$`) and bracketed (`[v]ite`)
  patterns pass, as do patterns built from a variable. `pgrep -f` alone only reports the shell and passes;
  killing what it prints (`kill $(pgrep -f X)`, `pgrep -f X | xargs kill`) is denied like `pkill -f X`.
  The shapes that are not followed are in [docs/limits.md](docs/limits.md#other-limits).
  `bash -c` scripts and `sudo`, `env` and `rtk` (a command-prefix wrapper) prefixes are looked through. A pattern outside a simple
  subset (more than one quantifier, a quantified group, a back-reference, `\d`-style escapes, or over 200
  characters) is not run as a regex and is denied as too complex, so a crafted pattern cannot stall the guard.
- **lost-work**: no git command that throws away work git never stored: `git reset --hard`, `git clean -f`,
  `git checkout` or `git restore` of everything (`.`, `:/`, `*`), and a forced `git checkout` or `git switch`. The
  guard asks git first, so a clean tree passes without a word, and the message names the files at stake. A named
  file or directory passes, as does work that the same command stashes or commits first. Ignored files do not
  count. What it does not see is in [docs/limits.md](docs/limits.md#other-limits).

A command the guard cannot read runs with a one-line warning by default; see
[what passes with a warning](#what-passes-with-a-warning).

guard-rules checks git hygiene and which cluster or workspace a change may reach. The opt-in guard in
[idstack](https://github.com/iuliandita/idstack) does a different job: it asks about destructive verbs on any
target, and is off by default. They complement each other. idstack lets `kubectl apply`, `kubectl patch` and
`helm upgrade` through, so keep `modeContext` on here when you use both.

Commands wrapped by the secret-box mod (`secret-box exec [--scrub] -- '...'`) are unwrapped and checked like `bash -c`.

An earlier kubeconfig switch or file write can make a context lookup stale. Supported writers and output flags
are listed in the [parser limits](docs/limits.md). A writer or redirect path built from a variable makes later
Kubernetes and Terraform mutations unclassified; reads still pass. Run setup separately when the target is known
only at execution time.

Removed or empty target variables, `env -i`, a changed `HOME`, and `sudo`/`doas` environments count as
`(custom target)`. The guard cannot replay those environments in its inherited context lookups.
`direnv exec DIR`, `aws-vault exec X --`, `op run --`, `doppler run --` and `mise exec --` load variables the guard
does not read. Behind them a `kubectl` or `helm` change needs an explicit `--context` or `--kube-context`, and
`terraform` is judged by its directory and workspace as usual. A write that passes counts as unparsed, so it warns
by default (`could not read: variables loaded by direnv`) and `modeUnparsed=on` blocks it. Reads pass silently.

`TF_CLOUD_ORGANIZATION`, `TF_CLOUD_HOSTNAME` and `TF_CLOUD_PROJECT` overrides make Terraform mutations
custom targets. An assigned `TF_CLI_ARGS` or `TF_CLI_ARGS_*` also makes normally read-exempt calls count
as changes, since injected flags can move state. `GIT_COMMON_DIR` overrides make guarded git writes unparsed.

Hooks only; opt-in parser exceptions use Claude Code's permission prompt. The terminal, headless,
Desktop and VS Code are untested as surfaces; the one headless probe of the permission checks is
described below.
Egress: none (no network, no model calls).

## Compatibility status

- Claude Code terminal: untested as a surface; no tracked record covers a terminal run.
- Headless: untested as a surface. One `claude -p` probe on 2.1.312 checked the parser-mode decisions
  without model requests, including bypass mode; see [Quiet a rule](#quiet-a-rule).
- Desktop and VS Code: untested. Interactive approval of parser exceptions is unverified.
- Codex CLI 0.162.1 and OpenCode 2.0.29: a protected-branch block and the `unprotectedRepos`
  exemption were run on each; see [Codex and OpenCode](#codex-and-opencode).
- Mode: `on` by default, except `modeUnparsed`, which is `dry`; rule modes are `off`, `dry` and `on`. `modeUnparsed` also accepts `ask` on Claude Code.
- Egress: none. Requirements: `git`.

The Claude Code lines match `mod.json`. See [installation and recovery](../../INSTALL.md) and
[contributor checks](../../CONTRIBUTING.md) for scope and validation limits.

## Install

```sh
claude plugin marketplace add iuliandita/mods#main
claude plugin install guard-rules@iuliandita-mods
```

## Options

Set them in the plugin's config menu or in `pluginConfigs` in your settings. They live in your
settings, never in a repository.

| Option | Default | Meaning |
|---|---|---|
| `protectedBranches` | `develop,main` | Comma-separated names; `*` is a wildcard (`release/*`). An empty list is an error; set `modeProtectedBranch` to `off` instead |
| `unprotectedRepos` | empty | Comma-separated path prefixes (`~` allowed), for example `~/notes`. A repository whose toplevel is at or under a prefix is exempt from the protected-branch rule only (commits, merges, rebases, pushes); attribution and identity still apply there. The match stops at a path boundary (`~/notes` does not cover `~/notes-old`), and a toplevel git cannot report never exempts |
| `identityRules` | empty | JSON array, for example `[{"prefix": "~/personal/", "email": "me@example.com"}]` |
| `protectedContexts` | `*prod*,*production*,*live*,*qa*,*staging*,*stage*,*uat*,*preprod*,*pre-prod*` | Environment names blocked for changing commands; `*` is a wildcard, matching is case-insensitive |
| `relaxedContexts` | `*dev*,*development*,*test*,*local*,*sandbox*,minikube,kind-*,k3d-*,docker-desktop,rancher-desktop` | Environment names where changing commands are allowed. A `*` next to a literal must meet it at `-`, `_`, `.`, `/`, `:` or `@`, so `*dev*` matches `dev` and `my-dev-x` but not `devops-eu` |
| `modeAttribution` | `on` | `off`, `dry` (warning only) or `on` |
| `modeProtectedBranch` | `on` | same |
| `modeIdentity` | `on` | same; does nothing until `identityRules` is set |
| `modeContext` | `on` | same; covers `kubectl`, `helm`, `terraform` and `tofu` |
| `modeSelfKill` | `on` | same; covers `pkill -f` patterns that match the shell running the command, and killing the pids of such a `pgrep -f` |
| `modeLostWork` | `on` | same; covers git commands that would discard uncommitted changes or untracked files |
| `modeUnparsed` | `dry` | `dry` lets a command the guard cannot read run with a warning, `on` blocks it (with the inherited modes), `off` disables only parser findings; `ask` requests permission for enforced parser findings on Claude Code, and denies them in a call another plugin makes. Codex and OpenCode treat `ask` as `on` |

Invalid options deny git and GitHub writes until fixed, so a typo cannot silently turn a rule off.

`unprotectedRepos` exempts by location: it trusts the toplevel git reports for the directory the command
runs in. A clone or linked worktree of another repository placed under a listed prefix is exempt too, and
a push from a listed repository to an explicit URL or path is judged by the source repository only. Git
reports physical paths while prefixes are compared as written, so a prefix that goes through a symlink
never matches and the rule keeps applying. Keep the list to repositories where direct commits are intended.

## Classifying an environment

A name that matches neither list is blocked, and the reason tells the model to ask you. You answer by
typing the slash command yourself:

```text
/guard-context <name> protected|relaxed
/guard-context forget <name>
/guard-context list
```

Classifications are stored per machine, not in your settings or the repository, and a stored name
wins over the patterns. The command acts only when you typed it (or sent it from a bridge client);
a run started by the model or another plugin is refused, so the model cannot classify an
environment for itself. Names are lower-cased and limited to 200 characters without whitespace or
control characters.

## Codex and OpenCode

The same rules run on Codex (a `PreToolUse` hook on `Bash`) and OpenCode 2.x (a plugin hook on its
shell tool). Install steps are in [INSTALL.md](../../INSTALL.md); what differs from Claude Code and
why is in [docs/COMPATIBILITY.md](../../docs/COMPATIBILITY.md).

- Options are the same names and values as above, in a JSON file with string values:
  `~/.config/iuliandita-mods/guard-rules.json`. The path is fixed under your account's home
  (not `$HOME` or `$XDG_CONFIG_HOME`, which a repository can set through a `.env` file). A file
  that is not a JSON object is a config error and denies git and forge writes, and unparsed commands, until fixed. A
  repository's own config is never read.
- `/guard-context` becomes `node <clone>/mods/guard-rules/codex/bin/guard-rules.mjs context list |
  <name> protected|relaxed | forget <name>`, run in your own terminal. Classes are stored in
  `~/.local/share/iuliandita-mods/guard-rules/contexts.json`; a store that exists but cannot be
  read denies instead of reading as empty. The hook refuses to run that command for the model,
  as a best-effort filter, not a boundary.
- Codex lets a failing hook through unless it exits 2. The plugin's hook command turns any other
  failure (no `node`, a missing bundle, a crash) into a block, and the guard answers within 15
  seconds. After every install or update, open `/hooks` and trust the changed hook again.
  Codex fails open until then, including under `codex exec`: commands run without the guard.
  `scripts/mods doctor --json` reports hook trust and fails for an untrusted or disabled guard.
- Codex does not run its hook for text typed into an already-running terminal session
  (`write_stdin`), so a shell started first and fed commands later is not checked.
- The hook also refuses shell commands that name `~/.config/iuliandita-mods` or
  `~/.local/share/iuliandita-mods`, and edit, write and patch tool calls aimed at them (Codex
  `apply_patch`, `Edit`, `Write`; every OpenCode tool other than the shell). It reads text and
  paths, so a path built at run time gets past it; nothing stops a model that can run arbitrary
  code from changing those files, as with the Claude plugin's settings. Keep the guard for accidents.
- OpenCode needs the v2 plugin API; dry-mode findings go to the host log.
- `modeUnparsed=ask` falls back to `on` (deny), with a warning once per account on Codex or per plugin session on OpenCode. Removing the Codex data directory resets the warning.

## What passes with a warning

With the default `modeUnparsed=dry`, a command that names a guarded tool in a form the guard cannot read runs,
and you see one line such as `guard-rules: let through unchecked, could not read: a function definition`. The
model does not see it. A write hidden in one of these passes:

- `eval` with a script built from a variable, and a shell reading its script from stdin;
- a sourced script (`. ./deploy.sh && git status`);
- a commit, push or cluster change run over `ssh`, where the guard cannot look up the repository or context;
- a variable as the command word (`${K:-kubectl} apply`), and a runner the guard does not model
  (`xargs git push`), whatever environment it reaches.

Set `modeUnparsed` to `on` to block these again. What the guard can read is still denied, also next to
something it cannot: a commit on `main` inside a function or a `case`, `git -C "$d" commit`, and
`kubectl --context prod-eu "$@"`.

A command whose text names no guarded tool can pass without any warning, also with `modeUnparsed=on`: `$K apply`
with `K` set outside the command, or a script or `make` target that runs git or kubectl itself.

Claude Code shows the line as a toast, and under the command in the theme's warning color (no color with
`NO_COLOR` set; a command folded into a group has only the toast). Codex shows it as a hook message and OpenCode
writes it to its log, both as plain text.

## Quiet a rule

All modes default to `on`, except `modeUnparsed` (`dry`). `dry` reports a finding without blocking; `off` disables that rule.
Identity does nothing until `identityRules` is set. Change options in your user settings.

| Option or command | Values | Effect |
|---|---|---|
| `modeAttribution` | `on`, `dry`, `off` | Controls attribution checks in commit and forge messages |
| `modeProtectedBranch` | `on`, `dry`, `off` | Controls direct changes and pushes to protected branches |
| `protectedBranches` | Comma-separated names or globs | Changes which branches are protected; cannot be empty |
| `unprotectedRepos` | Comma-separated path prefixes | Exempts these locations from the branch rule only |
| `modeIdentity` | `on`, `dry`, `off` | Controls identity checks once configured |
| `identityRules` | JSON array, or empty | Sets path/email pairs; empty disables identity checks |
| `modeContext` | `on`, `dry`, `off` | Controls mutations on protected or unknown infra environments |
| `modeSelfKill` | `on`, `dry`, `off` | Controls `pkill -f` patterns that match the shell running the command, and killing the pids of such a `pgrep -f` |
| `modeLostWork` | `on`, `dry`, `off` | Controls git commands that would discard uncommitted changes or untracked files |
| `modeUnparsed` | `dry`, `on`, `off`, `ask` | Caps unparsed findings; `ask` uses Claude Code permission approval and falls back to `on` on other hosts |
| `protectedContexts`, `relaxedContexts` | Comma-separated names or globs | Changes environment matching; protected matches win |
| `/guard-context <name> protected\|relaxed` | One classification | Records a machine-local classification that overrides patterns |
| `/guard-context forget <name>` | One name | Removes its stored classification |

With `modeUnparsed=on`, unparsed commands inherit the strictest active git-side mode, or `modeContext`
for infra. `dry`, the default, reports findings that would deny; `off` suppresses parser findings. Both can let
commands run that the guard cannot inspect. Parsed rule checks still apply. A git write after an
unresolved directory change, including `git -C "$X"`, uses the active git-side modes even with `modeUnparsed=off`.
`modeUnparsed=ask` keeps inherited modes and turns only enforced parser findings into a classic
`PreToolUse` permission request on Claude Code. Attribution, protected-branch, identity, context, lost-work,
lookup and configuration findings still deny when enforced. Other permission gates can still deny;
an allow from another gate does not remove this request. A failed permission check denies.

`ask` covers the calls the model makes. Claude Code asks nobody about a call another plugin makes through
`$.tool.call`, and newer versions run it, so the guard denies an unparsed one.

Unanswered requests deny. Real headless `claude -p` probes on 2.1.319 and 2.1.358 denied in default, `acceptEdits`,
`plan`, `dontAsk` and `bypassPermissions` modes, even with Bash allowed. The probes used an isolated
config and a local stand-in for the model. Interactive approval and prompt timeout behavior
were not exercised. This opt-in trusts the person approving shell syntax the guard cannot inspect.

The model cannot approve its own exception. Type the command yourself with the `!` prefix in Claude
Code, or run it in your own terminal. On Codex and OpenCode, use the context CLI described above.

## Common false positives

Unparsed findings in this list warn by default and block with `modeUnparsed=on`.

- A dynamic command word next to a guarded tool, such as `$EDITOR notes.md && git status`.
  Use a literal editor name or run the parts separately.
- A command runner that only searches text, such as `find . | xargs grep git`. The guard cannot
  tell whether its arguments will be executed; use a direct `rg` or `grep` call.
- A pipeline into an interpreter that only prints input, such as `echo git | awk '{print $0}'`.
  Literal producer words stay checked for named input executors. Ordinary read-only pipelines,
  including `gh api repos/o/r | jq .name` and `git log -p | less`, pass.
- A harmless command-bearing variable whose value ends in a tool name, such as `PAGER='cat docs/git' man ls`.
  Directory segments such as `GIT_DIR=/srv/git/repo` pass, but executable basenames stay checked.
- An unknown utility with a tool name as data, such as `custom-reader docs/git`, or an editor
  opening a tool-named file or path. Editors and pagers (`vi`, `vim`, `nvim`, `nano`, `less`, `more`)
  have no filename exemptions: `vim terraform/main.tf`, `vim -R terraform/main.tf`, `vim -o terraform/main.tf`,
  `nano git.txt` and `less docs/git` are unparsed again. Use a file-reading tool or run them yourself.
- A path-qualified data command such as `/usr/bin/ls terraform`. Data exemptions require a bare command
  name; [the exact list and sed options](docs/limits.md) are documented separately. Data commands still check
  heredoc and here-string input, even without an executable consumer (`tee <<< 'git notes'`).
- Any PATH token (including loop variables, `getopts`, `wait -p` and `{PATH}`), `env -P`/`--path`, `source`/`.`,
  `hash`, `alias`, `enable` or a function definition alongside tool words disables exemptions for the whole
  command. Harmless setup such as `PATH=/usr/bin ls terraform`, `read PATH; cat docs/git`, or
  `source .venv/bin/activate && git status` is conservative too. Run the setup separately.
  Harmless PATH reads alongside tool words are also conservative; text-only commands such as `echo PATH=$PATH` pass.
  PATH references in arithmetic are conservative too;
  clearing the environment before a data command (`env -i ls terraform`) disables its exemption.
- An input executor receiving group output: braces, `if`/`fi`, loop/`done` and subshell producers conservatively check
  every literal word of the command up to the end of the group, so unrelated tool names can also trigger a finding.
- A `sed` command with unsupported options or an `e` anywhere in its script, even harmless text
  such as `sed -e s/name/title/ docs/git`. All its words stay checked; see the [supported options](docs/limits.md).
- A fixture or search containing attribution text in the same shell call as a message-bearing
  git or forge command. Split the calls so the message scan does not include the fixture.
- A valid command whose directory, environment, refspec, script or option cannot be resolved
  from literal text. Rewrite it with literal values, or run it yourself.

## Limits

This is an accident guard, not a security boundary. It reads Bash command text, not the contents of
scripts or other tools. See [parser limits](docs/limits.md) for the modeled grammar, state tracking,
context resolution, unsupported syntax and known gaps, including pipeline output assembled at run time.
Codex's `write_stdin` is outside hook coverage.

## Development

```sh
claude plugin test mods/guard-rules/claude
claude plugin validate --strict mods/guard-rules/claude
```
