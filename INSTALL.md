# Install and recover

Mods run unsandboxed with your permissions. Read the selected mod's README, requirements,
`mod.json` surface status, and declared egress before installing. A local source loads the
checkout's current code, so do development in a separate checkout or worktree.

The install commands below pin `main`, the stable release channel. `develop` is the default branch and
the nightly; drop the `#main` (Claude Code) or `@main` (Codex) suffix to follow it.

## Marketplace installation

```bash
claude plugin marketplace add iuliandita/mods#main
claude plugin install guard-rules@iuliandita-mods --scope user
```

Install from a terminal. User scope can load in Desktop sessions, but loading is not equivalent
to verified hook behavior. Each mod's manifest records actual surface coverage.

## Host and backend setup

`mods.json` lists the install command per host for each mod that supports it, and each mod's
README describes the host setup. [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) shows what works
where.

For `guard-rules`, `modeUnparsed` defaults to `dry`: a command the guard cannot read runs with a warning.
Set it to `on` to block those commands, or to `ask` in the Claude plugin options
to request permission for parser findings; enforced parsed violations still deny. Codex and OpenCode
treat `ask` as `on` with a warning. See the [mode controls](mods/guard-rules/README.md#quiet-a-rule)
for headless behavior and verification limits.

For `secret-box`, install Python 3 and `bash`, plus `secret-tool` on Linux (with an unlocked
Secret Service keyring). macOS uses the built-in `/usr/bin/security` and an unlocked Keychain;
backend selection is automatic. Windows is unsupported. `scripts/mods doctor --json` checks
common binaries plus the current platform's `requires_by_platform` entries. Missing backend
binaries appear in the mod's `requires` results; the JSON envelope and exit codes are unchanged.
Real macOS Keychain access and prompts remain unverified.

Store values with `secret-box set NAME` in your own terminal, never in the chat. Run
`secret-box names` to check backend access without printing values. The helper has no plaintext
`values` command; hooks use batched `scrub` calls instead. Placeholder checks cover only
Claude Code and Codex `Bash`, and OpenCode `shell`/`bash`; Codex `write_stdin` is not covered. Configure optional
`secretScopes` directory globs in the Claude plugin options or the user-level
`~/.config/iuliandita-mods/secret-box.json` file on Codex and OpenCode. Unlisted names remain
unrestricted; malformed settings deny placeholder commands. See the mod's
[options](mods/secret-box/README.md#options) and [limits](mods/secret-box/README.md#what-it-does-not-protect).

For `notify`, install `notify-send` (libnotify) on Linux; macOS uses the built-in `osascript`.
A missing notifier is a one-line `notify: warning:` and never a failure; `scripts/mods doctor`
lists it under the mod's `requires`. On Codex and OpenCode set options in
`~/.config/iuliandita-mods/notify.json`; see the mod's [README](mods/notify/README.md) for the events
each host supports. Codex's finish hook runs synchronously, including under `codex exec`, with a
one-second hook cap; permission hooks stay in the background. Events with `agent_id` are skipped,
and notifier delivery has a 250 ms process timeout. It has no verified runtime check on any host yet.

## Clone CLI and scopes

```bash
scripts/mods list --json
scripts/mods doctor --json
scripts/mods install guard-rules secret-box --scope user --json
scripts/mods uninstall guard-rules secret-box --scope user --json
```

`install` and `uninstall` default to `user`; `project` and `local` are also accepted and passed
to Claude's plugin CLI. Use the original scope when uninstalling. `list --scope` filters reported
scopes; entries without a scope count at any scope. `installed: null` means installation state
could not be established, not that the plugin is absent.

From a clone, installation registers the clone root as `iuliandita-mods`, not GitHub.
Use `--source iuliandita/mods#main` for the stable GitHub branch (without `#main` it follows the
nightly default branch), or a git URL/path for another source. Names are still
validated against this clone's catalog, so the alternate source must carry those mods.
`--root <repo>` selects the catalog root and works before or after the command, as does `--json`.
Private mods use `scripts/mods install <name> --local`; they register `<clone>/local` as
`iuliandita-mods-local`. `--local` cannot be combined with `--source`.

## Updates and source mismatch

Collection tags (`v1.0.0` is the first stable one; `v0.1.0` to `v0.3.3` were prereleases) identify a repository snapshot. Each
plugin keeps its own version; a collection tag does not set every plugin to that version.

There is no `scripts/mods update` command. For a GitHub marketplace, refresh and update with
Claude's CLI:

```bash
claude plugin marketplace update iuliandita-mods
claude plugin update guard-rules@iuliandita-mods --scope user
```

For a clone source, first review and fast-forward the checkout, run the validation/generation
checks below, then update the installed plugin at its original scope. Keep the clone available.

An existing marketplace must match the requested source. The CLI skips an identical registration
and refuses a different or uncomparable source. Inspect it first:

```bash
claude plugin marketplace list --json
```

If switching is intentional, record installed plugin IDs and scopes, preserve local configuration,
then remove only that marketplace registration and retry the intended install:

```bash
claude plugin marketplace remove iuliandita-mods
scripts/mods install guard-rules --source iuliandita/mods#main --scope user --json
```

Do not remove unrelated marketplaces or assume removal restores an earlier plugin version.

## Partial failures and recovery

JSON commands emit one object with `ok` and `errors`. Exit codes: 0 done, 1 failed, 2 usage error,
3 a required tool (claude, or the pinned bun) is missing. `install` adds `installed`
and `uninstall` adds `uninstalled`, including IDs completed before a later failure. These calls
are sequential, not an atomic transaction: completed changes are not automatically rolled back.
Inspect the error and completed IDs, check `claude plugin list --json`, fix the cause, and retry
only the remaining names. To undo a completed installation, uninstall its recorded ID at the same
scope. Recover a known earlier version from a preserved checkout/source and explicitly reinstall
it; preserve settings and avoid blindly resetting Claude configuration.

## Codex and OpenCode

Only mods with `hosts` in `mods.json` run there; see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).
Both hosts run the mod with your permissions, like Claude.

Codex:

```bash
codex plugin marketplace add iuliandita/mods@main
codex plugin add guard-rules@iuliandita-mods   # or secret-box or notify, same suffix
```

Codex skips new or changed plugin hooks, including under `codex exec`. After every install or
update, open `/hooks` in the Codex terminal UI and review and trust each changed hook again.
Until then, `guard-rules` and `secret-box` fail open: commands run without their checks.
Run `scripts/mods doctor --json` to inspect each installed collection hook's `status`
(`trusted`, `modified`, `untrusted`) and `enabled` flag under `codex_hooks`. Doctor exits 1
for an untrusted or disabled guard, or if the Codex inventory cannot be checked. A missing
Claude CLI alone still exits 3. Other untrusted hooks are reported
without failing doctor. The clone installer still installs Claude plugins only; for mods with
a Codex adapter it also prints this re-trust reminder (`manual` in JSON).

Doctor reads the user config and collection plugin cache under `CODEX_HOME` (default
`~/.codex`). Codex stores approvals in `[hooks.state]` in `config.toml`, with `trusted_hash`
and `trusted_content_hash`; legacy plugin baselines live under `.hook-trust/`. Doctor copies
these inputs to a temporary directory and queries the installed Codex `hooks/list` API there.
It starts no agent turn or hook and writes no live Codex configuration. Discovery errors,
an unavailable API, or a ten-second inventory timeout fail the check; inspect `/hooks`.
Doctor reports only plugins Codex has installed. Remove with
`codex plugin remove guard-rules@iuliandita-mods`; that leaves the plugin's `[hooks.state]`
entries in `config.toml`, which are harmless and can be deleted by hand.

OpenCode 2.x has no marketplace: clone this repository and add the package to `opencode.json`
(`~/.config/opencode/opencode.json` for all projects):

```json
{ "plugins": [{ "package": "/path/to/clone/mods/guard-rules/opencode" }] }
```

Terminal UI mods (`statusline`, `delegation-board`) are listed in `plugins` in
`~/.config/opencode/cli.json` instead; OpenCode has no project-level file for these:

```json
{ "plugins": [{ "package": "/path/to/clone/mods/statusline/opencode" }] }
```

Hook-adapter options for both hosts live in `~/.config/iuliandita-mods/<mod>.json` (see the
mod's README), never in a repository. OpenCode terminal UI plugins do not read Claude plugin
options; `delegation-board` reads only `mode` from its file there, `statusline` reads none. Remove their `cli.json` entries and restart OpenCode to disable them;
remove hook-plugin entries from `opencode.json` to uninstall those. Preserve the clone and
user-level configuration when updating or rolling back a path-based install.

For OpenCode 2.2.1, `secret-box` scrubs messages and system content for primary, compaction,
generate and title requests, including user `!` shell output sent to a model. This was checked
against the published 2.2.1 types and adapter tests, not in an authenticated session. Stored history
and output files are not rewritten; see the mod's [limits](mods/secret-box/README.md#what-it-does-not-protect).

After a Codex install the hook runs `node "$PLUGIN_ROOT/bin/guard-rules.mjs" hook` inside a
wrapper that turns any exit status other than 0 or 2 into exit 2, because Codex lets a hook that
exits 1 through. The full command is in `mods/guard-rules/codex/hooks/hooks.json`; copy it from
there, never the bare `node` call. The same `guard-rules.mjs` in a clone
(`mods/guard-rules/codex/bin/`) is the command line tool for OpenCode users too.

## Retired mods

`prompt-gate` and `skill-pick` are no longer in the catalog. Remove an existing install with
`scripts/mods uninstall prompt-gate skill-pick --scope user --json` (use the scope you installed
at). The command also prints the steps it cannot do itself: on Codex run
`codex plugin remove <mod>@iuliandita-mods`, and on OpenCode remove the `plugins` entry in
`opencode.json` that ends in `mods/<mod>/opencode`. Their option files in
`~/.config/iuliandita-mods/` and stored files under `~/.local/share/iuliandita-mods/` can be
deleted. These steps are printed (and listed under `manual` with `--json`) whatever happens on the
Claude side. A retired mod that Claude Code reports as not installed, or a missing `claude` CLI,
is skipped with a note (`skipped` with `--json`) and the command still succeeds; a real Claude
failure exits non-zero and still carries the steps. `scripts/mods list` shows a retired mod only
while it is installed.

## For agents

Prefer the `claude` CLI directly; no clone is needed. `scripts/mods install` does not use the
GitHub marketplace by default (see [Clone CLI and scopes](#clone-cli-and-scopes)). `mods.json` at
the repo root is the machine-readable catalog. Install only the mods the user asked for, and read
a mod's README and its declared `egress` first.

From a clone, `scripts/mods` speaks JSON (`--json` on every command):

```sh
scripts/mods list --json
scripts/mods install <mod> [<mod> ...] [--scope user|project|local] [--local] \
    [--source <owner/repo#ref>]
scripts/mods uninstall <mod> [<mod> ...] [--scope user|project|local]
scripts/mods doctor --json
scripts/mods validate [--no-claude]
scripts/mods generate [--check] [--local]
```

`--json` and `--root <repo>` work before or after the subcommand. Option abbreviations such as
`--js` are rejected. `--root` must be a directory with a `mods/` or `local/mods/` directory;
otherwise the command exits 1 before reading or writing anything. `--source` installs from
another marketplace source (an `owner/repo` or git URL, each with an optional `#ref`, or a path)
instead of this clone; it cannot
be combined with `--local` (exit 1). Mod names are still checked against this clone's catalog,
not the remote one, so the source must carry the same mods.

What an agent can rely on:

- With `--json`, every command prints exactly one JSON object with `ok` (boolean) and `errors`
  (a list of strings: empty when `ok` is true, non-empty when false). Exit codes: 0 done, 1 failed, 2 usage
  error (unknown command or flag), 3 a required tool (claude, or the pinned bun) is missing. Usage,
  `--root`, I/O, and `generate` catalog errors carry only these two keys.
- Exit 3 means the missing tool is the only thing wrong. `doctor` and `validate` keep everything
  else they found: when the claude CLI is missing and another error or problem is reported with
  it, they exit 1 and list both. A claude CLI that is present but fails (it cannot run, times
  out) is exit 1.
- Each command adds its own keys: `list` adds `claude` and `mods`; `install` adds `installed`
  and `uninstall` adds `uninstalled` (the plugin ids done so far, also on failure), plus `manual`
  and `skipped` when retired mods are involved; `doctor`
  adds `claude`, `mods`, `codex_hooks` (one `{"mod", "event", "status", "enabled"}` object per
  installed Codex hook of this collection), `notes`, and `source` (the pinned stable source,
  `iuliandita/mods#main`,
  ready for `--source`; `mods.json` carries the same value as `stable_source`); `validate` adds `problems` (same strings as
  `errors`); `generate` adds `written`, and `generate --check` adds `stale`.
- `generate --check` and `validate` add `skipped` (a list of strings) when the pinned bun is
  missing or has another version and `MODS_REQUIRE_BUN` is not `1`: the host bundles were not
  checked, the rest was, and the exit code is not affected. Without `--json` the same text is a
  `note:` line on stderr. With `MODS_REQUIRE_BUN=1` the same condition is a failure instead (3
  when bun is missing, 1 for another version).
- `claude` is always `{"found": bool, "version": string|null}`; `found` is false when the claude
  CLI is missing or does not run. `doctor` then has `ok` false and exits by the rule above;
  `list` still succeeds and reports each `installed` as null. When claude
  is found but the installed-plugin read fails, `list` exits 1 with `ok` false, a non-empty
  `errors`, and `installed` null. `installed` means installed at any scope, unless `list --scope`
  is given and claude reports a scope per plugin (a plugin without one counts at any scope).
- `validate --no-claude` skips the checks that need the claude CLI.
- Without `--json`, an `install` or `uninstall` that fails part way prints the ids it finished
  on stdout as `completed before the failure: <ids>`, and the error on stderr.

Mods run unsandboxed with the user's permissions. The `/plugin` slash command is unavailable in
the Desktop Code tab, but a terminal install at user scope loads in Desktop sessions too.

## Contributor checks

The pre-push check list is in [CONTRIBUTING.md](CONTRIBUTING.md#checks-and-documentation); it
matches `.github/workflows/ci.yml`.

`generate` builds the Codex and OpenCode bundles with the Bun version in `.bun-version`
and refuses another version, so the committed files are reproducible.

`validate --no-claude` excludes engine validation and hook tests. Full validation needs the pinned
Claude CLI. Typechecking additionally needs API types laid down by an authenticated local session;
CI plugin validation/testing does not create them. See [CONTRIBUTING.md](CONTRIBUTING.md) for
integration and TypeScript checks. These exclusions are not a claim of verified runtime behavior.
