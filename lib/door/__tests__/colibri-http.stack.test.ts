// @vitest-environment node
//
// The Colibri connector and its HTTP transport against real AT Protocol
// servers on this machine. Not part of the default suite: it runs only through
// `npm run colibri:stack`, and only when COLIBRI_STACK_NET names the file the
// local stack wrote. Every account, room and grant here is a throwaway.
// COLIBRI_STACK_LEXICONS may name the `lexicons` folder of Colibri's own
// lexicon package; the space types and records published are then Colibri's.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectorEvent, ConnectorInbound } from '../connector.ts'
import { consentScope } from '../connectors/colibri-consent.ts'
import { createColibriHttpTransport, httpSend } from '../connectors/colibri-http.ts'
import { cidOfBytes } from '../connectors/colibri-verify.ts'
import { createColibriConnector, MEMBER, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, REACTION, type ColibriConnector, type ColibriTransport } from '../connectors/colibri.ts'
import {
  bearer, CHANNEL_TYPE, createSpace, headlessGrant, MEMBERS_LABEL, MEMBERS_ROLE, loadStackNet, mintAccount, publishLexicons, putMembers, removeMembers, stackCall, writeRecord,
  type HeadlessGrant, type StackAccount, type StackNet,
} from '../testing/colibri-stack.ts'

const netPath = process.env.COLIBRI_STACK_NET
const lexiconDir = process.env.COLIBRI_STACK_LEXICONS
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
  const transportFor = (g: HeadlessGrant, plcUrl = net.plc): ColibriTransport => createColibriHttpTransport({
    did: agent.did, clientId: g.clientId, loadDpopKey: () => g.dpop.privateKey.export({ format: 'jwk' }), plcUrl, allowLoopbackHttp: true,
  })
  const connectorFor = (t: ColibriTransport, extra: Partial<Parameters<typeof createColibriConnector>[0]> = {}): ColibriConnector => createColibriConnector({
    transport: t, space: room, did: agent.did, botRoster: [], mentionNames: [agent.handle], pollMs: 3_600_000, renewMs: 2000, requestTimeoutMs: 10_000,
    log: (l) => logs.push(l), onFatal: (w) => fatal.push(w), onGrantRotated: (g) => grants.push(g), ...extra,
  })

  beforeAll(async () => {
    net = loadStackNet(netPath as string)
    await publishLexicons(net, process.env.COLIBRI_STACK_LEXICON_PASSWORD ?? '', lexiconDir)
    observed.lexicons = lexiconDir ? "Colibri's own" : 'stand-ins'
    org = await mintAccount(net, 'org'); agent = await mintAccount(net, 'agent'); human1 = await mintAccount(net, 'human')
    human2 = await mintAccount(net, 'away', 'outside')
    // A room key in the form Colibri's channel type asks for.
    const key = `3${Array.from({ length: 12 }, () => '234567abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 32)]).join('')}`
    room = await createSpace(org, CHANNEL_TYPE, key)
    other = await createSpace(org, CHANNEL_TYPE, `${key.slice(0, 12)}${key[12] === '2' ? '3' : '2'}`)
    members = await createSpace(org, MEMBERS_SPACE_TYPE, 'self')
    const rw = (a: StackAccount) => ({ did: a.did, read: true, write: true })
    await putMembers(org, room, [rw(agent), rw(human1), rw(human2)])
    await putMembers(org, other, [rw(agent), rw(human1)])
    await putMembers(org, members, [{ did: agent.did, read: true, write: false }])
    expect((await writeRecord(org, members, MEMBER, { subject: human1.did, roles: ['r-staff'] })).ok).toBe(true)
    // The members space also holds a community's roles and labels, which the grant does not reach.
    expect((await writeRecord(org, members, MEMBERS_ROLE, { name: 'staff', permissions: [] }, 'r-staff')).ok).toBe(true)
    expect((await writeRecord(org, members, MEMBERS_LABEL, { name: 'garden' })).ok).toBe(true)
    // Said before the agent arrives: history.
    expect((await writeRecord(human1, room, MESSAGE, { text: 'before the agent came', createdAt: new Date().toISOString() })).ok).toBe(true)
    // The scope the consent command asks for, as it asks for it.
    roomScope = consentScope(room)
    expect(roomScope).toBe(`atproto space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key}&collection=${MESSAGE}&collection=${REACTION}&action=read&action=create&action=delete space:${MEMBERS_SPACE_TYPE}?authority=${org.did}&skey=self&collection=${MEMBER}&action=read`)
  })
  afterAll(async () => {
    await connector?.close()
  })

  it('connects with a room-pinned grant, and hands on nothing that was there before', async () => {
    const g = await headlessGrant(net.garden.url, agent, roomScope)
    observed.grantedScope = g.scope
    // Asked with member records named, it comes back as it was asked.
    expect(g.scope).toBe(roomScope)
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
    // The members space was read whole, its role and label records with its member records, and it added up to its commit.
    expect(logs.filter((l) => l.includes('does not add up to its commit'))).toEqual([])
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

  it('reads a member whole again after its server starts its log over, and hears what is new', async () => {
    const w = await writeRecord(human2, room, MESSAGE, { text: 'before the clear', createdAt: new Date().toISOString() })
    expect(w.ok).toBe(true)
    await connector.pollNow(); await connector.pollNow()
    expect(inbound().at(-1)?.text).toBe('before the clear')
    // The member clears its records in the room: the server drops them and its log, and moves to a new revision.
    const cleared = await stackCall(human2.pds, 'POST', 'com.atproto.space.clearRecords', { space: room, repo: human2.did }, bearer(human2))
    observed.clearRecords = { ok: cleared.ok, status: cleared.status, error: cleared.error }
    expect(cleared.ok).toBe(true)
    expect((await writeRecord(human2, room, MESSAGE, { text: 'after the clear', createdAt: new Date().toISOString() })).ok).toBe(true)
    const before = events.length
    logs.length = 0
    for (let i = 0; i < 4; i++) await connector.pollNow()
    const since = events.slice(before)
    observed.afterClear = { logs: [...new Set(logs)], kinds: since.map((e) => e.kind) }
    expect(since.filter((e): e is ConnectorInbound => e.kind === 'inbound').map((e) => e.text)).toEqual(['after the clear'])
    // What it had heard from that member and is no longer there is said to be gone. Nothing old is heard again.
    expect(since.filter((e) => e.kind === 'notice' && e.what === 'delete').map((e) => e.kind === 'notice' && e.messageId)).toContain(`${room}/${human2.did}/${MESSAGE}/${rkeyOf(w.body.uri)}`)
    expect(logs).toContain('colibri: one repo whose log no longer added up was read whole again, and it adds up')
    // And the member is read on by its log from there.
    expect((await writeRecord(human2, room, MESSAGE, { text: 'and on', createdAt: new Date().toISOString() })).ok).toBe(true)
    logs.length = 0
    await connector.pollNow(); await connector.pollNow()
    expect([inbound().at(-1)?.text, logs.filter((l) => l.includes('add'))]).toEqual(['and on', []])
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
    const wide = await headlessGrant(net.garden.url, agent, `${roomScope} space:${CHANNEL_TYPE}?authority=${org.did}&skey=${other.slice(other.lastIndexOf('/') + 1)}`)
    observed.wideScope = wide.scope
    const t = transportFor(wide)
    await expect(connectorFor(t).connect({ token: wide.refreshToken })).rejects.toThrow('colibri: the session reaches a room other than its own')
    const managing = await headlessGrant(net.garden.url, agent, `atproto space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key}&manage=update space:${MEMBERS_SPACE_TYPE}?authority=${org.did}&skey=self&collection=${MEMBER}&action=read`)
    observed.manageScope = managing.scope
    await expect(connectorFor(transportFor(managing)).connect({ token: managing.refreshToken })).rejects.toThrow('colibri: the session carries a right to manage a room')
    // A grant for the room with no collections named reaches every collection the room type declares.
    const bare = await headlessGrant(net.garden.url, agent, `atproto space:${CHANNEL_TYPE}?authority=${org.did}&skey=${key}`)
    observed.bareScope = bare.scope
    const all = new URLSearchParams(bare.scope.split(' ')[1].split('?')[1]).getAll('collection')
    const c = connectorFor(transportFor(bare))
    if (all.some((x) => x !== MESSAGE && x !== REACTION)) await expect(c.connect({ token: bare.refreshToken })).rejects.toThrow('colibri: the session may write more than messages and reactions in its room')
    // Where the type declares only those two, the grant still names no action, which is every action: changing a record among them.
    else await expect(c.connect({ token: bare.refreshToken })).rejects.toThrow('colibri: the session does not name the actions it may take in its room, which gives it all of them')
    // The same room with update named beside the three the connector uses is refused too.
    const updating = await headlessGrant(net.garden.url, agent, roomScope.replace('&action=delete ', '&action=delete&action=update '))
    observed.updateScope = updating.scope
    await expect(connectorFor(transportFor(updating)).connect({ token: updating.refreshToken })).rejects.toThrow(/^colibri: the session (may change records in its room, and the agent only makes and removes its own|does not name the actions it may take in its room, which gives it all of them)$/)
    // The members space with no collection named comes back with every collection its type declares, and is refused.
    const bareMembers = await headlessGrant(net.garden.url, agent, roomScope.replace(`&collection=${MEMBER}&action=read`, '&action=read'))
    observed.bareMembersScope = bareMembers.scope
    expect(new URLSearchParams(bareMembers.scope.split(' ')[2].split('?')[1]).getAll('collection').sort()).toEqual([MEMBERS_LABEL, MEMBER, MEMBERS_ROLE].sort())
    await expect(connectorFor(transportFor(bareMembers)).connect({ token: bareMembers.refreshToken })).rejects.toThrow('colibri: the session reaches more of the members space than its member records')
    expect(logs.filter((l) => l === 'colibri: a session that was refused had its grant ended at the account server').length).toBeGreaterThanOrEqual(3)
  })

  it('hears a message with a file attached, in the shape Colibri writes it, and its record adds up', async () => {
    // The file goes to the member's own server first, as Colibri's app sends it, and the record names it by its content.
    const up = await httpSend(`${human1.pds}/xrpc/com.atproto.repo.uploadBlob`, { method: 'POST', headers: { ...bearer(human1), 'content-type': 'text/plain' }, body: 'a small picture', maxBytes: 10_000, allowLoopbackHttp: true })
    const blob = JSON.parse(up.text).blob
    expect(blob.ref.$link).toBe(cidOfBytes(Buffer.from('a small picture')))
    const w = await writeRecord(human1, room, MESSAGE, {
      text: 'see attached', createdAt: new Date().toISOString(),
      attachments: [{ blob, name: 'plan.txt', alt: 'a plan' }],
    })
    observed.attachmentWrite = { ok: w.ok, status: w.status, error: w.error }
    expect(w.ok).toBe(true)
    const before = inbound().length
    await connector.pollNow()
    const got = inbound().slice(before).filter((e) => e.sender.id === human1.did)
    expect(got.map((e) => e.text)).toEqual(['see attached'])
    observed.attachmentEvent = { attachments: got[0].attachments }
    expect(got[0].attachments).toHaveLength(1)
    expect(logs.filter((l) => l.includes('does not add up'))).toEqual([])
  })

  it('takes what a member\'s server says only when it adds up to the commit the member\'s repo vouches for', async () => {
    // A stand-in for the DID directory and for one member's server, on a loopback port the system picks. It passes
    // everything through, and changes a read of that member's repo when told to.
    let spoil: 'nothing' | 'text' | 'drop' | 'commit' | 'code' = 'nothing'
    const pass = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      const url = req.url ?? '/'
      if (url.startsWith('/did:')) {
        const doc = JSON.parse((await httpSend(`${net.plc}${url}`, { method: 'GET', maxBytes: 100_000, allowLoopbackHttp: true })).text)
        if (decodeURIComponent(url.slice(1)) === human2.did) for (const s of doc.service ?? []) if (s.id === '#atproto_pds') s.serviceEndpoint = base
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(doc)); return
      }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'connection') headers[k] = v
      const up = await httpSend(`${human2.pds}${url}`, { method: 'GET', headers, maxBytes: 2_000_000, allowLoopbackHttp: true })
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(up.headers)) if (typeof v === 'string' && !['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(k)) out[k] = v
      let text = up.text
      // The log, the whole repo and its commit are changed alike, so that neither way of reading gets a true answer.
      if (up.status === 200 && /listRepoOps|listRecords|getLatestCommit/.test(url) && spoil !== 'nothing') {
        const body = JSON.parse(text)
        const rows: { value?: { text?: string } }[] = body.ops ?? body.records ?? []
        if (spoil === 'text') for (const op of rows) if (op.value?.text === 'the true words') op.value.text = 'other words'
        if (spoil === 'drop' && rows.length > 0) body[body.ops ? 'ops' : 'records'] = rows.filter((op) => op.value?.text !== 'the true words')
        if (spoil === 'commit' && body.commit) body.commit.rev = `${String(body.commit.rev).slice(0, 12)}${String(body.commit.rev).endsWith('2') ? '3' : '2'}`
        if (spoil === 'code') { delete out.signature; delete out['signature-input'] }
        text = JSON.stringify(body)
      }
      res.writeHead(up.status, out); res.end(text)
    }
    const proxy = http.createServer((req, res) => { pass(req, res).catch(() => { res.writeHead(502); res.end() }) })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    try {
      const g = await headlessGrant(net.garden.url, agent, roomScope)
      const seen: ConnectorEvent[] = []
      const said: string[] = []
      const c = connectorFor(transportFor(g, base), { resyncMs: 20, resyncMaxMs: 40, log: (l) => said.push(l), onFatal: () => {}, onGrantRotated: () => {} })
      await c.connect({ token: g.refreshToken })
      c.onEvent((e) => seen.push(e))
      const texts = (): string[] => seen.filter((e): e is ConnectorInbound => e.kind === 'inbound').map((e) => e.text)
      // Untouched, the member's whole log is read through the stand-in and adds up: what was there before is history.
      for (let i = 0; i < 3; i++) await c.pollNow()
      expect([texts(), said.filter((l) => l.includes('does not add up'))]).toEqual([[], []])
      expect((await writeRecord(human2, room, MESSAGE, { text: 'the true words', createdAt: new Date().toISOString() })).ok).toBe(true)
      for (const how of ['text', 'drop', 'commit', 'code'] as const) {
        spoil = how
        said.length = 0
        expect((await writeRecord(human1, room, MESSAGE, { text: `meanwhile ${how}`, createdAt: new Date().toISOString() })).ok).toBe(true)
        await c.pollNow(); await sleep(30); await c.pollNow()
        observed[`tampered:${how}`] = [...new Set(said)]
        // The member on the honest server is still heard. The changed answer is not used, in whole or in part.
        expect(texts()).toEqual(['text', 'drop', 'commit', 'code'].slice(0, ['text', 'drop', 'commit', 'code'].indexOf(how) + 1).map((h) => `meanwhile ${h}`))
      }
      // Through all four, the first refusal was said, and the true words were never handed on changed or early.
      expect(texts().filter((t) => t === 'the true words' || t === 'other words')).toEqual([])
      // Once the answer is the server's own again, the message is read from where the connector stood.
      spoil = 'nothing'
      for (let i = 0; i < 12 && texts().at(-1) !== 'the true words'; i++) { await sleep(45); await c.pollNow() }
      expect(texts().at(-1)).toBe('the true words')
      expect(texts().filter((t) => t === 'other words')).toEqual([])
      await c.revoke()
    } finally {
      proxy.closeAllConnections()
      await new Promise((resolve) => proxy.close(resolve))
    }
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
