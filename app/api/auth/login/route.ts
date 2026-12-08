import { NextResponse } from 'next/server'
import {
  SESSION_COOKIE,
  USER_SESSION_TTL_MS,
  computeSessionValue,
  signUserSession,
  verifyToken,
} from '@/lib/auth/session'
import { findAccountByCode } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'

/**
 * POST /api/auth/login
 * Body: { token: string }
 *
 * `token` is either the operator token or a named account's sign-in code.
 *
 * The operator token (verified in constant time) sets the stateless operator
 * cookie. An account's code sets a signed session that names the account and
 * expires. Both ride the same httpOnly hsm_session cookie. Excluded from the
 * gate.
 *
 * If HSM_OPERATOR_TOKEN is unset no session can be signed or checked, and the
 * gate refuses every gated request (503). Respond ok with authDisabled and set
 * no cookie.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const token = process.env.HSM_OPERATOR_TOKEN
  if (!token) {
    return NextResponse.json({ ok: true, authDisabled: true })
  }

  let provided = ''
  try {
    const body = await request.json()
    if (typeof body?.token === 'string') provided = body.token
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }

  // Nothing to check. (An empty key is also one Web Crypto refuses to import.)
  if (!provided) {
    return NextResponse.json({ error: 'invalid token' }, { status: 401 })
  }

  // HSM is http on the trusted plane; only mark Secure when actually served over
  // https, otherwise the browser drops the cookie and login silently fails.
  const isHttps =
    new URL(request.url).protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https'

  if (await verifyToken(provided, token)) {
    const value = await computeSessionValue(token)
    const response = NextResponse.json({ ok: true })
    response.cookies.set(SESSION_COOKIE, value, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: isHttps,
    })
    auditAuth({ who: 'operator', what: 'auth.login', target: 'operator' })
    return response
  }

  const account = findAccountByCode(provided)
  if (!account) {
    return NextResponse.json({ error: 'invalid token' }, { status: 401 })
  }

  const value = await signUserSession(token, {
    uid: account.id,
    epoch: account.epoch,
    exp: Date.now() + USER_SESSION_TTL_MS,
  })
  const response = NextResponse.json({ ok: true })
  response.cookies.set(SESSION_COOKIE, value, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isHttps,
    maxAge: Math.floor(USER_SESSION_TTL_MS / 1000),
  })
  auditAuth({ who: account.name, what: 'auth.login', target: account.id })
  return response
}
