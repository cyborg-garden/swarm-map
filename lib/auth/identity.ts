/**
 * Who a request is from.
 *
 * The proxy works this out from the session cookie and passes it to route
 * handlers in request headers. A handler may trust those headers only because
 * the proxy removes any the client sent, on every request it lets through,
 * gated or not.
 */
import { findAccountForSession, type AccountRole } from './accounts'
import { readUserSession, verifySession } from './session'

export interface Identity {
  /** `operator` for the shared token, else an account id. */
  id: string
  /** What the audit log records as `who`. */
  name: string
  role: AccountRole
  kind: 'operator' | 'account'
}

/** The shared operator token. It names nobody, and it is always an owner. */
export const OPERATOR_IDENTITY: Identity = { id: 'operator', name: 'operator', role: 'owner', kind: 'operator' }

const HEADER_ID = 'x-sm-actor-id'
const HEADER_NAME = 'x-sm-actor-name'
const HEADER_ROLE = 'x-sm-actor-role'

export const IDENTITY_HEADERS = [HEADER_ID, HEADER_NAME, HEADER_ROLE] as const

/** The identity a session cookie stands for, or null. */
export async function resolveIdentity(
  cookieValue: string | undefined,
  token: string,
  now: number = Date.now(),
): Promise<Identity | null> {
  if (!cookieValue) return null
  if (await verifySession(cookieValue, token)) return OPERATOR_IDENTITY

  const claims = await readUserSession(cookieValue, token, now)
  if (!claims) return null
  const account = findAccountForSession(claims.uid)
  if (!account || account.disabled || account.epoch !== claims.epoch) return null
  // A name that cannot be put in a header (a hand-edited file) names nobody.
  if (!account.name.isWellFormed()) return null
  return { id: account.id, name: account.name, role: account.role, kind: 'account' }
}

/** Drop identity headers a client may have sent. */
export function stripIdentityHeaders(headers: Headers): void {
  for (const name of IDENTITY_HEADERS) headers.delete(name)
}

/** Put an identity on a request the proxy is about to pass on. */
export function applyIdentityHeaders(headers: Headers, identity: Identity): void {
  headers.set(HEADER_ID, identity.id)
  // A header value must be ASCII; an account name need not be.
  headers.set(HEADER_NAME, encodeURIComponent(identity.name))
  headers.set(HEADER_ROLE, identity.role)
}

/** The identity the proxy attached to a request, or null if it attached none. */
export function identityFromHeaders(headers: Headers): Identity | null {
  const id = headers.get(HEADER_ID)
  const rawName = headers.get(HEADER_NAME)
  const role = headers.get(HEADER_ROLE)
  if (!id || !rawName || (role !== 'owner' && role !== 'admin')) return null
  let name: string
  try {
    name = decodeURIComponent(rawName)
  } catch {
    return null
  }
  return { id, name, role, kind: id === OPERATOR_IDENTITY.id ? 'operator' : 'account' }
}

/**
 * Who the audit log should name for a gated request: the signed-in account's
 * name, or `operator` for the shared token. `unknown` can only mean a handler
 * ran without the gate; it is a reserved account name, so no person can pass
 * for it.
 */
export function actorName(request: Request): string {
  return identityFromHeaders(request.headers)?.name ?? 'unknown'
}

/**
 * The id of who a gated request is from: the account's id, which does not
 * change when its name does, or `operator` for the shared token. For counting
 * what one person does. The proxy sets it, and removes any a client sent.
 */
export function actorId(request: Request): string {
  return identityFromHeaders(request.headers)?.id ?? 'unknown'
}
