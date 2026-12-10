/**
 * The screens of a door agent on Discord are in use. Whatever is added for
 * another chat surface, they stay as they are: the form that makes one and
 * the page of one are held here, element for element, to a stored snapshot
 * taken before Colibri had a screen. They are drawn with Colibri switched off
 * and switched on, and both must give the same snapshot.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Suspense } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import HarnessDetailPage from '@/app/(dashboard)/harnesses/[id]/page'
import HarnessesPage from '@/app/(dashboard)/harnesses/page'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/fleet/retired-rows', () => ({ RetiredRows: () => null }))
vi.setConfig({ testTimeout: 20000 })

const ROW = {
  id: 'h_pi_one', name: 'pi-one', runtime: 'pi', status: 'stopped', platform: 'discord', channel: '100000000000000001',
  persona: 'Answers questions.', models: ['provider/model-a'], tools: [], costToday: null, invocations: null, cpu: 0, mem: 0, lastSeen: 0, health: { errors: 0 },
}
const VIEW = {
  record: {
    schema: 1, id: 'h_pi_one', name: 'pi-one', runtime: 'pi', version: 3, updatedAt: '2026-11-16T12:00:00.000Z',
    rules: {
      agentId: 'pi-one', persona: { name: 'Pi', description: 'Answers questions.' },
      discord: {
        guildId: '100000000000000000', channelId: '100000000000000001', adminUserIds: ['100000000000000002'], allowedUserIds: [], allowedRoleIds: [],
        anyoneInChannel: false, mentionRequired: true, bots: 'none', allowedBotIds: [], botLoopLimit: 4, readAllMessages: false,
      },
      budget: { monthlyUsd: 5 },
      model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
    },
    secrets: { discordTokenFile: '/keys/token', modelKeyFile: '/keys/key' },
  },
  status: { state: 'stopped', cellSealed: null, rulesInForce: null, startedBy: null },
  harness: { runtime: 'pi', label: 'Pi', version: '1.5.2', oneRoomOnly: false, limits: ['It keeps no memory of its own. It remembers a conversation only until it is restarted.', 'No tools: it reads the messages it is sent and answers in text.', 'No direct messages.'] },
  usage: { month: '2026-11', spentThisMonthUsd: null, budgetMonthlyUsd: 5, costToday: null, invocations: null },
  dryRun: null,
  problems: { rules: [], secrets: ['The bot token file is not there: /keys/token'] },
  supervisor: { command: "pm2 start '/data/door-agents/h_pi_one/start.sh' --name 'door-pi-one'", startScript: '/data/door-agents/h_pi_one/start.sh' },
  systemPrompt: null,
}

/** What the server says of the chat surfaces it makes agents on, with Colibri switched off and on. */
const SURFACES = { off: { surfaces: ['discord'] }, on: { surfaces: ['discord', 'colibri'] } }

function serve(colibri: 'off' | 'on') {
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    let status = 200
    let body: unknown = {}
    if (url === '/api/harnesses') body = [ROW]
    else if (url === '/api/harnesses/door' && method === 'GET') body = SURFACES[colibri]
    else if (url === '/api/harnesses/h_pi_one') body = ROW
    else if (url === '/api/harnesses/h_pi_one/door') body = VIEW
    else if (url.startsWith('/api/harnesses/h_pi_one/door/receipts')) body = { receipts: [] }
    else if (url.startsWith('/api/harnesses/h_pi_one/door/memory')) body = { notes: true, rooms: [], limits: { noteChars: 2000, fileBytes: 20000 }, scratch: null, running: false }
    else if (url.startsWith('/api/harnesses/h_pi_one/logs')) body = { logs: '', lines: 100, source: 'door' }
    else if (url === '/api/fleet/drift') body = { checkedAt: 0, agents: [] }
    else if (url === '/api/integrity') body = { harnesses: [] }
    else if (url === '/api/fleet/daily-limits') body = { agents: [] }
    else if (method === 'GET') { status = 409; body = { error: 'not for a door agent' } }
    return { ok: status < 400, status, statusText: '', json: async () => body }
  }))
}

beforeEach(() => { window.history.replaceState({}, '', '/harnesses/h_pi_one') })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

/**
 * React numbers the ids it makes up by how many were made before in the same run, so the same
 * screen drawn second has other numbers. Each is renamed by where it first appears.
 */
function steady(html: string): string {
  const seen = new Map<string, string>()
  return html.replace(/_r_[0-9a-z]+_/g, (id) => seen.get(id) ?? (seen.set(id, `_id${seen.size + 1}_`), seen.get(id)!))
}

async function dialogHtml(colibri: 'off' | 'on'): Promise<string> {
  serve(colibri)
  render(<HarnessesPage />)
  await screen.findByText('pi-one')
  fireEvent.click(screen.getByRole('button', { name: 'Add door agent' }))
  const dialog = document.querySelector('dialog[data-door-agent-form]') as HTMLElement
  // Long enough for the form to have asked which surfaces there are, and to have drawn the answer.
  await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
  return steady(dialog.outerHTML)
}

async function pageHtml(colibri: 'off' | 'on', tab: 'Overview' | 'Rules'): Promise<string> {
  serve(colibri)
  const params = Promise.resolve({ id: 'h_pi_one' })
  let container!: HTMLElement
  await act(async () => {
    ({ container } = render(<Suspense fallback={null}><HarnessDetailPage params={params} /></Suspense>))
    await params
  })
  await screen.findByRole('tab', { name: 'Rules' }, { timeout: 10000 })
  if (tab === 'Rules') {
    const trigger = screen.getByRole('tab', { name: 'Rules' })
    fireEvent.mouseDown(trigger)
    fireEvent.click(trigger)
    await screen.findByText('Secret files')
  } else {
    await screen.findByText('Before it can start')
  }
  // A tab that was just opened carries a mark for one frame while it comes in.
  await act(async () => { await new Promise((r) => setTimeout(r, 60)) })
  await waitFor(() => expect(container.innerHTML).not.toContain('data-starting-style'))
  return steady(container.innerHTML)
}

describe('the screens of a door agent on Discord, as they were before Colibri had one', () => {
  it('the form that makes one is the same, element for element, with Colibri switched off', async () => {
    expect(await dialogHtml('off')).toMatchSnapshot('dialog')
    // Markup alone does not show a sentence cut into pieces, and the pieces are drawn a hair differently.
    const intro = document.querySelector('dialog[data-door-agent-form] form > p')!
    expect(intro.textContent).toContain('holds its Discord connection')
    expect([...intro.childNodes].map((n) => n.nodeType)).toEqual([Node.TEXT_NODE])
  })

  it('its page is the same, element for element, on the Overview and on the Rules, with Colibri switched off', async () => {
    expect(await pageHtml('off', 'Overview')).toMatchSnapshot('overview')
    cleanup()
    expect(await pageHtml('off', 'Rules')).toMatchSnapshot('rules')
  })

  it('its page is the same with Colibri switched on: the switch changes nothing for an agent on Discord', async () => {
    for (const tab of ['Overview', 'Rules'] as const) {
      const off = await pageHtml('off', tab)
      cleanup()
      expect(await pageHtml('on', tab)).toBe(off)
      cleanup()
    }
  })
})
