import { NextResponse } from 'next/server'
import { SESSION_COOKIE } from '@/lib/auth/session'
import { endSessions } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'
import { resolveIdentity } from '@/lib/auth/identity'

/**
 * Every value the Cookie header gives for the session cookie. A browser can
 * send the name twice (two paths, or a sibling host). Which one the gate
 * honours is the cookie parser's choice, so sign-out acts on all of them.
 */
function sessionCookies(request: Request): string[] {
  const values: string[] = []
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at <= 0 || part.slice(0, at).trim() !== SESSION_COOKIE) continue
    try {
      values.push(decodeURIComponent(part.slice(at + 1).trim()))
    } catch {
      // Not a value this server could have set.
    }
  }
  return values
}

/**
 * True when a browser says the request came from another site or another
 * port. The cookie is SameSite=Lax, which stops other sites and not other
 * ports of this host. A request with no such header is not from a browser.
 */
function fromElsewhere(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site')
  return site !== null && site !== 'same-origin' && site !== 'none'
}

/**
 * POST /api/auth/logout — sign out. Excluded from the gate, so it checks the
 * cookie itself.
 *
 * The cookie is always cleared. For a named account the sessions are also
 * ended on the server, on every device: a session is stateless, so a copy of
 * the cookie would otherwise stay good until it expired. If that cannot be
 * done the answer is 500, so nobody is told they are signed out everywhere
 * when they are not. The operator cookie is a fixed function of the operator
 * token and cannot be ended this way; changing the token is what ends it.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const token = process.env.HSM_OPERATOR_TOKEN
  let failed = false

  if (token && !fromElsewhere(request)) {
    for (const cookie of sessionCookies(request)) {
      const identity = await resolveIdentity(cookie, token)
      // A second copy of the same session no longer resolves once the first is ended.
      if (identity?.kind !== 'account') continue
      try {
        if (endSessions(identity.id)) {
          auditAuth({ who: identity.name, what: 'auth.logout', target: identity.id })
        }
      } catch {
        failed = true
      }
    }
  }

  const response = failed
    ? NextResponse.json(
        { error: 'Signed out of this browser. Sessions elsewhere could not be ended; ask an owner to make you a new code.' },
        { status: 500 },
      )
    : NextResponse.json({ ok: true })
  response.cookies.set(SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
  return response
}
