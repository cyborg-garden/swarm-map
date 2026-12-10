/**
 * Audit entries for sign-in and account changes.
 *
 * Written straight to the audit log, without the service graph, so the login
 * route stays as small as it was. The data directory is read at call time.
 */
import { resolveDataDir } from '@/lib/services/data-dir'
import { AuditService } from '@/lib/services/audit'
import { Storage } from '@/lib/services/storage'

export function auditAuth(entry: { who: string; what: string; target: string; meta?: Record<string, unknown> }): void {
  try {
    new AuditService(new Storage(resolveDataDir())).append(entry)
  } catch {
    // An audit line that cannot be written must not turn a sign-in into an error.
  }
}
