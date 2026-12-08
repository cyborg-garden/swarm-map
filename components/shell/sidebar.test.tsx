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
import { Sidebar, MobileNav, NAV_ITEMS } from './sidebar'
import { Topbar } from './topbar'

vi.mock('next/navigation', () => ({ usePathname: () => '/harnesses' }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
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

  function stub(logoutStatus: number) {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/auth/me') return new Response(JSON.stringify({ id: 'acct_1', name: 'Rowan', role: 'admin', kind: 'account' }))
      return new Response(JSON.stringify(logoutStatus === 200 ? { ok: true } : { error: 'Sessions elsewhere could not be ended.' }), { status: logoutStatus })
    }))
    return calls
  }

  it('shows who is signed in, and signs out through the logout route', async () => {
    const calls = stub(200)
    render(<Topbar />)
    expect(await screen.findByText('Rowan')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(calls).toContain('POST /api/auth/logout'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('says so when sessions elsewhere could not be ended', async () => {
    stub(500)
    render(<Topbar />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Sessions elsewhere could not be ended.', expect.anything()))
  })

  it('shows no name and no sign-out when signed out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"auth required"}', { status: 401 })))
    render(<Topbar />)
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
})
