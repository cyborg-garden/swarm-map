import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { OPEN_PATHS } from '@/lib/auth/open-paths'
import { SESSION_COOKIE } from '@/lib/auth/session'
import {
  applyIdentityHeaders,
  resolveIdentity,
  stripIdentityHeaders,
  type Identity,
} from '@/lib/auth/identity'

/**
 * Auth gate for mutating API routes.
 *
 * WHY: HSM has no transport auth. Agent containers reach the host through the
 * container engine's network (Docker Desktop, OrbStack), so an agent-container
 * request arrives with no reliable marker distinguishing it from a dashboard
 * request — the only viable separator is a credential the agent cannot obtain.
 * This gate requires a valid session cookie on every state-changing request:
 * the operator cookie (a stateless HMAC of HSM_OPERATOR_TOKEN) or a named
 * account's signed session (lib/auth/accounts.ts).
 *
 * WHO: the gate also says who the request is from. It removes any identity
 * headers the client sent and, for a signed-in request, sets its own. Route
 * handlers read them with identityFromHeaders. Requests that pass ungated
 * carry no identity.
 *
 * ROLES: an owner may do everything. An admin may do everything except manage
 * accounts (OWNER_ONLY_PATHS), which answers 403.
 *
 * BEHAVIOR:
 *  - POST / PUT / PATCH / DELETE: require a valid hsm_session cookie.
 *  - GET / HEAD: require the session too — UNLESS the path is one of the few an
 *    agent legitimately reads at runtime (OPEN_PATHS.agentGet, lib/auth/open-paths.ts). Many reads
 *    leak operator-sensitive data (keys roster, settings PII, admin
 *    rosters, decrypted PIN, audit trail), so reads are gated by default and the
 *    agent-read paths are an explicit allowlist. Agents get their policy/
 *    allowlist from env_file at boot; the only runtime HTTP reads they make are
 *    the per-user is-admin / is-group-allowed booleans below (they carry no
 *    secrets). Dashboard reads ride the same-origin cookie once logged in.
 *  - /api/auth/login and /api/auth/logout are excluded (establish/clear session).
 *  - PLAIN ADDRESS ONLY: every path that is open above is open at the route's
 *    own address and nowhere else. Next also serves a route under
 *    /_next/data/<build>/<route>.json and hands this gate the route's path for
 *    it. Such a request needs a session like any gated one (atPlainAddress).
 *
 * FAIL CLOSED: if HSM_OPERATOR_TOKEN is unset/empty, gated requests are REFUSED
 * with 503 rather than served open — a missing operator secret must never
 * degrade to no-auth. The agent-read allowlist still passes (booleans, no
 * secrets) so the fleet keeps working while auth is (mis)configured.
 */

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const READ_METHODS = new Set(['GET', 'HEAD'])

// Next sets this header on a request made under /_next/data/, after it has
// removed any header of that name the client sent (INTERNAL_HEADERS in
// next/dist/server/lib/server-ipc/utils.js), so its presence is Next's word.
const NEXT_DATA_HEADER = 'x-nextjs-data'

/** True when the request was made at the route's own address. */
function atPlainAddress(request: NextRequest): boolean {
  return !request.headers.has(NEXT_DATA_HEADER)
}

/** True for a path this gate serves without a session (lib/auth/open-paths.ts). */
function isOpenPath(method: string, pathname: string): boolean {
  if (OPEN_PATHS.excluded.has(pathname)) return true
  if (method === 'POST') return OPEN_PATHS.agentPost.some((re) => re.test(pathname))
  if (READ_METHODS.has(method)) {
    return OPEN_PATHS.publicGet.has(pathname) || OPEN_PATHS.agentGet.some((re) => re.test(pathname))
  }
  return false
}

function requiresAuth(method: string): boolean {
  // OPTIONS and other non-mutating verbs pass.
  return MUTATING_METHODS.has(method) || READ_METHODS.has(method)
}

// Managing who may sign in is the owner's alone, for reads as well as writes.
const OWNER_ONLY_PATHS: RegExp[] = [/^\/api\/accounts(\/|$)/]

/**
 * Pass the request on. Identity headers from the client are always removed,
 * so a handler can only ever see the ones this gate set.
 */
function pass(request: NextRequest, identity?: Identity): NextResponse {
  const headers = new Headers(request.headers)
  stripIdentityHeaders(headers)
  if (identity) applyIdentityHeaders(headers, identity)
  return NextResponse.next({ request: { headers } })
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const method = request.method.toUpperCase()
  const pathname = request.nextUrl.pathname

  // The open paths (sign-in and sign-out, the Docker probe, the agents' own
  // calls) pass with no session, at their plain address only.
  if (atPlainAddress(request) && isOpenPath(method, pathname)) {
    return pass(request)
  }

  if (!requiresAuth(method)) {
    return pass(request)
  }

  const token = process.env.HSM_OPERATOR_TOKEN
  // FAIL CLOSED: no operator secret configured → refuse rather than serve open.
  if (!token) {
    return NextResponse.json({ error: 'auth not configured' }, { status: 503 })
  }

  const cookie = request.cookies.get(SESSION_COOKIE)?.value
  const identity = await resolveIdentity(cookie, token)
  if (!identity) {
    return NextResponse.json({ error: 'auth required' }, { status: 401 })
  }

  if (identity.role !== 'owner' && OWNER_ONLY_PATHS.some((re) => re.test(pathname))) {
    return NextResponse.json({ error: 'owner only' }, { status: 403 })
  }

  return pass(request, identity)
}

export const config = {
  matcher: '/api/:path*',
}
