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
   * raises StoreCorruptError. `default` is for files that are rebuilt from
   * elsewhere, such as a cache: the read warns and returns the default.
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
    let raw: string
    try {
      raw = fs.readFileSync(filePath, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultValue
      throw err
    }
    try {
      return JSON.parse(raw) as T
    } catch (err) {
      if (opts.ifDamaged === 'default') {
        console.warn(`[storage] ${filename} is not valid JSON; using the default`)
        return defaultValue
      }
      throw new StoreCorruptError(filename, filePath, preserveDamaged(filePath, raw), { cause: err })
    }
  }

  /**
   * Replace the file in one step: the JSON goes to a temporary file in the same
   * directory and is renamed over the target, so a crash or a full disk leaves
   * either the old content or the new, never a partial file.
   */
  write<T>(filename: string, data: T): void {
    const filePath = this.resolve(filename)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    // A new file gets the mode a plain write gives it; an existing one keeps its own.
    writeFileAtomic(realTarget(filePath), JSON.stringify(data, null, 2), { mode: 0o666 & ~process.umask() })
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

/** A symlinked store file is written through, to the file it points at. */
function realTarget(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return filePath
  }
}

/**
 * Keep a copy of a damaged file as `<name>.corrupt-<n>` beside it and return
 * the copy's name. Content that already has a copy is not copied again, so
 * repeated reads of one damaged file leave one copy. Never throws.
 */
function preserveDamaged(filePath: string, raw: string): string | null {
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
        if (fs.readFileSync(path.join(dir, name), 'utf-8') === raw) return name
      } catch {}
    }
    const name = `${prefix}${highest + 1}`
    fs.writeFileSync(path.join(dir, name), raw, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    return name
  } catch {
    return null
  }
}
