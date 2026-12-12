import path from 'path'
import os from 'os'

/**
 * The one place that answers "where is the Swarm Map data folder?".
 *
 * Two folders exist, and on a default install they are the same one:
 *
 *  - the data folder (`resolveDataDir`): settings.json, harnesses.json,
 *    accounts, audit. It is `$DATA_DIR` when that is set, otherwise the
 *    default folder in the home directory.
 *  - the compose root (`resolveComposeRoot`): the parent of `compose/` (one
 *    generated compose file per agent) and `vpn/` (the shared VPN). It is the
 *    stored `settings.dataDir` when that holds a path, otherwise the data
 *    folder. A stored value always wins, so compose files stay where an
 *    install already keeps them.
 *
 * Nothing else in app/, lib/ or desktop/ spells the default folder name:
 * lib/__tests__/data-dir-guard.test.ts fails on a new hardcoded copy.
 */

/** The default folder name. lib/safe-remove.ts uses it so a delete never takes Swarm Map's own folder for an agent's. */
export const DEFAULT_DIR_NAME = '.hermes-swarm-map'

type Env = Record<string, string | undefined>

/**
 * The data folder. Reads the environment at call time, so a caller that must
 * honour a `DATA_DIR` set after import (a test, a script) calls this; a caller
 * that wants the folder the running server opened uses `DATA_DIR`.
 *
 * Always absolute: a relative `DATA_DIR` is taken from the working directory,
 * which is where the state files open, so a compose root that falls back to it
 * is absolute too (compose mounts and the shared VPN need absolute paths). A
 * relative value already stored in `settings.dataDir` is used as stored.
 */
export function resolveDataDir(env: Env = process.env): string {
  return env.DATA_DIR
    ? path.resolve(env.DATA_DIR.replace('~', os.homedir()))
    : path.join(os.homedir(), DEFAULT_DIR_NAME)
}

/** Where this process keeps its own state (harnesses.json, settings, audit). */
export const DATA_DIR = resolveDataDir()

/**
 * The value `settings.dataDir` has before anyone stores one: the data folder,
 * written with `~` on a default install so it reads the same on every account.
 */
export function defaultDataDirSetting(env: Env = process.env): string {
  return env.DATA_DIR ? resolveDataDir(env) : `~/${DEFAULT_DIR_NAME}`
}

/**
 * The folder that holds `compose/` and `vpn/`. `settings` is whatever
 * ConfigService.getSettings() returned; anything without a usable `dataDir`
 * (no settings, an empty string, a non-string) falls back to the data folder.
 */
export function resolveComposeRoot(settings?: { dataDir?: unknown } | null, env: Env = process.env): string {
  const stored = settings?.dataDir
  return typeof stored === 'string' && stored
    ? stored.replace(/^~/, os.homedir())
    : resolveDataDir(env)
}

/** `<compose root>/compose`: one directory per agent, each with a docker-compose.yml. */
export function resolveComposeBaseDir(settings?: { dataDir?: unknown } | null, env: Env = process.env): string {
  return path.join(resolveComposeRoot(settings, env), 'compose')
}
