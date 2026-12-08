import { NextResponse } from 'next/server'
import { SESSION_COOKIE } from '@/lib/auth/session'
import { endSessions } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'
import { resolveIdentity } from '@/lib/auth/identity'

/** The session cookie's value, read off the Cookie header. */
function sessionCookie(request: Request): string | undefined {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(at + 1).trim())
    }
  }
  return undefined
}

/**
 * POST /api/auth/logout — sign out. Excluded from the gate, so it checks the
 * cookie itself.
 *
 * The cookie is always cleared. For a named account the sessions are also
 * ended on the server, on every device: a session is stateless, so a copy of
 * the cookie would otherwise stay good until it expired. The operator cookie
 * is a fixed function of the operator token and cannot be ended this way;
 * changing the token is what ends it.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const token = process.env.HSM_OPERATOR_TOKEN
  if (token) {
    try {
      const identity = await resolveIdentity(sessionCookie(request), token)
      if (identity?.kind === 'account' && endSessions(identity.id)) {
        auditAuth({ who: identity.name, what: 'auth.logout', target: identity.id })
      }
    } catch {
      // Signing out must clear the cookie even when the session cannot be read.
    }
  }

  const response = NextResponse.json({ ok: true })
  response.cookies.set(SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
  return response
}
