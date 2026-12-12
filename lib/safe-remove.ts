/**
 * The one way Swarm Map deletes a folder tree.
 *
 * On 11 Dec 2026 a test called `HarnessService.remove()` with a mocked Docker
 * and a fixture whose compose file was `/c.yml`. `remove()` then ran
 * `fs.rmSync(path.dirname('/c.yml'), { recursive: true, force: true })`, which
 * is `rm -rf /`, and the machine lost every file its user could write.
 *
 * So no code in lib/ or app/ calls a recursive `rmSync` on a path it was
 * handed. It calls `removeTree`, which deletes only when the target, with every
 * symbolic link followed, is one of the places named by `allowed`:
 *
 *  - `{ within: root }`: strictly inside `root` (never `root` itself).
 *  - `{ agentDataDir: home }`: a `.hermes-<name>` folder directly in `home`.
 *    Never `~/.hermes` (the personal agent) and never Swarm Map's own
 *    data folder (see lib/services/data-dir.ts).
 *
 * Whatever `allowed` says, it never deletes `/`, a home folder (the one HOME
 * names and the account's real one), or a folder that holds any of them. A
 * target that is itself a symbolic link is refused: what to delete would be
 * ambiguous (the link, or what it points at), and a link is how a path inside
 * the root reaches outside it.
 *
 * Only Node built-ins are imported, so lib/door and lib/lab, which run under
 * plain Node, can use it too.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_DIR_NAME } from './services/data-dir.ts'

export type RemoveAllowed = { within: string } | { agentDataDir: string }

export class UnsafeRemoveError extends Error {
  // A plain field, not a constructor parameter property: this file is loaded by code
  // that runs under plain Node, which only strips types and can't run parameter properties.
  readonly target: string

  constructor(target: string, reason: string) {
    super(`Refused to delete ${JSON.stringify(target)}: ${reason}`)
    this.name = 'UnsafeRemoveError'
    this.target = target
  }
}

/** The folder name of Swarm Map's own data folder. Never an agent's. */
const SWARM_MAP_DIR_NAME = DEFAULT_DIR_NAME
const AGENT_DIR_NAME = /^\.hermes-[A-Za-z0-9][A-Za-z0-9._-]*$/

function real(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/** `child` is strictly below `parent`. Both absolute and normalised. */
export function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Paths no delete may ever reach: the filesystem root and every home folder, with their real paths. */
function protectedPaths(): string[] {
  const homes = new Set<string>()
  for (const h of [os.homedir(), safeUserInfoHome(), process.env.HOME, process.env.USERPROFILE]) {
    if (h && path.isAbsolute(h)) { homes.add(path.resolve(h)); homes.add(real(h)) }
  }
  return [...homes]
}

function safeUserInfoHome(): string | undefined {
  try { return os.userInfo().homedir } catch { return undefined }
}

/** `p` is `/` (or a drive root), a home folder, or a folder that contains one. */
export function isProtectedPath(p: string): boolean {
  const resolved = path.resolve(p)
  if (resolved === path.parse(resolved).root) return true
  for (const h of protectedPaths()) {
    if (resolved === h || isStrictlyInside(h, resolved)) return true
  }
  return false
}

/**
 * `root` may not be given as an allowed root: it is the disk root, a home
 * folder, or holds the account's own home. (A folder that holds only a scratch
 * HOME, such as the temp folder in tests, is a root like any other: what is
 * deleted inside it is still checked against every home by isProtectedPath.)
 */
function isProtectedRoot(root: string): boolean {
  const resolved = path.resolve(root)
  if (resolved === path.parse(resolved).root) return true
  const homes = protectedPaths()
  if (homes.includes(resolved)) return true
  const account = safeUserInfoHome()
  if (account && path.isAbsolute(account)) {
    for (const h of [path.resolve(account), real(account)]) {
      if (resolved === h || isStrictlyInside(h, resolved)) return true
    }
  }
  return false
}

function checkRoot(target: string, root: string): string {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new UnsafeRemoveError(target, `allowed root ${JSON.stringify(root)} is not an absolute path`)
  const realRoot = real(root)
  if (isProtectedRoot(root) || isProtectedRoot(realRoot)) {
    throw new UnsafeRemoveError(target, `allowed root ${JSON.stringify(root)} is the disk root, a home folder, or holds the account's home`)
  }
  return realRoot
}

/**
 * Throws `UnsafeRemoveError` unless `target` may be deleted under `allowed`.
 * Returns the real path that would be deleted, or undefined when nothing is
 * there.
 */
export function checkRemovable(target: string, allowed: RemoveAllowed): string | undefined {
  if (typeof target !== 'string' || target === '' || !path.isAbsolute(target)) {
    throw new UnsafeRemoveError(String(target), 'not an absolute path')
  }
  const resolved = path.resolve(target)
  if (isProtectedPath(resolved)) throw new UnsafeRemoveError(target, 'it is the disk root, a home folder, or holds one')

  // Checked before anything is read from disk, so a bad target is refused even when it is missing.
  if ('within' in allowed) {
    checkRoot(target, allowed.within)
    if (!isStrictlyInside(resolved, path.resolve(allowed.within))) {
      throw new UnsafeRemoveError(target, `not inside ${JSON.stringify(allowed.within)}`)
    }
  } else {
    checkAgentDataDir(target, resolved, allowed.agentDataDir)
  }

  let st: fs.Stats
  try {
    st = fs.lstatSync(resolved)
  } catch {
    return undefined
  }
  if (st.isSymbolicLink()) throw new UnsafeRemoveError(target, 'it is a symbolic link')

  const realTarget = real(resolved)
  if (isProtectedPath(realTarget)) throw new UnsafeRemoveError(target, `its real path ${JSON.stringify(realTarget)} is the disk root, a home folder, or holds one`)
  if ('within' in allowed) {
    const realRoot = checkRoot(target, allowed.within)
    if (!isStrictlyInside(realTarget, realRoot)) {
      throw new UnsafeRemoveError(target, `its real path ${JSON.stringify(realTarget)} is not inside ${JSON.stringify(realRoot)}`)
    }
  } else {
    checkAgentDataDir(target, realTarget, allowed.agentDataDir, true)
  }
  return realTarget
}

function checkAgentDataDir(target: string, p: string, home: string, isReal = false): void {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new UnsafeRemoveError(target, 'home is not an absolute path')
  const parent = path.dirname(p)
  if (parent !== (isReal ? real(home) : path.resolve(home))) {
    throw new UnsafeRemoveError(target, `not directly inside the home folder ${JSON.stringify(home)}`)
  }
  const base = path.basename(p)
  if (!AGENT_DIR_NAME.test(base) || base === SWARM_MAP_DIR_NAME) {
    throw new UnsafeRemoveError(target, 'not an agent data folder (~/.hermes-<name>)')
  }
}

/**
 * Delete the tree at `target` if `allowed` permits it (see the top of this
 * file); throws `UnsafeRemoveError` otherwise. Returns false when there was
 * nothing to delete.
 */
export function removeTree(target: string, allowed: RemoveAllowed): boolean {
  const realTarget = checkRemovable(target, allowed)
  if (realTarget === undefined) return false
  fs.rmSync(realTarget, { recursive: true, force: true })
  return true
}

/**
 * Empty `dir` (every entry in it, through `removeTree`), keeping `dir` itself.
 *
 * Symbolic links are removed, never followed: if `dir` itself is a link (an
 * agent can write where some of these folders live, and could plant one), only
 * the link goes, as `rmSync` did before, and an empty folder takes its place.
 * A link inside `dir` is unlinked too, rather than refused, so one planted link
 * can't stop the caller for good.
 */
export function emptyDir(dir: string): void {
  let st: fs.Stats
  try {
    st = fs.lstatSync(dir)
  } catch {
    return
  }
  if (st.isSymbolicLink()) {
    fs.unlinkSync(dir)
    fs.mkdirSync(dir)
    return
  }
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const entry = path.join(dir, name)
    let entrySt: fs.Stats
    try {
      entrySt = fs.lstatSync(entry)
    } catch {
      continue
    }
    if (entrySt.isSymbolicLink()) fs.unlinkSync(entry)
    else removeTree(entry, { within: dir })
  }
}
