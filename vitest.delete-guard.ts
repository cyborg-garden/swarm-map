/**
 * No test may delete a folder tree outside the temp folder or this checkout.
 *
 * On 11 Dec 2026 a test run (mutation tests, with guards in lib/ switched off)
 * reached `fs.rmSync('/', { recursive: true, force: true })` through
 * `HarnessService.remove()` and wiped the machine. lib/safe-remove.ts now
 * refuses such a delete, but a mutant can switch that off too. This file is
 * the second wall, and it lives outside lib/ so a mutation of lib/ cannot
 * reach it: it runs in every test worker before any test file is loaded, and
 * replaces the recursive deletes of `fs` with ones that throw unless the path
 * is strictly inside the temp folder or this checkout (never the checkout
 * itself or its .git).
 *
 * What is checked is what the delete would touch: the real path of the
 * parent folder plus the last name, since `rm` removes a symbolic link
 * itself, not what it points at.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'

const REPO = realOrResolved(path.dirname(fileURLToPath(import.meta.url)))
const TMP = realOrResolved(os.tmpdir())

function realOrResolved(p: string): string {
  try { return fs.realpathSync.native(p) } catch { return path.resolve(p) }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** What a delete of `p` would remove: the parent's real path plus the last name. */
function affected(p: fs.PathLike): string {
  const s = p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString() : String(p)
  const abs = path.resolve(s)
  if (abs === path.parse(abs).root) return abs
  return path.join(realOrResolved(path.dirname(abs)), path.basename(abs))
}

export function testDeleteProblem(p: fs.PathLike): string | undefined {
  const target = affected(p)
  if (inside(target, TMP)) return undefined
  if (inside(target, REPO) && !(target === path.join(REPO, '.git') || inside(target, path.join(REPO, '.git')))) return undefined
  return `a test tried to delete ${JSON.stringify(target)} recursively, which is outside the temp folder (${TMP}) and this checkout. Refused by vitest.delete-guard.ts.`
}

function check(p: fs.PathLike, opts: unknown): void {
  if (!opts || typeof opts !== 'object' || !(opts as { recursive?: unknown }).recursive) return
  const problem = testDeleteProblem(p)
  if (problem) throw new Error(problem)
}

const guarded = Symbol.for('swarm-map.delete-guard')
if (!(fs as unknown as Record<symbol, boolean>)[guarded]) {
  ;(fs as unknown as Record<symbol, boolean>)[guarded] = true

  const rmSync = fs.rmSync
  fs.rmSync = function (p: fs.PathLike, opts?: fs.RmOptions) {
    check(p, opts)
    return rmSync.call(fs, p, opts)
  } as typeof fs.rmSync

  const rmdirSync = fs.rmdirSync
  fs.rmdirSync = function (p: fs.PathLike, opts?: fs.RmDirOptions) {
    check(p, opts)
    return rmdirSync.call(fs, p, opts)
  } as typeof fs.rmdirSync

  const rm = fs.rm
  fs.rm = function (p: fs.PathLike, ...rest: unknown[]) {
    const opts = typeof rest[0] === 'function' ? undefined : rest[0]
    const cb = rest[rest.length - 1] as (err: NodeJS.ErrnoException | null) => void
    try { check(p, opts) } catch (err) { process.nextTick(cb, err as Error); return }
    return (rm as (...a: unknown[]) => void).call(fs, p, ...rest)
  } as typeof fs.rm

  const rmdir = fs.rmdir
  fs.rmdir = function (p: fs.PathLike, ...rest: unknown[]) {
    const opts = typeof rest[0] === 'function' ? undefined : rest[0]
    const cb = rest[rest.length - 1] as (err: NodeJS.ErrnoException | null) => void
    try { check(p, opts) } catch (err) { process.nextTick(cb, err as Error); return }
    return (rmdir as (...a: unknown[]) => void).call(fs, p, ...rest)
  } as typeof fs.rmdir

  const prm = fs.promises.rm
  fs.promises.rm = async function (p: fs.PathLike, opts?: fs.RmOptions) {
    check(p, opts)
    return prm.call(fs.promises, p, opts)
  }

  const prmdir = fs.promises.rmdir
  fs.promises.rmdir = async function (p: fs.PathLike, opts?: fs.RmDirOptions) {
    check(p, opts)
    return prmdir.call(fs.promises, p, opts)
  }

  // `import { rmSync } from 'node:fs'` (and 'fs/promises') read these bindings.
  syncBuiltinESMExports()
}
