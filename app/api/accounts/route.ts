import { NextResponse } from 'next/server'
import { AccountError, createAccount, listAccounts } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'
import { requireOwner } from '@/lib/auth/require-owner'

function failure(err: unknown): NextResponse {
  if (err instanceof AccountError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  return NextResponse.json({ error: 'account request failed' }, { status: 500 })
}

/** GET /api/accounts — every dashboard account. Owner only. */
export async function GET(request: Request): Promise<NextResponse> {
  const owner = requireOwner(request)
  if (owner instanceof NextResponse) return owner
  try {
    return NextResponse.json({ accounts: listAccounts() })
  } catch (err) {
    return failure(err)
  }
}

/**
 * POST /api/accounts — make an account. Body: `{ name, role }`. Owner only.
 * The reply carries the sign-in code. It is not stored and cannot be read again.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const owner = requireOwner(request)
  if (owner instanceof NextResponse) return owner

  const body = await request.json().catch(() => null)
  if (typeof body !== 'object' || body === null) {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }
  const { name, role } = body as Record<string, unknown>
  try {
    const { account, code } = createAccount({ name, role, createdBy: owner.name })
    auditAuth({ who: owner.name, what: 'account.create', target: account.id, meta: { name: account.name, role: account.role } })
    return NextResponse.json({ account, code }, { status: 201 })
  } catch (err) {
    return failure(err)
  }
}
