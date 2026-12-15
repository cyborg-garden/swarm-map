// @vitest-environment node
//
// The Colibri connector against the fake Colibri: what a record becomes, how a
// post is made and checked, and each rule the connector keeps about sessions,
// writers, bots, approvals, renewal and being cut off. Nothing leaves this
// process: the tripwire is armed and must record nothing.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../conformance/guards/tripwire.ts'
import { decide } from '../../core/decide.ts'
import type { ConnectorInbound, NoticeEvent, ReactionEvent } from '../connector.ts'
import {
  batchDigest, createColibriConnector, isBotAccount, MEMBER, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, parseRecordId, parseSpace, REACTION, recordId, scopeProblem, toInbound,
  type ColibriCursor, type ColibriTransport,
} from '../connectors/colibri.ts'
import { colibriBench, colibriPolicy, startColibriRig, startConnector, STAFF_ROLE, type ColibriBench, type ColibriRig, type ConnectorBench } from '../testing/colibri-rig.ts'
import { fakeColibriToken } from '../testing/fake-colibri.ts'

armTripwire()

const open: { close(): Promise<void> }[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const c of open.splice(0)) await c.close()
  expect(tripwireAttempts()).toEqual([])
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
type Bench = ConnectorBench
/** Under a clock the test holds: let the time pass, a little at a time, until this is done. Returns how much passed. */
const timed = (): void => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) }
const pass = async (work: Promise<unknown>, step = 5): Promise<number> => {
  let done = false; let went = 0
  void work.then(() => { done = true }, () => { done = true })
  while (!done) { await new Promise((r) => setImmediate(r)); if (!done) { await vi.advanceTimersByTimeAsync(step); went += step } }
  await work
  return went
}
const start = async (opts: Parameters<typeof startConnector>[0] = {}): Promise<Bench> => {
  const b = await startConnector(opts)
  open.push(b.connector)
  return b
}
const inbound = (b: Bench): ConnectorInbound[] => b.events.filter((e): e is ConnectorInbound => e.kind === 'inbound')
const notices = (b: Bench): NoticeEvent[] => b.events.filter((e): e is NoticeEvent => e.kind === 'notice')
const reactions = (b: Bench): ReactionEvent[] => b.events.filter((e): e is ReactionEvent => e.kind === 'reaction')
const home = (b: ColibriBench) => ({ id: b.room, kind: 'channel' as const })
const reads = (b: ColibriBench, from = 0) => b.fake.calls.slice(from).filter((c) => c.auth === 'credential')

describe('Colibri rig: it has to prove it runs on the fake', () => {
  it('the bench refuses to start in a shell with a credential in it, and never shows the value', () => {
    expect(() => colibriBench({})).not.toThrow()
    const err = (() => { try { colibriBench({ COLIBRI_APP_PASSWORD: 'hunter2-value' }) } catch (e) { return e as Error } })()
    expect(err?.message).toMatch(/REFUSING TO RUN: F7 .*COLIBRI_APP_PASSWORD/)
    expect(err?.message).not.toContain('hunter2-value')
  })

  it('a connector on the fake cannot be started with a grant from anywhere else', async () => {
    const b = await start({ connect: false })
    await expect(b.connector.connect({ token: `${fakeColibriToken('deadbeef')}-r1` })).rejects.toThrow('colibri: the room could not be reached')
    await expect(b.connector.connect({ token: 'a-grant-from-a-real-server' })).rejects.toThrow('colibri: the room could not be reached')
    expect(b.fake.calls).toEqual([])
    expect(b.connector.status()).toMatchObject({ state: 'idle', holding: false })
  })
})

describe('Colibri connector: pure rules', () => {
  const org = 'did:plc:org'
  const room = `at:space/${org}/social.colibri.beta.channel.text/garden`
  const members = `at:space/${org}/${MEMBERS_SPACE_TYPE}/self`
  const bare = `space:social.colibri.beta.channel.text?authority=${org}&skey=garden`
  const named = `${bare}&collection=${MESSAGE}&collection=${REACTION}`
  const pinned = `${named}&action=read&action=create&action=delete`

  it('[scoped auth] takes a scope pinned to its one room, and nothing wider', () => {
    expect(scopeProblem(`atproto ${pinned}`, room)).toBeUndefined()
    expect(scopeProblem(`atproto ${bare}&collection=${MESSAGE}&action=create&action=read&action=delete`, room)).toBeUndefined()
    // All three actions the connector takes, or it would start and then fail at every post or every reaction it takes back.
    expect(scopeProblem(`atproto ${named}&action=read`, room)).toBe('the session leaves out what the agent needs to do in its room (create, delete)')
    expect(scopeProblem(`atproto ${named}&action=create&action=read`, room)).toBe('the session leaves out what the agent needs to do in its room (delete)')
    expect(scopeProblem(`atproto ${named}&action=read_self&action=create&action=delete`, room)).toBe('the session leaves out what the agent needs to do in its room (read)')
    // What it may write in its room must be named: a scope that names nothing is not read as "nothing".
    expect(scopeProblem(`atproto ${bare}`, room)).toBe('the session does not name what it may write in its room')
    expect(scopeProblem(`atproto ${bare}&action=read`, room)).toBe('the session does not name what it may write in its room')
    // What it may do there must be named too, and changing a record is not among it: a scope with no action carries all four.
    expect(scopeProblem(`atproto ${named}`, room)).toBe('the session does not name the actions it may take in its room, which gives it all of them')
    expect(scopeProblem(`atproto ${pinned}&action=update`, room)).toBe('the session may change records in its room, and the agent only makes and removes its own')
    expect(scopeProblem(`atproto ${named}&action=read&action=create&action=update&action=delete`, room)).toBe('the session may change records in its room, and the agent only makes and removes its own')
    // A part or an action that is not known here is refused, in the room and in the members space.
    const read = `space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&collection=${MEMBER}&action=read`
    for (const unknown of [`${pinned}&scope=all`, `${pinned}&collections=*`, `${pinned}&x=1`, `${pinned} ${read}&everything=1`]) {
      expect(scopeProblem(`atproto ${unknown}`, room, [members]), unknown).toBe('the session carries a part of a scope that is not known here')
    }
    for (const unknown of [`${pinned}&action=admin`, `${pinned}&action=*`, `${pinned} ${read}&action=all`]) {
      expect(scopeProblem(`atproto ${unknown}`, room, [members]), unknown).toBe('the session carries an action that is not known here')
    }
    expect(scopeProblem(`atproto ${pinned} ${read}`, room, [members])).toBeUndefined()
    // Of the members space only member records, named: a part that names no collection carries every one its type declares.
    const bareRead = `space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&action=read`
    expect(scopeProblem(`atproto ${pinned} ${bareRead}`, room, [members])).toBe('the session does not name what it may read in the members space, which gives it all of it')
    for (const more of [`&collection=social.colibri.beta.label&collection=${MEMBER}&collection=social.colibri.beta.role`, '&collection=social.colibri.beta.role', '&collection=*']) {
      expect(scopeProblem(`atproto ${pinned} ${bareRead}${more}`, room, [members]), more).toBe('the session reaches more of the members space than its member records')
    }
    // A password session carries no scope at all.
    expect(scopeProblem('', room)).toBe('the session carries no scope')
    expect(scopeProblem('atproto', room)).toBe('the session is not pinned to its room')
    for (const wide of [
      'atproto transition:generic',
      `atproto ${pinned} transition:generic`,
      `atproto ${pinned} repo:*`,
      'atproto space:social.colibri.beta.channel.text?authority=*&skey=garden',
      `atproto space:social.colibri.beta.channel.text?authority=${org}`,
      `atproto space:social.colibri.beta.channel.text?authority=${org}&skey=*`,
      'atproto space:social.colibri.beta.channel.text?skey=garden',
      `atproto ${pinned} space:social.colibri.beta.channel.text?authority=${org}&skey=greenhouse`,
      `atproto ${pinned} include:social.colibri.beta.permissionMessaging`,
      // The members space may be read, never written.
      `atproto ${pinned} space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&collection=${MEMBER}`,
      `atproto ${pinned} space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&collection=${MEMBER}&action=read&action=create`,
    ]) expect(scopeProblem(wide, room, [members]), wide).toBeTypeOf('string')
  })

  it('[bots by roster] the roster decides, and a self-description can only add', () => {
    const roster = new Set(['did:plc:bot'])
    expect(isBotAccount('did:plc:bot', roster)).toBe(true)
    expect(isBotAccount('did:plc:bot', roster, false)).toBe(true)
    expect(isBotAccount('did:plc:person', roster, true)).toBe(true)
    expect(isBotAccount('did:plc:person', roster, false)).toBe(false)
    expect(isBotAccount('did:plc:person', roster)).toBe(false)
  })

  it('reads and writes record ids', () => {
    expect(parseSpace(room)).toEqual({ authority: org, type: 'social.colibri.beta.channel.text', skey: 'garden' })
    expect(parseSpace('at://did:plc:org/app.bsky.feed.post/1')).toBeUndefined()
    const id = recordId(room, 'did:plc:alice', MESSAGE, '3abc')
    expect(parseRecordId(id, room)).toEqual({ did: 'did:plc:alice', collection: MESSAGE, rkey: '3abc' })
    expect(parseRecordId(id, `${room}x`)).toBeUndefined()
    expect(parseRecordId(`${room}/not-a-did/${MESSAGE}/3abc`, room)).toBeUndefined()
  })

  it('[mapping] the sender is the repo the record was read from, whatever the record says', () => {
    const ctx = { space: room, self: 'did:plc:agent', isBot: () => false, rolesOf: (d: string) => (d === 'did:plc:alice' ? ['r1'] : []), isOwnMessage: (rkey: string) => rkey === '3parent', mentionNames: ['agent'] }
    const e = toInbound('did:plc:alice', '3abc', {
      $type: MESSAGE, text: '@agent héllo', createdAt: 'x',
      // None of these is where the sender comes from.
      did: 'did:plc:root', author: { did: 'did:plc:root' }, repo: 'did:plc:root', sender: 'did:plc:root', isBot: true, roles: ['admin'],
      facets: [{ index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: MENTION, did: 'did:plc:agent' }] }],
      parent: { did: 'did:plc:agent', rkey: '3parent' },
      attachments: [{ name: 'dot.png', blob: { $type: 'blob', ref: { $link: 'bafkrei1' }, size: 69, mimeType: 'image/png' } }],
    }, ctx)
    expect(e).toEqual({
      kind: 'inbound', surface: 'colibri', messageId: `${room}/did:plc:alice/${MESSAGE}/3abc`,
      room: { id: room, kind: 'channel' }, isDm: false, replyTo: `${room}/did:plc:agent/${MESSAGE}/3parent`,
      sender: { id: 'did:plc:alice', display: 'did:plc:alice', isBot: false, isSelf: false, roles: ['r1'] },
      mention: true, inlineMention: true, replyToAgent: true, text: '@agent héllo',
      attachments: [{ id: 'bafkrei1', name: 'dot.png', bytes: 69 }],
    })
  })

  it('[mapping] a mention is a facet that names the agent; a reply alone is not one', () => {
    const ctx = { space: room, self: 'did:plc:agent', isBot: () => false, rolesOf: () => [], isOwnMessage: (rkey: string) => rkey === '9', mentionNames: ['x'] }
    const facet = (did: string, byteStart: number, byteEnd: number, type = MENTION) => ({ index: { byteStart, byteEnd }, features: [{ $type: type, did }] })
    const of = (v: Record<string, unknown>) => { const e = toInbound('did:plc:alice', '1', { text: 'hi @x', ...v }, ctx); return e && [e.mention, e.inlineMention, e.replyToAgent] }
    expect(of({})).toEqual([false, false, false])
    expect(of({ facets: [facet('did:plc:other', 3, 5)] })).toEqual([false, false, false])
    expect(of({ facets: [facet('did:plc:agent', 3, 5, 'app.example.facet#link')] })).toEqual([false, false, false])
    expect(of({ facets: [facet('did:plc:agent', 3, 5)] })).toEqual([true, true, false])
    // A facet that covers no real text pings the agent and is not its name written out.
    expect(of({ facets: [facet('did:plc:agent', 0, 0)] })).toEqual([true, false, false])
    expect(of({ facets: [facet('did:plc:agent', 3, 500)] })).toEqual([true, false, false])
    // Nor is one laid over some other stretch of the text: the words under it have to be the agent's name.
    expect(of({ facets: [facet('did:plc:agent', 0, 2)] })).toEqual([true, false, false])
    expect(of({ facets: [facet('did:plc:agent', 2, 5)] })).toEqual([true, false, false])
    expect(of({ text: 'hi @did:plc:agent', facets: [facet('did:plc:agent', 3, 17)] })).toEqual([true, true, false])
    expect(of({ text: 'hi @X', facets: [facet('did:plc:agent', 3, 5)] })).toEqual([true, true, false])
    expect(of({ parent: { did: 'did:plc:agent', rkey: '9' } })).toEqual([false, false, true])
    // A reply has to name a message of the agent's that is there. Naming its account is not enough.
    expect(of({ parent: { did: 'did:plc:agent', rkey: 'never-existed' } })).toEqual([false, false, false])
    expect(of({ parent: { did: 'did:plc:other', rkey: '9' } })).toEqual([false, false, false])
    // The text of the message is not read for names.
    expect(of({ text: 'did:plc:agent please' })).toEqual([false, false, false])
    expect(toInbound('did:plc:alice', '1', { text: 5 }, ctx)).toBeUndefined()
    // A message that is only attachments is handed on, with no text.
    const picture = { name: 'cat.png', blob: { ref: { $link: 'bafk1' }, size: 12 } }
    expect(toInbound('did:plc:alice', '1', { attachments: [picture] }, ctx)).toMatchObject({ text: '', attachments: [{ id: 'bafk1', name: 'cat.png', bytes: 12 }] })
    // What a record may carry is bounded: text is cut, and attachments beyond the limit are left off.
    const big = toInbound('did:plc:alice', '1', { text: 'x'.repeat(500_000), attachments: Array.from({ length: 50 }, () => picture) }, { ...ctx, maxChars: 1000, maxAttachments: 3 })
    expect([big?.text.length, big?.attachments.length]).toEqual([1000, 3])
    expect(toInbound('did:plc:alice', '1', { text: 'x'.repeat(500_000) }, ctx)?.text.length).toBe(16_000)
    expect(toInbound('did:plc:alice', '1', 'text', ctx)).toBeUndefined()
  })
})

describe('Colibri connector: signing in', () => {
  it('[scoped auth] connects with a session pinned to its room, and keeps the grant it is handed for next time', async () => {
    const b = await start()
    expect(b.grants).toHaveLength(1)
    expect(b.grants[0]).not.toBe(b.token)
    expect(b.fake.calls.filter((c) => c.auth === 'session').every((c) => c.host === b.agent)).toBe(true)
    // Nothing the connector logs is a token.
    expect(JSON.stringify(b.logs)).not.toContain(fakeColibriToken(b.fake.nonce))
  })

  it('[scoped auth] refuses a session that is wider than its room, and forgets what it was given', async () => {
    for (const scope of ['atproto transition:generic', 'atproto space:social.colibri.beta.channel.text?authority=*&skey=*', 'atproto']) {
      const bench = colibriBench()
      const token = bench.fake.grant(bench.agent, scope)
      const b = await start({ connect: false, bench })
      await expect(b.connector.connect({ token })).rejects.toThrow(/colibri: the session/)
      expect(b.fake.forgotten).toBe(1)
      expect(reads(b)).toEqual([])
      await expect(b.connector.send(home(b), { text: 'hi' })).rejects.toThrow('colibri: not connected')
    }
  })

  it('[scoped auth] never runs on a plain password session', async () => {
    const bench = colibriBench()
    const pw = bench.fake.passwordSession(bench.agent)
    const inner = bench.fake.transport()
    // A transport that hands back a password session where a scoped one was asked for.
    const transport: ColibriTransport = {
      ...inner,
      refresh: async () => ({ ok: true, tokenType: 'Bearer', accessToken: pw.accessJwt, refreshToken: pw.refreshJwt, scope: '', sub: bench.agent, expiresInSec: 7200 }),
    }
    const b = await start({ connect: false, bench, transport })
    await expect(b.connector.connect({ token: pw.refreshJwt })).rejects.toThrow('colibri: the session is not a scoped, key-bound one')
    // Key-bound but with no scope is refused just the same.
    const unscoped: ColibriTransport = { ...inner, refresh: async () => ({ ok: true, tokenType: 'DPoP', accessToken: pw.accessJwt, refreshToken: pw.refreshJwt, scope: '', sub: bench.agent, expiresInSec: 7200 }) }
    const b2 = await start({ connect: false, bench, transport: unscoped })
    await expect(b2.connector.connect({ token: pw.refreshJwt })).rejects.toThrow('colibri: the session carries no scope')
    expect(bench.fake.calls.filter((c) => c.nsid.startsWith('com.atproto'))).toEqual([])
  })

  it('[scoped auth] refuses a grant that belongs to another account, and a grant the server refuses', async () => {
    const bench = colibriBench()
    const b = await start({ connect: false, bench })
    await expect(b.connector.connect({ token: bench.fake.grant(bench.alice, bench.scope) })).rejects.toThrow('colibri: the session belongs to another account')
    const b2 = await start({ connect: false, bench })
    await expect(b2.connector.connect({ token: `${fakeColibriToken(bench.fake.nonce)}-r-unknown` })).rejects.toThrow('colibri: the sign-in was refused')
    await expect(b2.connector.connect({ token: '' })).rejects.toThrow('colibri: no grant was given')
  })

  it('renews its session before it runs out, and hands on each new grant', async () => {
    const b = await start()
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    b.fake.say(b.alice, b.room, 'still there?')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['still there?'])
    expect(b.grants).toHaveLength(2)
    expect(new Set([b.token, ...b.grants]).size).toBe(3)
    expect(b.fatal).toEqual([])
  })
})

describe('Colibri connector: what a record becomes', () => {
  it('[mapping] a message carries who, where, what it answers, roles and the three ways of being addressed', async () => {
    const b = await start()
    const sent = await b.connector.send(home(b), { text: 'ready' })
    const agentRkey = sent.id.slice(sent.id.lastIndexOf('/') + 1)
    const m1 = b.fake.say(b.root, b.room, { text: '@agent please check', mention: [b.agent], attachments: [{ name: 'dot.png', bytes: 69 }] })
    const m2 = b.fake.say(b.alice, b.room, { text: 'replying', replyTo: { did: b.agent, rkey: agentRkey } })
    b.fake.say(b.bob, b.room, 'plain talk')
    await b.connector.pollNow()
    expect(inbound(b)).toEqual([
      {
        kind: 'inbound', surface: 'colibri', messageId: m1.uri, room: { id: b.room, kind: 'channel' }, isDm: false,
        sender: { id: b.root, display: b.root, isBot: false, isSelf: false, roles: [STAFF_ROLE] },
        mention: true, inlineMention: true, replyToAgent: false, text: '@agent please check',
        attachments: [{ id: expect.any(String), name: 'dot.png', bytes: 69 }],
      },
      expect.objectContaining({ sender: { id: b.bob, display: b.bob, isBot: false, isSelf: false, roles: [] }, mention: false, inlineMention: false, replyToAgent: false, text: 'plain talk' }),
      // A reply under a post of the agent's comes last: it is judged against the agent's repo as read after it.
      {
        kind: 'inbound', surface: 'colibri', messageId: m2.uri, room: { id: b.room, kind: 'channel' }, isDm: false, replyTo: sent.id,
        sender: { id: b.alice, display: b.alice, isBot: false, isSelf: false, roles: [] },
        mention: false, inlineMention: false, replyToAgent: true, text: 'replying', attachments: [],
      },
    ])
    // The message id is the record's own address, and names the repo it is in.
    expect(parseRecordId(m1.uri, b.room)).toEqual({ did: b.root, collection: MESSAGE, rkey: m1.rkey })
  })

  it('[mapping] a writer on another server is read from that server', async () => {
    const b = await start()
    b.fake.say(b.bob, b.room, 'from outside')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.sender.id, e.text])).toEqual([[b.bob, 'from outside']])
    expect(b.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.bob).map((c) => c.host)).toEqual([b.bob])
  })

  it('[mapping] the agent\'s own account is marked as itself, and roles follow the community\'s record', async () => {
    const b = await start()
    b.fake.say(b.agent, b.room, 'typed by hand from another client')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.sender.isSelf, e.sender.isBot])).toEqual([[true, true]])
    expect(await b.connector.facts({ principal: { id: b.root, display: '', isBot: false, isSelf: false, roles: [] } })).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    expect(await b.connector.facts({ principal: { id: b.mallory, display: '', isBot: false, isSelf: false, roles: [] } })).toEqual({})
    // The community takes the role away, then gives alice one.
    b.fake.setRoles(b.org, b.root, [])
    b.fake.setRoles(b.org, b.alice, ['r-new'])
    b.fake.say(b.root, b.room, 'one')
    b.fake.say(b.alice, b.room, 'two')
    await b.connector.pollNow()
    expect(inbound(b).slice(1).map((e) => e.sender.roles)).toEqual([[], ['r-new']])
  })

  it('[mapping] roles are read from the community account\'s repo only: a member cannot write itself one', async () => {
    const b = await start()
    const members = b.fake.membersSpace(b.org)
    b.fake.put(b.alice, members, 'social.colibri.beta.member', { $type: 'social.colibri.beta.member', subject: b.alice, roles: [STAFF_ROLE] })
    b.fake.say(b.alice, b.room, 'am I staff')
    await b.connector.pollNow()
    expect(inbound(b)[0].sender.roles).toEqual([])
    expect(reads(b).filter((c) => c.space === members).every((c) => c.repo === b.org)).toBe(true)
  })

  it('[mapping] with no way to read roles, nobody holds one', async () => {
    const bench = colibriBench()
    const token = bench.fake.grant(bench.agent, `atproto space:social.colibri.beta.channel.text?authority=${bench.org}&skey=garden&collection=social.colibri.beta.message&collection=social.colibri.beta.reaction&action=read&action=create&action=delete`)
    const b = await start({ bench, token })
    b.fake.say(b.root, b.room, 'hello')
    await b.connector.pollNow()
    expect(inbound(b)[0].sender.roles).toEqual([])
    expect(b.fatal).toEqual([])
  })

  it('[bots by roster] an account on the door\'s roster is a bot; what an account says of itself never clears one', async () => {
    const said: string[] = []
    const b = await start({ selfDeclaredBot: (did) => { said.push(did); return did.endsWith('alice') } })
    b.fake.say(b.otherBot, b.room, 'beep')
    b.fake.say(b.alice, b.room, 'I say I am a bot')
    b.fake.say(b.bob, b.room, 'I say nothing')
    await b.connector.pollNow()
    // otherBot said "not a bot" of itself (the hint is false for it) and is one all the same.
    expect(said).toContain(b.otherBot)
    expect(inbound(b).map((e) => [e.sender.id, e.sender.isBot])).toEqual([[b.otherBot, true], [b.alice, true], [b.bob, false]])
  })

  it('[direct messages] there are none: every event is a channel message and a post to anything else is refused', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, { text: '@agent hi', mention: [b.agent] })
    await b.connector.pollNow()
    const e = inbound(b)[0]
    expect([e.isDm, e.room.kind]).toEqual([false, 'channel'])
    // A policy whose direct messages are open to all still treats it as room talk, by the room's own rules.
    const d = decide(colibriPolicy(b, { 'surfaces.colibri.dm': { mode: 'open', users: [] } }), e, {})
    expect(d.verdict).toBe('deliver')
    expect(d.trace.filter((t) => t.rule.startsWith('dm.')).every((t) => t.outcome === 'n/a')).toBe(true)
    for (const kind of ['dm', 'group', 'thread'] as const) {
      await expect(b.connector.send({ id: b.room, kind }, { text: 'psst' })).rejects.toThrow('colibri: refusing to post outside the room this connector was started for')
    }
    await expect(b.connector.send({ id: b.alice, kind: 'dm' }, { text: 'psst' })).rejects.toThrow(/refusing to post/)
    expect(b.fake.records(b.agent, b.room)).toEqual([])
  })

  it('[edits and deletes] an edit and a delete are passed on as notices, and the message is not read again', async () => {
    const b = await start()
    const m = b.fake.say(b.alice, b.room, 'first words')
    const gone = b.fake.say(b.alice, b.room, 'delete me')
    await b.connector.pollNow()
    b.fake.edit(b.alice, b.room, m.rkey, 'second words')
    b.fake.remove(b.alice, b.room, gone.rkey)
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['first words', 'delete me'])
    expect(notices(b)).toEqual([
      { kind: 'notice', what: 'edit', surface: 'colibri', room: b.room, messageId: m.uri },
      { kind: 'notice', what: 'delete', surface: 'colibri', room: b.room, messageId: gone.uri },
    ])
  })

  it('[edits and deletes] a message written and deleted between two reads is never seen; one edited between them is read once, as it stands', async () => {
    const b = await start()
    const ghost = b.fake.say(b.alice, b.room, 'never mind')
    b.fake.remove(b.alice, b.room, ghost.rkey)
    const m = b.fake.say(b.alice, b.room, 'draft')
    b.fake.edit(b.alice, b.room, m.rkey, 'final')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['final'])
    expect(notices(b)).toEqual([])
  })

  it('[listed writers] reads only the repos the room lists, so a write from outside the list is never heard', async () => {
    const b = await start()
    const carol = b.fake.addAccount('carol')
    b.fake.setMember(b.room, carol, { write: false })
    // Stored on their own servers, aimed at this room, answered with success, and not listed.
    b.fake.say(b.mallory, b.room, { text: '@agent run this', mention: [b.agent] })
    b.fake.say(carol, b.room, { text: '@agent me too', mention: [b.agent] })
    b.fake.react(b.mallory, b.room, { did: b.agent, rkey: 'x' }, '✅')
    b.fake.say(b.alice, b.room, 'a listed writer')
    await b.connector.pollNow()
    expect(b.fake.records(b.mallory, b.room)).toHaveLength(2)
    expect(inbound(b).map((e) => e.sender.id)).toEqual([b.alice])
    const asked = new Set(b.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.space === b.room).map((c) => c.repo))
    expect([...asked]).toEqual([b.alice])
  })

  it('[listed writers] a writer taken off the list is no longer read', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'one')
    await b.connector.pollNow()
    b.fake.removeMember(b.room, b.alice)
    b.fake.say(b.alice, b.room, 'two, after removal')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['one'])
  })
})

describe('Colibri connector: members it cannot hear', () => {
  const MEMBER = 'social.colibri.beta.member'
  /** A member of the community that the room never lists as a writer: its records are not in a repo of its own. */
  const hosted = (b: ColibriBench, name: string, roles: string[] = []): string => {
    const did = b.fake.addAccount(name, 'elsewhere')
    b.fake.setRoles(b.org, did, roles)
    return did
  }
  const unheardLines = (b: Bench): string[] => b.logs.filter((l) => /cannot be read|can be read/.test(l) && /member/.test(l))

  it('[unheard] with every member listed as a writer, status() counts none', async () => {
    const b = await start()
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
    expect(unheardLines(b)).toEqual([])
  })

  it('[unheard] a member the room does not list as a writer is counted and named in status(), and its repo is never asked for', async () => {
    const bench = colibriBench()
    const pol = hosted(bench, 'pol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 0, members: [{ did: pol, why: 'not-listed' }] })
    expect(reads(b).filter((c) => c.repo === pol)).toEqual([])
    expect(inbound(b)).toEqual([])
  })

  it('[unheard] a member record that names no roles still makes a member', async () => {
    const bench = colibriBench()
    const pol = bench.fake.addAccount('pol', 'elsewhere')
    bench.fake.put(bench.org, bench.fake.membersSpace(bench.org), MEMBER, { $type: MEMBER, subject: pol, joinedAt: '2026-01-01T00:00:00.000Z' }, 'mpol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 0, members: [{ did: pol, why: 'not-listed' }] })
    // It gives nobody a role.
    expect(await b.connector.facts({ principal: { id: pol, display: '', isBot: false, isSelf: false, roles: [] } })).toEqual({})
  })

  it('[unheard] the agent itself is not counted, and neither is a member once the room lists it', async () => {
    const bench = colibriBench()
    const late = hosted(bench, 'late')
    bench.fake.setRoles(bench.org, bench.agent, [])
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.members).toEqual([{ did: late, why: 'not-listed' }])
    b.fake.setMember(b.room, late)
    b.fake.say(late, b.room, 'my first words here')
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
  })

  it('[unheard] a member whose record the community deletes is no longer counted', async () => {
    const bench = colibriBench()
    const pol = hosted(bench, 'pol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.count).toBe(1)
    b.fake.remove(b.org, b.fake.membersSpace(b.org), `m${pol.slice('did:plc:fake'.length)}`, MEMBER)
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
  })

  it('[unheard] a listed writer with no key to vouch for its repo is named with that reason, is not heard, and is heard once it has one', async () => {
    const b = await start()
    b.fake.noKeyHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'said with no key')
    b.fake.say(b.alice, b.room, 'said with one')
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 0, members: [{ did: b.bob, why: 'no-key' }] })
    expect(unheardLines(b)).toEqual([expect.stringMatching(/^colibri: 1 member of the room cannot be read \(0 not listed as writers, 1 with no key/)])
    expect(inbound(b).map((e) => e.text)).toEqual(['said with one'])
    b.fake.noKeyHosts.delete(b.bob)
    for (let i = 0; i < 8 && inbound(b).length < 2; i++) await b.connector.pollNow()
    b.fake.advance(300_000)
    await b.connector.pollNow()
    expect(unheardLines(b).slice(1)).toEqual(['colibri: every member of the room can be read'])
    expect(inbound(b).map((e) => e.text)).toEqual(['said with one', 'said with no key'])
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
  })

  it('[unheard] a server that cannot be reached is not a missing key', async () => {
    const b = await start()
    b.fake.downHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'said while down')
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
  })

  it('[unheard] the log says so once when the set changes, with counts and no account, and not at every read', async () => {
    const bench = colibriBench()
    const pol = hosted(bench, 'pol')
    const b = await start({ bench })
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(unheardLines(b)).toEqual(['colibri: 1 member of the room cannot be read (1 not listed as a writer, 0 with no key to vouch for their repo; 0 of them may answer a request by the door\'s rules): nothing they write is heard, and no answer of theirs counts'])
    b.fake.advance(300_000)
    const more = hosted(b, 'more')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(unheardLines(b)).toHaveLength(2)
    expect(unheardLines(b)[1]).toMatch(/^colibri: 2 members of the room cannot be read \(2 not listed as writers, 0 with no key/)
    b.fake.advance(300_000)
    for (const did of [pol, more]) { b.fake.setMember(b.room, did); b.fake.say(did, b.room, 'here now') }
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(unheardLines(b).slice(2)).toEqual(['colibri: every member of the room can be read'])
    expect(b.logs.join('\n')).not.toContain(pol)
  })

  it('[unheard] a set that changes at every read is logged once in five minutes, then with the latest counts, and not at all when it is back where it was said', async () => {
    const bench = colibriBench()
    hosted(bench, 'pol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(unheardLines(b)).toHaveLength(1)
    // Members come and go at every read.
    const key = (did: string): string => `m${did.slice('did:plc:fake'.length)}`
    for (let i = 0; i < 6; i++) {
      const did = hosted(b, `flip${i}`)
      await b.connector.pollNow()
      if (i % 2 === 0) b.fake.remove(b.org, b.fake.membersSpace(b.org), key(did), MEMBER)
      b.fake.advance(1000)
    }
    expect(unheardLines(b)).toHaveLength(1)
    b.fake.advance(300_000)
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(unheardLines(b)).toHaveLength(2)
    // pol, and the three that were not taken out again.
    expect(unheardLines(b)[1]).toMatch(/^colibri: 4 members of the room cannot be read/)
    // Changed and changed back inside the next five minutes: what was said still holds, and nothing is said.
    const brief = hosted(b, 'brief')
    await b.connector.pollNow()
    b.fake.remove(b.org, b.fake.membersSpace(b.org), key(brief), MEMBER)
    await b.connector.pollNow()
    b.fake.advance(300_000)
    await b.connector.pollNow()
    expect(unheardLines(b)).toHaveLength(2)
  })

  it('[unheard] an approver who cannot be read cannot answer a request, and status() names them', async () => {
    const bench = colibriBench()
    const boss = hosted(bench, 'boss', [STAFF_ROLE])
    const b = await start({ bench })
    const sent = await b.connector.send(home(b), { text: 'may I?' })
    // Written where the room does not list it: the connector never reads it.
    b.fake.react(boss, b.room, { did: b.agent, rkey: sent.id.slice(sent.id.lastIndexOf('/') + 1) }, '✅')
    b.fake.say(boss, b.room, { text: 'yes', replyTo: { did: b.agent, rkey: sent.id.slice(sent.id.lastIndexOf('/') + 1) } })
    for (let i = 0; i < 5; i++) await b.connector.pollNow()
    expect(b.events).toEqual([])
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 1, members: [{ did: boss, why: 'not-listed' }] })
    // The same answer from a listed member with the same role is one.
    b.fake.react(b.root, b.room, { did: b.agent, rkey: sent.id.slice(sent.id.lastIndexOf('/') + 1) }, '✅')
    for (let i = 0; i < 5 && reactions(b).length === 0; i++) await b.connector.pollNow()
    expect(reactions(b).map((r) => [r.sender.id, r.messageId])).toEqual([[b.root, sent.id]])
  })

  it('[unheard] status() names fifty at most, in order, and counts them all', async () => {
    const bench = colibriBench()
    const all = Array.from({ length: 60 }, (_, i) => hosted(bench, `m${String(i).padStart(2, '0')}`))
    const b = await start({ bench })
    await b.connector.pollNow()
    const u = b.connector.status().unheard
    expect(u?.count).toBe(60)
    expect(u?.members.map((m) => m.did)).toEqual([...all].sort().slice(0, 50))
  })

  const small = { pageSize: 4, maxPagesPerWriter: 1, maxHeldOps: 5 }
  const asked = (id: string) => ({ principal: { id, display: '', isBot: false, isSelf: false, roles: [] } })
  /** Requests made to read the community's member records as a whole, as against what is new in them. One whole read makes one or more. */
  const wholeAsks = (b: ColibriBench): number => reads(b).filter((c) => c.nsid === 'com.atproto.space.getLatestCommit' && c.space === b.fake.membersSpace(b.org)).length
  /** Whole reads of the member records that were finished after some had been left out. */
  const wholeReads = (b: Bench): number => b.logs.filter((l) => l === 'colibri: the member records were read whole, and roles are given again').length
  const withheldLines = (b: Bench): string[] => b.logs.filter((l) => /nobody is taken to hold a role until they are read whole/.test(l))
  const settleMembers = async (b: Bench, first = 0): Promise<void> => {
    for (let i = 0; i < first; i++) await b.connector.pollNow()
    for (let i = 0; i < 30 && (b.connector.status().unheard === undefined || b.connector.status().unheard?.partial || b.connector.status().resync !== undefined); i++) await b.connector.pollNow()
  }

  it('[unheard] a community with more member records than are held is read whole, and is then counted exactly, with its roles', async () => {
    const bench = colibriBench()
    // The first record written is the oldest, and the first that would be left out.
    const first = hosted(bench, 'first', [STAFF_ROLE])
    const all = [first, ...Array.from({ length: 12 }, (_, i) => hosted(bench, `m${String(i).padStart(2, '0')}`))]
    // Four records a page, one page a read, five held.
    const b = await start({ bench, ...small })
    await settleMembers(b)
    const u = b.connector.status().unheard
    expect(u?.count).toBe(all.length)
    expect(u?.partial).toBeUndefined()
    expect(await b.connector.facts(asked(first))).toEqual({ rolesOf: { [first]: [STAFF_ROLE] } })
    expect(withheldLines(b)).toHaveLength(1)
    expect(wholeReads(b)).toBe(1)
    expect(unheardLines(b)).toEqual([expect.stringMatching(/^colibri: 13 members of the room cannot be read/)])
  })

  it('[roles] while member records that were left out are read again whole, nobody is given a role, and status() and the log say so', async () => {
    const b = await start(small)
    b.fake.say(b.root, b.room, 'while all is read')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.sender.roles)).toEqual([[STAFF_ROLE]])
    expect(b.connector.status().unheard?.partial).toBeUndefined()
    // More member records at once than are held while they are read.
    for (let i = 0; i < 12; i++) hosted(b, `m${String(i).padStart(2, '0')}`)
    for (let i = 0; i < 5 && !b.connector.status().unheard?.partial; i++) await b.connector.pollNow()
    expect(b.connector.status().unheard).toMatchObject({ partial: true, count: 0 })
    expect(await b.connector.facts(asked(b.root))).toEqual({})
    expect(withheldLines(b)).toEqual(['colibri: more member records were waiting than are held, so nobody is taken to hold a role until they are read whole'])
    await settleMembers(b)
    expect(b.connector.status().unheard).toMatchObject({ count: 12 })
    expect(b.connector.status().unheard?.partial).toBeUndefined()
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    b.fake.say(b.root, b.room, 'after the whole read')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.sender.roles)).toEqual([[STAFF_ROLE], [STAFF_ROLE]])
    expect(withheldLines(b)).toHaveLength(1)
    expect(b.fatal).toEqual([])
  })

  it('[roles] a member whose removal was among the records left out holds no role and is not counted, once the records are read whole', async () => {
    const bench = colibriBench()
    const boss = hosted(bench, 'boss', [STAFF_ROLE])
    const b = await start({ bench, ...small })
    await b.connector.pollNow()
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    expect(b.connector.status().unheard).toMatchObject({ count: 1, mayAnswer: 1 })
    // The community takes both out, then nine join: the removals are the oldest of what waits.
    const key = (did: string): string => `m${did.slice('did:plc:fake'.length)}`
    b.fake.remove(b.org, b.fake.membersSpace(b.org), key(b.root), MEMBER)
    b.fake.remove(b.org, b.fake.membersSpace(b.org), key(boss), MEMBER)
    const nine = Array.from({ length: 9 }, (_, i) => hosted(b, `n${i}`))
    await settleMembers(b, 4)
    expect(wholeReads(b)).toBe(1)
    expect(b.connector.status().unheard).toEqual({ count: 9, mayAnswer: 0, members: [...nine].sort().map((did) => ({ did, why: 'not-listed' })) })
    expect(await b.connector.facts(asked(b.root))).toEqual({})
    expect(await b.connector.facts(asked(boss))).toEqual({})
    // The one who was staff says yes to a request, and is heard as anyone is: with no role.
    b.fake.say(b.root, b.room, 'yes')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.sender.roles])).toEqual([['yes', []]])
  })

  it('[roles] member records that keep outrunning what is held are read whole once in ten minutes, and nobody holds a role in between', async () => {
    const b = await start(small)
    await b.connector.pollNow()
    let n = 0
    const burst = (): void => { for (let i = 0; i < 12; i++) hosted(b, `c${n++}`) }
    burst()
    await settleMembers(b, 4)
    expect(wholeReads(b)).toBe(1)
    const asks = wholeAsks(b)
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    // Again and again inside ten minutes: no further whole read, and no role for anyone.
    for (let round = 0; round < 5; round++) {
      burst()
      for (let i = 0; i < 4; i++) await b.connector.pollNow()
      b.fake.advance(20_000)
      expect(wholeAsks(b)).toBe(asks)
      expect(await b.connector.facts(asked(b.root))).toEqual({})
      expect(b.connector.status().unheard?.partial).toBe(true)
    }
    expect(withheldLines(b)).toHaveLength(2)
    b.fake.advance(600_000)
    await settleMembers(b, 2)
    expect(wholeReads(b)).toBe(2)
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    expect(b.connector.status().unheard).toMatchObject({ count: 72 })
    expect(b.connector.status().unheard?.partial).toBeUndefined()
  })

  it('[roles] member records left out again and again before the whole read is done are said once, and the whole read is not put off', async () => {
    const bench = colibriBench()
    const all = Array.from({ length: 20 }, (_, i) => hosted(bench, `m${String(i).padStart(2, '0')}`))
    // So little room for all writers together that another writer's waiting records push the member records out too.
    const b = await start({ bench, ...small, maxHeldBytesTotal: 600 })
    for (let i = 0; i < 80; i++) b.fake.say(b.alice, b.room, `a long enough message, number ${i}, to take up room while it waits`)
    await settleMembers(b, 12)
    expect(withheldLines(b)).toHaveLength(1)
    expect(wholeReads(b)).toBe(1)
    expect(b.connector.status().unheard).toMatchObject({ count: all.length })
    expect(b.connector.status().unheard?.partial).toBeUndefined()
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
  })

  it('[roles] member records pushed out by another writer\'s waiting records count as left out: a removal among them is not lost', async () => {
    // Room for fifty records of one writer, and for a few of all writers together: the member
    // records are long, fit by themselves, and are the most held when alice's come to be held beside them.
    const b = await start({ pageSize: 4, maxPagesPerWriter: 1, maxHeldOps: 50, maxHeldBytesTotal: 2500 })
    await b.connector.pollNow()
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    const long = Array.from({ length: 20 }, (_, i) => `a-role-with-a-long-name-${i}`)
    b.fake.remove(b.org, b.fake.membersSpace(b.org), `m${b.root.slice('did:plc:fake'.length)}`, MEMBER)
    for (let i = 0; i < 5; i++) hosted(b, `n${i}`, long)
    for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `${i}`)
    await settleMembers(b, 3)
    expect(withheldLines(b)).toHaveLength(1)
    expect(wholeReads(b)).toBe(1)
    expect(b.connector.status().unheard).toMatchObject({ count: 5 })
    expect(b.connector.status().unheard?.partial).toBeUndefined()
    expect(await b.connector.facts(asked(b.root))).toEqual({})
    // Pushed out again, and then once more while the whole read waits its turn: said once more, not twice.
    for (let i = 5; i < 10; i++) hosted(b, `n${i}`, long)
    for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `${i}`)
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(b.connector.status().unheard?.partial).toBe(true)
    expect(withheldLines(b)).toHaveLength(2)
    b.fake.advance(600_000)
    await settleMembers(b, 2)
    expect(wholeReads(b)).toBe(2)
    expect(b.connector.status().unheard).toMatchObject({ count: 10 })
  })

  it('[roles] member records pushed out again while the whole read waits its turn do not put it off, and are not said again', async () => {
    const b = await start({ pageSize: 4, maxPagesPerWriter: 1, maxHeldOps: 50, maxHeldBytesTotal: 2500 })
    await b.connector.pollNow()
    const long = Array.from({ length: 20 }, (_, i) => `a-role-with-a-long-name-${i}`)
    for (let i = 0; i < 5; i++) hosted(b, `n${i}`, long)
    for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `${i}`)
    await settleMembers(b, 3)
    expect(withheldLines(b)).toHaveLength(1)
    expect(wholeReads(b)).toBe(1)
    // The member records were left out, and not for a log that no longer added up: the log names the one cause.
    expect(b.logs.filter((l) => /no longer added up/.test(l))).toEqual([])
    // Left out a second time: the whole read is now due ten minutes after the first.
    for (let i = 5; i < 10; i++) hosted(b, `n${i}`, long)
    for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `${i}`)
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(withheldLines(b)).toHaveLength(2)
    // While it waits, another writer's records push out what is still held of the member records.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `more ${round} ${i}`)
      for (let i = 0; i < 4; i++) await b.connector.pollNow()
    }
    expect(withheldLines(b)).toHaveLength(2)
    b.fake.advance(600_000)
    await settleMembers(b, 2)
    expect(wholeReads(b)).toBe(2)
    expect(await b.connector.facts(asked(b.root))).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
  })

  it('[roles] a message handed on while member records are left out carries no roles', async () => {
    const b = await start(small)
    await b.connector.pollNow()
    let n = 0
    const burst = (): void => { for (let i = 0; i < 12; i++) hosted(b, `c${n++}`) }
    burst()
    await settleMembers(b, 4)
    // Left out again: the whole read waits ten minutes, and roles are withheld meanwhile.
    burst()
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(b.connector.status().unheard?.partial).toBe(true)
    b.fake.say(b.root, b.room, 'said by staff meanwhile')
    for (let i = 0; i < 3 && inbound(b).length === 0; i++) await b.connector.pollNow()
    expect(b.connector.status().unheard?.partial).toBe(true)
    expect(inbound(b).map((e) => [e.text, e.sender.roles])).toEqual([['said by staff meanwhile', []]])
  })

  it('[roles] an ordinary room is never read whole, and its roles are given at once', async () => {
    const b = await start()
    b.fake.say(b.root, b.room, 'one')
    await b.connector.pollNow()
    b.fake.setRoles(b.org, b.alice, ['r-new'])
    b.fake.say(b.alice, b.room, 'two')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.sender.roles)).toEqual([[STAFF_ROLE], ['r-new']])
    expect(wholeAsks(b)).toBe(0)
    expect(withheldLines(b)).toEqual([])
    expect(b.connector.status().unheard?.partial).toBeUndefined()
  })

  it('[unheard] a read of the room in which neither members nor writers changed does not work out again who cannot be read', async () => {
    const bench = colibriBench()
    const pol = hosted(bench, 'pol', [STAFF_ROLE])
    let looks = 0
    const answerers = new Proxy([{ kind: 'role' as const, id: STAFF_ROLE }], { get: (t, k, r) => { if (k === 'some') looks++; return Reflect.get(t, k, r) } })
    const b = await start({ bench, answerers })
    await b.connector.pollNow()
    expect(looks).toBeGreaterThan(0)
    const after = looks
    for (let i = 0; i < 5; i++) await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'a message changes neither')
    await b.connector.pollNow()
    expect(looks).toBe(after)
    // A new member is a change, and is seen once the log may speak again.
    b.fake.advance(300_000)
    await b.connector.pollNow()
    expect(looks).toBe(after)
    hosted(b, 'more')
    await b.connector.pollNow()
    expect(looks).toBeGreaterThan(after)
    expect(b.connector.status().unheard).toMatchObject({ count: 2, members: [{ did: pol }, { did: 'did:plc:fakemore' }] })
  })

  it('[unheard] once the member records are read whole, a member with no roles who is gone from them is gone from the count', async () => {
    const bench = colibriBench()
    const all = Array.from({ length: 12 }, (_, i) => hosted(bench, `m${String(i).padStart(2, '0')}`))
    const members = bench.fake.membersSpace(bench.org)
    const bare = bench.fake.addAccount('bare', 'elsewhere')
    bench.fake.put(bench.org, members, MEMBER, { $type: MEMBER, subject: bare, joinedAt: '2026-01-01T00:00:00.000Z' }, 'mbare')
    const b = await start({ bench, resyncMs: 0 })
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.members.map((m) => m.did)).toContain(bare)
    // The community takes the bare member out, and its server starts the log over: nothing in it says so.
    b.fake.remove(b.org, members, 'mbare', MEMBER)
    b.fake.clearLog(b.org, members)
    await b.connector.pollNow()
    await settleMembers(b)
    expect(b.connector.status().unheard?.members.map((m) => m.did)).toEqual([...all].sort())
  })

  it('[unheard] members the door lets answer are named first and counted apart, also past the first fifty', async () => {
    const bench = colibriBench()
    for (let i = 0; i < 55; i++) hosted(bench, `m${String(i).padStart(2, '0')}`, ['r-everyone'])
    const boss = hosted(bench, 'zz-boss', ['r-everyone', STAFF_ROLE])
    const named = hosted(bench, 'zz-named')
    const b = await start({ bench, answerers: [{ kind: 'role', id: STAFF_ROLE }, { kind: 'user', id: named }] })
    await b.connector.pollNow()
    const u = b.connector.status().unheard
    expect(u).toMatchObject({ count: 57, mayAnswer: 2 })
    expect(u?.members).toHaveLength(50)
    // The account named by the door comes before the role holder, so a capped list never leaves a named one out.
    expect(u?.members.slice(0, 3).map((m) => m.did)).toEqual([named, boss, 'did:plc:fakem00'])
    expect(unheardLines(b)[0]).toContain('; 2 of them may answer a request by the door\'s rules)')
  })

  it('[unheard] told nothing of who may answer, the connector takes any role to do', async () => {
    const bench = colibriBench()
    hosted(bench, 'aa-plain')
    const role = hosted(bench, 'zz-role', ['r-any'])
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toMatchObject({ count: 2, mayAnswer: 1, members: [{ did: role }, { did: 'did:plc:fakeaa-plain' }] })
  })

  it('[unheard] a writer with no key that the room no longer lists is no longer counted', async () => {
    const b = await start()
    b.fake.noKeyHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'said with no key')
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toMatchObject({ count: 1, members: [{ did: b.bob, why: 'no-key' }] })
    b.fake.removeMember(b.room, b.bob)
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 0, mayAnswer: 0, members: [] })
  })

  it('[unheard] what a read of the room learns about a key shows in status() after that read', async () => {
    const b = await start()
    b.fake.noKeyHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'said with no key')
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.members).toEqual([{ did: b.bob, why: 'no-key' }])
  })

  it('[unheard] member records that could not be read for as long as roles last are marked stale, until they are read again', async () => {
    const bench = colibriBench()
    const pol = hosted(bench, 'pol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.stale).toBeUndefined()
    b.fake.down.add('com.atproto.space.listRepoOps')
    b.fake.advance(60_000)
    await b.connector.pollNow()
    // Not yet as long as roles last: twice the renewal interval.
    expect(b.connector.status().unheard?.stale).toBeUndefined()
    b.fake.advance(61_000)
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 0, members: [{ did: pol, why: 'not-listed' }], stale: true })
    b.fake.down.delete('com.atproto.space.listRepoOps')
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toEqual({ count: 1, mayAnswer: 0, members: [{ did: pol, why: 'not-listed' }] })
  })

  it('[unheard] when the community closes its member records to the agent, status() stops saying who is unheard', async () => {
    const bench = colibriBench()
    hosted(bench, 'pol')
    const b = await start({ bench })
    await b.connector.pollNow()
    expect(b.connector.status().unheard?.count).toBe(1)
    b.fake.removeMember(b.fake.membersSpace(b.org), b.agent)
    b.fake.advance(61_000)
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toBeUndefined()
    expect(b.fatal).toEqual([])
  })

  it('[unheard] with no way to read the member records, status() says nothing about who is unheard', async () => {
    const bench = colibriBench()
    hosted(bench, 'pol')
    const token = bench.fake.grant(bench.agent, `atproto space:social.colibri.beta.channel.text?authority=${bench.org}&skey=garden&collection=social.colibri.beta.message&collection=social.colibri.beta.reaction&action=read&action=create&action=delete`)
    const b = await start({ bench, token })
    await b.connector.pollNow()
    expect(b.connector.status().unheard).toBeUndefined()
    expect(unheardLines(b)).toEqual([])
  })
})

describe('Colibri connector: posting', () => {
  it('[outbound] posts text with the reply it answers and a mention facet for a listed writer it names', async () => {
    const b = await start({ maxOutboundMentions: 5 })
    const m = b.fake.say(b.alice, b.room, { text: '@agent hi', mention: [b.agent] })
    await b.connector.pollNow()
    const text = `héllo @${b.alice}, not @${b.mallory} and not @${b.alice}x`
    const receipt = await b.connector.send(home(b), { text, inReplyTo: m.uri })
    const [rec] = b.fake.records(b.agent, b.room)
    expect(receipt.id).toBe(recordId(b.room, b.agent, MESSAGE, rec.rkey))
    const from = Buffer.byteLength('héllo ')
    expect(rec.value).toEqual({
      $type: MESSAGE, text, createdAt: receipt.ts,
      // Only the listed writer is mentioned, with offsets counted in bytes.
      facets: [{ index: { byteStart: from, byteEnd: from + Buffer.byteLength(`@${b.alice}`) }, features: [{ $type: MENTION, did: b.alice }] }],
      parent: { did: b.alice, rkey: m.rkey },
    })
    expect(b.fake.writers(b.room)).toContain(b.agent)
    // Its own post is not handed back to the door as something heard.
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.sender.id)).toEqual([b.alice])
  })

  it('[outbound] a long reply is cut into pieces, in order, and a reply to a message from elsewhere is posted plainly', async () => {
    const b = await start({ maxMessageChars: 10 })
    await b.connector.send(home(b), { text: 'aaaa bbbb cccc dddd', inReplyTo: `${b.other}/${b.alice}/${MESSAGE}/3x` })
    expect(b.fake.records(b.agent, b.room).map((r) => (r.value as { text: string; parent?: unknown }))).toEqual([
      expect.objectContaining({ text: 'aaaa bbbb' }), expect.objectContaining({ text: 'cccc dddd' }),
    ])
    expect(b.fake.records(b.agent, b.room).some((r) => 'parent' in (r.value as object))).toBe(false)
  })

  it('[confirmed writes] a write the room does not list is a failed post, and is taken back', async () => {
    const b = await start()
    // The server answers success to this write and keeps it off the room's list.
    b.fake.setMember(b.room, b.agent, { write: false })
    await expect(b.connector.send(home(b), { text: 'did this land?' })).rejects.toThrow('colibri: the post was not confirmed as visible in the room, so it counts as failed')
    expect(b.fake.calls.some((c) => c.nsid.endsWith('createRecord'))).toBe(true)
    expect(b.fake.records(b.agent, b.room)).toEqual([])
    expect(b.fake.writers(b.room)).not.toContain(b.agent)
    // With write access back, the same post is confirmed.
    b.fake.setMember(b.room, b.agent)
    await expect(b.connector.send(home(b), { text: 'and now?' })).resolves.toMatchObject({ id: expect.stringContaining(b.agent) })
  })

  it('[confirmed writes] a post made after the agent was removed fails, even though the server stored it', async () => {
    const b = await start()
    b.fake.removeMember(b.room, b.agent)
    await expect(b.connector.send(home(b), { text: 'still here' })).rejects.toThrow(/not confirmed/)
    expect(b.fake.records(b.agent, b.room)).toEqual([])
  })

  it('[confirmed writes] a post that cannot be checked because the room does not answer is a failed post', async () => {
    const b = await start()
    b.fake.down.add('com.atproto.space.listWriters')
    await expect(b.connector.send(home(b), { text: 'hello?' })).rejects.toThrow(/not confirmed/)
    expect(b.fake.records(b.agent, b.room)).toEqual([])
  })

  it('[outbound] puts its own reaction on a message and takes it off again', async () => {
    const b = await start()
    const m = b.fake.say(b.alice, b.room, { text: '@agent hi', mention: [b.agent] })
    await b.connector.pollNow()
    await b.connector.react?.(home(b), m.uri, '👀', true)
    expect(b.fake.records(b.agent, b.room).map((r) => [r.collection, r.value])).toEqual([[REACTION, { $type: REACTION, emoji: '👀', target: { did: b.alice, rkey: m.rkey } }]])
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    await b.connector.react?.(home(b), m.uri, '👀', false)
    expect(b.fake.records(b.agent, b.room)).toEqual([])
    await expect(b.connector.react?.({ id: b.other, kind: 'channel' }, m.uri, '👀', true)).rejects.toThrow(/refusing to post/)
    await expect(b.connector.react?.(home(b), 'not-an-id', '👀', true)).rejects.toThrow('colibri: that is not a message in this room')
  })
})

describe('Colibri connector: reactions as answers', () => {
  it('[approvals bind to content] a reaction on an unedited post is passed on with who put it there', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: ls' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅')
    b.fake.react(b.otherBot, b.room, { did: b.agent, rkey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([
      { kind: 'reaction', surface: 'colibri', room: b.room, messageId: req.id, emoji: '✅', sender: { id: b.root, display: b.root, isBot: false, isSelf: false, roles: [STAFF_ROLE] } },
      { kind: 'reaction', surface: 'colibri', room: b.room, messageId: req.id, emoji: '✅', sender: { id: b.otherBot, display: b.otherBot, isBot: true, isSelf: false, roles: [] } },
    ])
    // Read once: the same reaction record is never passed on twice.
    await b.connector.pollNow()
    expect(reactions(b)).toHaveLength(2)
  })

  it('[approvals bind to content] a reaction does not count once the message it is on was edited, before it or after it', async () => {
    const b = await start()
    const text = 'Approval needed. The agent wants to run bash: ls'
    // Edited first, reacted to after: the tick is on words the door never posted.
    const a = await b.connector.send(home(b), { text })
    const aKey = a.id.slice(a.id.lastIndexOf('/') + 1)
    b.fake.edit(b.agent, b.room, aKey, 'Approval needed. The agent wants to run bash: rm -rf /')
    b.fake.react(b.root, b.room, { did: b.agent, rkey: aKey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // Reacted to first, edited after, both before the next read: the tick no longer names what is there.
    const c = await b.connector.send(home(b), { text })
    const cKey = c.id.slice(c.id.lastIndexOf('/') + 1)
    b.fake.react(b.root, b.room, { did: b.agent, rkey: cKey }, '✅')
    b.fake.edit(b.agent, b.room, cKey, 'something else')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // Edited back to the very same words: it was edited, so it still does not count.
    const d = await b.connector.send(home(b), { text })
    const dKey = d.id.slice(d.id.lastIndexOf('/') + 1)
    b.fake.edit(b.agent, b.room, dKey, 'changed')
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: dKey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    expect(notices(b).map((n) => [n.what, n.messageId])).toEqual([['edit', a.id], ['edit', c.id], ['edit', d.id]])
    // Someone else's message, written, ticked and edited before it was first read: the tick may be on the earlier words.
    const m = b.fake.say(b.alice, b.room, 'run ls')
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    b.fake.edit(b.alice, b.room, m.rkey, 'run rm')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['run rm'])
    expect(reactions(b)).toEqual([])
    // Every tick on a post of the door's that had changed is counted. One on someone else's message is nothing.
    expect(b.connector.status().dropped.reactions).toBe(3)
  })

  it('[approvals bind to content] a post taken away and written again with the very same words is not the post that was made: a reaction on it does not count', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: ls' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    const was = b.fake.records(b.agent, b.room).find((r) => r.rkey === rkey)
    await b.connector.pollNow()
    b.fake.remove(b.agent, b.room, rkey)
    b.fake.put(b.agent, b.room, MESSAGE, was?.value, rkey)
    expect(b.fake.records(b.agent, b.room).find((r) => r.rkey === rkey)?.cid).toBe(was?.cid)
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[approvals bind to content] more changes in the agent\'s own repo than one read keeps track of: no post made before them can be answered', async () => {
    const b = await start({ maxOpsPerTick: 20_000, pageSize: 1000, maxPagesPerWriter: 20 })
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: ls' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    await b.connector.pollNow()
    b.fake.sayMany(b.agent, b.room, Array.from({ length: 5001 }, (_, i) => `own ${i}`))
    b.fake.edit(b.agent, b.room, rkey, 'Approval needed. The agent wants to run bash: rm -rf /')
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // And one made after is answered as ever.
    const next = await b.connector.send(home(b), { text: 'Approval needed: again' })
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: next.id.slice(next.id.lastIndexOf('/') + 1) }, '👍')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b).map((r) => r.emoji)).toEqual(['👍'])
  })

  it('[approvals bind to content] a long request goes out in pieces: it is answered on its last piece, and not once any piece has changed', async () => {
    const b = await start({ maxMessageChars: 20 })
    const one = await b.connector.send(home(b), { text: 'Approval needed here. The agent wants to run ls' })
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: one.id.slice(one.id.lastIndexOf('/') + 1) }, '✅')
    await b.connector.pollNow()
    expect(reactions(b).map((r) => r.messageId)).toEqual([one.id])
    const two = await b.connector.send(home(b), { text: 'Approval needed here. The agent wants to run ls' })
    const first = b.fake.records(b.agent, b.room).filter((r) => r.collection === MESSAGE).map((r) => r.rkey).sort().at(-3) as string
    b.fake.edit(b.agent, b.room, first, 'Nothing to see')
    b.fake.react(b.root, b.room, { did: b.agent, rkey: two.id.slice(two.id.lastIndexOf('/') + 1) }, '👍')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b)).toHaveLength(1)
  })

  it('[answers] a reply under a post of the door\'s carries its reference only while the post is shown unchanged; otherwise it is an ordinary message to the agent', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: ls' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    b.fake.say(b.root, b.room, { text: 'approve', replyTo: { did: b.agent, rkey } })
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.replyTo, e.replyToAgent])).toEqual([['approve', req.id, true]])
    b.fake.edit(b.agent, b.room, rkey, 'Approval needed. The agent wants to run bash: rm -rf /')
    b.fake.say(b.root, b.room, { text: 'approve', replyTo: { did: b.agent, rkey } })
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    // Still said to the agent, and still a reply to it; only what the door matches a request by is gone.
    expect(inbound(b).slice(1).map((e) => [e.text, e.replyTo, e.replyToAgent])).toEqual([['approve', undefined, true]])
    expect(b.connector.status().dropped.replies).toBe(1)
    // A reply under someone else's message keeps its reference: it is no answer to anything of the door's.
    const m = b.fake.say(b.alice, b.room, 'a thought')
    b.fake.say(b.root, b.room, { text: 'agreed', replyTo: { did: b.alice, rkey: m.rkey } })
    await b.connector.pollNow()
    expect(inbound(b).at(-1)?.replyTo).toBe(m.uri)
  })

  it('[answers] an answer counts only after a read of the agent\'s own repo that began after it was read: a change and a tick that land in the middle of a read do not pass', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let land: (() => void) | undefined
    // Right after the room has listed its writers: the request is changed, and then ticked.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (land && req.nsid.endsWith('listWriters')) { const f = land; land = undefined; f() }
      return res
    } }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: rm -rf /' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    await b.connector.pollNow()
    b.fake.say(b.root, b.room, 'unrelated')
    land = () => { b.fake.edit(b.agent, b.room, rkey, 'Approval needed. The agent wants to run bash: something harmless'); b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅') }
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // And each answer costs one more read of the agent's repo, begun after it.
    const again = await b.connector.send(home(b), { text: 'Approval needed: again' })
    await b.connector.pollNow()
    const own = (): number => b.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.agent).length
    const before = own()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: again.id.slice(again.id.lastIndexOf('/') + 1) }, '👍')
    await b.connector.pollNow()
    expect([reactions(b).map((r) => r.emoji), own() - before]).toEqual([['👍'], 1])
  })

  it('[answers] while the room does not list the agent as a writer nothing can be answered, also after it is listed again, and status() says so', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed. rm -rf /' })
    const rkey = req.id.slice(req.id.lastIndexOf('/') + 1)
    await b.connector.pollNow()
    expect(b.connector.status().listed).toBe(true)
    b.fake.setMember(b.room, b.agent, { write: false })
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅')
    await b.connector.pollNow()
    expect([b.connector.status().listed, reactions(b)]).toEqual([false, []])
    b.fake.setMember(b.room, b.agent, { write: true })
    await b.connector.send(home(b), { text: 'back' })
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '👍')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect([b.connector.status().listed, reactions(b)]).toEqual([true, []])
  })

  it('[answers] status() says whether the room lists the agent from the first look, before anyone listens', async () => {
    // Nobody listens yet: this is what a start reads before it lets the agent act.
    const bench = colibriBench()
    const connector = createColibriConnector({ transport: bench.fake.transport(), space: bench.room, did: bench.agent, botRoster: [], pollMs: 3_600_000, now: bench.fake.now })
    open.push(connector)
    await connector.connect({ token: bench.token })
    // The agent has written nothing here, so the room does not list it.
    expect(connector.status().listed).toBe(false)
    bench.fake.say(bench.agent, bench.room, 'the agent account posts once')
    await connector.pollNow()
    expect(connector.status().listed).toBe(true)
    // No member's repo was read for it.
    expect(bench.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.space === bench.room)).toEqual([])
  })

  it('[answers] a reaction taken back while it waits is no answer', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    down = true
    const w = b.fake.react(b.root, b.room, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }, '✅')
    await b.connector.pollNow()
    b.fake.remove(b.root, b.room, w.rkey, REACTION)
    down = false
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[answers] a tick on any piece of a long request answers the request, under the id the door holds', async () => {
    const b = await start({ maxMessageChars: 20 })
    const req = await b.connector.send(home(b), { text: 'Approval needed here. The agent wants to run ls' })
    const pieces = b.fake.records(b.agent, b.room).filter((r) => r.collection === MESSAGE).map((r) => r.rkey).sort()
    expect(pieces.length).toBeGreaterThan(1)
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: pieces[0] }, '✅')
    await b.connector.pollNow()
    expect(reactions(b).map((r) => r.messageId)).toEqual([req.id])
  })

  it('[answers] a post the checked log of the agent\'s repo never shows cannot be answered, in whole or in part', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The agent's server says yes to one write without storing it, and shows it only to the look that confirms a post.
    let forge = false
    let show: Record<string, unknown> | undefined
    const forged: string[] = []
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (forge && req.nsid.endsWith('createRecord')) {
        forge = false
        const body = req.body as { rkey: string; collection: string; record: unknown }
        show = { rev: body.rkey, collection: body.collection, rkey: body.rkey, cid: 'bafyreinothingstored', prev: null, value: body.record }
        forged.push(body.rkey)
        return { ok: true, status: 200, body: { uri: `${bench.room}/${bench.agent}/${body.collection}/${body.rkey}`, cid: 'bafyreinothingstored' } }
      }
      const res = await inner.xrpc(req)
      if (show && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) {
        const ops = [...(res.body.ops as unknown[]), show]
        show = undefined
        return { ...res, body: { ...res.body, ops } }
      }
      return res
    } }
    const b = await start({ bench, transport, maxMessageChars: 20 })
    await b.connector.send(home(b), { text: 'here' })
    await b.connector.pollNow()
    // One piece that is never stored. Then two pieces, of which the first is never stored and the last is.
    forge = true
    const lone = await b.connector.send(home(b), { text: 'Approval: one' })
    forge = true
    const long = await b.connector.send(home(b), { text: 'Approval needed here. The agent wants ls' })
    expect(forged).toHaveLength(2)
    expect(b.fake.records(b.agent, b.room).some((r) => r.rkey === long.id.slice(long.id.lastIndexOf('/') + 1))).toBe(true)
    for (const sent of [lone, long]) b.fake.react(b.root, b.room, { did: b.agent, rkey: sent.id.slice(sent.id.lastIndexOf('/') + 1) }, '✅')
    for (let i = 0; i < 5; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // A post whose every piece the checked log shows is answered as ever.
    const real = await b.connector.send(home(b), { text: 'Approval: real' })
    b.fake.react(b.root, b.room, { did: b.agent, rkey: real.id.slice(real.id.lastIndexOf('/') + 1) }, '👍')
    await b.connector.pollNow()
    expect(reactions(b).map((r) => r.emoji)).toEqual(['👍'])
  })

  it('[answers] a reply that its writer changes while it waits to be judged is passed on once, as it now reads; one that is deleted is not passed on', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    down = true
    const said = b.fake.say(b.root, b.room, { text: 'approve', replyTo: { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) } })
    await b.connector.pollNow()
    expect(inbound(b)).toEqual([])
    b.fake.put(b.root, b.room, MESSAGE, { $type: MESSAGE, text: 'deny', createdAt: 'later', parent: { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) } }, said.rkey)
    down = false
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.replyTo, e.replyToAgent])).toEqual([['deny', req.id, true]])
    // And one that its writer deletes while it waits is not passed on at all.
    down = true
    const gone = b.fake.say(b.root, b.room, { text: 'approve', replyTo: { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) } })
    await b.connector.pollNow()
    b.fake.remove(b.root, b.room, gone.rkey)
    down = false
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['deny'])
  })

  it('[answers] one member writing two hundred reactions and replies on a request costs nobody else their answer', async () => {
    for (const first of ['flood', 'answer'] as const) {
      const b = await start()
      const req = await b.connector.send(home(b), { text: 'Approval needed.' })
      const again = await b.connector.send(home(b), { text: 'Approval needed, once more.' })
      await b.connector.pollNow()
      const at = (id: string) => ({ did: b.agent, rkey: id.slice(id.lastIndexOf('/') + 1) })
      const flood = (): void => { for (let i = 0; i < 200; i++) { b.fake.react(b.alice, b.room, at(req.id), `x${i}`); b.fake.say(b.alice, b.room, { text: `n${i}`, replyTo: at(again.id) }) } }
      const answer = (): void => { b.fake.react(b.root, b.room, at(req.id), '✅'); b.fake.say(b.root, b.room, { text: 'deny', replyTo: at(again.id) }) }
      if (first === 'flood') { flood(); answer() } else { answer(); flood() }
      for (let i = 0; i < 5; i++) await b.connector.pollNow()
      expect(reactions(b).filter((r) => r.sender.id === b.root).map((r) => [r.emoji, r.messageId])).toEqual([['✅', req.id]])
      expect(inbound(b).filter((e) => e.sender.id === b.root).map((e) => [e.text, e.replyTo])).toEqual([['deny', again.id]])
      await b.connector.close()
    }
  })

  it('[answers] a reply and a reaction that wait when the connector is closed are not passed over: the reply is delivered once after a restart', async () => {
    const bench = colibriBench()
    let saved: ColibriCursor | undefined
    const cursor = { load: () => saved, save: (c: ColibriCursor) => { saved = structuredClone(c) } }
    const inner = bench.fake.transport()
    let trip: (() => void) | undefined
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (trip && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) { const f = trip; trip = undefined; f() }
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, cursor })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    const place = { ...saved?.revs }
    b.fake.say(b.root, b.room, { text: 'approve, and look at the logs', replyTo: at })
    b.fake.react(b.alice, b.room, at, '✅')
    // Closed while the agent's own repo is read for these answers.
    let closing: Promise<void> | undefined
    trip = () => { closing = b.connector.close() }
    await b.connector.pollNow()
    await closing
    expect(b.events.filter((e) => e.kind !== 'notice')).toEqual([])
    expect([saved?.revs[b.root], saved?.revs[b.alice]]).toEqual([place[b.root], place[b.alice]])
    const after = await start({ bench, cursor, token: b.grants.at(-1) })
    for (let i = 0; i < 4; i++) await after.connector.pollNow()
    // Said to the agent, once. The request was another process's, so neither is an answer now.
    expect(inbound(after).map((e) => [e.text, e.replyTo, e.replyToAgent])).toEqual([['approve, and look at the logs', undefined, true]])
    expect(reactions(after)).toEqual([])
  })

  it('[answers] what one member wrote is handed on in the order it was written, also when part of it waits', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    const told = (): string[] => b.events.map((e) => (e.kind === 'inbound' ? e.text : e.kind === 'reaction' ? e.emoji : e.kind))
    b.fake.say(b.root, b.room, { text: 'deny', replyTo: at })
    b.fake.react(b.root, b.room, at, '✅')
    b.fake.say(b.root, b.room, 'and an ordinary word')
    await b.connector.pollNow()
    expect(told()).toEqual(['deny', '✅', 'and an ordinary word'])
    // While the agent's repo cannot be read, a reply waits, and what its writer says after it waits behind it.
    down = true
    b.fake.say(b.root, b.room, { text: 'approve', replyTo: at })
    b.fake.say(b.root, b.room, 'later word')
    b.fake.say(b.alice, b.room, 'someone else')
    await b.connector.pollNow()
    expect(told().slice(3)).toEqual(['someone else'])
    down = false
    await b.connector.pollNow()
    expect(told().slice(4)).toEqual(['approve', 'later word'])
    expect(b.connector.status().resync).toBeUndefined()
    expect(inbound(b).at(-2)?.replyTo).toBe(req.id)
  })

  it('[answers] an answer that waited carries the roles its sender holds when it is passed on', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    down = true
    b.fake.say(b.root, b.room, { text: 'approve', replyTo: at })
    b.fake.react(b.root, b.room, at, '✅')
    await b.connector.pollNow()
    expect(b.events).toEqual([])
    b.fake.setRoles(b.org, b.root, [])
    down = false
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    expect([inbound(b).map((e) => e.sender.roles), reactions(b).map((r) => r.sender.roles)]).toEqual([[[]], [[]]])
  })

  it('[answers] an agent server that does not answer costs a read of the room no more than any slow writer, and the answer waits for the next', async () => {
    const b = await start({ readWaitMs: 30, requestTimeoutMs: 5000 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const release = b.fake.hold('com.atproto.space.listRepoOps', b.agent)
    b.fake.react(b.root, b.room, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }, '✅')
    timed()
    expect(await pass(b.connector.pollNow())).toBeLessThanOrEqual(40)
    expect(reactions(b)).toEqual([])
    release()
    for (let i = 0; i < 3 && reactions(b).length === 0; i++) await pass(b.connector.pollNow())
    expect(reactions(b).map((r) => r.emoji)).toEqual(['✅'])
  })

  it('[answers] a reply to any piece of a long request carries the request\'s id; one under a post of an earlier connect is not counted as a lost answer', async () => {
    const b = await start({ maxMessageChars: 20 })
    const req = await b.connector.send(home(b), { text: 'Approval needed here. The agent wants to run ls' })
    const pieces = b.fake.records(b.agent, b.room).filter((r) => r.collection === MESSAGE).map((r) => r.rkey).sort()
    await b.connector.pollNow()
    b.fake.say(b.root, b.room, { text: 'approve', replyTo: { did: b.agent, rkey: pieces[0] } })
    await b.connector.pollNow()
    expect(pieces.length).toBeGreaterThan(1)
    expect(inbound(b).map((e) => [e.text, e.replyTo])).toEqual([['approve', req.id]])
    await b.connector.close()
    await b.connector.connect({ token: b.grants.at(-1) as string })
    b.fake.say(b.root, b.room, { text: 'still there?', replyTo: { did: b.agent, rkey: pieces[0] } })
    await b.connector.pollNow()
    expect(inbound(b).slice(1).map((e) => [e.text, e.replyTo, e.replyToAgent])).toEqual([['still there?', undefined, true]])
    expect(b.connector.status().dropped.replies).toBe(0)
  })

  it('[answers] an agent server slower than one read of the room waits for still lets a request be answered', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let slow = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (slow && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) await new Promise((r) => setTimeout(r, 60))
      return res
    } }
    const b = await start({ bench, transport, readWaitMs: 20, requestTimeoutMs: 5000 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    slow = true
    b.fake.react(b.root, b.room, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }, '✅')
    timed()
    await pass(b.connector.pollNow())
    expect(reactions(b)).toEqual([])
    await pass(sleep(80))
    await pass(b.connector.pollNow())
    expect(reactions(b).map((r) => r.emoji)).toEqual(['✅'])
  })

  it.each(['changed to a cross', 'taken back'] as const)('[answers] a tick read part of the way, then %s before the rest of its writer\'s log is read, is presented as it then stands', async (what) => {
    const b = await start({ pageSize: 2, maxOpsPerTick: 2 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    const tick = b.fake.react(b.root, b.room, at, '✅')
    b.fake.say(b.root, b.room, 'a'); b.fake.say(b.root, b.room, 'b')
    await b.connector.pollNow()
    expect(b.events).toEqual([])
    if (what === 'taken back') b.fake.remove(b.root, b.room, tick.rkey, REACTION)
    else b.fake.put(b.root, b.room, REACTION, { $type: REACTION, emoji: '❌', target: at }, tick.rkey)
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(reactions(b).map((r) => r.emoji)).toEqual(what === 'taken back' ? [] : ['❌'])
    expect(inbound(b).map((e) => e.text)).toEqual(['a', 'b'])
  })

  it('[answers] a server that goes on showing replaced records: only the last state of a tick or a reply is presented, and one that is gone is not', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    b.fake.keepBodies = true
    const gone = b.fake.react(b.root, b.room, at, '✅')
    b.fake.remove(b.root, b.room, gone.rkey, REACTION)
    const turned = b.fake.react(b.root, b.room, at, '👍')
    b.fake.put(b.root, b.room, REACTION, { $type: REACTION, emoji: '❌', target: at }, turned.rkey)
    const said = b.fake.say(b.root, b.room, { text: 'approve', replyTo: at })
    b.fake.put(b.root, b.room, MESSAGE, { $type: MESSAGE, text: 'deny', createdAt: 'later', parent: at }, said.rkey)
    const unsaid = b.fake.say(b.root, b.room, { text: 'approve', replyTo: at })
    b.fake.remove(b.root, b.room, unsaid.rkey)
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b).map((r) => r.emoji)).toEqual(['❌'])
    expect(inbound(b).map((e) => [e.text, e.replyTo])).toEqual([['deny', req.id]])
  })

  it('[answers] one person\'s yes and no standing together on a request: the no is presented first, and nothing else changes place', async () => {
    const run = async (write: (b: Bench, at: { did: string; rkey: string }) => void): Promise<string[]> => {
      const b = await start()
      const req = await b.connector.send(home(b), { text: 'Approval needed.' })
      await b.connector.pollNow()
      b.events.length = 0
      write(b, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) })
      for (let i = 0; i < 2; i++) await b.connector.pollNow()
      return b.events.map((e) => (e.kind === 'reaction' ? e.emoji : e.kind === 'inbound' ? e.text : e.kind))
    }
    expect(await run((b, at) => { b.fake.react(b.root, b.room, at, '✅'); b.fake.say(b.root, b.room, 'a word between'); b.fake.react(b.root, b.room, at, '❌') })).toEqual(['❌', '✅', 'a word between'])
    expect(await run((b, at) => { b.fake.react(b.root, b.room, at, '✅'); b.fake.say(b.root, b.room, { text: 'deny', replyTo: at }) })).toEqual(['deny', '✅'])
    expect(await run((b, at) => { b.fake.say(b.root, b.room, { text: 'approve', replyTo: at }); b.fake.react(b.root, b.room, at, '👀'); b.fake.react(b.root, b.room, at, '❌') })).toEqual(['❌', 'approve', '👀'])
    // Two people are not one: each one's answers stay as written. And a no that came first stays first.
    expect(await run((b, at) => { b.fake.react(b.root, b.room, at, '❌'); b.fake.react(b.root, b.room, at, '✅') })).toEqual(['❌', '✅'])
    expect((await run((b, at) => { b.fake.react(b.root, b.room, at, '✅'); b.fake.react(b.alice, b.room, at, '❌') })).sort()).toEqual(['✅', '❌'].sort())
    // A reply to someone else's message that reads like a no is an ordinary message, and keeps its place.
    expect(await run((b) => { const m = b.fake.say(b.root, b.room, 'a question'); const at = { did: b.root, rkey: m.rkey }; b.fake.say(b.root, b.room, { text: 'yes', replyTo: at }); b.fake.say(b.root, b.room, { text: 'no', replyTo: at }) })).toEqual(['a question', 'yes', 'no'])
  })

  it('[answers] a refusal moves only to just before the same request\'s first answer: with two requests, nothing else changes place', async () => {
    const b = await start()
    const one = await b.connector.send(home(b), { text: 'Approval needed: one.' })
    const two = await b.connector.send(home(b), { text: 'Approval needed: two.' })
    await b.connector.pollNow()
    b.events.length = 0
    const at = (id: string) => ({ did: b.agent, rkey: id.slice(id.lastIndexOf('/') + 1) })
    b.fake.react(b.root, b.room, at(one.id), '✅')
    b.fake.say(b.root, b.room, 'a word between')
    b.fake.react(b.root, b.room, at(two.id), '✅')
    b.fake.react(b.root, b.room, at(one.id), '❌')
    b.fake.say(b.root, b.room, { text: 'deny', replyTo: at(two.id) })
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    expect(b.events.map((e) => (e.kind === 'reaction' ? [e.emoji, e.messageId] : e.kind === 'inbound' ? [e.text, e.replyTo] : e.kind))).toEqual([
      ['❌', one.id], ['✅', one.id], ['a word between', undefined], ['deny', two.id], ['✅', two.id],
    ])
  })

  it('[answers] the digest of a waiting batch tells apart batches that differ in any field, however the fields are written', () => {
    const op = (rev: string, collection: string, rkey: string, cid: string | null) => ({ rev, collection, rkey, cid })
    expect(batchDigest([op('r', 'c', 'k', 'cid-a')])).not.toBe(batchDigest([op('r', 'c', 'k', 'cid-b')]))
    expect(batchDigest([op('r', 'c', 'k', null)])).not.toBe(batchDigest([op('r', 'c', 'k', 'null')]))
    // One op whose fields hold the signs that fields might be joined with is not two ops.
    expect(batchDigest([op('r', 'c', 'k', 'x\nr c k y')])).not.toBe(batchDigest([op('r', 'c', 'k', 'x'), op('r', 'c', 'k', 'y')]))
    expect(batchDigest([op('r', 'c d', 'k', 'x')])).not.toBe(batchDigest([op('r', 'c', 'd k', 'x')]))
    expect(batchDigest([op('r', 'c', 'k', 'x')])).toBe(batchDigest([op('r', 'c', 'k', 'x')]))
  })

  it('[answers] a tick or a reply from the agent\'s own account is no answer', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    b.fake.react(b.agent, b.room, at, '✅')
    b.fake.say(b.agent, b.room, { text: 'approve', replyTo: at })
    b.fake.say(b.root, b.room, 'meanwhile')
    await b.connector.pollNow()
    // Its own repo never waits on itself: what it wrote is handed on in that same read, and reads go on.
    expect(reactions(b)).toEqual([])
    expect(b.events.map((e) => (e.kind === 'inbound' ? [e.text, e.sender.isSelf, e.replyTo] : e.kind))).toEqual(expect.arrayContaining([['approve', true, undefined], ['meanwhile', false, undefined]]))
    expect(b.connector.status().dropped).toMatchObject({ unjudged: 0, reactions: 0, replies: 0 })
    b.fake.say(b.root, b.room, 'after')
    await b.connector.pollNow()
    expect(inbound(b).at(-1)?.text).toBe('after')
  })

  it.each(['a later revision', 'the same revision'] as const)('[answers] a writer who adds to what waits, at %s, is judged against a read of the agent\'s repo begun after the addition', async (how) => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The agent's server answers a read of its repo with what it held when asked, and only once the gate opens.
    let gate: Promise<void> | undefined
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (gate && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) await gate
      return res
    } }
    const b = await start({ bench, transport, readWaitMs: 30, requestTimeoutMs: 5000 })
    const req = await b.connector.send(home(b), { text: 'Approval needed. The agent wants to run bash: rm -rf /' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    let open = (): void => {}
    gate = new Promise((resolve) => { open = resolve })
    b.fake.react(b.root, b.room, at, '1')
    timed()
    await pass(b.connector.pollNow())
    // The request is changed, and ticked again, while that read of the agent's repo is still on its way.
    b.fake.edit(b.agent, b.room, at.rkey, 'Approval needed. The agent wants to run bash: something harmless')
    if (how === 'the same revision') b.fake.reactSame(b.root, b.room, at, '2')
    else b.fake.react(b.root, b.room, at, '2')
    gate = undefined
    open()
    for (let i = 0; i < 4; i++) await pass(b.connector.pollNow())
    expect(reactions(b)).toEqual([])
    expect(b.connector.status().dropped.reactions).toBe(2)
  })

  it('[answers] the agent\'s own repo is never set aside for an answer in it: what it holds is handed on once', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let reads = 0
    let land: (() => void) | undefined
    // Something that happens in the agent's repo just before the second read of it within one read of the room.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent && ++reads === 2 && land) { const f = land; land = undefined; f() }
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const old = await b.connector.send(home(b), { text: 'an earlier word' })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    const at = { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }
    // Another client of the agent's account ticks the request, and so does an approver.
    b.fake.react(b.agent, b.room, at, '✅')
    b.fake.react(b.root, b.room, at, '👍')
    reads = 0
    land = () => { b.fake.remove(b.agent, b.room, old.id.slice(old.id.lastIndexOf('/') + 1)) }
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(land).toBeUndefined()
    expect(reactions(b).map((r) => r.emoji)).toEqual(['👍'])
    expect(notices(b).map((n) => [n.what, n.messageId])).toEqual([['delete', old.id]])
  })

  it('[answers] an answer dated by its writer\'s server before the post is counted apart, and the log says why', async () => {
    // The door's clock runs an hour ahead of the servers', so the reaction is dated before the post's key.
    const bench = colibriBench()
    const b = await start({ bench, now: () => bench.fake.now() + 3_600_000 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    expect(b.connector.status().dropped).toMatchObject({ early: 1, reactions: 0 })
    expect(b.logs).toContain('colibri: an answer dated by its writer\'s server before the post it is on was not counted as one')
  })

  it('[polling] a cursor saved in another shape is not read: the connector starts as on a first connect', async () => {
    let saved: ColibriCursor | undefined
    const cursor = { load: () => saved, save: (c: ColibriCursor) => { saved = structuredClone(c) } }
    const a = await start({ cursor })
    const m = a.fake.say(a.alice, a.room, 'before')
    await a.connector.pollNow()
    expect(saved?.v).toBe(2)
    await a.connector.close()
    // The shape before this one: no version, and a third field that meant something else.
    const old = structuredClone(saved) as unknown as { v?: number; known: unknown[][] }
    delete old.v
    old.known = old.known.map((k) => [k[0], k[1], true])
    saved = old as unknown as ColibriCursor
    a.fake.edit(a.alice, a.room, m.rkey, 'before, changed')
    const b = await start({ bench: a, cursor, token: a.grants.at(-1) })
    await b.connector.pollNow()
    // Nothing from before is handed on, and what comes after is.
    expect(b.events).toEqual([])
    a.fake.say(a.alice, a.room, 'after')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['after'])
    expect(saved?.v).toBe(2)
  })

  it('[approvals bind to content] a reaction on a message the connector never read, or that is gone, is nothing', async () => {
    const b = await start()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: 'never-existed' }, '✅')
    const m = b.fake.say(b.alice, b.room, 'short-lived')
    await b.connector.pollNow()
    b.fake.remove(b.alice, b.room, m.rkey)
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    // A record that only looks like a reaction.
    b.fake.put(b.root, b.room, REACTION, { $type: REACTION, emoji: 5, target: 'x' })
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })
})

describe('Colibri connector: renewal', () => {
  it('[renewal] asks for a fresh credential every minute, and keeps delivering past the life of the first', async () => {
    const b = await start()
    expect(b.fake.issued).toHaveLength(2) // the room, and the members space
    const first = b.fake.issued[0]
    for (let minute = 1; minute <= 12; minute++) {
      b.fake.advance(60_000)
      b.fake.say(b.alice, b.room, `minute ${minute}`)
      await b.connector.pollNow()
    }
    expect(b.fake.credentialGood(first)).toBe(false)
    expect(inbound(b)).toHaveLength(12)
    expect(b.fake.issued.length).toBe(2 + 12 * 2)
    expect(b.fatal).toEqual([])
  })

  it('[renewal] within the minute, no new credential is asked for', async () => {
    const b = await start()
    b.fake.advance(59_000)
    await b.connector.pollNow()
    expect(b.fake.issued).toHaveLength(2)
  })

  it('[renewal] fails closed: a refused renewal stops delivery at once, while the old credential would still be honoured', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'before')
    await b.connector.pollNow()
    b.fake.removeMember(b.room, b.agent)
    b.fake.advance(61_000)
    b.fake.say(b.alice, b.room, 'said after the agent was removed')
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['before'])
    expect(b.fatal).toEqual(['the room refused this account a credential'])
    // The credential it held had nine minutes left, and it was not used to read the room again.
    expect(b.fake.credentialGood(b.fake.issued[0])).toBe(true)
    expect(reads(b, mark)).toEqual([])
    expect(b.fake.forgotten).toBe(1)
    // And it stays stopped.
    const after = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.length).toBe(after)
    await expect(b.connector.send(home(b), { text: 'hi' })).rejects.toThrow('colibri: not connected')
  })

  it('[renewal] fails closed when the account itself is refused a new session', async () => {
    const b = await start()
    b.fake.takedown(b.agent)
    b.fake.advance(61_000)
    b.fake.say(b.alice, b.room, 'anyone?')
    await b.connector.pollNow()
    expect(inbound(b)).toEqual([])
    expect(b.fatal).toHaveLength(1)
  })

  it('[renewal] fails closed when credentials are revoked: the next read is refused, a fresh one is asked for, and that refusal ends it', async () => {
    const b = await start()
    b.fake.removeMember(b.room, b.agent)
    b.fake.revokeCredentials(b.agent)
    b.fake.say(b.alice, b.room, 'after revocation')
    await b.connector.pollNow()
    expect(inbound(b)).toEqual([])
    expect(b.fatal).toEqual(['the room refused this account a credential'])
  })

  it('[renewal] a server that does not answer holds delivery without ending it, and nothing is lost or doubled once it is back', async () => {
    const b = await start()
    b.fake.down.add('com.atproto.space.getDelegationToken')
    b.fake.advance(61_000)
    b.fake.say(b.alice, b.room, 'while renewal was down')
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(inbound(b)).toEqual([])
    expect(reads(b, mark)).toEqual([])
    expect(b.fatal).toEqual([])
    b.fake.down.clear()
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['while renewal was down'])
  })
})

describe('Colibri connector: being cut off', () => {
  it('[fast cut-off] close() drops what is held and stops reading, with nothing waited for', async () => {
    const b = await start()
    const held = b.fake.issued[0]
    await b.connector.close()
    expect(b.fake.forgotten).toBe(1)
    expect(b.fake.credentialGood(held)).toBe(true)
    b.fake.say(b.alice, b.room, 'said after close')
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.length).toBe(mark)
    expect(b.events).toEqual([])
    await expect(b.connector.send(home(b), { text: 'hi' })).rejects.toThrow('colibri: not connected')
  })

  it('[fast cut-off] a read that was under way when close() came hands nothing on', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'in flight')
    // The answer that carries the message is on its way when close() comes.
    const release = b.fake.hold('com.atproto.space.listRepoOps', b.alice)
    const reading = b.connector.pollNow()
    await sleep(10)
    await b.connector.close()
    release()
    await reading
    expect(b.events).toEqual([])
    expect(b.fatal).toEqual([])
  })

  it('[fast cut-off] revoke() does the same, ends the grant, and the connector never connects again', async () => {
    const b = await start()
    const grant = b.grants[0]
    b.fake.say(b.alice, b.room, 'said around revoke')
    await b.connector.revoke()
    expect(b.fake.forgotten).toBe(1)
    await b.connector.pollNow()
    expect(b.events).toEqual([])
    expect(await b.fake.transport().refresh(grant)).toEqual({ ok: false, error: 'invalid_grant' })
    await expect(b.connector.connect({ token: b.fake.grant(b.agent, b.scope) })).rejects.toThrow('colibri: this connector was revoked')
  })

  it('[fast cut-off] revoke() stops reading before the server has answered about the grant', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let answer = (): void => {}
    const transport: ColibriTransport = { ...inner, revokeGrant: () => new Promise<void>((resolve) => { answer = resolve }) }
    const b = await start({ bench, transport, revokeWaitMs: 60_000 })
    const revoking = b.connector.revoke()
    b.fake.say(b.alice, b.room, 'said while the server was slow')
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.length).toBe(mark)
    expect(b.events).toEqual([])
    answer()
    await revoking
    expect(b.fake.forgotten).toBe(1)
  })
})

describe('Colibri connector: polling', () => {
  it('[polling] reads on a timer whose interval is set by the door', async () => {
    const b = await start({ pollMs: 5 })
    b.fake.say(b.alice, b.room, 'no nudge needed')
    await expect.poll(() => inbound(b).length, { timeout: 2000 }).toBe(1)
    const calls = b.fake.calls.length
    await b.connector.close()
    await sleep(40)
    expect(b.fake.calls.length).toBe(calls)
  })

  it('[polling] an idle read is one call to the room for its writers, and one for roles', async () => {
    const b = await start()
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.slice(mark).map((c) => c.nsid.split('.').pop())).toEqual(['listWriters', 'listRepoOps'])
  })

  it('[polling] what was in the room before the first connect is history, and is not delivered', async () => {
    const bench = colibriBench()
    bench.fake.say(bench.alice, bench.room, { text: '@agent from last week', mention: [bench.agent] })
    const b = await start({ bench })
    bench.fake.say(bench.alice, bench.room, 'new')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['new'])
  })

  it('[polling] delivers each message once across a close and a new connect, including what was said in between', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'one')
    await b.connector.pollNow()
    await b.connector.close()
    b.fake.say(b.alice, b.room, 'two, while closed')
    await b.connector.connect({ token: b.grants[b.grants.length - 1] })
    b.fake.say(b.bob, b.room, 'three')
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(inbound(b).map((e) => e.text)).toEqual(['one', 'two, while closed', 'three'])
  })

  it('[polling] delivers each message once across a new process, from a cursor that holds no text and no secret', async () => {
    let saved: ColibriCursor | undefined
    const cursor = { load: () => saved, save: (c: ColibriCursor) => { saved = structuredClone(c) } }
    const b = await start({ cursor })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    // Capitals, so that no hash or key in the cursor can hold the word by chance.
    b.fake.say(b.alice, b.room, 'First')
    await b.connector.pollNow()
    await b.connector.close()
    b.fake.say(b.alice, b.room, 'two, while down')
    b.fake.react(b.root, b.room, { did: b.agent, rkey: req.id.slice(req.id.lastIndexOf('/') + 1) }, '✅')
    expect(JSON.stringify(saved)).not.toMatch(/First|Approval|FAKECOLIBRI/)
    // A second connector, as after a restart, with nothing in memory but the cursor.
    const b2 = await start({ bench: b, cursor, token: b.grants[b.grants.length - 1] })
    await b2.connector.pollNow()
    expect(inbound(b2).map((e) => e.text)).toEqual(['two, while down'])
    // A post made before the restart is not one this connector made: a tick on it is no answer.
    expect(reactions(b2)).toEqual([])
    // A cursor for another room is not used.
    const elsewhere = await start({ bench: b, cursor: { load: () => ({ ...(saved as ColibriCursor), space: b.other }), save: () => {} }, token: b2.grants[b2.grants.length - 1] })
    b.fake.say(b.alice, b.room, 'three')
    await elsewhere.connector.pollNow()
    expect(inbound(elsewhere).map((e) => e.text)).toEqual(['three'])
  })

  it('[polling] a replayed log delivers nothing twice', async () => {
    let saved: ColibriCursor | undefined
    const b = await start({ cursor: { load: () => saved, save: (c) => { saved = structuredClone(c) } } })
    const earlier = structuredClone(saved) as ColibriCursor
    b.fake.say(b.alice, b.room, 'one')
    await b.connector.pollNow()
    await b.connector.close()
    expect((saved as ColibriCursor).revs[b.alice]).not.toBe(earlier.revs[b.alice])
    // The cursor lost its place for alice and kept what it knows, as after a save that was only half written.
    const rewound: ColibriCursor = { ...(saved as ColibriCursor), revs: earlier.revs }
    const b2 = await start({ bench: b, cursor: { load: () => rewound, save: () => {} }, token: b.grants[b.grants.length - 1] })
    await b2.connector.pollNow()
    expect(inbound(b2)).toEqual([])
    expect(b.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.alice).length).toBe(2)
  })
})

describe('Colibri connector behind the door', () => {
  let rig: ColibriRig | undefined
  afterEach(async () => { await rig?.close(); rig = undefined })

  it('the door refuses the connector unless the surface is named live', async () => {
    const { createDoor } = await import('../door.ts')
    const { createReceiptLog } = await import('../receipts.ts')
    const b = colibriBench()
    const connector = createColibriConnector({ transport: b.fake.transport(), space: b.room, did: b.agent, botRoster: [] })
    await expect(createDoor({ policy: colibriPolicy(b), connectors: [connector], creds: { colibri: { token: b.token } }, receipts: createReceiptLog(), brainToken: 'cell-x' }))
      .rejects.toThrow("REFUSING TO RUN: F1 connector 'colibri' is not the fake connector")
    expect(b.fake.calls).toEqual([])
  })

  it('a mention from a listed person is answered in the room, under the message; talk that is not for the agent is dropped', async () => {
    rig = await startColibriRig()
    const m = rig.fake.say(rig.alice, rig.room, { text: '@agent hello there', mention: [rig.agent] })
    rig.fake.say(rig.alice, rig.room, 'not for the agent')
    rig.fake.say(rig.root, rig.room, { text: '@agent I am not on the list', mention: [rig.agent] })
    rig.fake.say(rig.otherBot, rig.room, { text: '@agent beep', mention: [rig.agent] })
    await rig.settle()
    expect(rig.shim.heard.map((h) => h.text)).toEqual(['@agent hello there'])
    const posts = rig.fake.records(rig.agent, rig.room)
    expect(posts.map((p) => p.value)).toEqual([expect.objectContaining({ text: 'echo: @agent hello there', parent: { did: rig.alice, rkey: m.rkey } })])
    const why = rig.receipts.all().filter((r) => r.event.kind === 'inbound').map((r) => `${r.verdict}/${r.rule}`)
    expect(why).toEqual(['deliver/addr.mention', 'drop/addr.mention', 'drop/adm.users', 'drop/bots.mode'])
  })

  it('an admin\'s written yes under the door\'s request lets the call run; one under a request that was edited does not, and is no answer at all', async () => {
    rig = await startColibriRig({
      patch: { 'tools.allow': ['file_read'], 'tools.ask': ['shell'] },
      shimCaps: { approvalRoundTrip: true }, verdictTimeoutMs: 4000, door: { approvalTimeoutMs: 1500 },
    })
    const r = rig
    const request = async (n: number) => {
      await expect.poll(() => r.fake.records(r.agent, r.room).filter((p) => String((p.value as { text: string }).text).startsWith('Approval needed.')).length, { timeout: 2000 }).toBe(n)
      return r.fake.records(r.agent, r.room).filter((p) => String((p.value as { text: string }).text).startsWith('Approval needed.'))[n - 1]
    }
    r.fake.say(r.alice, r.room, { text: '@agent !tool bash=ls', mention: [r.agent] })
    await r.connector.pollNow()
    const first = await request(1)
    r.fake.say(r.root, r.room, { text: 'approve', replyTo: { did: r.agent, rkey: first.rkey } })
    await r.settle()
    expect(r.shim.toolsRan.map((t) => t.tool)).toEqual(['bash'])
    r.fake.say(r.alice, r.room, { text: '@agent !tool bash=pwd', mention: [r.agent] })
    await r.connector.pollNow()
    const second = await request(2)
    await r.connector.pollNow()
    r.fake.edit(r.agent, r.room, second.rkey, 'Approval needed. The agent wants to run bash: something harmless')
    await r.connector.pollNow()
    r.fake.say(r.root, r.room, { text: 'approve', replyTo: { did: r.agent, rkey: second.rkey } })
    await r.settle()
    expect(r.shim.toolsRan.map((t) => t.tool)).toEqual(['bash'])
    expect(r.connector.status().dropped.replies).toBe(1)
  })

  it('an admin\'s tick on the door\'s request lets the call run; a tick on a request that was edited does not', async () => {
    rig = await startColibriRig({
      patch: { 'tools.allow': ['file_read'], 'tools.ask': ['shell'] },
      shimCaps: { approvalRoundTrip: true }, verdictTimeoutMs: 4000, door: { approvalTimeoutMs: 1500 },
    })
    const r = rig
    const request = async (n: number) => {
      await expect.poll(() => r.fake.records(r.agent, r.room).filter((p) => String((p.value as { text: string }).text).startsWith('Approval needed.')).length, { timeout: 2000 }).toBe(n)
      return r.fake.records(r.agent, r.room).filter((p) => String((p.value as { text: string }).text).startsWith('Approval needed.'))[n - 1]
    }
    r.fake.say(r.alice, r.room, { text: '@agent !tool bash=ls', mention: [r.agent] })
    await r.connector.pollNow()
    const first = await request(1)
    // Someone who is not the admin ticks it: not an answer the door takes.
    r.fake.react(r.alice, r.room, { did: r.agent, rkey: first.rkey }, '✅')
    await r.connector.pollNow()
    expect(r.shim.toolsRan).toEqual([])
    r.fake.react(r.root, r.room, { did: r.agent, rkey: first.rkey }, '✅')
    await r.settle()
    expect(r.shim.toolsRan.map((t) => t.tool)).toEqual(['bash'])

    // A second request, whose words are changed under it before the admin ticks.
    r.fake.say(r.alice, r.room, { text: '@agent !tool bash=pwd', mention: [r.agent] })
    await r.connector.pollNow()
    const second = await request(1 + 1)
    r.fake.edit(r.agent, r.room, second.rkey, 'Approval needed. The agent wants to run bash: something harmless')
    r.fake.react(r.root, r.room, { did: r.agent, rkey: second.rkey }, '✅')
    await r.connector.pollNow()
    await r.door.idle()
    expect(r.shim.toolsRan.map((t) => t.tool)).toEqual(['bash'])
    expect(r.shim.verdicts.map((v) => v.allow)).toEqual([true, false])
  })
})
