'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/shared/confirm-dialog'

type Role = 'owner' | 'admin'
type Me = { id: string; name: string; role: Role; kind: 'operator' | 'account' }
type Account = { id: string; name: string; role: Role; disabled: boolean; createdAt: number; createdBy: string }

const selectClass =
  'h-8 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-sm'

async function errorOf(res: Response): Promise<string> {
  const body = await res.json().catch(() => null)
  return (body && typeof body.error === 'string' && body.error) || `Request failed (${res.status}).`
}

type Access = { me: Me | null; accounts: Account[] | null; error: string | null }

/** Who this session is and, for an owner, the accounts. An admin never asks for the list. */
async function loadAccess(): Promise<Access> {
  try {
    const meRes = await fetch('/api/auth/me')
    if (!meRes.ok) return { me: null, accounts: null, error: null }
    const me: Me = await meRes.json()
    if (me.role !== 'owner') return { me, accounts: null, error: null }
    const res = await fetch('/api/accounts')
    if (!res.ok) return { me, accounts: null, error: await errorOf(res) }
    return { me, accounts: (await res.json()).accounts, error: null }
  } catch {
    return { me: null, accounts: null, error: 'Could not load accounts.' }
  }
}

/**
 * Who may sign in to this dashboard. Owners see and manage the list. Everyone
 * else sees only who they are signed in as.
 */
export function DashboardAccess() {
  const [me, setMe] = useState<Me | null>(null)
  const [accounts, setAccounts] = useState<Account[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [role, setRole] = useState<Role>('admin')
  const [busy, setBusy] = useState(false)
  const [issued, setIssued] = useState<{ name: string; code: string } | null>(null)
  const [removing, setRemoving] = useState<Account | null>(null)
  const [recoding, setRecoding] = useState<Account | null>(null)

  // Bumped to ask for the list again after a change.
  const [version, setVersion] = useState(0)
  const reload = () => setVersion((v) => v + 1)

  useEffect(() => {
    let live = true
    loadAccess().then((state) => {
      if (!live) return
      // A refresh that fails must not take a just-issued code off the screen:
      // keep what is shown and say the list could not be refreshed.
      if (!state.me && version > 0) {
        setError('Could not refresh the list.')
        return
      }
      setMe(state.me)
      setAccounts(state.accounts)
      setError(state.error)
    })
    return () => { live = false }
  }, [version])

  async function add(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const res = await fetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, role }),
      })
      if (!res.ok) {
        toast.error(await errorOf(res))
        return
      }
      const body = await res.json()
      setIssued({ name: body.account.name, code: body.code })
      setName('')
      reload()
    } catch {
      toast.error('The change did not go through. Check the connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  async function patch(account: Account, change: Record<string, unknown>) {
    try {
      const res = await fetch(`/api/accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      })
      if (!res.ok) {
        toast.error(await errorOf(res))
        return
      }
      const body = await res.json()
      if (body.code) setIssued({ name: account.name, code: body.code })
      reload()
    } catch {
      toast.error('The change did not go through. Check the connection and try again.')
    }
  }

  async function remove(account: Account) {
    setRemoving(null)
    try {
      const res = await fetch(`/api/accounts/${account.id}`, { method: 'DELETE' })
      if (!res.ok) {
        toast.error(await errorOf(res))
        return
      }
      reload()
    } catch {
      toast.error('The change did not go through. Check the connection and try again.')
    }
  }

  if (!me) return null

  return (
    <section>
      <h3 className="text-base font-medium mb-3">Dashboard access</h3>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-4 text-sm">
        <p className="text-muted-foreground">
          Signed in as <span className="font-medium text-foreground">{me.name}</span> ({me.role}).
          {me.kind === 'operator' && ' This is the shared operator token. Give each person an account of their own, so access can be taken back from one person, and sign-ins and account changes are recorded under their name.'}
          {me.role !== 'owner' && ' Only an owner can add or remove people.'}
        </p>

        {me.role === 'owner' && (
          <>
            {error && <p className="text-xs text-[var(--danger)]">{error}</p>}

            {issued && (
              <div role="status" className="rounded-lg border border-[var(--border)] bg-muted/30 p-3 space-y-2">
                <p>
                  Sign-in code for <span className="font-medium">{issued.name}</span>. Copy it now: it is shown once and cannot be read again.
                </p>
                <div className="flex gap-2">
                  <Input readOnly value={issued.code} aria-label="Sign-in code" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => navigator.clipboard.writeText(issued.code).then(() => toast.success('Copied'), () => toast.error('Copy failed. Select the code and copy it by hand.'))}
                  >
                    Copy
                  </Button>
                  <Button type="button" variant="ghost" onClick={() => setIssued(null)}>Done</Button>
                </div>
              </div>
            )}

            {accounts && accounts.length === 0 && (
              <p className="text-muted-foreground">No accounts yet. Everyone signs in with the operator token.</p>
            )}

            {accounts && accounts.length > 0 && (
              <ul className="divide-y divide-[var(--border)]">
                {accounts.map((account) => {
                  // Your own row: every change here signs you out, and a new code
                  // would be lost with the page. Another owner (or the operator
                  // token) makes those changes. The server refuses them too.
                  const self = account.id === me.id
                  return (
                  <li key={account.id} className="flex flex-wrap items-center gap-3 py-2">
                    <span className={`flex-1 min-w-32 font-medium ${account.disabled ? 'text-muted-foreground line-through' : ''}`}>
                      {account.name}
                      {self && <span className="ml-2 text-xs font-normal text-muted-foreground no-underline">you</span>}
                    </span>
                    <select
                      aria-label={`Role for ${account.name}`}
                      className={selectClass}
                      value={account.role}
                      disabled={self}
                      onChange={(e) => patch(account, { role: e.target.value })}
                    >
                      <option value="admin">Admin</option>
                      <option value="owner">Owner</option>
                    </select>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Switch
                        aria-label={`${account.name} can sign in`}
                        checked={!account.disabled}
                        disabled={self}
                        onCheckedChange={(on) => patch(account, { disabled: !on })}
                      />
                      Can sign in
                    </label>
                    <Button type="button" variant="outline" size="sm" disabled={self} onClick={() => setRecoding(account)}>
                      New code
                    </Button>
                    <Button type="button" variant="ghost" size="sm" disabled={self} onClick={() => setRemoving(account)}>
                      Remove
                    </Button>
                  </li>
                  )
                })}
              </ul>
            )}

            <form onSubmit={add} className="flex flex-wrap items-end gap-2 pt-2 border-t border-[var(--border)]">
              <label className="flex-1 min-w-40 space-y-1">
                <span className="text-xs text-muted-foreground">Name</span>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Who is this for?" maxLength={64} />
              </label>
              <label className="space-y-1">
                <span className="block text-xs text-muted-foreground">Role</span>
                <select aria-label="Role for the new account" className={selectClass} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                  <option value="admin">Admin</option>
                  <option value="owner">Owner</option>
                </select>
              </label>
              <Button type="submit" disabled={busy || !name.trim()}>Add person</Button>
            </form>

            <p className="text-xs text-muted-foreground">
              An admin can do everything except manage this list. Changing a role, switching sign-in off or making a new code signs that person out everywhere. Another owner changes your own role, access and code.
            </p>
          </>
        )}
      </div>

      <ConfirmDialog
        open={recoding !== null}
        title={`Make a new code for ${recoding?.name ?? ''}?`}
        description="Their old code stops working and they are signed out everywhere."
        confirmLabel="Make new code"
        onConfirm={() => { const account = recoding; setRecoding(null); if (account) patch(account, { resetCode: true }) }}
        onCancel={() => setRecoding(null)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        description="They are signed out at once and their code stops working."
        confirmLabel="Remove"
        onConfirm={() => removing && remove(removing)}
        onCancel={() => setRemoving(null)}
      />
    </section>
  )
}
