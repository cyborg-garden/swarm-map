import { NextResponse } from 'next/server'
import { identityFromHeaders, type Identity } from './identity'

/**
 * The owner making this request, or the response to send instead.
 *
 * The proxy already refuses a non-owner on the account routes. This is the
 * second lock, in the handler, so the rule holds even if a path ever reaches
 * the handler by a route the proxy's pattern does not cover.
 */
export function requireOwner(request: Request): Identity | NextResponse {
  const identity = identityFromHeaders(request.headers)
  if (!identity) return NextResponse.json({ error: 'auth required' }, { status: 401 })
  if (identity.role !== 'owner') return NextResponse.json({ error: 'owner only' }, { status: 403 })
  return identity
}
