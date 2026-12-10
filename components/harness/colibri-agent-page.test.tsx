/**
 * A door agent on Colibri, from the dashboard: the choice in the form that
 * makes an agent, and the agent's own page in each state it can be in.
 *
 * The page shows one line of status, three fields, one button for the next
 * step and one card. It shows what the routes say, reads only their words,
 * sends the header the routes ask for with every request that signs the bot
 * in or out, and stops asking about a sign-in when it is settled or left.
 * Every account, room and address here is made up.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Suspense } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import HarnessDetailPage from '@/app/(dashboard)/harnesses/[id]/page'
import HarnessesPage from '@/app/(dashboard)/harnesses/page'
import { DOOR_SIGN_IN_HEADER, DOOR_SIGN_IN_VALUE } from '@/lib/auth/own-page'
import { parseConfig } from '@/lib/lab/pi-discord/config'
import { START_REFUSALS, START_WARNINGS } from '@/lib/lab/pi-discord/colibri'
import { COLIBRI_GUIDANCE, colibriPageGuidance, COLIBRI_OFF, CONSENT_GUIDANCE, LAUNCHER_REFUSED, LOOK_UP_GUIDANCE, REVOKE_GUIDANCE, CLEARED_NOT_ENDED } from '@/lib/services/door-colibri'
import { DOOR_PAGE_HEADERS } from './add-door-agent-dialog'
import { botAccountProblem, channelProblem, ColibriAgentPage, dryRunLine, EXAMPLE_ACCOUNT, EXAMPLE_CHANNEL, EXAMPLE_HANDLE, inOrder, SIGN_IN_POLL_MAX_MS, SIGN_IN_POLL_MS, signInAddress, signInPollMs } from './colibri-agent-page'

const nav = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: nav.push }) }))
vi.mock('@/components/fleet/retired-rows', () => ({ RetiredRows: () => null }))
vi.setConfig({ testTimeout: 20000 })

const BOT = 'did:plc:agentagentagentagentagen'
const ADMIN = 'did:plc:adminadminadminadminadmi'
const ROOM = 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general'
const CONSENT_PAGE = 'https://pds.example.com/oauth/authorize?client_id=made-up&request_uri=urn%3Amade-up'
const ID = 'h_col_one'
const ROW = {
  id: ID, name: 'col-one', runtime: 'pi', status: 'stopped', platform: 'colibri', channel: ROOM,
  persona: 'Answers questions.', models: [], tools: [], costToday: null, invocations: null, cpu: 0, mem: 0, lastSeen: 0, health: { errors: 0 },
}
const DRAFT_RULES = {
  agentId: 'col-one', persona: { name: 'col-one', description: '' }, memory: { notes: true },
  colibri: { space: '', did: '', adminDids: [] as string[], allowedDids: [], allowedRoleKeys: [], botRoster: [], mentionNames: [], anyoneInChannel: false, mentionRequired: true, bots: 'none', botLoopLimit: 4, announce: true },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: '', id: '', usdPerMTokIn: 0, usdPerMTokOut: 0 },
}
const FILLED = { ...DRAFT_RULES.colibri, space: ROOM, did: BOT, adminDids: [ADMIN] }
const MODEL = { baseUrl: 'https://model.example.com/v1', id: 'provider/model', usdPerMTokIn: 1, usdPerMTokOut: 5 }
const RUNNING = { state: 'running', pid: 1, startedAt: '2026-11-16T12:00:00.000Z', cellSealed: true, sealCheckedAt: '2026-11-16T11:59:00.000Z', rulesInForce: true, startedBy: 'page' }
const LIVE = { at: '2026-11-16T12:00:05.000Z', state: 'live', listed: true, announced: false, unheard: { count: 0, mayAnswer: 0, notListed: 0, noKey: 0, unreachable: 0, partial: false, stale: false }, failedPosts: 0, grantStored: true, waitingForAgent: false, refused: null, warned: [] }

type Over = { colibri?: Record<string, unknown>; model?: Record<string, unknown>; keyFile?: string; status?: unknown; dryRun?: unknown; problems?: { rules: string[]; secrets: string[] }; signedIn?: boolean; consent?: Record<string, unknown>; room?: unknown; version?: number }
/** What `GET .../door/colibri` answers, in one of the states the page can find an agent in. */
function page(o: Over = {}) {
  const signedIn = o.signedIn ?? false
  return {
    record: {
      schema: 1, id: ID, name: 'col-one', runtime: 'pi', version: o.version ?? 3, updatedAt: '2026-11-16T12:00:00.000Z',
      rules: { ...DRAFT_RULES, colibri: o.colibri ?? DRAFT_RULES.colibri, model: o.model ?? DRAFT_RULES.model },
      secrets: { modelKeyFile: o.keyFile ?? '' },
    },
    status: o.status ?? { state: 'stopped', cellSealed: null, rulesInForce: null, startedBy: null },
    harness: { runtime: 'pi', label: 'Pi', version: '1.5.2', oneRoomOnly: false, limits: ['No direct messages.'] },
    usage: { month: '2026-11', spentThisMonthUsd: null, budgetMonthlyUsd: 5, costToday: null, invocations: null },
    dryRun: o.dryRun ?? null,
    problems: o.problems ?? { rules: [], secrets: [] },
    supervisor: { command: "pm2 start '/data/door-agents/h_col_one/start.sh' --name 'door-col-one'" },
    systemPrompt: null,
    colibri: { signIn: { stored: signedIn }, consent: { state: 'none', signedIn, ...o.consent }, room: o.room ?? null },
  }
}
const NEW = () => page({ problems: { rules: ['colibri.space: must be the channel\'s space', 'colibri.did: must be an account id', 'colibri.adminDids: name at least one admin', 'model.baseUrl: must be an https URL'], secrets: [] } })
const NEEDS_MODEL = () => page({ colibri: FILLED, problems: { rules: ['model.baseUrl: must be an https URL', 'model.id: must be set'], secrets: [] } })
const READY = (o: Over = {}) => page({ colibri: FILLED, model: MODEL, keyFile: '/keys/model', ...o })
const SIGNED_IN = (o: Over = {}) => READY({ signedIn: true, ...o })

type Sent = { url: string; method: string; headers: Record<string, string>; body?: unknown }
let current: ReturnType<typeof page>
let sent: Sent[]
let asks: string[]
let answers: Record<string, { status: number; body: unknown } | (() => { status: number; body: unknown })>
let surfaces: string[]
let opened: unknown[][]
/** How long an answer takes, by `METHOD url`. */
let delays: Record<string, number>
/** How many requests are out at once, by `METHOD url`, at the most. */
let atOnce: Record<string, number>
const native = { prompt: vi.fn(), confirm: vi.fn(), alert: vi.fn() }

const out: Record<string, number> = {}

beforeEach(() => {
  for (const k of Object.keys(out)) delete out[k]
  current = NEW()
  sent = []
  asks = []
  answers = {}
  surfaces = ['discord', 'colibri']
  opened = []
  delays = {}
  atOnce = {}
  nav.push.mockReset()
  for (const [name, spy] of Object.entries(native)) { spy.mockReset(); vi.stubGlobal(name, spy) }
  vi.stubGlobal('open', vi.fn((...args: unknown[]) => { opened.push(args); return null }))
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') asks.push(url)
    else sent.push({ url, method, headers: { ...(init?.headers as Record<string, string> | undefined) }, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    let status = 200
    let body: unknown = {}
    const key = `${method} ${url}`
    out[key] = (out[key] ?? 0) + 1
    atOnce[key] = Math.max(atOnce[key] ?? 0, out[key])
    try { if (delays[key]) await new Promise((r) => setTimeout(r, delays[key])) } finally { out[key]-- }
    const fixed = answers[`${method} ${url}`]
    if (fixed) ({ status, body } = typeof fixed === 'function' ? fixed() : fixed)
    else if (url === '/api/harnesses') body = [ROW]
    else if (url === '/api/harnesses/door' && method === 'GET') body = { surfaces }
    else if (url === '/api/harnesses/door') { status = 201; body = { id: 'h_col_two', name: 'col-two', runtime: 'pi', surface: 'colibri' } }
    else if (url === `/api/harnesses/${ID}`) body = method === 'DELETE' ? { removed: true } : ROW
    else if (url === `/api/harnesses/${ID}/door/colibri`) body = current
    else if (url === `/api/harnesses/${ID}/door/consent`) body = current.colibri.consent
    else if (url === `/api/harnesses/${ID}/door/rules`) body = { applied: 'stored', record: current.record }
    else if (url.startsWith(`/api/harnesses/${ID}/logs`)) body = { logs: 'door up', lines: 100, source: 'door' }
    else if (url.startsWith(`/api/harnesses/${ID}/door/receipts`)) body = { receipts: [] }
    else if (url === '/api/fleet/drift') body = { checkedAt: 0, agents: [] }
    else if (url === '/api/integrity') body = { harnesses: [] }
    else if (method === 'GET') { status = 409; body = { error: 'not for this agent' } }
    return { ok: status < 400, status, statusText: '', json: async () => body }
  }))
})
afterEach(() => {
  cleanup()
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  vi.unstubAllGlobals()
  // Nothing here asks through the browser's own pop-ups.
  for (const spy of Object.values(native)) expect(spy).not.toHaveBeenCalled()
})

async function openPage(): Promise<ReturnType<typeof render>> {
  let drawn!: ReturnType<typeof render>
  await act(async () => { drawn = render(<ColibriAgentPage harness={ROW as never} />) })
  await screen.findByText('Set-up')
  return drawn
}
const field = (name: string): HTMLInputElement => document.querySelector(`input[name="${name}"]`) as HTMLInputElement
const status = (): string => screen.getAllByRole('status')[0].textContent ?? ''
const card = (): HTMLElement => screen.getByRole('alert')
const primary = (): string[] => [...document.querySelectorAll('button[data-slot="button"]')].map((b) => b.textContent ?? '').filter((t) => ['Save', 'Sign in as the bot', 'Cancel', 'Start', 'Stop'].includes(t))
/** Open a closed part as a click on its summary does in a browser: the part opens, and says that it did. */
const openSection = (title: string) => {
  const details = screen.getByText(title, { selector: 'summary' }).closest('details') as HTMLDetailsElement
  details.open = true
  fireEvent(details, new Event('toggle'))
}
const openMore = () => openSection('More')
const confirm = (label: string) => fireEvent.click([...document.querySelectorAll('dialog button')].find((b) => b.textContent === label) as HTMLElement)
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })
const pageHeader = { 'X-SM-Door': 'sign-in' }
/** Every other word for the bot account, the channel and who can approve, and the names the parts under them go by. None is the page's own. */
const banned = /\b(admins?|rooms?|writers?|grants?|consent|oauth|launcher|announce[sd]?)\b|\b(the|its|this|that) space\b/i
const jargon = /\bDIDs?\b|at:space|\bPLC\b|\bDNS\b|resolv|\bdirectory\b|\bdocument\b|well-known|alsoKnownAs|\bTXT\b/
/** What the page says outside More. What is typed into a field, and an example of what to type, is a value and not the page's wording. */
const said = (): string => {
  const copy = document.body.cloneNode(true) as HTMLElement
  for (const el of copy.querySelectorAll('input, details > :not(summary)')) el.remove()
  return (copy.textContent ?? '').replaceAll(EXAMPLE_CHANNEL, '').replaceAll(EXAMPLE_ACCOUNT, '').replace(/did:plc:[a-z0-9]+/g, '')
}
const LOOKUP = `POST /api/harnesses/${ID}/door/lookup`
const LINK = 'https://colibri.social/app/c/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general'
const inField = (label: string) => within(screen.getByText(label).closest('label') as HTMLElement)
const approverBox = (): HTMLInputElement => screen.getByText('Who can approve').closest('label')!.querySelector('input') as HTMLInputElement

describe('choosing where a new door agent will be', () => {
  async function openDialog(): Promise<HTMLElement> {
    render(<HarnessesPage />)
    await screen.findByText('col-one')
    fireEvent.click(screen.getByRole('button', { name: 'Add door agent' }))
    return document.querySelector('dialog[data-door-agent-form]') as HTMLElement
  }
  const submit = (dialog: HTMLElement, name: string) => {
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name', hidden: true }), { target: { value: name } })
    fireEvent.submit(dialog.querySelector('form')!)
  }

  it('offers no choice where the server makes agents on Discord only', async () => {
    surfaces = ['discord']
    const dialog = await openDialog()
    await waitFor(() => expect(asks).toContain('/api/harnesses/door'))
    await wait(30)
    expect(dialog.querySelector('input[name="surface"]')).toBeNull()
    expect(dialog).not.toHaveTextContent(/Colibri/)
  })

  it('offers Discord and Colibri where the server makes both, Discord first and chosen, and says what Colibri is', async () => {
    const dialog = await openDialog()
    await waitFor(() => expect(dialog.querySelectorAll('input[name="surface"]')).toHaveLength(2))
    const [discord, colibri] = [...dialog.querySelectorAll<HTMLInputElement>('input[name="surface"]')]
    expect([discord.value, discord.checked, colibri.value, colibri.checked]).toEqual(['discord', true, 'colibri', false])
    expect(dialog).toHaveTextContent(/Colibri, an open-source chat app\. Each channel is a private room\./)
    // With Discord still chosen the rest of the form is the Discord one.
    expect(dialog).toHaveTextContent(/Discord application/)
  })

  it('an agent on Discord is made as it always was: no surface in the body, and no page header', async () => {
    const dialog = await openDialog()
    await waitFor(() => expect(dialog.querySelectorAll('input[name="surface"]')).toHaveLength(2))
    submit(dialog, 'pi-two')
    await waitFor(() => expect(nav.push).toHaveBeenCalled())
    expect(sent).toEqual([{ url: '/api/harnesses/door', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { name: 'pi-two', runtime: 'pi', description: '' } }])
  })

  it('with Colibri chosen the form is short, says what comes next, and sends the surface with the page header', async () => {
    const dialog = await openDialog()
    await waitFor(() => expect(dialog.querySelectorAll('input[name="surface"]')).toHaveLength(2))
    fireEvent.click(dialog.querySelectorAll('input[name="surface"]')[1])
    expect(dialog).not.toHaveTextContent(/Discord application|bot token/)
    expect(dialog).toHaveTextContent(/the bot account, the channel, and who can approve/)
    // The harness and the description are still there, under More, closed.
    expect((dialog.querySelector('input[name="runtime"]') as HTMLElement).closest('details')?.open).toBe(false)
    submit(dialog, 'col-two')
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/harnesses/h_col_two?tab=rules'))
    expect(sent).toEqual([{ url: '/api/harnesses/door', method: 'POST', headers: { 'Content-Type': 'application/json', ...pageHeader }, body: { name: 'col-two', runtime: 'pi', description: '', surface: 'colibri' } }])
  })

  it('the header a page sends is the one the routes ask for', () => {
    expect(Object.entries(DOOR_PAGE_HEADERS).map(([name, value]) => [name.toLowerCase(), value])).toEqual([[DOOR_SIGN_IN_HEADER, DOOR_SIGN_IN_VALUE]])
  })
})

describe('a handle and a link, on the page of a door agent on Colibri', () => {
  it('a handle typed for the bot account offers Look up; the look-up fills in the account id, shows the handle beside it, and only the id is saved', async () => {
    await openPage()
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    fireEvent.change(field('colibri.did'), { target: { value: '@Name.Example.com' } })
    expect(inField('Bot account').getByText('That is a handle. Look it up to fill in the account id.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(sent).toEqual([])
    answers[LOOKUP] = { status: 200, body: { account: BOT, handle: 'name.example.com' } }
    fireEvent.click(inField('Bot account').getByRole('button', { name: 'Look up' }))
    await waitFor(() => expect(field('colibri.did').value).toBe(BOT))
    expect(sent).toEqual([{ url: `/api/harnesses/${ID}/door/lookup`, method: 'POST', headers: { 'Content-Type': 'application/json', ...pageHeader }, body: { handle: '@Name.Example.com' } }])
    expect(inField('Bot account').getByText('name.example.com')).toBeInTheDocument()
    expect(inField('Bot account').getByText('Looked up from this handle. The account id is what is saved.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    expect(status()).toBe('You have changes that are not saved.')
    // What is saved is the account id. The handle is a label on this page and is in no request but the look-up.
    fireEvent.change(field('colibri.space'), { target: { value: ROOM } })
    fireEvent.change(approverBox(), { target: { value: ADMIN } })
    fireEvent.keyDown(approverBox(), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect((sent[1].body as { rules: typeof DRAFT_RULES }).rules.colibri).toMatchObject({ did: BOT, space: ROOM, adminDids: [ADMIN] })
    expect(JSON.stringify(sent[1].body)).not.toMatch(/example\.com/i)
    // Another account typed over it has no handle beside it.
    fireEvent.change(field('colibri.did'), { target: { value: ADMIN } })
    expect(inField('Bot account').queryByText('name.example.com')).toBeNull()
  })

  it('an account id typed directly makes no request and offers no look-up, for the bot account and for who can approve', async () => {
    await openPage()
    fireEvent.change(field('colibri.did'), { target: { value: BOT } })
    fireEvent.change(approverBox(), { target: { value: ADMIN } })
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    fireEvent.keyDown(approverBox(), { key: 'Enter' })
    expect(screen.getByText(ADMIN)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    await wait(20)
    expect(sent).toEqual([])
    expect(asks.filter((url) => url.includes('lookup'))).toEqual([])
  })

  it('a handle that is refused is said under the field in the route\'s sentence, stays in the field, and can be looked up again', async () => {
    await openPage()
    fireEvent.change(field('colibri.did'), { target: { value: 'name.example.com' } })
    answers[LOOKUP] = { status: 422, body: { error: LOOK_UP_GUIDANCE['not-named'], details: ['REMOTE-TEXT-not-for-the-page'] } }
    fireEvent.click(inField('Bot account').getByRole('button', { name: 'Look up' }))
    expect(await inField('Bot account').findByText(LOOK_UP_GUIDANCE['not-named'])).toBeInTheDocument()
    expect(field('colibri.did').value).toBe('name.example.com')
    expect(inField('Bot account').getByRole('button', { name: 'Look up' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(document.body.textContent).not.toContain('REMOTE-TEXT')
    // Typing again takes the sentence away.
    fireEvent.change(field('colibri.did'), { target: { value: 'other.example.com' } })
    expect(screen.queryByText(LOOK_UP_GUIDANCE['not-named'])).toBeNull()
    // An answer that is no account id and no handle, and no answer at all, are one plain sentence each. Nothing is filled in.
    for (const [answer, say] of [
      [{ status: 200, body: { account: 'did:plc:short', handle: 'other.example.com' } }, 'The handle could not be looked up. Try again, or type the account id.'],
      [{ status: 200, body: { account: BOT, handle: '<b>other</b>' } }, 'The handle could not be looked up. Try again, or type the account id.'],
      [{ status: 500, body: {} }, 'The handle could not be looked up. Try again, or type the account id.'],
      [() => { throw new Error('offline') }, 'Swarm Map did not answer. Try again.'],
    ] as [typeof answers[string], string][]) {
      answers[LOOKUP] = answer
      fireEvent.click(inField('Bot account').getByRole('button', { name: 'Look up' }))
      expect(await inField('Bot account').findByText(say)).toBeInTheDocument()
      await waitFor(() => expect(inField('Bot account').getByRole('button', { name: 'Look up' })).toBeEnabled())
      expect(field('colibri.did').value).toBe('other.example.com')
      fireEvent.change(field('colibri.did'), { target: { value: 'other.example.com ' } })
    }
  })

  it('while a handle is looked up the three fields wait, and one look-up is out at a time', async () => {
    await openPage()
    fireEvent.change(field('colibri.did'), { target: { value: 'name.example.com' } })
    answers[LOOKUP] = { status: 200, body: { account: BOT, handle: 'name.example.com' } }
    delays[LOOKUP] = 60
    const button = inField('Bot account').getByRole('button', { name: 'Look up' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(await screen.findByRole('button', { name: 'Looking up…' })).toBeDisabled()
    expect(field('colibri.did').closest('fieldset')).toBeDisabled()
    await waitFor(() => expect(field('colibri.did').value).toBe(BOT))
    expect(atOnce[LOOKUP]).toBe(1)
    expect(field('colibri.did').closest('fieldset')).not.toBeDisabled()
  })

  it('a handle typed for who can approve offers Look up; the look-up adds the account id with the handle beside it, and empties the box', async () => {
    current = READY({ colibri: { ...FILLED, adminDids: [] } })
    await openPage()
    fireEvent.change(approverBox(), { target: { value: '@ada.example.com' } })
    expect(inField('Who can approve').getByText('That is a handle. Look it up to add the account id.')).toBeInTheDocument()
    // Enter does not add a handle, and asks nothing.
    fireEvent.keyDown(approverBox(), { key: 'Enter' })
    expect(inField('Who can approve').getByText('That is a handle. Look it up to add the account id.')).toBeInTheDocument()
    expect(approverBox().value).toBe('@ada.example.com')
    expect(sent).toEqual([])
    answers[LOOKUP] = { status: 200, body: { account: ADMIN, handle: 'ada.example.com' } }
    fireEvent.click(inField('Who can approve').getByRole('button', { name: 'Look up' }))
    expect(await inField('Who can approve').findByText(`${ADMIN} (ada.example.com)`)).toBeInTheDocument()
    expect(sent[0]).toMatchObject({ url: `/api/harnesses/${ID}/door/lookup`, headers: pageHeader, body: { handle: '@ada.example.com' } })
    expect(approverBox().value).toBe('')
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    expect(inField('Who can approve').getByText(/The people whose yes counts/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect((sent[1].body as { rules: typeof DRAFT_RULES }).rules.colibri.adminDids).toEqual([ADMIN])
    expect(JSON.stringify(sent[1].body)).not.toMatch(/ada\.example/)
  })

  it('a handle that comes to the bot account is not added to who can approve, and one that is refused says why under that field', async () => {
    current = READY()
    await openPage()
    fireEvent.change(approverBox(), { target: { value: 'bot.example.com' } })
    answers[LOOKUP] = { status: 200, body: { account: BOT, handle: 'bot.example.com' } }
    fireEvent.click(inField('Who can approve').getByRole('button', { name: 'Look up' }))
    expect(await inField('Who can approve').findByText('That is the bot account. The bot cannot approve its own requests.')).toBeInTheDocument()
    expect(inField('Who can approve').queryByText(new RegExp(`${BOT} \\(`))).toBeNull()
    answers[LOOKUP] = { status: 429, body: { error: LOOK_UP_GUIDANCE['too-many'] } }
    await waitFor(() => expect(inField('Who can approve').getByRole('button', { name: 'Look up' })).toBeEnabled())
    fireEvent.click(inField('Who can approve').getByRole('button', { name: 'Look up' }))
    expect(await inField('Who can approve').findByText(LOOK_UP_GUIDANCE['too-many'])).toBeInTheDocument()
    expect(inField('Bot account').queryByText(LOOK_UP_GUIDANCE['too-many'])).toBeNull()
    // Nothing was added, so nothing is to be saved.
    expect(status()).toBe('Saved. Next: sign in as the bot.')
  })

  it('a link to the channel on Colibri is read as its reference as it is pasted, with no request', async () => {
    await openPage()
    fireEvent.change(field('colibri.space'), { target: { value: ` ${LINK}\n` } })
    expect(field('colibri.space').value).toBe(ROOM)
    expect(inField('Channel').getByText('Read from the link you pasted. This reference is what is saved.')).toBeInTheDocument()
    fireEvent.change(field('colibri.space'), { target: { value: `${LINK}/m/3mabcde2fgh2k` } })
    expect(field('colibri.space').value).toBe(ROOM)
    // Typed as a reference, it is the reference, and nothing is said of a link.
    fireEvent.change(field('colibri.space'), { target: { value: ROOM.replace('general', 'other') } })
    expect(field('colibri.space').value).toBe(ROOM.replace('general', 'other'))
    expect(inField('Channel').queryByText(/Read from the link/)).toBeNull()
    // Any other link stays as typed and is refused in one sentence.
    for (const other of [LINK.replace('https://colibri.social', 'https://colibri.example.com'), LINK.replace('https:', 'http:'), `${LINK}/members`, `${LINK}?x=1`, 'https://colibri.social/app/c/community.example.com/social.colibri.beta.channel.text/general']) {
      fireEvent.change(field('colibri.space'), { target: { value: other } })
      expect(field('colibri.space').value).toBe(other)
      expect(inField('Channel').getByText(`That link is not one to a channel on colibri.social. Paste a link to the channel, or its reference. It looks like ${EXAMPLE_CHANNEL}.`)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    }
    await wait(20)
    expect(sent).toEqual([])
  })

  it('what the page says of a handle, a look-up and a link uses the page\'s own words, in every state and for every refusal', async () => {
    const check = () => {
      expect(said().match(banned)?.[0], said()).toBeUndefined()
      expect(said().match(jargon)?.[0], said()).toBeUndefined()
    }
    for (const sentence of Object.values(LOOK_UP_GUIDANCE)) {
      expect(sentence.match(banned)?.[0], sentence).toBeUndefined()
      expect(sentence.match(jargon)?.[0], sentence).toBeUndefined()
      expect(sentence).toMatch(/handle/i)
    }
    expect(Object.keys(LOOK_UP_GUIDANCE).length).toBeGreaterThanOrEqual(7)
    await openPage()
    check()
    // A handle typed, for each field; then each refusal; then looked up.
    fireEvent.change(field('colibri.did'), { target: { value: 'name.example.com' } })
    fireEvent.change(approverBox(), { target: { value: 'ada.example.com' } })
    expect(screen.getAllByRole('button', { name: 'Look up' })).toHaveLength(2)
    check()
    for (const at of ['Bot account', 'Who can approve']) {
      for (const sentence of [...Object.values(LOOK_UP_GUIDANCE), undefined]) {
        answers[LOOKUP] = { status: 422, body: sentence === undefined ? {} : { error: sentence } }
        await waitFor(() => expect(inField(at).getByRole('button', { name: 'Look up' })).toBeEnabled())
        fireEvent.click(inField(at).getByRole('button', { name: 'Look up' }))
        await inField(at).findByText(sentence ?? 'The handle could not be looked up. Try again, or type the account id.')
        check()
      }
    }
    answers[LOOKUP] = { status: 200, body: { account: BOT, handle: 'name.example.com' } }
    await waitFor(() => expect(inField('Bot account').getByRole('button', { name: 'Look up' })).toBeEnabled())
    fireEvent.click(inField('Bot account').getByRole('button', { name: 'Look up' }))
    await inField('Bot account').findByText('name.example.com')
    check()
    answers[LOOKUP] = { status: 200, body: { account: ADMIN, handle: 'ada.example.com' } }
    await waitFor(() => expect(inField('Who can approve').getByRole('button', { name: 'Look up' })).toBeEnabled())
    fireEvent.click(inField('Who can approve').getByRole('button', { name: 'Look up' }))
    await inField('Who can approve').findByText(/ada\.example\.com\)/)
    check()
    // A link read, and a link refused.
    fireEvent.change(field('colibri.space'), { target: { value: LINK } })
    check()
    fireEvent.change(field('colibri.space'), { target: { value: 'https://colibri.example.com/c/general' } })
    check()
    fireEvent.change(field('colibri.did'), { target: { value: 'not an account' } })
    check()
  })
})

describe('the page of a door agent on Colibri', () => {
  it('an agent on Colibri gets this page, and asks for nothing of the Discord one', async () => {
    const params = Promise.resolve({ id: ID })
    await act(async () => { render(<Suspense fallback={null}><HarnessDetailPage params={params} /></Suspense>); await params })
    await screen.findByText('Set-up')
    expect(screen.queryByRole('tab')).toBeNull()
    expect(asks).not.toContain(`/api/harnesses/${ID}/door`)
  })

  it('new: one line of status, the three fields, Save, and nothing else until More is opened', async () => {
    await openPage()
    expect(status()).toBe('Not set up yet. Fill in the three things below, then save.')
    expect([...document.querySelectorAll('input')].map((i) => i.name || i.placeholder)).toEqual(['colibri.did', 'colibri.space', 'did:plc:… then Enter'])
    expect(primary()).toEqual(['Save'])
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('More').closest('details')?.open).toBe(false)
    for (const jargon of [/\bDID\b/, /\bgrant\b/i, /\bconsent\b/i, /OAuth/i, /\bspace\b(?!\/)/]) expect(document.body.textContent).not.toMatch(jargon)
  })

  it('says plainly what is neither an account id nor a handle, and what link a channel is read from', async () => {
    await openPage()
    fireEvent.change(field('colibri.did'), { target: { value: 'not an account' } })
    expect(screen.getByText(`That is not an account id or a handle. An account id looks like ${EXAMPLE_ACCOUNT}. A handle looks like ${EXAMPLE_HANDLE}.`)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull()
    fireEvent.change(field('colibri.space'), { target: { value: 'https://colibri.example.com/c/general' } })
    expect(screen.getByText(`That link is not one to a channel on colibri.social. Paste a link to the channel, or its reference. It looks like ${EXAMPLE_CHANNEL}.`)).toBeInTheDocument()
    // The examples are of the shape that is saved.
    expect([botAccountProblem(EXAMPLE_ACCOUNT), channelProblem(EXAMPLE_CHANNEL)]).toEqual([undefined, undefined])
    expect(document.body.textContent).not.toMatch(/lookup|resolver|settings page|click|copy it from/i)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect([botAccountProblem(BOT), botAccountProblem(''), channelProblem(ROOM), channelProblem('')]).toEqual([undefined, undefined, undefined, undefined])
    expect(botAccountProblem('did:plc:short')).toMatch(/not a whole account id/)
    expect(botAccountProblem(EXAMPLE_HANDLE)).toBe('That is a handle. Look it up to fill in the account id.')
    expect(channelProblem('at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.community.members/self')).toMatch(/not a channel reference/)
    expect(sent).toEqual([])
  })

  it('saves the three fields as rules the launcher takes, against the version it loaded', async () => {
    await openPage()
    fireEvent.change(field('colibri.did'), { target: { value: ` ${BOT} ` } })
    fireEvent.change(field('colibri.space'), { target: { value: ROOM } })
    const approver = screen.getByPlaceholderText('did:plc:… then Enter')
    fireEvent.change(approver, { target: { value: 'not-an-account' } })
    fireEvent.keyDown(approver, { key: 'Enter' })
    fireEvent.change(approver, { target: { value: ADMIN } })
    fireEvent.keyDown(approver, { key: 'Enter' })
    expect(status()).toBe('You have changes that are not saved.')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    const put = sent[0]
    expect([put.url, put.method]).toEqual([`/api/harnesses/${ID}/door/rules`, 'PUT'])
    const body = put.body as { rules: typeof DRAFT_RULES; secrets: unknown; version: number }
    expect(body.version).toBe(3)
    expect(body.rules.colibri).toMatchObject({ did: BOT, space: ROOM, adminDids: [ADMIN] })
    expect(parseConfig({ ...body.rules, model: MODEL }, { colibri: true }).errors).toEqual([])
  })

  it('a refused save names the field and says what is wrong with it, in the card and beside the field, and never by the setting\'s own name', async () => {
    current = READY({ colibri: { ...FILLED, adminDids: [BOT] } })
    await openPage()
    answers[`PUT /api/harnesses/${ID}/door/rules`] = { status: 422, body: { error: 'Not saved. The rules were refused', details: [
      'model.baseUrl: must be https', "colibri.bots: 'mentions' hears the bots on botRoster and no other, and botRoster is empty. Name the bots, or set bots to 'none'",
      'colibri.adminDids[0]: the agent\'s own account cannot be its admin', 'colibri.space: must be the channel\'s space', 'colibri.did: must be a DID',
      'tools.mode.file_write: with shell set to ask, writing files has to ask too (or be off)', 'policy: a channel that hears anyone is not built for Pi with tools', 'colibri.somethingNew: no',
    ] } }
    openMore()
    openSection('Model and budget')
    fireEvent.change(field('model.id'), { target: { value: 'other/model' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    // The card: the first field, with what is wrong with it. The three fields of the page come first.
    await waitFor(() => expect(card()).toHaveTextContent('Who can approve: The bot account is on this list. The bot cannot approve its own requests: take it off.'))
    expect(card()).toHaveTextContent('7 more things come after this.')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    // Each of the three fields says its own, worked out from what is in it.
    expect(screen.getByText('The bot account is on this list. The bot cannot approve its own requests: take it off.', { selector: 'label span' })).toBeInTheDocument()
    expect(screen.getByText(`The channel was not taken. Its reference is needed. It looks like ${EXAMPLE_CHANNEL}.`)).toBeInTheDocument()
    expect(screen.getByText(`The bot account was not taken. Its account id is needed. It looks like ${EXAMPLE_ACCOUNT}.`)).toBeInTheDocument()
    // A field under More says its own under it, once its part is open.
    expect(field('model.baseUrl').closest('label')).toHaveTextContent('It needs to be an https address ending in /v1, with no password or query in it.')
    openSection('Who else it hears')
    expect(screen.getByText('Other bots').closest('label')).toHaveTextContent('To hear the named bots, name at least one under Named bots. Or choose to ignore all of them.')
    // A part drawn by a card of its own says them at its top, each with the name of what it is about.
    openSection('Tools')
    const tools = screen.getByText('Tools', { selector: 'summary' }).closest('details')!
    expect(tools).toHaveTextContent('Tools: With the shell set to ask first, writing files has to ask first too, or be off.')
    expect(tools).toHaveTextContent('Tools: The tools switched on do not go with this harness, or with who the agent hears.')
    expect(document.body.textContent).not.toMatch(/adminDids|colibri\.(did|space|bot|some)|model\.baseUrl|botRoster|file_write|policy:|its admin|must be a DID|the channel's space|A setting \(/)
  })

  it('a refused save for a setting under More says where the field is and what is wrong, and one the page does not know is one honest sentence', async () => {
    current = READY()
    await openPage()
    const refuseWith = async (details: string[]) => {
      answers[`PUT /api/harnesses/${ID}/door/rules`] = { status: 422, body: { error: 'Not saved. The rules were refused', details } }
      fireEvent.change(field('colibri.space'), { target: { value: `${ROOM}${Math.random() < 2 ? 'x' : ''}${details.length}` } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(sent.length).toBeGreaterThan(0))
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeNull())
      sent = []
    }
    await refuseWith(["colibri.bots: 'mentions' hears the bots on botRoster and no other, and botRoster is empty. Name the bots, or set bots to 'none'"])
    expect(card()).toHaveTextContent('Other bots, under More in Who else it hears: To hear the named bots, name at least one under Named bots. Or choose to ignore all of them.')
    expect(within(card()).getByRole('button', { name: 'Open More' })).toBeInTheDocument()
    await refuseWith(['tools.web.approval: an agent that hears anyone reads the public web only with an admin\'s yes', 'x: y'])
    expect(card()).toHaveTextContent('Each address or search, under More in Tools: An agent that hears anyone reads the public web only with a yes from someone who can approve.')
    await refuseWith(['colibri.somethingNew: no', 'colibri.other_new: no', 'colibri.third: no'])
    expect(card()).toHaveTextContent('A setting this page has no field for: Something in the settings was not taken, and this page cannot say what. Nothing was saved.')
    expect(card()).not.toHaveTextContent('come after this')
    expect(document.body.textContent).not.toMatch(/somethingNew|other_new|colibri\.(did|space|bot|some|other|third)|an admin's yes|botRoster/)
  })

  it('what cannot be added to who can approve is not dropped without a word: the bot itself, and what is no account id', async () => {
    current = READY()
    await openPage()
    const box = screen.getByText('Who can approve').closest('label')!.querySelector('input') as HTMLInputElement
    const add = (value: string) => { fireEvent.change(box, { target: { value } }); fireEvent.keyDown(box, { key: 'Enter' }) }
    add(BOT)
    expect(screen.getByText('That is the bot account. The bot cannot approve its own requests.')).toBeInTheDocument()
    add('not an account')
    expect(screen.getByText(`That is not an account id, so it was not added. It looks like ${EXAMPLE_ACCOUNT}.`)).toBeInTheDocument()
    expect(screen.queryByText('did:plc:secondsecondsecondsecond')).toBeNull()
    add('did:plc:secondsecondsecondsecond')
    expect(screen.getByText('did:plc:secondsecondsecondsecond')).toBeInTheDocument()
    expect(screen.queryByText(/so it was not added/)).toBeNull()
    expect(screen.getByText(/The people whose yes counts/)).toBeInTheDocument()
  })

  it('saved, with the model still to choose: one card says so, and its button opens More at the model', async () => {
    current = NEEDS_MODEL()
    await openPage()
    expect(status()).toBe('Almost there. One more thing is needed under More.')
    expect(card()).toHaveTextContent('Fill in Model and budget. It is under More.')
    expect(field('model.baseUrl')).toBeNull()
    fireEvent.click(within(card()).getByRole('button', { name: 'Open More' }))
    expect(field('model.baseUrl')).not.toBeNull()
    expect(field('secrets.modelKeyFile')).not.toBeNull()
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0)
  })

  it('ready: the one button is Sign in, with one line that says to approve as the bot account', async () => {
    current = READY()
    await openPage()
    expect(status()).toBe('Saved. Next: sign in as the bot.')
    expect(primary()).toEqual(['Sign in as the bot'])
    expect(screen.getByText('You then open a sign-in tab. Approve there as the bot account, not as yourself.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('Sign in sends the page header and opens nothing: the tab is a link the operator clicks, with no way back, and the page is signed in once the server says so', async () => {
    current = READY()
    await openPage()
    answers[`POST /api/harnesses/${ID}/door/consent`] = () => {
      current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
      return { status: 202, body: current.colibri.consent }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Sign in as the bot' }))
    await waitFor(() => expect(status()).toBe('Waiting for you to approve in the sign-in tab…'))
    expect(sent).toEqual([{ url: `/api/harnesses/${ID}/door/consent`, method: 'POST', headers: pageHeader, body: undefined }])
    expect(primary()).toEqual(['Cancel'])
    const tab = screen.getByRole('link', { name: 'Open the sign-in tab' })
    expect([tab.getAttribute('href'), tab.getAttribute('target'), tab.getAttribute('rel')]).toEqual([CONSENT_PAGE, '_blank', 'noopener noreferrer'])
    expect(screen.getAllByRole('link')).toHaveLength(1)
    // The address is where the link goes, and is not written on the page.
    expect(document.body.textContent).not.toContain('request_uri')
    current = SIGNED_IN({ consent: { state: 'stored', startedAt: '2026-11-16T12:00:00.000Z', endedAt: '2026-11-16T12:00:30.000Z' } })
    await waitFor(() => expect(status()).toBe('Signed in as the bot. Ready to start.'), { timeout: SIGN_IN_POLL_MS + 2000 })
    expect(primary()).toEqual(['Start'])
    // Settled: it is not asked about again.
    const asked = asks.filter((u) => u.endsWith('/door/consent')).length
    await wait(SIGN_IN_POLL_MS + 300)
    expect(asks.filter((u) => u.endsWith('/door/consent')).length).toBe(asked)
    // Neither the answer to the click nor any answer to the asking opened a tab or moved this one.
    expect(opened).toEqual([])
    expect(window.location.href).not.toContain('pds.example.com')
  })

  it('while a sign-in waits the link and Cancel stay, the three fields are locked with one line that says why, and a change under More waits for it', async () => {
    current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
    await openPage()
    for (const name of ['colibri.did', 'colibri.space']) expect(field(name).matches(':disabled'), name).toBe(true)
    expect(screen.getByText('Who can approve').closest('label')!.querySelector('input')!.matches(':disabled')).toBe(true)
    expect(screen.getByText('Finish or cancel the sign-in to change these.')).toBeInTheDocument()
    // A change under More: the link and Cancel are still there, and Save is not offered until the sign-in is settled.
    openMore()
    openSection('Model and budget')
    fireEvent.change(field('model.id'), { target: { value: 'other/model' } })
    expect(status()).toBe('Finish or cancel the sign-in, then save your changes.')
    expect(screen.getByRole('link', { name: 'Open the sign-in tab' })).toHaveAttribute('href', CONSENT_PAGE)
    expect(primary()).toEqual(['Cancel'])
    answers[`DELETE /api/harnesses/${ID}/door/consent`] = () => {
      current = READY({ consent: { state: 'cancelled', startedAt: '2026-11-16T12:00:00.000Z' } })
      return { status: 200, body: current.colibri.consent }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(primary()).toEqual(['Save']))
    expect(field('colibri.did').matches(':disabled')).toBe(false)
    expect(field('model.id').value).toBe('other/model')
    expect(screen.queryByText('Finish or cancel the sign-in to change these.')).toBeNull()
  })

  it('a tab that is looked at again while an answer is still out does not ask a second time over it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const key = `GET /api/harnesses/${ID}/door/consent`
      const consentAsks = () => asks.filter((u) => u.endsWith('/door/consent')).length
      current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
      await openPage()
      delays[key] = SIGN_IN_POLL_MS * 4
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS + 100) })
      expect(consentAsks()).toBe(1)
      // Hidden and seen again, twice, with that answer still out.
      for (let i = 0; i < 2; i++) {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(100) })
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(100) })
      }
      expect([consentAsks(), atOnce[key]]).toEqual([1, 1])
      // Once it has come, the asking goes on as before.
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 8) })
      expect(consentAsks()).toBeGreaterThan(1)
      expect(atOnce[key]).toBe(1)
    } finally { vi.useRealTimers() }
  })

  it('nothing the page says outside More uses another word for the bot account, the channel or who can approve, in any state and for any word', async () => {
    const states: Array<() => ReturnType<typeof page>> = [
      NEW, NEEDS_MODEL, () => READY(), () => SIGNED_IN(), () => SIGNED_IN({ status: RUNNING, room: LIVE }), () => SIGNED_IN({ status: RUNNING, room: { ...LIVE, waitingForAgent: true } }),
      () => READY({ consent: { state: 'waiting', url: CONSENT_PAGE } }), () => READY({ consent: { state: 'waiting', url: 'http://plain.example.com/' } }),
      ...[...START_REFUSALS, ...START_WARNINGS].map((code) => () => SIGNED_IN({ dryRun: { at: '2026-11-16T12:01:00.000Z', result: 'not-ready', lines: [`${code}: ${colibriPageGuidance(code)}`, LAUNCHER_REFUSED] } })),
      ...START_WARNINGS.map((code) => () => SIGNED_IN({ status: RUNNING, room: { ...LIVE, warned: [{ code, guidance: colibriPageGuidance(code) }] } })),
      ...Object.entries(CONSENT_GUIDANCE).map(([code, guidance]) => () => READY({ consent: { state: 'failed', code, guidance } })),
    ]
    for (const state of states) {
      cleanup()
      current = state()
      await openPage()
      expect(said().match(banned)?.[0], said()).toBeUndefined()
      expect(said().match(/\bDIDs?\b|at:space/)?.[0], said()).toBeUndefined()
    }
    expect(states.length).toBeGreaterThan(40)
  })

  it('an address for the sign-in tab that is not https is never a link: a plain card says so, and nothing is opened', async () => {
    // An address with a sign-in of its own in it, put together here so that none is written in this file.
    const withSignIn = Object.assign(new URL('https://pds.example.com/'), { username: 'someone', password: 'made-up' }).href
    expect(withSignIn).toContain('@pds.example.com')
    for (const url of ['javascript:alert(1)', 'http://pds.example.com/oauth/authorize', 'data:text/html,x', withSignIn, 'not an address', '']) expect(signInAddress(url), url).toBeUndefined()
    expect(signInAddress(CONSENT_PAGE)).toBe(CONSENT_PAGE)
    for (const url of ['javascript:alert(1)', 'http://pds.example.com/oauth/authorize']) {
      cleanup()
      current = READY({ consent: { state: 'waiting', url, startedAt: '2026-11-16T12:00:00.000Z' } })
      await openPage()
      expect(screen.queryByRole('link')).toBeNull()
      expect(document.querySelector('a')).toBeNull()
      expect(card()).toHaveTextContent('The sign-in tab cannot be opened')
      expect(card()).toHaveTextContent('Cancel, then sign in again.')
      expect(primary()).toEqual(['Cancel'])
      expect(document.body.innerHTML).not.toContain('javascript:')
    }
    expect(opened).toEqual([])
  })

  it('the settled server state always wins, however long an answer takes: a sign-in that is gone again is not shown as signed in', async () => {
    current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
    delays[`GET /api/harnesses/${ID}/door/consent`] = 40
    delays[`GET /api/harnesses/${ID}/door/colibri`] = 40
    await openPage()
    current = SIGNED_IN({ consent: { state: 'stored', startedAt: '2026-11-16T12:00:00.000Z', endedAt: '2026-11-16T12:00:30.000Z' } })
    await waitFor(() => expect(status()).toBe('Signed in as the bot. Ready to start.'), { timeout: SIGN_IN_POLL_MS + 2000 })
    // Signed out somewhere else: the page's next look at the server says so, and the page says what the server says.
    current = READY()
    await waitFor(() => expect(status()).toBe('Saved. Next: sign in as the bot.'), { timeout: 8000 })
    expect(primary()).toEqual(['Sign in as the bot'])
  })

  it('asks about a waiting sign-in one request at a time, later after each answer that does not come, and not while the tab is hidden', async () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(signInPollMs)).toEqual([SIGN_IN_POLL_MS, 2 * SIGN_IN_POLL_MS, 4 * SIGN_IN_POLL_MS, 8 * SIGN_IN_POLL_MS, SIGN_IN_POLL_MAX_MS, SIGN_IN_POLL_MAX_MS, SIGN_IN_POLL_MAX_MS])
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const consentAsks = () => asks.filter((u) => u.endsWith('/door/consent')).length
      current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
      await openPage()
      // An answer slower than the interval: the next is not asked for until it has come.
      delays[`GET /api/harnesses/${ID}/door/consent`] = SIGN_IN_POLL_MS * 3
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 9) })
      expect(atOnce[`GET /api/harnesses/${ID}/door/consent`]).toBe(1)
      expect(consentAsks()).toBeLessThanOrEqual(3)
      delays = {}
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 3) })

      // Answers that fail: each wait is twice the one before.
      answers[`GET /api/harnesses/${ID}/door/consent`] = { status: 500, body: { error: 'down' } }
      const before = consentAsks()
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 15) })
      // 2s, then 4s, then 8s after the first failure: four asks in thirty seconds, where a steady 2s would be fifteen.
      expect(consentAsks() - before).toBeLessThanOrEqual(5)
      expect(consentAsks() - before).toBeGreaterThanOrEqual(3)
      delete answers[`GET /api/harnesses/${ID}/door/consent`]
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MAX_MS + SIGN_IN_POLL_MS) })

      // Hidden: nothing is asked. Seen again: asked at once.
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MAX_MS) })
      const hidden = consentAsks()
      await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 6) })
      expect(consentAsks()).toBe(hidden)
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(50) })
      expect(consentAsks()).toBe(hidden + 1)
    } finally { vi.useRealTimers() }
  })

  it('waiting: Cancel sends the page header, and a page that is left stops asking', async () => {
    current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
    const drawn = await openPage()
    expect(status()).toBe('Waiting for you to approve in the sign-in tab…')
    await waitFor(() => expect(asks.filter((u) => u.endsWith('/door/consent')).length).toBeGreaterThan(0), { timeout: SIGN_IN_POLL_MS + 2000 })
    answers[`DELETE /api/harnesses/${ID}/door/consent`] = () => {
      current = READY({ consent: { state: 'cancelled', startedAt: '2026-11-16T12:00:00.000Z' } })
      return { status: 200, body: current.colibri.consent }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(status()).toBe('The sign-in was cancelled. Next: sign in as the bot.'))
    expect(sent).toEqual([{ url: `/api/harnesses/${ID}/door/consent`, method: 'DELETE', headers: pageHeader, body: undefined }])

    // Waiting again, then left: nothing is asked after that.
    cleanup()
    current = READY({ consent: { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z' } })
    const second = await openPage()
    void drawn
    second.unmount()
    const before = asks.length
    await wait(SIGN_IN_POLL_MS + 400)
    expect(asks.length).toBe(before)
  })

  it.each([
    ['wrong-account', 'That was another account, not the bot'],
    ['timed-out', 'The sign-in did not go through'],
    ['denied', 'The sign-in did not go through'],
    ['server-not-found', 'The sign-in did not go through'],
  ] as const)('a sign-in that failed with "%s" is one card with the route\'s own sentence, and Sign in is still the next step', async (code, title) => {
    current = READY({ consent: { state: code === 'timed-out' ? 'timed-out' : 'failed', code, guidance: CONSENT_GUIDANCE[code], startedAt: '2026-11-16T12:00:00.000Z' } })
    await openPage()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(within(card()).getByRole('heading')).toHaveTextContent(title)
    expect(card()).toHaveTextContent(CONSENT_GUIDANCE[code])
    expect(primary()).toEqual(['Sign in as the bot'])
  })

  it('signed in: the one button is Start, and Remove says to sign the bot out first', async () => {
    current = SIGNED_IN()
    await openPage()
    expect(status()).toBe('Signed in as the bot. Ready to start.')
    expect(primary()).toEqual(['Start'])
    openMore()
    openSection('Sign out or remove')
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled()
    expect(screen.getByText(/Sign the bot out first\. Removing it now would leave the sign-in good at the bot account's server/)).toBeInTheDocument()
    expect(sent).toEqual([])
  })

  it.each(['no-approver-heard', 'old-client', 'locked'] as const)('a start refused with "%s" is one card with that word\'s sentence, and none of the launcher\'s lines', async (code) => {
    current = SIGNED_IN()
    await openPage()
    answers[`POST /api/harnesses/${ID}/start`] = () => {
      current = SIGNED_IN({ dryRun: { at: '2026-11-16T12:01:00.000Z', result: 'not-ready', lines: [`${code}: ${COLIBRI_GUIDANCE[code]}`, LAUNCHER_REFUSED] } })
      return { status: 422, body: { error: 'Not started. The dry run did not end "ready to start"', details: [`FAIL  the grant at /data/door-agents/${ID}/secrets/grant code=${code}`, 'RESULT: not ready'] } }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(card()).toHaveTextContent(COLIBRI_GUIDANCE[code]))
    expect(sent).toEqual([{ url: `/api/harnesses/${ID}/start`, method: 'POST', headers: {}, body: undefined }])
    expect(within(card()).getByRole('heading')).toHaveTextContent('It did not start')
    // The route's one general line is not counted as a thing to do.
    expect(card()).not.toHaveTextContent('comes after this')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(document.body.textContent).not.toMatch(/secrets\/grant|FAIL|RESULT:/)
  })

  it('a dry run line with no word the page knows is shown as the one line the route gives', async () => {
    current = SIGNED_IN({ dryRun: { at: '2026-11-16T12:01:00.000Z', result: 'not-ready', lines: [LAUNCHER_REFUSED] } })
    await openPage()
    expect(card()).toHaveTextContent(LAUNCHER_REFUSED)
    expect(dryRunLine('made-up-word: do something')).toEqual({ text: 'made-up-word: do something' })
    expect(dryRunLine(`scope: ${COLIBRI_GUIDANCE.scope}`)).toEqual({ code: 'scope', text: COLIBRI_GUIDANCE.scope })
    // Every word of the launcher's is one the page knows.
    for (const word of [...START_REFUSALS, ...START_WARNINGS]) expect(dryRunLine(`${word}: x`).code).toBe(word)
  })

  it('with several refusals the card shows the one to act on first: the sign-in, then the channel listing the bot, then who can approve, then the rest', async () => {
    const line = (code: Parameters<typeof colibriPageGuidance>[0]) => `${code}: ${colibriPageGuidance(code)}`
    current = SIGNED_IN({ dryRun: { at: '2026-11-16T12:01:00.000Z', result: 'not-ready', lines: [LAUNCHER_REFUSED, line('failed'), line('no-approver-heard'), line('not-listed'), line('no-grant')] } })
    await openPage()
    expect(card()).toHaveTextContent('Sign in as the bot first: use "Sign in as the bot" on this page, then start again.')
    expect(card()).not.toHaveTextContent('consent command')
    expect(card()).toHaveTextContent('3 more things come after this.')
    const codes = (...given: Array<string | undefined>) => inOrder(given.map((code) => ({ code: code as never }))).map((l) => l.code)
    expect(codes(undefined, 'failed', 'members-unread', 'no-approver-heard', 'not-listed', 'scope', 'no-grant')).toEqual(['no-grant', 'scope', 'not-listed', 'no-approver-heard', 'members-unread', 'failed', undefined])
    // Words of the same rank keep the order they were given in.
    expect(codes('stopped-early', 'failed')).toEqual(['stopped-early', 'failed'])
  })

  it('a door that waits for the agent to join says so, and says what is said meanwhile is kept for it', async () => {
    current = SIGNED_IN({ status: RUNNING, room: { ...LIVE, waitingForAgent: true } })
    await openPage()
    expect(status()).toBe('Starting. Waiting for the agent to join; it reads the channel once it has.')
    expect(screen.getByText('What it can hear').parentElement).toHaveTextContent('What is said meanwhile waits in the channel and reaches it once it has.')
  })

  it('a start the room refused after the dry run is one card with the word\'s sentence', async () => {
    current = SIGNED_IN({ room: { ...LIVE, state: 'closed', refused: { code: 'not-listed', guidance: COLIBRI_GUIDANCE['not-listed'] } } })
    await openPage()
    expect(within(card()).getByRole('heading')).toHaveTextContent('The last start was refused')
    expect(card()).toHaveTextContent(COLIBRI_GUIDANCE['not-listed'])
    expect(primary()).toEqual(['Start'])
  })

  it('running: the one button is Stop, asked about first, and one card says what it can and cannot hear', async () => {
    current = SIGNED_IN({
      status: RUNNING,
      room: { ...LIVE, unheard: { ...LIVE.unheard, count: 1, mayAnswer: 1, notListed: 1 }, warned: [{ code: 'warn-approvers-unheard', guidance: COLIBRI_GUIDANCE['warn-approvers-unheard'] }] },
    })
    await openPage()
    expect(status()).toMatch(/^Running since /)
    expect(primary()).toEqual(['Stop'])
    expect(screen.queryByRole('alert')).toBeNull()
    const hearing = screen.getByText('What it can hear').parentElement as HTMLElement
    expect(hearing).toHaveTextContent('The 1 person you listed, when they mention it.')
    expect(hearing).toHaveTextContent('1 person you listed, 1 of whom can approve. Everyone else is ignored.')
    expect(hearing).toHaveTextContent(COLIBRI_GUIDANCE['warn-approvers-unheard'])
    // No account is named in it.
    expect(hearing.textContent).not.toContain('did:')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(sent).toEqual([])
    confirm('Stop')
    await waitFor(() => expect(sent).toEqual([{ url: `/api/harnesses/${ID}/stop`, method: 'POST', headers: {}, body: undefined }]))
  })

  it('Sign out is under More, asked about first, and sends the page header', async () => {
    current = SIGNED_IN()
    await openPage()
    expect(screen.queryByRole('button', { name: 'Sign the bot out' })).toBeNull()
    openMore()
    openSection('Sign out or remove')
    fireEvent.click(screen.getByRole('button', { name: 'Sign the bot out' }))
    expect(sent).toEqual([])
    answers[`POST /api/harnesses/${ID}/door/revoke`] = () => { current = READY(); return { status: 200, body: { outcome: 'revoked', signedIn: false } } }
    confirm('Sign out')
    await waitFor(() => expect(status()).toBe('Saved. Next: sign in as the bot.'))
    expect(sent).toEqual([{ url: `/api/harnesses/${ID}/door/revoke`, method: 'POST', headers: { 'Content-Type': 'application/json', ...pageHeader }, body: {} }])
  })

  it('a sign-out that cannot be ended from here says so with the route\'s sentence, and offers to clear it here, asked about first', async () => {
    current = SIGNED_IN()
    await openPage()
    openMore()
    openSection('Sign out or remove')
    answers[`POST /api/harnesses/${ID}/door/revoke`] = { status: 409, body: { error: REVOKE_GUIDANCE['grant-unreadable'], outcome: 'failed', code: 'grant-unreadable', guidance: REVOKE_GUIDANCE['grant-unreadable'], localClearing: true, signedIn: true } }
    fireEvent.click(screen.getByRole('button', { name: 'Sign the bot out' }))
    confirm('Sign out')
    await waitFor(() => expect(card()).toHaveTextContent(REVOKE_GUIDANCE['grant-unreadable']))
    answers[`POST /api/harnesses/${ID}/door/revoke`] = () => { current = READY(); return { status: 200, body: { outcome: 'cleared', signedIn: false, note: CLEARED_NOT_ENDED } } }
    fireEvent.click(within(card()).getByRole('button', { name: 'Clear the sign-in here' }))
    expect(sent).toHaveLength(1)
    confirm('Clear')
    await waitFor(() => expect(card()).toHaveTextContent(CLEARED_NOT_ENDED))
    expect(sent[1]).toEqual({ url: `/api/harnesses/${ID}/door/revoke`, method: 'POST', headers: { 'Content-Type': 'application/json', ...pageHeader }, body: { local: true } })
  })

  it('Remove is under More, asked about first, and goes back to the fleet; a refusal is shown as the route says it', async () => {
    current = READY()
    await openPage()
    openMore()
    openSection('Sign out or remove')
    answers[`DELETE /api/harnesses/${ID}`] = { status: 409, body: { error: 'Not removed. A sign-in as the bot is still stored for this agent' } }
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(sent).toEqual([])
    confirm('Remove')
    await waitFor(() => expect(card()).toHaveTextContent('Not removed. A sign-in as the bot is still stored for this agent'))
    delete answers[`DELETE /api/harnesses/${ID}`]
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    confirm('Remove')
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/harnesses'))
    expect(sent.map((s) => [s.method, s.url, s.headers])).toEqual([['DELETE', `/api/harnesses/${ID}`, {}], ['DELETE', `/api/harnesses/${ID}`, {}]])
  })

  it('renders nothing that looks like a secret, in any state, with More and every part of it open', async () => {
    const states = [NEW(), NEEDS_MODEL(), READY({ consent: { state: 'waiting', url: CONSENT_PAGE } }), SIGNED_IN(), SIGNED_IN({ status: RUNNING, room: LIVE })]
    for (const state of states) {
      current = state
      await openPage()
      openMore()
      const parts = [...document.querySelectorAll('details details summary')].map((summary) => summary.textContent ?? '')
      expect(parts).toEqual(['Model and budget', 'Who else it hears', 'Persona', 'Tools', 'Details', 'Log', 'Receipts', 'Run it under a supervisor', 'Sign out or remove'])
      for (const part of parts) openSection(part)
      await wait(20)
      expect(field('model.baseUrl')).not.toBeNull()
      const text = document.body.textContent ?? ''
      for (const secretish of [/eyJ[A-Za-z0-9_-]{8,}/, /request_uri/, /secrets\/(grant|dpop)/, /dpop/i, /Bearer /, /-----BEGIN/, /sk-[A-Za-z0-9]{8,}/]) expect(text).not.toMatch(secretish)
      expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0)
      cleanup()
    }
  })

  it('with Colibri switched off the page says so in the route\'s sentence, shows no field, and can still remove the agent', async () => {
    answers[`GET /api/harnesses/${ID}/door/colibri`] = { status: 409, body: { error: COLIBRI_OFF } }
    await act(async () => { render(<ColibriAgentPage harness={ROW as never} />) })
    await waitFor(() => expect(status()).toBe(COLIBRI_OFF))
    expect(document.querySelectorAll('input')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    confirm('Remove')
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/harnesses'))
  })
})
