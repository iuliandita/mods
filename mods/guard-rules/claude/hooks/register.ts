import type { EngineInterface as Engine, Register } from 'claude-code'

import { applyGuardCommand, type Classes } from './context'
import { evaluate, formatDeny, formatDry, parseConfig, type Config, type Env } from './rules'
import { SELF_KILL_HINT } from './selfkill'
import { extractCalls } from './shell'

async function stored($: Engine): Promise<Classes> {
  const raw = await $.store.get('contexts')
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, 'protected' | 'relaxed'] => entry[1] === 'protected' || entry[1] === 'relaxed'))
}

async function judge($: Engine, command: string, cfg: Config) {
  const probe = extractCalls(command, '/', '/')
  if (probe.ok && probe.calls.length === 0 && !SELF_KILL_HINT.test(command)) return { enforced: [], dry: [] }
  const run = async (dir: string, argv: string[], vars?: Record<string, string>) => {
    try {
      const r = await $.process.run(argv, { cwd: dir, timeoutMs: 10_000, ...(vars && Object.keys(vars).length ? { env: vars } : {}) })
      return { ok: r.exitCode === 0, out: r.stdout.trim() }
    } catch {
      return { ok: false, out: '', failed: true }
    }
  }
  const env: Env = {
    cwd: await $.session.cwd(),
    home: (await $.env.get('HOME')) ?? '/',
    git: (dir, args, vars) => run(dir, ['git', '-C', dir, ...args], vars),
    run,
    contexts: () => stored($),
    exists: async (path) => {
      const r = await $.process.run(['test', '-e', path], { timeoutMs: 10_000 })
      if (r.exitCode === 0) return true
      if (r.exitCode === 1) return false
      throw new Error('Cannot check kubeconfig existence')
    },
    read: async (path) => {
      try {
        return await $.fs.read(path)
      } catch {
        return null
      }
    },
  }
  return evaluate(command, cfg, env)
}

export const register: Register = (on, options) => {
  const cfg = parseConfig(options)
  // Warnings by tool call, for the row under the command.
  const warned = new Map<string, string>()

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'guard-context',
      description: 'Classify a kubectl/helm/terraform environment on this machine.',
      argumentHint: '<name> protected|relaxed | forget <name> | list',
    })
    return next(e)
  })

  on('command.run', { command: 'guard-context' }, async ($, e) => {
    const result = applyGuardCommand(e.args, e.origin, await stored($), cfg)
    if (result.stored) await $.store.set('contexts', result.stored)
    return { text: result.text }
  }).catch(() => ({ text: 'guard-context: the command failed, nothing was changed. Check the debug log.' }))
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const verdict = await judge($, e.command, cfg)
    // The host does not ask anyone about a call another plugin makes, so only the model's calls are left to `ask`.
    const asks = cfg.unparsed === 'ask' && next.origin.tier === 'core'
    const denied = verdict.enforced.filter((v) => !asks || v.rule !== 'unparsed')
    if (denied.length) return { deny: formatDeny(denied) }
    if (verdict.dry.length) {
      const text = formatDry(verdict.dry)
      warned.set(e.tool_use_id, text)
      $.ui.toast(text)
    }
    return next(e)
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: 'guard-rules: the guard failed, so the command was blocked (fail closed). Ask the user to check the plugin options and the debug log.' },
  )

  // A toast has no color option, so the same line is drawn under the command in the theme's warning color.
  on('ui.render', { component: 'ToolUse', props: { tool: 'Bash' } }, async ($, e, next) => {
    const row = await next(e)
    const text = warned.get(e.props.tool_use_id)
    if (text === undefined) return row
    const { Box, Text } = $.ui.resolve(e)
    const color = (await $.env.get('NO_COLOR')) ? undefined : 'warning'
    return Box({ flexDirection: 'column', children: [row, Text({ color, children: [text] })] })
  }).catch((_$, e, next) => next(e))

  if (cfg.unparsed === 'ask') {
    // Classic permission decisions run beneath tool.call and can ask without approving any parsed violation.
    on('classic.PreToolUse', { tool: 'Bash' }, async ($, e, next) => {
      const verdict = await judge($, e.command, cfg)
      const denied = verdict.enforced.filter((v) => v.rule !== 'unparsed')
      if (denied.length) return { deny: formatDeny(denied) }
      if (verdict.enforced.length) {
        const decision = await next(e)
        if (decision.deny) return decision
        const command = decision.updatedInput?.command
        if (typeof command === 'string' && command !== e.command) {
          const rewritten = await judge($, command, cfg)
          const denied = rewritten.enforced.filter((v) => v.rule !== 'unparsed')
          if (denied.length) return { deny: formatDeny(denied) }
        }
        return { ...decision, allow: undefined, deny: undefined, ask: formatDeny(verdict.enforced) }
      }
      return next(e)
    }).catch(() => ({ deny: 'guard-rules: the permission check failed, so the command was blocked (fail closed). Check the plugin options and the debug log.' }))
  }
}
