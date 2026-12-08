import { NextResponse } from 'next/server'
import { identityFromHeaders } from '@/lib/auth/identity'

/**
 * GET /api/auth/me — who this session is: `{ id, name, role, kind }`.
 * Gated: the proxy answers 401 before this runs for a request with no session.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const identity = identityFromHeaders(request.headers)
  if (!identity) {
    return NextResponse.json({ error: 'auth required' }, { status: 401 })
  }
  return NextResponse.json(identity)
}
