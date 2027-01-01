# guard-rules

Stops a coding agent before it runs a risky command, and tells it why so it can fix the command and
retry.

Example: the agent runs `kubectl delete deployment web` while your context is `prod-eu`. The command
does not run, and the agent is told that `prod-eu` is protected.

## Install

```bash
claude plugin marketplace add iuliandita/mods#main
claude plugin install guard-rules@iuliandita-mods
```

## What it blocks

| Rule | Blocks |
|---|---|
| Context | `kubectl`, `helm`, `terraform` and `tofu` commands that change something on a protected or unknown cluster or workspace. Reads, plans and real dry runs pass |
| Protected branch | Commits, merges, rebases and pushes that land directly on `develop` or `main` |
| Attribution | AI co-author trailers, "Generated with" lines and session links in commits, pull requests, issues and releases |
| Identity | Commits with the wrong email for the folder. Off until you set it up |
| Self-kill | `pkill -f` patterns that match the shell running the command |
| Lost work | `git reset --hard`, `git clean -f`, `git checkout .` and similar, only when they would discard uncommitted or untracked files |

Each rule can be `on`, `dry` (warn only) or `off`. Set them, the protected names and the branches in the
plugin's config menu.

## Unknown clusters

A context or workspace that matches neither list is blocked until you classify it. Type this yourself;
the agent cannot do it for you:

```text
/guard-context my-cluster relaxed
```

## What it runs and stores

- It runs read-only `git`, `kubectl` and `terraform` or `tofu` lookups on your machine to find the branch,
  identity and environment.
- It reads message files that a `gh` or `glab` command names, to check their text.
- It stores your cluster classifications on this machine.
- It makes no network requests of its own and no model calls, and sends nothing anywhere.

## Limits

This guard catches accidents. It is not a sandbox. A command it cannot read runs with a warning by default, and
a script or `make` target that calls `git` or `kubectl` itself is not seen. Keep using cluster permissions
and branch protection.

The [full documentation](https://github.com/iuliandita/mods/blob/main/mods/guard-rules/README.md) lists every
option, the false positives and the parser limits.
