// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { GET } from './route'

const harness = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/services', () => ({ services: { harness } }))
vi.mock('@/lib/agent-identity', () => ({ agentDataDirForId: () => '/synthetic/agent' }))
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))

const SERVER = '100000000000000001'
const BOT = '100000000000000002'
const OPS = '100000000000000003'
const TEAM = '100000000000000004'
const BOT_ROLE = '100000000000000005'
const CATEGORY = '100000000000000006'
const GENERAL = '100000000000000007'
const HIDDEN = '100000000000000008'
const FORUM = '100000000000000009'
const MEDIA = '100000000000000010'
const ANNOUNCE = '100000000000000011'
const VOICE = '100000000000000012'
const TOKEN = 'synthetic-auth-value'
const VIEW = '1024'
const NONE = '0'

const overwrite = (id: string, type: number, allow = NONE, deny = NONE) => ({ id, type, allow, deny })
const category = { id: CATEGORY, type: 4, name: 'Projects', position: 0, permission_overwrites: [] }
const text = { id: GENERAL, type: 0, name: 'general', position: 1, parent_id: CATEGORY, permission_overwrites: [] }
const roles = [
  { id: SERVER, name: '@everyone', position: 0, permissions: VIEW },
  { id: TEAM, name: 'team-role', position: 1, permissions: NONE },
  { id: OPS, name: 'ops-role', position: 2, permissions: NONE },
  { id: BOT_ROLE, name: 'bot-role', position: 3, permissions: NONE, tags: { bot_id: BOT } },
]

const guild = `/guilds/${SERVER}`
const fetchMock = vi.fn<typeof fetch>()
function respond(overrides: Record<string, unknown> = {}) {
  const bodies: Record<string, unknown> = {
    '/users/@me': { id: BOT },
    '/users/@me/guilds': [{ id: SERVER, name: 'Example guild' }],
    [`${guild}/channels`]: [text],
    [`${guild}/roles`]: roles,
    [`${guild}/members/${BOT}`]: { roles: [OPS, TEAM] },
    ...overrides,
  }
  fetchMock.mockImplementation(async url => {
    const path = String(url).replace('https://discord.com/api/v10', '')
    expect(path in bodies).toBe(true)
    const value = bodies[path]
    return value instanceof Response ? value : Response.json(value)
  })
}

function request(id = 'h_alpha') {
  return new Request(`http://localhost/api/surfaces/discord/channels?harnessId=${encodeURIComponent(id)}`)
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  harness.get.mockReturnValue({ id: 'h_alpha' })
  vi.mocked(readFile).mockResolvedValue(`DISCORD_BOT_TOKEN="${TOKEN}"\n`)
  respond()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Discord discovery route', () => {
  it('rejects invalid or unlisted harnesses without reading credentials', async () => {
    expect((await GET(request('../outside'))).status).toBe(400)
    expect(harness.get).not.toHaveBeenCalled()
    harness.get.mockReturnValue(undefined)
    expect((await GET(request())).status).toBe(404)
    expect(readFile).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('requires the agent token in its env file', async () => {
    vi.mocked(readFile).mockResolvedValue('OTHER=example\n')
    expect((await GET(new Request(request().url + `&token=${TOKEN}`))).status).toBe(400)
    expect(readFile).toHaveBeenCalledWith('/synthetic/agent/.env', 'utf-8')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns visible channels and categories, excludes unrelated channel types and bot roles', async () => {
    respond({ [`${guild}/channels`]: [
      { ...text, id: VOICE, type: 2 },
      { ...text, id: MEDIA, type: 16, name: 'media', position: 3 },
      { ...text, id: FORUM, type: 15, name: 'forum', position: 2 },
      { ...text, id: ANNOUNCE, type: 5, name: 'news', position: 4 },
      text, category,
    ] })
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const data = await response.json()
    expect(data.channels.map((ch: { id: string }) => ch.id)).toEqual([CATEGORY, GENERAL, FORUM, MEDIA, ANNOUNCE])
    expect(data.channels[0].name).toBe('Example guild / [Category] Projects')
    expect(data.channels[1].name).toBe('Example guild / #general')
    expect(data.roles).toEqual([
      { id: OPS, name: 'Example guild / @ops-role' },
      { id: TEAM, name: 'Example guild / @team-role' },
    ])
    expect(JSON.stringify(data)).not.toContain(TOKEN)
    for (const [url, options] of fetchMock.mock.calls) {
      expect(url).toMatch(/^https:\/\/discord\.com\/api\/v10\//)
      expect(options).toMatchObject({ headers: { Authorization: `Bot ${TOKEN}` }, redirect: 'error' })
    }
  })

  it('keeps names distinct across guilds and sorts guilds by name', async () => {
    const second = '100000000000000013'
    respond({
      '/users/@me/guilds': [{ id: SERVER, name: 'Example guild' }, { id: second, name: 'Another guild' }],
      [`/guilds/${second}/channels`]: [{ ...text, id: MEDIA }],
      [`/guilds/${second}/roles`]: [{ ...roles[0], id: second }],
      [`/guilds/${second}/members/${BOT}`]: { roles: [] },
    })
    const data = await (await GET(request())).json()
    expect(data.channels.map((channel: { name: string }) => channel.name))
      .toEqual(['Another guild / #general', 'Example guild / #general'])
  })

  it('aggregates role overwrites and applies the member overwrite last', async () => {
    respond({ [`${guild}/channels`]: [
      { ...category, permission_overwrites: [overwrite(SERVER, 0, NONE, VIEW)] },
      { ...text, permission_overwrites: [
        overwrite(SERVER, 0, NONE, VIEW), overwrite(OPS, 0, NONE, VIEW), overwrite(TEAM, 0, VIEW),
      ] },
      { ...text, id: HIDDEN, permission_overwrites: [overwrite(BOT, 1, NONE, VIEW)] },
      { ...text, id: FORUM, permission_overwrites: [overwrite(SERVER, 0, NONE, VIEW), overwrite(BOT, 1, VIEW)] },
    ] })
    const data = await (await GET(request())).json()
    expect(data.channels.map((ch: { id: string }) => ch.id)).toEqual([GENERAL, FORUM])
  })

  it('honors base role grants, and an administrator bypasses channel denies', async () => {
    respond({
      [`${guild}/roles`]: roles.map(role => ({ ...role, permissions: role.id === OPS ? '8' : NONE })),
      [`${guild}/channels`]: [{ ...text, permission_overwrites: [overwrite(BOT, 1, NONE, VIEW)] }],
    })
    expect((await (await GET(request())).json()).channels).toHaveLength(1)
    respond({ [`${guild}/roles`]: roles.map(role => ({ ...role, permissions: role.id === OPS ? VIEW : NONE })) })
    expect((await (await GET(request())).json()).channels).toHaveLength(1)
  })

  it.each([CATEGORY, GENERAL, '#general', '*'])('marks ignored channels, including %s', async ignored => {
    vi.mocked(readFile).mockResolvedValue(`DISCORD_BOT_TOKEN=${TOKEN}\nDISCORD_IGNORED_CHANNELS=${ignored}\n`)
    respond({ [`${guild}/channels`]: [category, text] })
    const response = await GET(request())
    const data = await response.json()
    expect(data.channels).toMatchObject([
      { id: CATEGORY, ignored: [CATEGORY, '*'].includes(ignored) },
      { id: GENERAL, ignored: true },
    ])
  })

  it('stops on rate limiting, cancels in-flight work, and never returns an upstream body', async () => {
    respond({
      '/users/@me/guilds': [{ id: SERVER, name: 'Example guild' }, { id: GENERAL, name: 'Other guild' }],
      [`${guild}/channels`]: new Response(TOKEN, { status: 429 }),
    })
    const response = await GET(request())
    expect(response.status).toBe(429)
    expect(await response.text()).not.toContain(TOKEN)
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes(`/guilds/${GENERAL}`))).toBe(true)
    expect(fetchMock.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
  })

  it('uses a five-second request timeout and aborts in-flight fetches on the overall deadline', async () => {
    const deadline = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const signals = vi.spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms => ms === 15_000 ? deadline.signal : timeout(ms))
    fetchMock.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
    const responsePromise = GET(request())
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(signals).toHaveBeenCalledWith(5_000)
    deadline.abort(new DOMException('deadline', 'TimeoutError'))
    expect((await responsePromise).status).toBe(504)
  })
})
