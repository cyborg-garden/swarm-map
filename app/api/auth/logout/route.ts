import { NextResponse } from 'next/server'
import { SESSION_COOKIE, readUserSession } from '@/lib/auth/session'
import { endSessions } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'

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
 * The header the dashboard sends to ask for sessions to be ended everywhere.
 *
 * The cookie is SameSite=Lax, which stops other sites and not other ports of
 * this host, so a page served from another port of the same machine can post
 * here with the cookie attached. It cannot add a header of its own: a browser
 * sends a cross-origin request with a custom header only after a preflight,
 * and this server answers none. So the header marks a request made by this
 * app's own pages, or by a script that holds the cookie itself.
 */
const SIGN_OUT_HEADER = 'x-sm-sign-out'
const SIGN_OUT_EVERYWHERE = 'everywhere'

/**
 * POST /api/auth/logout — sign out. Excluded from the gate, so it checks the
 * cookie itself.
 *
 * The cookie is always cleared. With `X-SM-Sign-Out: everywhere`, a named
 * account's sessions are also ended on the server, on every device: a session
 * is stateless, so a copy of the cookie would otherwise stay good until it
 * expired. The reply says which happened in `sessionsEnded`. If ending them
 * was asked for and cannot be done the answer is 500, so nobody is told they
 * are signed out everywhere when they are not.
 *
 * The operator cookie is a fixed function of the operator token and cannot be
 * ended this way; changing the token is what ends it.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const token = process.env.HSM_OPERATOR_TOKEN
  const everywhere = request.headers.get(SIGN_OUT_HEADER) === SIGN_OUT_EVERYWHERE
  let failed = false
  let sessionsEnded = false

  if (token && everywhere) {
    for (const cookie of sessionCookies(request)) {
      // Signature and expiry only. Whether the account still holds this epoch
      // is decided inside endSessions, which reads the accounts file and
      // throws if it cannot: a session this server signed, against a file it
      // cannot read, is a sign-out it cannot promise.
      const claims = await readUserSession(cookie, token, Date.now())
      if (!claims) continue
      try {
        const name = endSessions(claims.uid, claims.epoch)
        if (name !== null) {
          sessionsEnded = true
          auditAuth({ who: name, what: 'auth.logout', target: claims.uid })
        }
      } catch {
        failed = true
      }
    }
  }

  const response = failed
    ? NextResponse.json({ error: 'sessions on other devices could not be ended', sessionsEnded: false }, { status: 500 })
    : NextResponse.json({ ok: true, sessionsEnded })
  response.cookies.set(SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
  return response
}
