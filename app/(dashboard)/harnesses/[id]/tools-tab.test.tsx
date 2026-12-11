/**
 * Agent page, Tools tab: the tools the agent's own config gives it, shown
 * read-only. No switch, and nothing on the tab sends a write.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Suspense } from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import HarnessDetailPage from './page'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.setConfig({ testTimeout: 20000 })

const TOOLS = [
  { id: 't_1', name: 'toolset:web', source: 'builtin', risk: 1, reviewed: true, description: 'Discovered from agent: alpha' },
  { id: 't_2', name: 'mcp:files', source: 'mcp', risk: 2, reviewed: true, description: 'Discovered from agent: alpha' },
]

let storedTools: string[]
let discovered: unknown[]
let read: Record<string, unknown>
let discoverStatus: number
let releaseDiscover: (() => void) | null
let holdDiscover: boolean
let calls: Array<{ url: string; method: string }>

beforeEach(() => {
  storedTools = []
  discovered = TOOLS
  read = { configRead: true, unreadKeys: [], disabledToolsets: [] }
  discoverStatus = 200
  holdDiscover = false
  releaseDiscover = null
  calls = []
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    let status = 200
    let body: unknown = {}
    if (url === '/api/harnesses/h_alpha') {
      body = {
        id: 'h_alpha', name: 'alpha', status: 'running', platform: 'discord', channel: 'general',
        models: ['m1'], tools: storedTools, costToday: 0, invocations: 0, health: { errors: 0, restartCount: 0 },
      }
    } else if (url === '/api/harnesses/h_alpha/tools/discover') {
      if (holdDiscover) await new Promise<void>((resolve) => { releaseDiscover = resolve })
      status = discoverStatus
      body = status < 400 ? { discovered, discoveredIds: [], currentTools: storedTools, ...read } : { error: 'agent folder unreadable' }
    } else if (['/api/keys', '/api/memory-scopes', '/api/surfaces'].includes(url)) body = []
    else { status = 404; body = { error: 'not in this test' } }
    return { ok: status < 400, status, statusText: '', json: async () => body }
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function openToolsTab(label: RegExp) {
  const params = Promise.resolve({ id: 'h_alpha' })
  await act(async () => {
    render(<Suspense fallback={null}><HarnessDetailPage params={params} /></Suspense>)
    await params
  })
  const tab = await screen.findByRole('tab', { name: label }, { timeout: 10000 })
  fireEvent.mouseDown(tab)
  fireEvent.click(tab)
  return screen.findByRole('tabpanel')
}

describe('agent page tools tab', () => {
  it('lists the tools from the agent config with no switch and no write', async () => {
    const panel = await openToolsTab(/^tools \(2\)$/i)
    expect(within(panel).getByText('toolset:web')).toBeTruthy()
    expect(within(panel).getByText('mcp:files')).toBeTruthy()
    expect(within(panel).getByText(/config\.yaml/)).toBeTruthy()
    expect(within(panel).queryAllByRole('switch')).toEqual([])
    expect(within(panel).queryAllByRole('checkbox')).toEqual([])
    expect(within(panel).queryAllByRole('button')).toEqual([])
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
    expect(calls.some((c) => c.url === '/api/harnesses/h_alpha/tools/discover')).toBe(true)
  })

  it('shows the config list even when the harness record holds an older stored list', async () => {
    storedTools = ['t_gone']
    const panel = await openToolsTab(/^tools \(2\)$/i)
    expect(within(panel).getAllByRole('row')).toHaveLength(3)
  })

  it('says so when the config gives the agent no tools', async () => {
    discovered = []
    const panel = await openToolsTab(/^tools \(0\)$/i)
    expect(within(panel).getByText(/no tools found/i)).toBeTruthy()
  })

  it('names an agent with no config file instead of calling its config empty', async () => {
    discovered = []
    read = { configRead: false, unreadKeys: [], disabledToolsets: [] }
    const panel = await openToolsTab(/^tools \(0\)$/i)
    expect(within(panel).getByText(/no config\.yaml that swarm map can read/i)).toBeTruthy()
    expect(within(panel).queryByText(/no tools found/i)).toBeNull()
  })

  it('says the list may be incomplete when a key is in a form it cannot read', async () => {
    read = { configRead: true, unreadKeys: ['toolsets'], disabledToolsets: [] }
    const panel = await openToolsTab(/^tools \(2\)$/i)
    expect(within(panel).getByText(/could not read toolsets in/i)).toBeTruthy()
  })

  it('names the toolsets the config turns off', async () => {
    read = { configRead: true, unreadKeys: [], disabledToolsets: ['terminal', 'file'] }
    const panel = await openToolsTab(/^tools \(2\)$/i)
    expect(within(panel).getByText(/turns off these toolsets: terminal, file\./i)).toBeTruthy()
  })

  it('a failed read shows the failure, with no count and no empty-config claim', async () => {
    discoverStatus = 500
    const panel = await openToolsTab(/^tools$/i)
    expect(await within(panel).findByText(/could not read this agent.s tools: 500.*agent folder unreadable/i)).toBeTruthy()
    expect(within(panel).queryByText(/no tools found/i)).toBeNull()
  })

  it('a read still out shows as reading, with no count and no empty-config claim', async () => {
    holdDiscover = true
    const panel = await openToolsTab(/^tools$/i)
    expect(within(panel).getByText(/reading this agent.s config/i)).toBeTruthy()
    expect(within(panel).queryByText(/no tools found/i)).toBeNull()
    await act(async () => { releaseDiscover?.() })
    expect(await within(panel).findByText('toolset:web')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /^tools \(2\)$/i })).toBeTruthy()
  })
})
