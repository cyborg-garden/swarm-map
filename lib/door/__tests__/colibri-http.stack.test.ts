// @vitest-environment node
//
// The Colibri connector and its HTTP transport against real AT Protocol
// servers on this machine. Not part of the default suite: it runs only through
// `npm run colibri:stack`, and only when COLIBRI_STACK_NET names the file the
// local stack wrote. Every account, room and grant here is a throwaway.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectorEvent, ConnectorInbound } from '../connector.ts'
import { createColibriHttpTransport } from '../connectors/colibri-http.ts'
import { createColibriConnector, MEMBER, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, type ColibriConnector, type ColibriTransport } from '../connectors/colibri.ts'
import {
  bearer, CHANNEL_TYPE, createSpace, headlessGrant, loadStackNet, mintAccount, publishLexicons, putMembers, removeMembers, stackCall, writeRecord,
  type HeadlessGrant, type StackAccount, type StackNet,
} from '../testing/colibri-stack.ts'

const netPath = process.env.COLIBRI_STACK_NET
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what: () => boolean, ms: number): Promise<number> => {
  const from = Date.now()
  while (!what()) { if (Date.now() - from > ms) throw new Error('timed out waiting'); await sleep(50) }
  return Date.now() - from
}
const rkeyOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1)

describe.skipIf(!netPath)('Colibri connector on a real local stack', () => {
  let net: StackNet
  let org: StackAccount; let agent: StackAccount; let human1: StackAccount; let human2: StackAccount
  let room: string; let other: string; let members: string
  let roomScope: string
  let connector: ColibriConnector
  let transport: ColibriTransport
  const events: ConnectorEvent[] = []
  const logs: string[] = []
  const fatal: string[] = []
  const grants: string[] = []
  const observed: Record<string, unknown> = {}
  const inbound = (): ConnectorInbound[] => events.filter((e): e is ConnectorInbound => e.kind === 'inbound')
  const transportFor = (g: HeadlessGrant): ColibriTransport => createColibriHttpTransport({
    did: agent.did, clientId: g.clientId, loadDpopKey: () => g.dpop.privateKey.export({ format: 'jwk' }), plcUrl: net.plc, allowLoopbackHttp: true,
  })
  const connectorFor = (t: ColibriTransport, extra: Partial<Parameters<typeof createColibriConnector>[0]> = {}): ColibriConnector => createColibriConnector({
    transport: t, space: room, did: agent.did, botRoster: [], mentionNames: [agent.handle], pollMs: 3_600_000, renewMs: 2000, requestTimeoutMs: 10_000,
    log: (l) => logs.push(l), onFatal: (w) => fatal.push(w), onGrantRotated: (g) => grants.push(g), ...extra,
  })

  beforeAll(async () => {
    net = loadStackNet(netPath as string)
    await publishLexicons(net, process.env.COLIBRI_STACK_LEXICON_PASSWORD ?? '')
    org = await mintAccount(net, 'org'); agent = await mintAccount(net, 'agent'); human1 = await mintAccount(net, 'human')
    human2 = await mintAccount(net, 'away', 'outside')
    const key = `garden${Date.now().toString(36)}`
    room = await createSpace(org, CHANNEL_TYPE, key)
    other = await createSpace(org, CHANNEL_TYPE, `${key}b`)
    members = await createSpace(org, MEMBERS_SPACE_TYPE, 'self')
    const rw = (a: StackAccount) => ({ did: a.did, read: true, write: true })
    await putMembers(org, room, [rw(agent), rw(human1), rw(human2)])
    await putMembers(org, other, [rw(agent), rw(human1)])
    await putMembers(org, members, [{ did: agent.did, read: true, write: false }])
    expect((await writeRecord(org, members, MEMBER, { subject: human1.did, roles: ['r-staff'] })).ok).toBe(true)
    // Said before the agent arrives: history.
    expect((await writeRecord(human1, room, MESSAGE, { text: 'before the agent came', createdAt: new Date().toISOString() })).ok).toBe(true)
    roomScope = `atproto space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key} space:${MEMBERS_SPACE_TYPE}?authority=${org.did}&skey=self&action=read`
  })
  afterAll(async () => {
    await connector?.close()
    for (const [k, v] of Object.entries(observed)) console.log(`OBSERVED ${k} ${JSON.stringify(v)}`)
  })

  it('connects with a room-pinned grant, and hands on nothing that was there before', async () => {
    const g = await headlessGrant(net.garden.url, agent, roomScope)
    observed.grantedScope = g.scope
    transport = transportFor(g)
    connector = connectorFor(transport)
    const from = Date.now()
    await connector.connect({ token: g.refreshToken })
    observed.connectMs = Date.now() - from
    connector.onEvent((e) => events.push(e))
    await connector.pollNow()
    expect(connector.status()).toMatchObject({ state: 'live', holding: true })
    expect(events).toEqual([])
    expect(grants).toHaveLength(1)
  })

  it('posts, and the post is confirmed as visible in the room', async () => {
    const from = Date.now()
    const sent = await connector.send({ id: room, kind: 'channel' }, { text: 'hello from the agent' })
    observed.sendMs = Date.now() - from
    expect(sent.id.startsWith(`${room}/${agent.did}/${MESSAGE}/`)).toBe(true)
    const own = await stackCall(agent.pds, 'GET', 'com.atproto.space.listRecords', { space: room, repo: agent.did }, bearer(agent))
    expect(own.body.records.map((r: { value: { text: string } }) => r.value.text)).toEqual(['hello from the agent'])
    observed.agentPost = sent.id
  })

  it('hears a person once, with who said it, where, the mention, the reply and the role', async () => {
    const mine = rkeyOf(observed.agentPost as string)
    const text = `@${agent.handle} can you help`
    const w1 = await writeRecord(human1, room, MESSAGE, {
      text, createdAt: new Date().toISOString(),
      facets: [{ index: { byteStart: 0, byteEnd: Buffer.byteLength(`@${agent.handle}`) }, features: [{ $type: MENTION, did: agent.did }] }],
    })
    // From another server: a member whose account lives elsewhere, answering the agent's post.
    const w2 = await writeRecord(human2, room, MESSAGE, { text: 'answering the agent', createdAt: new Date().toISOString(), parent: { did: agent.did, rkey: mine } })
    expect([w1.ok, w2.ok]).toEqual([true, true])
    const from = Date.now()
    await connector.pollNow()
    await connector.pollNow()
    observed.twoPollsMs = Date.now() - from
    const got = inbound().sort((a, b) => a.text.localeCompare(b.text))
    expect(got.map((e) => e.text)).toEqual([text, 'answering the agent'])
    expect(got[0]).toMatchObject({
      surface: 'colibri', isDm: false, room: { id: room, kind: 'channel' }, mention: true, inlineMention: true, replyToAgent: false,
      sender: { id: human1.did, isSelf: false, isBot: false, roles: ['r-staff'] },
    })
    expect(got[0].messageId).toBe(`${room}/${human1.did}/${MESSAGE}/${rkeyOf(w1.body.uri)}`)
    expect(got[1]).toMatchObject({ mention: false, replyToAgent: true, replyTo: observed.agentPost, sender: { id: human2.did, roles: [] } })
    // The agent's own post is not among them.
    expect(inbound().some((e) => e.sender.isSelf)).toBe(false)
  })

  it('passes on an edit, a delete and a reaction on its own post as the server records them', async () => {
    const w = await writeRecord(human1, room, MESSAGE, { text: 'first words', createdAt: new Date().toISOString() })
    await connector.pollNow()
    const id = `${room}/${human1.did}/${MESSAGE}/${rkeyOf(w.body.uri)}`
    const put = await stackCall(human1.pds, 'POST', 'com.atproto.space.putRecord', { space: room, repo: human1.did, collection: MESSAGE, rkey: rkeyOf(w.body.uri), record: { $type: MESSAGE, text: 'second words', createdAt: new Date().toISOString() } }, bearer(human1))
    observed.putRecord = { ok: put.ok, status: put.status, error: put.error }
    expect(put.ok).toBe(true)
    const tick = await writeRecord(human1, room, 'social.colibri.beta.reaction', { emoji: '✅', target: { did: agent.did, rkey: rkeyOf(observed.agentPost as string) } })
    const onEdited = await writeRecord(human1, room, 'social.colibri.beta.reaction', { emoji: '✅', target: { did: human1.did, rkey: rkeyOf(w.body.uri) } })
    expect([tick.ok, onEdited.ok]).toEqual([true, true])
    await connector.pollNow()
    const del = await stackCall(human1.pds, 'POST', 'com.atproto.space.deleteRecord', { space: room, repo: human1.did, collection: MESSAGE, rkey: rkeyOf(w.body.uri) }, bearer(human1))
    expect(del.ok).toBe(true)
    await connector.pollNow()
    expect(events.filter((e) => e.kind === 'notice').map((e) => [e.kind === 'notice' && e.what, e.kind === 'notice' && e.messageId])).toEqual([['edit', id], ['delete', id]])
    // The tick on the agent's unedited post is passed on. The one on the edited message is not.
    expect(events.filter((e) => e.kind === 'reaction').map((e) => e.kind === 'reaction' && [e.emoji, e.messageId, e.sender.id])).toEqual([['✅', observed.agentPost, human1.did]])
  })

  it('reads a long log a page at a time, each message once, and a message edited before it was read as it stands', async () => {
    const g = await headlessGrant(net.garden.url, agent, roomScope)
    const t = transportFor(g)
    const seen: ConnectorEvent[] = []
    const calls: string[] = []
    const counting: ColibriTransport = { ...t, credentialKey: () => t.credentialKey(), xrpc: (req) => { calls.push(`${req.nsid.split('.').pop()}${req.params?.cursor ? '+cursor' : ''}`); return t.xrpc(req) } }
    const c = connectorFor(counting, { pageSize: 2, maxPagesPerWriter: 2, log: () => {}, onFatal: () => {}, onGrantRotated: () => {} })
    await c.connect({ token: g.refreshToken })
    c.onEvent((e) => seen.push(e))
    for (let i = 1; i <= 7; i++) expect((await writeRecord(human2, room, MESSAGE, { text: `page ${i}`, createdAt: new Date().toISOString() })).ok).toBe(true)
    const w = await writeRecord(human2, room, MESSAGE, { text: 'draft', createdAt: new Date().toISOString() })
    await stackCall(human2.pds, 'POST', 'com.atproto.space.putRecord', { space: room, repo: human2.did, collection: MESSAGE, rkey: rkeyOf(w.body.uri), record: { $type: MESSAGE, text: 'as it stands', createdAt: new Date().toISOString() } }, bearer(human2))
    calls.length = 0
    for (let i = 0; i < 8; i++) await c.pollNow()
    observed.pagedCalls = calls.filter((x) => x.startsWith('listRepoOps')).length
    observed.pagedCursorCalls = calls.filter((x) => x === 'listRepoOps+cursor').length
    expect(seen.filter((e): e is ConnectorInbound => e.kind === 'inbound').map((e) => e.text)).toEqual([...Array.from({ length: 7 }, (_, i) => `page ${i + 1}`), 'as it stands'])
    expect(seen.filter((e) => e.kind === 'notice')).toEqual([])
    await c.revoke()
  })

  it('a write outside the room is refused by the server', async () => {
    // A second grant with the same scope, used directly, so the server's own answer is seen.
    const g = await headlessGrant(net.garden.url, agent, roomScope)
    const t = transportFor(g)
    const s = await t.refresh(g.refreshToken)
    if (!s.ok) throw new Error('the second grant was refused')
    const write = (space: string) => t.xrpc({
      host: agent.did, method: 'POST', nsid: 'com.atproto.space.createRecord', auth: { kind: 'session', accessToken: s.accessToken },
      body: { space, repo: agent.did, collection: MESSAGE, record: { $type: MESSAGE, text: 'out of bounds', createdAt: new Date().toISOString() } },
    })
    const outside = await write(other)
    observed.outsideWrite = { status: outside.status, error: outside.error }
    expect(outside.ok).toBe(false)
    expect(outside.status).toBe(403)
    // And the connector does not even try.
    await expect(connector.send({ id: other, kind: 'channel' }, { text: 'x' })).rejects.toThrow('colibri: refusing to post outside the room')
    await t.revokeGrant?.(s.refreshToken)
    t.forget()
  })

  it('a session with a wider scope, or with a right to manage, is refused at connect', async () => {
    const key = room.slice(room.lastIndexOf('/') + 1)
    const wide = await headlessGrant(net.garden.url, agent, `${roomScope} space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key}b`)
    observed.wideScope = wide.scope
    const t = transportFor(wide)
    await expect(connectorFor(t).connect({ token: wide.refreshToken })).rejects.toThrow('colibri: the session reaches a room other than its own')
    const managing = await headlessGrant(net.garden.url, agent, `atproto space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key}&manage=update space:${MEMBERS_SPACE_TYPE}?authority=${org.did}&skey=self&action=read`)
    observed.manageScope = managing.scope
    await expect(connectorFor(transportFor(managing)).connect({ token: managing.refreshToken })).rejects.toThrow('colibri: the session carries a right to manage a room')
    expect(logs.filter((l) => l === 'colibri: a session that was refused had its grant ended at the account server')).toHaveLength(2)
  })

  it('revoke() ends the grant: the server refuses it afterwards', async () => {
    const g = await headlessGrant(net.garden.url, agent, roomScope)
    const t = transportFor(g)
    const kept: string[] = []
    const c = connectorFor(t, { onGrantRotated: (x) => kept.push(x) })
    await c.connect({ token: g.refreshToken })
    const from = Date.now()
    await c.revoke()
    observed.revokeMs = Date.now() - from
    expect(c.status()).toMatchObject({ state: 'revoked', holding: false })
    expect(c.status().why).toBeUndefined()
    const after = await transportFor(g).refresh(kept[kept.length - 1])
    observed.refreshAfterRevoke = after
    expect(after.ok).toBe(false)
  })

  it('removal from the room stops delivery within the renewal interval', async () => {
    await removeMembers(org, room, [agent.did])
    const from = Date.now()
    const took = await until(() => fatal.length > 0, 10_000)
    observed.removalToStopMs = took
    expect(took).toBeLessThanOrEqual(2500) // one renewal interval of 2 s, and the time the answers take
    expect(fatal).toEqual(['the room refused this account a credential'])
    expect(connector.status()).toMatchObject({ state: 'stopped', holding: false })
    await writeRecord(human1, room, MESSAGE, { text: 'said after the agent was removed', createdAt: new Date().toISOString() })
    const before = events.length
    await connector.pollNow()
    expect(events.length).toBe(before)
    expect(Date.now() - from).toBeLessThan(10_000)
    // A stopped connector holds no grant: the one that was stored is given to revoke(), which ends it.
    await connector.revoke({ grant: grants[grants.length - 1] })
    expect(connector.status().why).toBeUndefined()
  })
})
