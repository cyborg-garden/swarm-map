import { NextResponse } from 'next/server'

/**
 * The header a Swarm Map page sends with a request that signs a door agent's
 * bot in or out.
 *
 * The session cookie is SameSite=Lax, which stops other sites and not other
 * ports of this host: a page served from another port of the same machine can
 * post here with the cookie attached. It cannot add a header of its own, since
 * a browser sends a cross-origin request with a custom header only after a
 * preflight, and this server answers none. The sign-out route holds the same
 * rule with a header of its own (app/api/auth/logout/route.ts).
 */
export const DOOR_SIGN_IN_HEADER = 'x-sm-door'
export const DOOR_SIGN_IN_VALUE = 'sign-in'

/**
 * 403 unless the request is one a Swarm Map page made, or a script that holds
 * the cookie itself: it carries the header above, and where a browser says
 * where it came from, that is this server's own origin.
 *
 *   - `Origin`, when sent, must name the host and port in `Host`. A browser
 *     sends it with every request that changes something, so a page on another
 *     port of this machine is refused by it as well as by the header.
 *   - `Sec-Fetch-Site`, when sent, must be `same-origin` or `none`.
 *
 * A request with neither is not a browser's. The session gate (proxy.ts) has
 * already asked for the cookie.
 */
export function refuseForeignRequest(request: Request): NextResponse | undefined {
  const refused = (): NextResponse => NextResponse.json({ error: 'This request did not come from a Swarm Map page' }, { status: 403 })
  if (request.headers.get(DOOR_SIGN_IN_HEADER) !== DOOR_SIGN_IN_VALUE) return refused()
  const origin = request.headers.get('origin')
  if (origin !== null) {
    let from: string | undefined
    try { from = new URL(origin).host.toLowerCase() } catch { /* not an origin */ }
    let here: string | undefined
    try { here = (request.headers.get('host') ?? new URL(request.url).host).toLowerCase() } catch { /* no host to hold it to */ }
    if (from === undefined || from === '' || here === undefined || from !== here) return refused()
  }
  const site = request.headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin' && site !== 'none') return refused()
  return undefined
}
