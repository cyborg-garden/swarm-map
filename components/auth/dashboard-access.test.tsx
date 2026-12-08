import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { DashboardAccess } from './dashboard-access'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

type Call = { url: string; method: string; body?: unknown }
let calls: Call[]
let accounts: Array<Record<string, unknown>>

function stubFetch(me: Record<string, unknown> | null) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
    if (url === '/api/auth/me') return me ? json(me) : json({ error: 'auth required' }, 401)
    if (url === '/api/accounts' && method === 'GET') return json({ accounts })
    if (url === '/api/accounts' && method === 'POST') {
      const account = { id: 'acct_new', name: body.name, role: body.role, disabled: false, createdAt: 1, createdBy: 'Sage' }
      accounts = [...accounts, account]
      return json({ account, code: 'smc_fresh-code' }, 201)
    }
    if (method === 'PATCH') return json({ account: accounts[0], ...(body.resetCode ? { code: 'smc_reset-code' } : {}) })
    if (method === 'DELETE') { accounts = []; return json({ ok: true }) }
    return json({ error: 'unexpected' }, 500)
  }))
}

const OWNER = { id: 'acct_o', name: 'Sage', role: 'owner', kind: 'account' }
const ROWAN = { id: 'acct_r', name: 'Rowan', role: 'admin', disabled: false, createdAt: 1, createdBy: 'Sage' }

beforeEach(() => {
  calls = []
  accounts = []
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DashboardAccess', () => {
  it('shows nothing when signed out', async () => {
    stubFetch(null)
    const { container } = render(<DashboardAccess />)
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(container).toBeEmptyDOMElement()
  })

  it('an admin sees who they are and never asks for the list', async () => {
    stubFetch({ id: 'acct_r', name: 'Rowan', role: 'admin', kind: 'account' })
    render(<DashboardAccess />)
    expect(await screen.findByText('Rowan')).toBeInTheDocument()
    expect(screen.getByText(/Only an owner can add or remove people/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add person' })).toBeNull()
    expect(calls.map((c) => c.url)).toEqual(['/api/auth/me'])
  })

  it('the operator is nudged to make named accounts', async () => {
    stubFetch({ id: 'operator', name: 'operator', role: 'owner', kind: 'operator' })
    render(<DashboardAccess />)
    expect(await screen.findByText(/shared operator token/)).toBeInTheDocument()
    expect(await screen.findByText(/No accounts yet/)).toBeInTheDocument()
  })

  it('an owner adds a person and is shown the code once', async () => {
    stubFetch(OWNER)
    render(<DashboardAccess />)
    fireEvent.change(await screen.findByPlaceholderText('Who is this for?'), { target: { value: 'Ash' } })
    fireEvent.change(screen.getByLabelText('Role for the new account'), { target: { value: 'owner' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add person' }))

    expect(await screen.findByDisplayValue('smc_fresh-code')).toBeInTheDocument()
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'Ash', role: 'owner' })
    expect(await screen.findByLabelText('Role for Ash')).toHaveValue('owner')

    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByDisplayValue('smc_fresh-code')).toBeNull()
  })

  it('changes a role, switches sign-in off, and makes a new code', async () => {
    accounts = [ROWAN]
    stubFetch(OWNER)
    render(<DashboardAccess />)

    fireEvent.change(await screen.findByLabelText('Role for Rowan'), { target: { value: 'owner' } })
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true))
    fireEvent.click(screen.getByRole('switch', { name: 'Rowan can sign in' }))

    // A new code kills the old one and signs the person out, so it asks first.
    fireEvent.click(screen.getByRole('button', { name: 'New code' }))
    expect(screen.getByText('Make a new code for Rowan?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(calls.some((c) => c.body && (c.body as Record<string, unknown>).resetCode)).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'New code' }))
    fireEvent.click(screen.getByRole('button', { name: 'Make new code' }))

    expect(await screen.findByDisplayValue('smc_reset-code')).toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => [c.url, c.body])).toEqual([
      ['/api/accounts/acct_r', { role: 'owner' }],
      ['/api/accounts/acct_r', { disabled: true }],
      ['/api/accounts/acct_r', { resetCode: true }],
    ])
  })

  it('your own row is marked, and its role, sign-in switch and Remove are off', async () => {
    accounts = [{ ...ROWAN, id: 'acct_o', name: 'Sage', role: 'owner' }, ROWAN]
    stubFetch(OWNER)
    render(<DashboardAccess />)

    expect(await screen.findByLabelText('Role for Sage')).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Sage can sign in' })).toBeDisabled()
    expect(screen.getByText('you')).toBeInTheDocument()
    const [mine, theirs] = screen.getAllByRole('button', { name: 'Remove' })
    expect(mine).toBeDisabled()
    expect(theirs).toBeEnabled()
    // A new code for yourself signs you out before the code can be shown.
    const [myCode, theirCode] = screen.getAllByRole('button', { name: 'New code' })
    expect(myCode).toBeDisabled()
    expect(theirCode).toBeEnabled()
    fireEvent.click(myCode)
    expect(screen.queryByText(/Make a new code for/)).toBeNull()
    expect(screen.getByLabelText('Role for Rowan')).toBeEnabled()
    expect(screen.getByRole('switch', { name: 'Rowan can sign in' })).toBeEnabled()
  })

  it('the operator has no row of its own, so nothing is switched off', async () => {
    accounts = [ROWAN]
    stubFetch({ id: 'operator', name: 'operator', role: 'owner', kind: 'operator' })
    render(<DashboardAccess />)
    expect(await screen.findByLabelText('Role for Rowan')).toBeEnabled()
    expect(screen.queryByText('you')).toBeNull()
  })

  it('a change that cannot reach the server says so', async () => {
    accounts = [ROWAN]
    stubFetch(OWNER)
    render(<DashboardAccess />)
    const select = await screen.findByLabelText('Role for Rowan')

    const working = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw new TypeError('network down')
      return working(url, init)
    }))
    const { toast } = await import('sonner')

    fireEvent.change(select, { target: { value: 'owner' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByPlaceholderText('Who is this for?'), { target: { value: 'Ash' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add person' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' }).at(-1)!)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(3))
    expect(screen.getByLabelText('Role for Rowan')).toHaveValue('admin')
  })

  it('a refresh that fails leaves a just-issued code on the screen', async () => {
    accounts = [ROWAN]
    stubFetch(OWNER)
    render(<DashboardAccess />)
    fireEvent.click(await screen.findByRole('button', { name: 'New code' }))

    // The code is issued, and then the session check fails.
    const working = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/me') return new Response('{"error":"auth required"}', { status: 401 })
      return working(url, init)
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Make new code' }))

    expect(await screen.findByDisplayValue('smc_reset-code')).toBeInTheDocument()
    expect(await screen.findByText('Could not refresh the list.')).toBeInTheDocument()
    expect(screen.getByDisplayValue('smc_reset-code')).toBeInTheDocument()
  })

  it('removing asks first, and Cancel removes nothing', async () => {
    accounts = [ROWAN]
    stubFetch(OWNER)
    render(<DashboardAccess />)

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(screen.getByText('Remove Rowan?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!
    fireEvent.click(confirm)
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/accounts/acct_r')).toBe(true))
    expect(await screen.findByText(/No accounts yet/)).toBeInTheDocument()
  })
})
