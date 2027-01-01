<h1><img src="assets/wordmark.png" alt="mods" width="360"></h1>

Hooks and plugins for Claude Code, Codex, and OpenCode that you install one at a time: commit and infrastructure guards, secret handling, session status panels, and desktop notifications.

Each mod is a plugin built on its host's hooks or plugin API. Mods run with your permissions and are not sandboxed: read a mod before installing it. Each mod lists what leaves your machine (`egress`) in its README and in `mods.json`.

Status: stable since v1.0.0. `main` is the stable channel and the install commands below pin it; `develop` is the default branch and the nightly.

## Install

Set up with an agent:

> Set up https://github.com/iuliandita/mods for the coding agents I use, following its INSTALL.md.

Or install by hand. Run these in a terminal; the plugins also load in Claude Desktop sessions, where their behavior is untested.

```sh
claude plugin marketplace add iuliandita/mods#main
claude plugin install <mod>@iuliandita-mods
```

These calls install from the GitHub marketplace. From a clone, `scripts/mods install <mod>`
registers that clone as the marketplace instead (or `--source <owner/repo>`).

For Codex and OpenCode, see the mod's README and [INSTALL.md](INSTALL.md). OpenCode hook
plugins use `opencode.json`; its terminal UI plugins use the global `cli.json` instead.
After every Codex plugin install or update, trust changed hooks again with `/hooks`.
Codex skips them until trusted, so guards fail open; `scripts/mods doctor` checks their trust.

## Usage

Installed mods run as hooks or panels in the host session. List what a clone offers and what is
installed with `scripts/mods list`, and check the environment with `scripts/mods doctor`. Add
`--json` to either for one machine-readable object. Details are in [INSTALL.md](INSTALL.md).

### Catalog

- `guard-rules`: blocks AI attribution in commits and PRs, direct commits to protected branches, commits under the wrong git identity, mutating kubectl, helm and terraform calls on protected or unclassified environments, `pkill -f` patterns that match the shell running the command, and git commands that discard uncommitted work. Claude Code can optionally ask for permission on parser findings with `modeUnparsed=ask`.
- `secret-box`: fills named placeholders from Linux Secret Service or macOS Keychain at execution time, with optional directory scopes. The helper scrubs text without a plaintext export command. Tool and directory coverage depend on the host; see [what it does not protect](mods/secret-box/README.md#what-it-does-not-protect). The mod makes no network or model calls; commands it runs may still send values.
- `delegation-board`: a live pane of the session's subagents and teammates: type, model, effort, state, elapsed time and tokens. A compact band above the prompt is implemented for Claude Desktop and untested there.
- `statusline`: a two-row status line above the prompt in the terminal (the Claude Desktop band is implemented and untested): model and effort, git state, context against your auto-compact window, 5h and 7d limits with pace, cache, cost and time. In a git repo with a GitHub or GitLab remote it runs `gh` or `glab` for PR and issue counts; `forge=off` turns that off.
- `notify`: a desktop notification when the agent finishes or waits on a permission prompt or other input, titled with the repo and harness, with the branch in the text and an optional sound. It starts `notify-send` on Linux or `osascript` on macOS and makes no network or model calls.

`mods.json` has the full catalog: egress, modes, requirements, and the install command per mod.
`delegation-board` and `statusline` have recorded Claude terminal checks. `guard-rules` has one
recorded headless check of its parser-permission decisions and no recorded terminal check.
`secret-box` has no recorded Claude check, and `notify` has no real-host check on any host.
The compatibility page lists what was run, on which versions; other Claude surfaces remain unverified.

## How it works

```mermaid
flowchart LR
    catalog["mods.json<br>catalog of mods"] --> cli["scripts/mods<br>list, install, doctor"]
    cli -->|"claude plugin install"| claude["Claude Code"]
    catalog -->|"per-mod README<br>and INSTALL.md"| codex["Codex"]
    catalog -->|"opencode.json<br>or cli.json"| opencode["OpenCode"]
    claude --> hooks["hooks and panels run<br>in the host session"]
    codex --> hooks
    opencode --> hooks
```

## Compatibility

`guard-rules`, `secret-box` and `notify` run on Claude Code, Codex and OpenCode. `statusline` and `delegation-board` run on Claude Code and, as terminal UI plugins, on OpenCode.
`secret-box` selects its backend by platform; macOS Keychain access is implemented with mocked
tests and remains unverified on a real host. Windows is unsupported for `secret-box`.
For OpenCode 2.2.1, `secret-box` scrubs outgoing conversation and system content for primary,
compaction, generate and title requests; stored history and output files are not rewritten.
`notify` handles OpenCode 2.2.1 completion events and keeps legacy idle events without duplicate
finish notices per execution. Both were checked against the published 2.2.1 types and adapter
tests, not in an authenticated OpenCode session.
On Codex, finish delivery is synchronous with a short cap for `codex exec`; permission
notifications stay in the background.
`guard-rules` parser permission requests are Claude Code only; Codex and OpenCode treat `ask` as `on` and warn once.
[What works on which host, and why](docs/COMPATIBILITY.md).

## Private mods

Put your own mods in `local/mods/<name>/` (gitignored) and install them with
`scripts/mods install <name> --local`.

## How the stack fits together

Each repo installs on its own. idstack calls skills by name and sits on pstack.

```mermaid
flowchart LR
    agents["agents<br>global rules, subagent roles"]
    skills["skills<br>task skills"]
    mods["mods<br>hooks and panels"]
    idstack["idstack<br>infra playbooks"]
    pstack["pstack"]
    harness["your coding agent<br>Claude Code, Codex, OpenCode, ..."]
    agents --> harness
    skills --> harness
    mods --> harness
    idstack --> harness
    idstack -->|"layered on"| pstack
    idstack -.->|"calls by name"| skills
    classDef self fill:#123A6B,stroke:#123A6B,color:#fff
    class mods self
```

## License

MIT

## Part of the stack

- [agents](https://github.com/iuliandita/agents): global prompts and subagent roles for every harness you use.
- [skills](https://github.com/iuliandita/skills): task skills, installed one at a time. idstack calls them by name.
- mods: hooks for Claude Code, Codex, and OpenCode, installed one at a time.
- [idstack](https://github.com/iuliandita/idstack): infra, DevOps, and SRE playbooks layered on pstack.

Installing one does not install the others.

## Project and support

Made by [iuliandita](https://iuliandita.com). [Other projects](https://iuliandita.com/projects/).

See [installation and recovery](INSTALL.md), [contributing](CONTRIBUTING.md),
[documentation](docs/README.md), and [private security reporting](SECURITY.md).
