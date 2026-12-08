/**
 * The nav only offers pages that exist. Each entry is checked against the
 * dashboard's route folders, so a link to a placeholder or a deleted page
 * fails here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { navigate } from '@/lib/navigate'
import { Sidebar, MobileNav, NAV_ITEMS } from './sidebar'
import { Topbar } from './topbar'

vi.mock('next/navigation', () => ({ usePathname: () => '/harnesses' }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/navigate', () => ({ navigate: vi.fn() }))
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }) }))

const dashboard = path.resolve(__dirname, '../../app/(dashboard)')

describe('navigation', () => {
  it.each(NAV_ITEMS.map((i) => [i.label, i.href] as const))('%s leads to a page that exists', (_label, href) => {
    const page = path.join(dashboard, href === '/' ? '' : href.slice(1), 'page.tsx')
    expect(fs.existsSync(page), page).toBe(true)
  })

  it('has no entry for the removed placeholder pages', () => {
    render(<><Sidebar /><MobileNav /></>)
    expect(screen.getAllByRole('link', { name: 'Keys' })).toHaveLength(2)
    for (const label of ['Tools', 'Memory', 'Permissions']) {
      expect(screen.queryByRole('link', { name: label })).toBeNull()
    }
  })
})

describe('the line under the app\'s name', () => {
  it('says what Swarm Map does without naming one harness: it runs agents on more than one', () => {
    const { container } = render(<Sidebar />)
    expect(screen.getByText('Swarm Map')).toBeInTheDocument()
    expect(screen.getByText('Agent orchestration')).toBeInTheDocument()
    expect(container.querySelector('aside > div')!.textContent).not.toMatch(/Hermes|\bPi\b|Letta/)
  })
})

describe('Topbar', () => {
  it('does not advertise a search that is not there', () => {
    render(<Topbar />)
    expect(screen.queryByText(/search/i)).toBeNull()
    expect(screen.queryByText(/cmd\+k/i)).toBeNull()
  })
})

describe('Topbar sign-out', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

  type Sent = { url: string; method: string; headers: Record<string, string> }
  const signals: Array<AbortSignal | null | undefined> = []
  function stub(logout: () => Promise<Response>) {
    const sent: Sent[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string> })
      signals.push(init?.signal)
      if (url === '/api/auth/me') return new Response(JSON.stringify({ id: 'acct_1', name: 'Rowan', role: 'admin', kind: 'account' }))
      return logout()
    }))
    return sent
  }
  const reply = (status: number) => async () => new Response('{}', { status })

  it('asks for sessions to be ended everywhere, then goes to the login page', async () => {
    const sent = stub(reply(200))
    render(<Topbar />)
    expect(await screen.findByText('Rowan')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/login'))
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(sent.find((c) => c.url === '/api/auth/logout')).toEqual({
      url: '/api/auth/logout', method: 'POST', headers: { 'X-SM-Sign-Out': 'everywhere' },
    })
    expect(signals.at(-1)).toBeInstanceOf(AbortSignal)
  })

  it('carries the warning to the login page when sessions elsewhere could not be ended', async () => {
    stub(async () => new Response(JSON.stringify({ error: 'sessions on other devices could not be ended', sessionsEnded: false }), { status: 500 }))
    render(<Topbar />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/login?notice=sessions-open'))
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it.each([502, 504, 404, 401, 500])('a bare %i from something in between is not a sign-out: stays put and says so', async (status) => {
    stub(reply(status))
    render(<Topbar />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    fireEvent.click(button)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not reach the server. You are still signed in.'))
    expect(navigate).not.toHaveBeenCalled()
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('stays put and says so when the server cannot be reached', async () => {
    stub(async () => { throw new TypeError('network down') })
    render(<Topbar />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    fireEvent.click(button)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not reach the server. You are still signed in.'))
    expect(navigate).not.toHaveBeenCalled()
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('a second click while signing out sends nothing more', async () => {
    let release!: (r: Response) => void
    const sent = stub(() => new Promise<Response>((resolve) => { release = resolve }))
    render(<Topbar />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    fireEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    fireEvent.click(button)
    release(new Response('{}', { status: 200 }))
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(sent.filter((c) => c.url === '/api/auth/logout')).toHaveLength(1)
  })

  it('shows no name and no sign-out when signed out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"auth required"}', { status: 401 })))
    render(<Topbar />)
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
})
