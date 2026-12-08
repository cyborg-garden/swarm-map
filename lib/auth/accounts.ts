/**
 * Named dashboard accounts.
 *
 * The operator token is one shared secret: everyone who has it is the same
 * person to Swarm Map. An account is a named person with a role and a sign-in
 * code of their own, so access can be given to one person and taken back from
 * one person, and a sign-in or an account change is audited under a name.
 *
 * Roles:
 *  - owner: everything, including managing accounts.
 *  - admin: everything except managing accounts.
 * The operator token always signs in as an owner, so removing or disabling
 * every account can never lock an instance out.
 *
 * Storage: <DATA_DIR>/accounts.json, mode 0600. Only the SHA-256 of a sign-in
 * code is kept; the code itself is shown once, when it is made.
 *
 * `epoch` is the revocation counter. A session carries the epoch it was issued
 * at and is refused once the account's epoch has moved on. Disabling an
 * account, changing its role and resetting its code all move it on.
 *
 * Node only (fs, node:crypto). The proxy runs on the Node runtime.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export type AccountRole = 'owner' | 'admin'

export const ACCOUNT_ROLES: readonly AccountRole[] = ['owner', 'admin']

export interface Account {
  id: string
  name: string
  role: AccountRole
  /** SHA-256 hex of the sign-in code. */
  codeHash: string
  epoch: number
  disabled: boolean
  createdAt: number
  createdBy: string
}

/** What may leave the server: no code hash, no epoch. */
export type PublicAccount = Pick<Account, 'id' | 'name' | 'role' | 'disabled' | 'createdAt' | 'createdBy'>

interface AccountsFile {
  version: 1
  accounts: Account[]
}

const FILE_NAME = 'accounts.json'
const CODE_PREFIX = 'smc_'
const MAX_NAME_LENGTH = 64

/** Names the audit log already uses for someone who is not an account. */
const RESERVED_NAMES = new Set(['admin', 'operator', 'system', 'agent', 'api', 'scheduler', 'unknown', 'test'])

export class AccountError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 500) {
    super(message)
  }
}

/** Read at call time, so a test or a restart with a new DATA_DIR is honoured. */
function accountsPath(): string {
  const configured = process.env.DATA_DIR
  const dir = configured
    ? configured.replace('~', os.homedir())
    : path.join(os.homedir(), '.hermes-swarm-map')
  return path.join(dir, FILE_NAME)
}

function isAccount(value: unknown): value is Account {
  if (typeof value !== 'object' || value === null) return false
  const a = value as Record<string, unknown>
  return (
    typeof a.id === 'string' &&
    typeof a.name === 'string' &&
    (a.role === 'owner' || a.role === 'admin') &&
    typeof a.codeHash === 'string' &&
    /^[0-9a-f]{64}$/.test(a.codeHash) &&
    typeof a.epoch === 'number' &&
    Number.isInteger(a.epoch) &&
    typeof a.disabled === 'boolean' &&
    typeof a.createdAt === 'number' &&
    typeof a.createdBy === 'string'
  )
}

/**
 * Every account on file. A missing file is no accounts. A file that is there
 * but cannot be read as accounts throws: the caller decides whether that means
 * "nobody may sign in" (the gate) or "do not overwrite it" (a write).
 *
 * Read from disk every time, with no cache. The gate and the route handlers
 * are loaded as separate copies of this module, so a cache in one is not
 * cleared by a write in the other, and any "has the file changed" test is a
 * way for a revoked session to live on. The file is small.
 */
function readAll(): Account[] {
  const file = accountsPath()
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new AccountError('accounts file cannot be read', 500)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AccountError('accounts file is not valid JSON', 500)
  }
  const list = (parsed as Partial<AccountsFile> | null)?.accounts
  if (!Array.isArray(list) || !list.every(isAccount)) {
    throw new AccountError('accounts file has an unexpected shape', 500)
  }
  return list
}

function writeAll(accounts: Account[]): void {
  const file = accountsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body: AccountsFile = { version: 1, accounts }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2), { encoding: 'utf-8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf-8').digest('hex')
}

function newCode(): string {
  return CODE_PREFIX + randomBytes(32).toString('base64url')
}

function toPublic(a: Account): PublicAccount {
  return { id: a.id, name: a.name, role: a.role, disabled: a.disabled, createdAt: a.createdAt, createdBy: a.createdBy }
}

function cleanName(raw: unknown, others: Account[]): string {
  if (typeof raw !== 'string') throw new AccountError('name is required', 400)
  const name = raw.trim()
  if (!name) throw new AccountError('name is required', 400)
  if (name.length > MAX_NAME_LENGTH) throw new AccountError(`name is longer than ${MAX_NAME_LENGTH} characters`, 400)
  // A lone surrogate cannot be written as a header value or as UTF-8.
  if (!name.isWellFormed()) throw new AccountError('name is not valid text', 400)
  // Control characters would break the audit log's one-entry-per-line shape.
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new AccountError('name has control characters', 400)
  const folded = name.toLowerCase()
  if (RESERVED_NAMES.has(folded)) throw new AccountError(`"${name}" is a reserved name`, 400)
  if (others.some((a) => a.name.toLowerCase() === folded)) {
    throw new AccountError(`an account named "${name}" already exists`, 409)
  }
  return name
}

function cleanRole(raw: unknown): AccountRole {
  if (raw === 'owner' || raw === 'admin') return raw
  throw new AccountError('role must be "owner" or "admin"', 400)
}

/** Every account, without code hashes. */
export function listAccounts(): PublicAccount[] {
  return readAll().map(toPublic)
}

/**
 * The account for a session check, or null. A broken accounts file means no
 * account can be vouched for, so it reads as "no such account": fail closed.
 */
export function findAccountForSession(id: string): Account | null {
  try {
    return readAll().find((a) => a.id === id) ?? null
  } catch {
    return null
  }
}

/**
 * The enabled account a sign-in code belongs to, or null. Every stored hash is
 * compared, in constant time, so the answer's timing does not say which
 * account came close.
 */
export function findAccountByCode(code: string): Account | null {
  if (typeof code !== 'string' || !code.startsWith(CODE_PREFIX)) return null
  let accounts: Account[]
  try {
    accounts = readAll()
  } catch {
    return null
  }
  const given = Buffer.from(hashCode(code), 'hex')
  let match: Account | null = null
  for (const a of accounts) {
    if (timingSafeEqual(given, Buffer.from(a.codeHash, 'hex'))) match = a
  }
  if (!match || match.disabled) return null
  return match
}

/** Make an account. The sign-in code is returned here and nowhere else. */
export function createAccount(input: { name: unknown; role: unknown; createdBy: string }): { account: PublicAccount; code: string } {
  const accounts = readAll()
  const name = cleanName(input.name, accounts)
  const role = cleanRole(input.role)
  const code = newCode()
  const account: Account = {
    id: `acct_${randomBytes(6).toString('hex')}`,
    name,
    role,
    codeHash: hashCode(code),
    epoch: 1,
    disabled: false,
    createdAt: Date.now(),
    createdBy: input.createdBy,
  }
  writeAll([...accounts, account])
  return { account: toPublic(account), code }
}

export interface AccountPatch {
  role?: unknown
  disabled?: unknown
  resetCode?: unknown
}

/**
 * Change an account. Any change here ends the account's open sessions: a role
 * change must not leave an old session with the old role's reach, and a new
 * code or a disable is a request to cut access.
 */
export function updateAccount(id: string, patch: AccountPatch): { account: PublicAccount; code?: string; changed: string[] } {
  const accounts = readAll()
  const current = accounts.find((a) => a.id === id)
  if (!current) throw new AccountError('no such account', 404)

  const next: Account = { ...current }
  const changed: string[] = []
  let code: string | undefined

  if (patch.role !== undefined) {
    const role = cleanRole(patch.role)
    if (role !== current.role) {
      next.role = role
      changed.push('role')
    }
  }
  if (patch.disabled !== undefined) {
    if (typeof patch.disabled !== 'boolean') throw new AccountError('disabled must be true or false', 400)
    if (patch.disabled !== current.disabled) {
      next.disabled = patch.disabled
      changed.push('disabled')
    }
  }
  if (patch.resetCode !== undefined) {
    if (patch.resetCode !== true) throw new AccountError('resetCode must be true', 400)
    code = newCode()
    next.codeHash = hashCode(code)
    changed.push('code')
  }
  if (changed.length === 0) return { account: toPublic(current), changed }

  next.epoch = current.epoch + 1
  writeAll(accounts.map((a) => (a.id === id ? next : a)))
  return { account: toPublic(next), code, changed }
}

/**
 * End every open session of an account, on every device, for the holder of a
 * session issued at `epoch`. Signing out calls this: a session is stateless,
 * so the only way to make a copied cookie worthless is to move the account's
 * epoch on.
 *
 * Returns the account's name when sessions were ended, and null when there
 * was nothing to end: no such account, a disabled one, or a session from an
 * epoch already left behind. Throws when the accounts file cannot be read or
 * written, so the caller never reports a sign-out that did not happen.
 */
export function endSessions(id: string, epoch: number): string | null {
  const accounts = readAll()
  const current = accounts.find((a) => a.id === id)
  if (!current || current.disabled || current.epoch !== epoch) return null
  writeAll(accounts.map((a) => (a.id === id ? { ...a, epoch: a.epoch + 1 } : a)))
  return current.name
}

/** Remove an account. Its sessions stop at once: there is no account to match. */
export function removeAccount(id: string): PublicAccount {
  const accounts = readAll()
  const current = accounts.find((a) => a.id === id)
  if (!current) throw new AccountError('no such account', 404)
  writeAll(accounts.filter((a) => a.id !== id))
  return toPublic(current)
}
