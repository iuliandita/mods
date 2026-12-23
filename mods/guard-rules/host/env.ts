import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { dataDir, home as accountHome, loadOptions, optionsPath, ownDirs } from '../../../host-lib/options'
import { killAll, run, type RunResult } from '../../../host-lib/proc'
import type { Classes } from '../claude/hooks/context'
import { parseConfig, type Config, type Env } from '../claude/hooks/rules'

export { killAll, run, type RunResult }

export const configPath = (): string => optionsPath('guard-rules')

// The password database has no entry for some accounts (a container run under an arbitrary uid), and the lookup
// then throws an error that names no cause a user can act on.
function account<T>(read: () => T): T {
  try {
    return read()
  } catch {
    throw new Error('the account has no home directory entry, so the guard cannot locate its options and stored classes')
  }
}

// The directories holding every mod's options and stored state.
export const guardDirs = (): string[] => account(ownDirs)

export const storePath = (): string => account(() => join(dataDir(), 'guard-rules', 'contexts.json'))

export const userHome = (): string => process.env.HOME || account(accountHome)

export const ASK_UNSUPPORTED = 'guard-rules: warning: modeUnparsed=ask is supported only on Claude Code; this host treats it as on (deny).'

// Codex starts a process per hook. An exclusive marker keeps the notice to one per account's data directory.
export function warnAskOnce(warn: (message: string) => void, store?: string): void {
  try {
    const dir = dirname(store ?? storePath())
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'ask-notice'), '', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EEXIST') return
    warn(`${ASK_UNSUPPORTED} The warning marker could not be saved, so this notice may repeat.`)
    return
  }
  warn(ASK_UNSUPPORTED)
}

// The Claude plugin's option names and string values. A missing file is the defaults; a file that cannot be read as
// an object makes the config invalid, which denies git and forge writes until it is fixed, unparsed ones included: the
// file may have asked for that.
export function loadConfig(path?: string): Config {
  const loaded = loadOptions('guard-rules', path)
  return loaded.error ? { ...parseConfig({ modeUnparsed: 'on' }), error: loaded.error } : parseConfig(loaded.options)
}

// An absent store is empty. One that exists but cannot be read throws, so the caller denies: reading it as empty
// would silently drop a `protected` class and let a name that matches a relaxed pattern through.
export function loadClasses(path = storePath()): Classes {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
  const raw: unknown = JSON.parse(text)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${path} is not a JSON object`)
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, 'protected' | 'relaxed'] => entry[1] === 'protected' || entry[1] === 'relaxed'))
}

// Last writer wins; two classifications typed at the same moment can lose one.
export function saveClasses(classes: Classes, path = storePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(classes, null, 2) + '\n')
    renameSync(tmp, path)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // nothing was written
    }
    throw e
  }
}

export function nodeEnv(cwd: string, classes: () => Classes = loadClasses): Env {
  return {
    cwd,
    home: userHome(),
    git: (dir, args, vars) => run(dir, ['git', '-C', dir, ...args], vars),
    run,
    contexts: async () => classes(),
    exists: async (path) => {
      try {
        statSync(path)
        return true
      } catch (e) {
        if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return false
        throw e
      }
    },
    read: async (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
  }
}
