import fs from 'fs'
import path from 'path'
import { writeFileAtomic } from './atomic-file'

/**
 * A store file exists but does not hold JSON. Reading it as the default would
 * let the next write replace whatever the file still holds, so the read fails
 * instead and the caller's write never happens.
 */
export class StoreCorruptError extends Error {
  readonly code = 'STORE_CORRUPT'

  constructor(
    /** Name of the file inside the data directory, e.g. `harnesses.json`. */
    readonly filename: string,
    /** Absolute path of the damaged file. It is left in place. */
    readonly filePath: string,
    /** Name of the copy kept beside it, or null when no copy could be made. */
    readonly preservedAs: string | null,
    options?: { cause?: unknown },
  ) {
    super(
      `${filename} is damaged: it is not valid JSON. ` +
        (preservedAs ? `A copy is kept beside it as ${preservedAs}. ` : '') +
        'Repair the file, or move it away to start from the default.',
      options,
    )
    this.name = 'StoreCorruptError'
  }
}

export type ReadOptions = {
  /**
   * What a file that exists but does not parse yields. `throw` (the default)
   * raises StoreCorruptError. `default` warns once per file and returns the
   * default. It is for a file that is rebuilt from elsewhere, such as a cache,
   * and for a reader that only looks something up and never writes the file
   * back, so it cannot replace the damaged content.
   */
  ifDamaged?: 'throw' | 'default'
}

export class Storage {
  constructor(private baseDir: string) {}

  getBaseDir(): string {
    return this.baseDir
  }

  private resolve(filename: string): string {
    return path.join(this.baseDir, filename)
  }

  /**
   * The parsed file, or `defaultValue` when the file does not exist. Any other
   * failure is raised: a file that cannot be read or parsed is not an empty one.
   */
  read<T>(filename: string, defaultValue: T, opts: ReadOptions = {}): T {
    const filePath = this.resolve(filename)
    let bytes: Buffer
    try {
      bytes = fs.readFileSync(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultValue
      throw err
    }
    try {
      // Editors on some platforms save JSON with a byte order mark; it is not damage.
      const text = bytes.toString('utf-8')
      return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T
    } catch (err) {
      if (opts.ifDamaged === 'default') {
        if (!warnedDamaged.has(filePath)) {
          warnedDamaged.add(filePath)
          console.warn(`[storage] ${filename} is not valid JSON; using the default`)
        }
        return defaultValue
      }
      throw new StoreCorruptError(filename, filePath, preserveDamaged(filePath, bytes), { cause: err })
    }
  }

  /**
   * Replace the file in one step: the JSON goes to a temporary file in the same
   * directory and is renamed over the target, so a crash or a full disk leaves
   * either the old content or the new, never a partial file.
   *
   * A file this process may not write is refused, as a plain write refuses it.
   * Where the file is writable but cannot be replaced by a rename (its directory
   * is read-only, or the file is a mount of its own), the write goes into the
   * file in place, which is not crash-safe, and says so once per file.
   */
  write<T>(filename: string, data: T): void {
    const filePath = this.resolve(filename)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const target = realTarget(filePath)
    const json = JSON.stringify(data, null, 2)
    const exists = fs.existsSync(target)
    // A rename needs only the directory, so it would replace a read-only file.
    if (exists) fs.accessSync(target, fs.constants.W_OK)
    try {
      replaceAtomically(target, json)
    } catch (err) {
      if (!exists || !cannotReplaceByRename(err)) throw err
      if (!warnedInPlace.has(target)) {
        warnedInPlace.add(target)
        console.warn(`[storage] ${filename} cannot be replaced by a rename (${(err as NodeJS.ErrnoException).code}); writing it in place, which a crash can cut short`)
      }
      fs.writeFileSync(target, json, 'utf-8')
    }
  }

  appendLine<T>(filename: string, entry: T): void {
    const filePath = this.resolve(filename)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf-8')
  }

  readLines<T>(filename: string): T[] {
    const filePath = this.resolve(filename)
    try {
      const raw = fs.readFileSync(filePath, 'utf-8')
      return raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as T)
    } catch {
      return []
    }
  }
}

/** Store files already reported as written in place, so each is reported once. */
const warnedInPlace = new Set<string>()

/** Damaged files already reported by a read that takes the default. */
const warnedDamaged = new Set<string>()

/**
 * The atomic write. On Windows a rename fails for a moment while another
 * program (a virus scanner, an indexer) holds the target open, so it is tried
 * again after a short wait before the caller considers writing in place.
 */
function replaceAtomically(target: string, json: string): void {
  // A new file gets the mode a plain write gives it; an existing one keeps its own.
  const mode = 0o666 & ~process.umask()
  const attempts = process.platform === 'win32' ? 4 : 1
  for (let attempt = 1; ; attempt++) {
    try {
      return writeFileAtomic(target, json, { mode })
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (attempt >= attempts || e?.syscall !== 'rename' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code ?? '')) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt)
    }
  }
}

/**
 * Whether an atomic write failed because the temporary file could not be made
 * beside the target or could not be renamed over it, as opposed to a failure
 * an in-place write would share (a full disk, a read-only file system).
 */
function cannotReplaceByRename(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException
  if (e?.syscall === 'open') return e.code === 'EACCES' || e.code === 'EPERM'
  if (e?.syscall === 'rename') return e.code === 'EBUSY' || e.code === 'EXDEV' || e.code === 'EACCES' || e.code === 'EPERM'
  return false
}

/**
 * A symlinked store file is written through, to the file it points at. A link
 * whose target does not exist yet resolves to that target, so the write
 * creates it.
 */
function realTarget(filePath: string, hops = 0): string {
  try {
    return fs.realpathSync(filePath)
  } catch {}
  try {
    const link = fs.readlinkSync(filePath)
    // A relative link is relative to the real directory, not to a symlinked path to it.
    let dir = path.dirname(filePath)
    try {
      dir = fs.realpathSync(dir)
    } catch {}
    if (hops < 16) return realTarget(path.resolve(dir, link), hops + 1)
  } catch {}
  return filePath
}

/**
 * Keep a byte-for-byte copy of a damaged file as `<name>.corrupt-<n>` beside
 * it and return the copy's name. Content that already has a copy is not copied
 * again, so repeated reads of one damaged file leave one copy. Never throws.
 */
function preserveDamaged(filePath: string, bytes: Buffer): string | null {
  try {
    const dir = path.dirname(filePath)
    const prefix = `${path.basename(filePath)}.corrupt-`
    let highest = 0
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue
      const n = Number(name.slice(prefix.length))
      if (!Number.isInteger(n) || n < 1) continue
      highest = Math.max(highest, n)
      try {
        if (fs.readFileSync(path.join(dir, name)).equals(bytes)) return name
      } catch {}
    }
    const name = `${prefix}${highest + 1}`
    fs.writeFileSync(path.join(dir, name), bytes, { flag: 'wx', mode: 0o600 })
    return name
  } catch {
    return null
  }
}
