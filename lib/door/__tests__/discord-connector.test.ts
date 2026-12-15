// @vitest-environment node
//
// The Discord connector on its own, against the fake Discord: what it turns
// a gateway message into, how it posts, and how it copes with rate limits and
// a gateway that drops. Loopback only: the tripwire is armed and must record
// nothing.
import { afterEach, describe, expect, it } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../conformance/guards/tripwire.ts'
import type { ConnectorEvent, ConnectorInbound, SurfaceConnector } from '../connector.ts'
import { chunk, createDiscordConnector, DISCORD_API, INTENTS, type DiscordOptions } from '../connectors/discord.ts'
import { IDS, startDiscordRig } from '../testing/discord-rig.ts'
import { assertFakeDiscord, fakeDiscordToken, startFakeDiscord, type FakeDiscord } from '../testing/fake-discord.ts'

armTripwire()

type Seen = ConnectorEvent
interface Bench { fake: FakeDiscord; connector: SurfaceConnector; events: Seen[]; logs: string[]; fatal: number[] }
let bench: Bench | undefined
afterEach(async () => {
  await bench?.connector.close()
  await bench?.fake.close()
  bench = undefined
  expect(tripwireAttempts()).toEqual([])
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!what() && Date.now() < end) await sleep(5)
  expect(what()).toBe(true)
}

async function start(opts: Partial<DiscordOptions> & { heartbeatMs?: number; connect?: boolean } = {}): Promise<Bench> {
  const { heartbeatMs, connect = true, ...connectorOpts } = opts
  const fake = await startFakeDiscord({ heartbeatMs })
  assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
  fake.addChannel({ id: IDS.home })
  fake.addChannel({ id: IDS.thread, type: 11, parent: IDS.home })
  const b: Bench = { fake, events: [], logs: [], fatal: [], connector: undefined as never }
  b.connector = createDiscordConnector({
    apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, sendScope: [IDS.home], guildId: IDS.guild,
    log: (l) => b.logs.push(l), onFatal: (code) => b.fatal.push(code),
    reconnect: { firstMs: 5, maxMs: 20 }, readyTimeoutMs: 1500, maxRateLimitWaitMs: 300, ...connectorOpts,
  })
  b.connector.onEvent((e) => b.events.push(e))
  bench = b
  if (connect) await b.connector.connect({ token: fake.token })
  return b
}
const home = { id: IDS.home, kind: 'channel' as const }
const inbound = (b: Bench): ConnectorInbound[] => b.events.filter((e): e is ConnectorInbound => e.kind === 'inbound')

describe('fake Discord: it has to prove it is a fake', () => {
  const nonce = '0badf00d'
  const good = { apiBase: 'http://127.0.0.1:1/api/v10', gatewayUrl: 'ws://127.0.0.1:1/gateway', token: fakeDiscordToken(nonce), nonce }
  // Built here, not written down, so the repo's secret scanner has nothing to stop on.
  const realLooking = ['M'.repeat(26), 'abcdef', 'x'.repeat(30)].join('.')

  it('accepts the fake on loopback with this run\'s token and a clean environment', () => {
    expect(() => assertFakeDiscord(good, {})).not.toThrow()
  })

  it.each([
    ['the real REST host', { apiBase: DISCORD_API }, /real Discord host \(discord\.com\)/],
    ['the real gateway host', { gatewayUrl: 'wss://gateway.discord.gg' }, /real Discord host \(gateway\.discord\.gg\)/],
    ['a host that is not this machine', { apiBase: 'http://192.0.2.7/api/v10' }, /not on this machine/],
    ['a name that only looks local', { gatewayUrl: 'ws://localhost.example.com/gateway' }, /not on this machine/],
    ['something that is not a URL', { apiBase: 'discord' }, /not a URL/],
    ['a token from another run', { token: fakeDiscordToken('deadbeef') }, /not the fake token/],
    ['a real-looking token', { token: realLooking }, /not the fake token/],
  ])('refuses %s', (_name, patch, why) => {
    expect(() => assertFakeDiscord({ ...good, ...patch }, {})).toThrow(/^REFUSING TO RUN: F7 /)
    expect(() => assertFakeDiscord({ ...good, ...patch }, {})).toThrow(why)
  })

  it.each([
    ['a bot token variable', { DISCORD_BOT_TOKEN: 'x' }, 'DISCORD_BOT_TOKEN'],
    ['the launcher\'s token file variable', { SMLAB_DISCORD_TOKEN_FILE: '/somewhere' }, 'SMLAB_DISCORD_TOKEN_FILE'],
    ['the launcher\'s model key file variable', { SMLAB_MODEL_KEY_FILE: '/somewhere' }, 'SMLAB_MODEL_KEY_FILE'],
    ['a token-shaped value under any name', { HARMLESS: realLooking }, 'HARMLESS'],
  ])('refuses an environment that holds %s, and never prints the value', (_name, env, named) => {
    let message = ''
    try { assertFakeDiscord(good, env) } catch (err) { message = (err as Error).message }
    expect(message).toMatch(/^REFUSING TO RUN: F7 a real-looking Discord credential/)
    expect(message).toContain(named)
    for (const value of Object.values(env)) expect(message).not.toContain(value)
  })

  it('the rig does not start, and nothing connects, when the environment holds a real-looking token', async () => {
    const { policyFor, parseConfig } = await import('../../lab/pi-discord/config.ts')
    const { config } = parseConfig({
      agentId: 'pi-lab', discord: { guildId: IDS.guild, channelId: IDS.home, adminUserIds: [IDS.admin] },
      budget: { monthlyUsd: 1 }, model: { baseUrl: 'https://model.example/v1', id: 'm', usdPerMTokIn: 1, usdPerMTokOut: 1 },
    })
    await expect(startDiscordRig(policyFor(config!), { env: { DISCORD_TOKEN: realLooking } })).rejects.toThrow(/REFUSING TO RUN: F7/)
  })

  it('the fake refuses a bot that does not hold this run\'s token, on REST and on the gateway', async () => {
    const b = await start({ connect: false })
    await expect(b.connector.connect({ token: fakeDiscordToken('deadbeef') })).rejects.toThrow(/refused this bot \(close code 4004\)/)
    expect(b.fake.identifies).toEqual([])
    expect(b.fatal).toEqual([4004])
    // No retry after a refusal that cannot get better.
    await sleep(80)
    expect(b.fake.connections()).toBe(0)
    const viaRest = createDiscordConnector({ apiBase: b.fake.apiBase, sendScope: [IDS.home] })
    const err = await viaRest.connect({ token: realLooking }).catch((e: Error) => e)
    expect((err as Error).message).toBe('discord: GET failed with status 401')
    expect(b.fake.unauthorized).toBe(1)
    expect(JSON.stringify([b.logs, (err as Error).message])).not.toContain(realLooking)
  })
})

describe('Discord connector: what a message becomes', () => {
  it('a mention, a reply-ping and plain talk are told apart, with roles and a display name from the server', async () => {
    const b = await start()
    const self = b.fake.selfId
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member, name: 'mem', nick: 'Mem', roles: [IDS.role] }, content: `<@${self}> hi`, mentions: [self] })
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member, name: 'mem' }, content: 'replying', mentions: [self], replyTo: self })
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: '@everyone look', mentions: [] })
    b.fake.post({ channel: IDS.thread, guild: IDS.guild, author: { id: IDS.bot, bot: true }, content: `<@!${self}> beep`, mentions: [] })
    await until(() => inbound(b).length === 4)
    const [a, r, e, t] = inbound(b)
    expect(a).toMatchObject({
      surface: 'discord', room: { id: IDS.home, kind: 'channel' }, isDm: false, mention: true, inlineMention: true, replyToAgent: false,
      sender: { id: IDS.member, display: 'Mem', isBot: false, isSelf: false, roles: [IDS.role] },
    })
    expect(r).toMatchObject({ mention: true, inlineMention: false, replyToAgent: true, sender: { display: 'mem', roles: [] } })
    expect(e).toMatchObject({ mention: false, inlineMention: false, replyToAgent: false })
    expect(t).toMatchObject({ room: { id: IDS.thread, kind: 'thread', parentId: IDS.home }, inlineMention: true, sender: { isBot: true } })
  })

  it("the role Discord made for this bot counts as a mention of it; a namesake, another bot's role, or one in another server does not", async () => {
    const OTHER_GUILD = '7000000000000000009'
    const b = await start({ connect: false })
    const self = b.fake.selfId
    b.fake.addChannel({ id: '7100000000000000009', guild: OTHER_GUILD })
    b.fake.addRole({ id: '8500000000000000002', name: 'Agent', botId: self })
    b.fake.addRole({ id: '8500000000000000003', name: 'Agent' })
    b.fake.addRole({ id: '8500000000000000004', name: 'Agent', botId: IDS.bot })
    // Tagged with this bot's id but not managed. Discord should never send this; if it does, it is not the bot's role.
    b.fake.addRole({ id: '8500000000000000006', name: 'Agent', botId: self, managed: false })
    // This bot's own role, but in a server it was not started for: not learned.
    b.fake.addRole({ id: '8500000000000000005', name: 'Agent', botId: self, guild: OTHER_GUILD })
    await b.connector.connect({ token: b.fake.token })
    const ping = (role: string, guild: string = IDS.guild, channel: string = IDS.home): string =>
      b.fake.post({ channel, guild, author: { id: IDS.member }, content: `<@&${role}> hi`, roleMentions: [role] })
    ping('8500000000000000002')
    ping('8500000000000000003')
    ping('8500000000000000004')
    ping('8500000000000000005', OTHER_GUILD, '7100000000000000009')
    ping('8500000000000000006')
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: '@everyone hi', everyone: true })
    await until(() => inbound(b).length === 6)
    const [own, namesake, theirs, away, unmanaged, everyone] = inbound(b)
    expect(own).toMatchObject({ mention: true, inlineMention: true })
    expect(own).not.toHaveProperty('roleMention')
    expect(namesake).toMatchObject({ mention: false, inlineMention: false, roleMention: 'other' })
    expect(theirs).toMatchObject({ mention: false, inlineMention: false, roleMention: 'other' })
    expect(away).toMatchObject({ mention: false, inlineMention: false, roleMention: 'unlearned' })
    expect(everyone).toMatchObject({ mention: false, inlineMention: false })
    expect(everyone).not.toHaveProperty('roleMention')
    expect(unmanaged).toMatchObject({ mention: false, inlineMention: false, roleMention: 'other' })
    // Roles come with the GUILDS intent it already asks for. Nothing more is asked.
    expect(b.fake.identifies).toEqual([{ intents: INTENTS.GUILDS | INTENTS.GUILD_MESSAGES }])
  })

  it('joins, pins and other system messages are not messages', async () => {
    const b = await start()
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: '', type: 7 })
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'real' })
    await until(() => inbound(b).length === 1)
    expect(inbound(b)[0].text).toBe('real')
  })

  it('edits and deletes arrive as notices with ids only; the bot\'s own edits do not', async () => {
    const b = await start()
    b.fake.edit('555', IDS.home)
    b.fake.edit('556', IDS.home, { author: b.fake.selfId })
    b.fake.remove('555', IDS.home)
    await until(() => b.events.length === 2)
    expect(b.events).toEqual([
      { kind: 'notice', what: 'edit', surface: 'discord', room: IDS.home, messageId: '555' },
      { kind: 'notice', what: 'delete', surface: 'discord', room: IDS.home, messageId: '555' },
    ])
  })

  it('a message sent twice is passed on once', async () => {
    const b = await start()
    b.fake.post({ id: '777', channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'once' })
    b.fake.post({ id: '777', channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'once' })
    b.fake.post({ id: '778', channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'next' })
    await until(() => inbound(b).length === 2)
    expect(inbound(b).map((e) => e.messageId)).toEqual(['777', '778'])
  })
})

describe('Discord connector: answers to a request', () => {
  const reactions = (b: Bench) => b.events.filter((e) => e.kind === 'reaction')

  it('a reply carries the id of the message it answers, and nothing else does', async () => {
    const b = await start()
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.admin }, content: 'approve', replyToMessage: '5550001', mentions: [b.fake.selfId] })
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.admin }, content: 'approve' })
    // A message that points at another one without being a reply to it (a forward, say) is not one.
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.admin }, content: 'approve', replyToMessage: '5550001', type: 0 })
    await until(() => inbound(b).length === 3)
    expect(inbound(b).map((e) => e.replyTo)).toEqual(['5550001', undefined, undefined])
    expect(inbound(b)[0].sender).toMatchObject({ id: IDS.admin, isBot: false, isSelf: false })
  })

  it('reactions are only asked for when the connector is told to, and are passed on with who Discord says put them there', async () => {
    const quiet = await start()
    expect(quiet.fake.identifies[0].intents & INTENTS.GUILD_MESSAGE_REACTIONS).toBe(0)
    await quiet.connector.close()
    await quiet.fake.close()

    const b = await start({ reactions: true })
    expect(b.fake.identifies).toEqual([{ intents: INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.GUILD_MESSAGE_REACTIONS }])
    const on = { channel: IDS.home, guild: IDS.guild, messageId: '5550001' }
    b.fake.react({ ...on, author: { id: IDS.admin, nick: 'Root', roles: [IDS.role] }, emoji: '✅' })
    b.fake.react({ ...on, author: { id: IDS.bot, bot: true }, emoji: '✅' })
    b.fake.react({ ...on, author: { id: b.fake.selfId, bot: true }, emoji: '❌' })
    await until(() => reactions(b).length === 3)
    expect(reactions(b)).toEqual([
      { kind: 'reaction', surface: 'discord', room: IDS.home, messageId: '5550001', emoji: '✅', sender: { id: IDS.admin, display: 'Root', isBot: false, isSelf: false, roles: [IDS.role] } },
      { kind: 'reaction', surface: 'discord', room: IDS.home, messageId: '5550001', emoji: '✅', sender: { id: IDS.bot, display: IDS.bot, isBot: true, isSelf: false, roles: [] } },
      { kind: 'reaction', surface: 'discord', room: IDS.home, messageId: '5550001', emoji: '❌', sender: { id: b.fake.selfId, display: b.fake.selfId, isBot: true, isSelf: true, roles: [] } },
    ])
  })

  it('a reaction Discord says nothing about the sender of is not taken for a person\'s, and one from elsewhere is not passed on', async () => {
    const b = await start({ reactions: true })
    const on = { channel: IDS.home, guild: IDS.guild, messageId: '5550001' }
    b.fake.react({ ...on, author: { id: IDS.admin }, emoji: '✅', bare: true })
    b.fake.react({ ...on, guild: '7999999999999999999', author: { id: IDS.admin }, emoji: '✅' })
    b.fake.react({ channel: IDS.home, messageId: '5550001', author: { id: IDS.admin }, emoji: '✅' }) // no server: a direct message
    b.fake.react({ ...on, author: { id: IDS.admin }, emoji: '' })
    b.fake.react({ ...on, author: { id: IDS.member }, emoji: '✅' })
    await until(() => reactions(b).length === 2)
    await sleep(30)
    expect(reactions(b).map((e) => e.kind === 'reaction' && [e.sender.id, e.sender.isBot])).toEqual([[IDS.admin, true], [IDS.member, false]])
  })
})

describe('Discord connector: live roles for who may answer (priv.approver-roles)', () => {
  const who = (id: string) => ({ principal: { id, display: id, isBot: false, isSelf: false, roles: [] as string[] } })

  it('asked fresh, it reads the member\'s roles from the server now; otherwise it looks nothing up', async () => {
    const b = await start()
    b.fake.setMember({ id: IDS.member, roles: [IDS.role] })
    expect(await b.connector.facts(who(IDS.member))).toEqual({})
    expect(b.fake.requests.filter((r) => r.includes('/members/'))).toEqual([])
    expect(await b.connector.facts({ ...who(IDS.member), fresh: true })).toEqual({ rolesOf: { [IDS.member]: [IDS.role] } })
    expect(b.fake.requests).toContain(`GET /api/v10/guilds/${IDS.guild}/members/${IDS.member}`)
    // A role taken away shows at the next look-up.
    b.fake.setMember({ id: IDS.member, roles: [] })
    expect(await b.connector.facts({ ...who(IDS.member), fresh: true })).toEqual({ rolesOf: { [IDS.member]: [] } })
  })

  it('fails closed: a member who is not in the server, or a look-up that fails, gives no role', async () => {
    const b = await start()
    await expect(b.connector.facts({ ...who(IDS.stranger), fresh: true })).rejects.toThrow(/status 404/)
    b.fake.setMember({ id: IDS.member, roles: [IDS.role] })
    b.fake.failMembers(1, 403)
    await expect(b.connector.facts({ ...who(IDS.member), fresh: true })).rejects.toThrow(/status 403/)
  })

  it('with no server named, or an id that is not a Discord id, nothing is looked up and no role is given', async () => {
    const b = await start({ guildId: undefined })
    b.fake.setMember({ id: IDS.member, roles: [IDS.role] })
    expect(await b.connector.facts({ ...who(IDS.member), fresh: true })).toEqual({})
    await b.connector.close()
    await b.fake.close()
    const c = await start()
    expect(await c.connector.facts({ ...who(`webhook:${IDS.member}`), fresh: true })).toEqual({})
    expect(await c.connector.facts({ ...who('../../channels/1'), fresh: true })).toEqual({})
    expect(c.fake.requests.filter((r) => r.includes('/members/'))).toEqual([])
  })
})

describe('Discord connector: the gateway', () => {
  it('keeps the connection alive with heartbeats', async () => {
    const b = await start({ heartbeatMs: 20 })
    await until(() => b.fake.heartbeats >= 3)
  })

  it('a dropped connection is resumed, and what was said meanwhile arrives once', async () => {
    const b = await start()
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'before' })
    await until(() => inbound(b).length === 1)
    b.fake.drop(4000)
    b.fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: 'while down' })
    await until(() => b.fake.resumes === 1)
    await until(() => inbound(b).length === 2)
    await sleep(50)
    expect(inbound(b).map((e) => e.text)).toEqual(['before', 'while down'])
    expect(b.fake.identifies).toHaveLength(1)
    // And it can post again.
    await b.connector.send(home, { text: 'back' })
    expect(b.fake.posted).toHaveLength(1)
  })

  it('reconnects when Discord asks it to, and identifies afresh when the session is gone', async () => {
    const b = await start()
    b.fake.sendOp(7)
    await until(() => b.fake.resumes === 1)
    b.fake.sendOp(9, false)
    await until(() => b.fake.identifies.length === 2)
    expect(b.fatal).toEqual([])
  })

  it('a connection that stops answering heartbeats is given up on and replaced', async () => {
    const b = await start({ heartbeatMs: 25 })
    b.fake.muteHeartbeats(true)
    await until(() => b.fake.resumes >= 1)
    b.fake.muteHeartbeats(false)
    expect(b.logs.join('\n')).toContain('code 4902')
  })

  it('once closed it does not reconnect, and it does not post', async () => {
    const b = await start()
    await b.connector.close()
    await sleep(80)
    expect(b.fake.connections()).toBe(0)
    expect(b.fake.identifies).toHaveLength(1)
    await expect(b.connector.send(home, { text: 'x' })).rejects.toThrow(/not connected/)
  })

  it('a gateway that never says ready fails the connect, and the connector then gives up for good', async () => {
    const b = await start({ connect: false, readyTimeoutMs: 100 })
    b.fake.holdReady(true)
    await expect(b.connector.connect({ token: b.fake.token })).rejects.toThrow(/did not say ready in time/)
    await sleep(150)
    expect(b.fake.identifies).toHaveLength(1)
    await expect(b.connector.send(home, { text: 'x' })).rejects.toThrow(/not connected/)
  })
})

describe('Discord connector: posting', () => {
  it('waits out a short rate limit and posts once', async () => {
    const b = await start()
    b.fake.rateLimit(2, 0.03)
    await b.connector.send(home, { text: 'patient' })
    expect(b.fake.posted.map((p) => p.content)).toEqual(['patient'])
    expect(b.logs.filter((l) => l.includes('rate limited'))).toHaveLength(2)
  })

  it('a rate limit longer than it will wait fails the post, and posts nothing', async () => {
    const b = await start()
    b.fake.rateLimit(1, 30)
    await expect(b.connector.send(home, { text: 'too slow' })).rejects.toThrow(/rate limited for longer/)
    expect(b.fake.posted).toEqual([])
  })

  it('retries a server error, and reports a refusal by its status alone', async () => {
    const b = await start()
    b.fake.failPosts(1, 502)
    await b.connector.send(home, { text: 'second try' })
    expect(b.fake.posted).toHaveLength(1)
    b.fake.failPosts(1, 403)
    await expect(b.connector.send(home, { text: 'SECRET-TEXT' })).rejects.toThrow('discord: POST failed with status 403')
  })

  it('a post whose answer was lost is tried again, and is still posted once', async () => {
    const b = await start()
    b.fake.loseAnswers(1)
    await b.connector.send(home, { text: 'said once' })
    expect(b.fake.requests.filter((r) => r.startsWith('POST'))).toHaveLength(2)
    expect(b.fake.posted.map((p) => p.content)).toEqual(['said once'])
    // Each piece is a post of its own: the same words said twice on purpose are two posts.
    await b.connector.send(home, { text: 'said once' })
    expect(b.fake.posted).toHaveLength(2)
  })

  it('the pieces of a long reply arrive in order, and a reply with nothing in it is not posted', async () => {
    const b = await start()
    const long = Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n')
    await Promise.all([b.connector.send(home, { text: long }), b.connector.send(home, { text: 'after' })])
    expect(b.fake.posted.length).toBeGreaterThan(3)
    expect(b.fake.posted.slice(0, -1).map((p) => p.content).join('\n')).toBe(long)
    expect(b.fake.posted.at(-1)?.content).toBe('after')
    await expect(b.connector.send(home, { text: '  \n ' })).rejects.toThrow(/nothing to post/)
  })

  it('a status reaction and typing go to the channel they are for, and are refused anywhere a post would be', async () => {
    const b = await start()
    await b.connector.react!(home, '5550001', '👀', true)
    await b.connector.react!({ id: IDS.thread, kind: 'thread', parentId: IDS.home }, '5550002', '✅', true)
    await b.connector.react!(home, '5550001', '👀', false)
    await b.connector.typing!(home)
    expect(b.fake.status.map((c) => (c.what === 'reaction' ? `${c.on ? '+' : '-'}${c.emoji} ${c.channel}/${c.messageId}` : `typing ${c.channel}`))).toEqual([
      `+👀 ${IDS.home}/5550001`, `+✅ ${IDS.thread}/5550002`, `-👀 ${IDS.home}/5550001`, `typing ${IDS.home}`,
    ])
    const before = b.fake.requests.length
    for (const room of [{ id: '7100000000000000002', kind: 'channel' as const }, { id: IDS.home, kind: 'dm' as const }, { id: '7200000000000000002', kind: 'thread' as const, parentId: '7100000000000000002' }]) {
      await expect(b.connector.react!(room, '5550001', '👀', true)).rejects.toThrow(/refusing to post outside/)
      await expect(b.connector.typing!(room)).rejects.toThrow(/refusing to post outside/)
    }
    expect(b.fake.requests.length).toBe(before)
  })

  it('typing never waits on a rate limit; a reaction waits a short one, and gives up on a long one', async () => {
    const b = await start({ maxStatusWaitMs: 200 })
    b.fake.refuseStatus('typing', 1, { retryAfterSec: 0.05 })
    await expect(b.connector.typing!(home)).rejects.toThrow(/rate limited for longer/)
    b.fake.refuseStatus('reaction', 1, { retryAfterSec: 0.05 })
    await b.connector.react!(home, '5550001', '👀', true)
    expect(b.fake.reactionsOn('5550001')).toEqual(['👀'])
    b.fake.refuseStatus('reaction', 1, { retryAfterSec: 30 })
    await expect(b.connector.react!(home, '5550001', '✅', true)).rejects.toThrow(/rate limited for longer/)
    b.fake.refuseStatus('reaction', 1, { status: 403 })
    await expect(b.connector.react!(home, '5550001', '✅', true)).rejects.toThrow('discord: PUT failed with status 403')
  })

  it('[U:discord-chunk] chunk() never makes a piece too long, loses nothing, and never splits a character', () => {
    expect(chunk('')).toEqual([])
    expect(chunk('short')).toEqual(['short'])
    const words = 'word '.repeat(1000)
    for (const piece of chunk(words, 100)) expect(piece.length).toBeLessThanOrEqual(100)
    expect(chunk(words, 100).join(' ').replace(/\s+/g, ' ').trim()).toBe(words.trim())
    const emoji = '😀'.repeat(150)
    const pieces = chunk(emoji, 101)
    expect(pieces.join('')).toBe(emoji)
    for (const piece of pieces) { expect(piece.length).toBeLessThanOrEqual(101); expect(piece.length % 2).toBe(0) }
    expect(chunk('x'.repeat(250), 100).map((p) => p.length)).toEqual([100, 100, 50])
  })
})
