import fs from 'fs'
import path from 'path'
import type { AuditEntry } from '@/lib/types'
import type { Storage } from './storage'

const AUDIT_FILE = 'audit.jsonl'

type AuditInput = {
  who: string
  what: string
  target: string
  meta?: Record<string, unknown>
}

type AuditQuery = {
  who?: string
  what?: string
  since?: number
}

/** Who an entry names when no signed-in person caused it (startup work, internal chains). */
export const SYSTEM_ACTOR = 'system'

/** Who an entry names when an agent's own call caused it, on a path with no sign-in. */
export const AGENT_ACTOR = 'agent'

/**
 * Trailing option on every service method that audits. A route passes
 * actorName(request); background work passes its own fixed name.
 */
export type ActorOpts = { who?: string }

export class AuditService {
  // The parsed log, kept for as long as the file's identity, size and
  // modification time stay the same. Every append grows the file, so the next
  // read after one parses it again. Entries are frozen and query() hands out a
  // new array each time, so a caller cannot change what the next caller reads.
  private parsed: { key: string; entries: readonly AuditEntry[] } | null = null

  constructor(private storage: Storage) {}

  /**
   * Every entry in file order. A missing file is an empty log. A file that
   * cannot be read or parsed is an empty log too and is not kept, so it is
   * read again on the next call.
   */
  private entries(): readonly AuditEntry[] {
    const filePath = path.join(this.storage.getBaseDir(), AUDIT_FILE)
    let key: string
    try {
      // Stat before reading: an append that lands between the two is parsed
      // now under the older key, and the next call sees the new size.
      const st = fs.statSync(filePath)
      key = `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch {
      this.parsed = null
      return []
    }
    if (this.parsed?.key === key) return this.parsed.entries
    this.parsed = null
    try {
      const entries = fs
        .readFileSync(filePath, 'utf-8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => Object.freeze(JSON.parse(line) as AuditEntry))
      this.parsed = { key, entries }
      return entries
    } catch {
      return []
    }
  }

  append(input: AuditInput): void {
    const entry: AuditEntry = {
      ts: Date.now(),
      who: input.who,
      what: input.what,
      target: input.target,
      meta: input.meta,
    }
    this.storage.appendLine(AUDIT_FILE, entry)
  }

  query(filters: AuditQuery): AuditEntry[] {
    let entries = this.entries()
    if (filters.who) {
      entries = entries.filter((e) => e.who === filters.who)
    }
    if (filters.what) {
      entries = entries.filter((e) => e.what === filters.what)
    }
    if (filters.since) {
      const since = filters.since
      entries = entries.filter((e) => e.ts >= since)
    }
    return [...entries].reverse()
  }
}
