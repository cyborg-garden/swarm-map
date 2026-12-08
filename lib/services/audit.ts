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
  constructor(private storage: Storage) {}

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
    let entries = this.storage.readLines<AuditEntry>(AUDIT_FILE)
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
    return entries.reverse()
  }
}
