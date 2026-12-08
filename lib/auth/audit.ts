/**
 * Audit entries for sign-in and account changes.
 *
 * Written straight to the audit log, without the service graph, so the login
 * route stays as small as it was. The data directory is read at call time.
 */
import os from 'os'
import path from 'path'
import { AuditService } from '@/lib/services/audit'
import { Storage } from '@/lib/services/storage'

function dataDir(): string {
  const configured = process.env.DATA_DIR
  return configured ? configured.replace('~', os.homedir()) : path.join(os.homedir(), '.hermes-swarm-map')
}

export function auditAuth(entry: { who: string; what: string; target: string; meta?: Record<string, unknown> }): void {
  try {
    new AuditService(new Storage(dataDir())).append(entry)
  } catch {
    // An audit line that cannot be written must not turn a sign-in into an error.
  }
}
