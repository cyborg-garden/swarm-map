import { NextResponse } from 'next/server'
import { AccountError, removeAccount, updateAccount } from '@/lib/auth/accounts'
import { auditAuth } from '@/lib/auth/audit'
import { requireOwner } from '@/lib/auth/require-owner'
import type { Identity } from '@/lib/auth/identity'

function failure(err: unknown): NextResponse {
  if (err instanceof AccountError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  return NextResponse.json({ error: 'account request failed' }, { status: 500 })
}

const PATCH_KEYS = new Set(['role', 'disabled', 'resetCode'])

/**
 * Every change to an account signs it out. Made to your own account, that
 * leaves you signed out mid-request, with a new code the page can no longer
 * show you. Another owner, or the operator token, changes an owner's account.
 */
function ownAccount(id: string, owner: Identity): NextResponse | null {
  // The operator token is not an account and has no row of its own.
  if (owner.kind !== 'account' || id !== owner.id) return null
  return NextResponse.json({ error: 'Another owner changes your own account.' }, { status: 409 })
}

/**
 * PATCH /api/accounts/:id — change a role, disable or enable, or make a new
 * sign-in code. Body: any of `{ role, disabled, resetCode: true }`. Owner only.
 * Every change signs the account out everywhere.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const owner = requireOwner(request)
  if (owner instanceof NextResponse) return owner

  const { id } = await params
  const own = ownAccount(id, owner)
  if (own) return own
  const body = await request.json().catch(() => null)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }
  const unknown = Object.keys(body).filter((key) => !PATCH_KEYS.has(key))
  if (unknown.length > 0) {
    return NextResponse.json({ error: `unknown field: ${unknown[0]}` }, { status: 400 })
  }
  try {
    const { account, code, changed } = updateAccount(id, body as Record<string, unknown>)
    if (changed.length > 0) {
      auditAuth({
        who: owner.name,
        what: 'account.update',
        target: account.id,
        meta: { name: account.name, changed, role: account.role, disabled: account.disabled },
      })
    }
    return NextResponse.json(code ? { account, code } : { account })
  } catch (err) {
    return failure(err)
  }
}

/** DELETE /api/accounts/:id — remove an account. Owner only. */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const owner = requireOwner(request)
  if (owner instanceof NextResponse) return owner

  const { id } = await params
  const own = ownAccount(id, owner)
  if (own) return own
  try {
    const account = removeAccount(id)
    auditAuth({ who: owner.name, what: 'account.remove', target: account.id, meta: { name: account.name } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return failure(err)
  }
}
