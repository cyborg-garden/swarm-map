// @vitest-environment node
//
// The Colibri connector when things go wrong around it: a member server that
// is down or never answers, a restart, a post and a read at the same moment, a
// close or a revoke in the middle of something, long lists, and records made
// to mislead. Each test names the rule it holds the connector to. Nothing
// leaves this process: the tripwire is armed and must record nothing.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../conformance/guards/tripwire.ts'
import type { ConnectorInbound, NoticeEvent, ReactionEvent } from '../connector.ts'
import { cidOf } from '../connectors/colibri-verify.ts'
import { ColibriSendError, createColibriConnector, MEMBER, MENTION, MESSAGE, REACTION, scopeProblem, type ColibriCursor, type ColibriTransport } from '../connectors/colibri.ts'
import { colibriBench, startConnector, STAFF_ROLE, type ColibriBench, type ConnectorBench } from '../testing/colibri-rig.ts'

armTripwire()

type Bench = ConnectorBench
const open: { close(): Promise<void> }[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const c of open.splice(0)) await c.close()
  expect(tripwireAttempts()).toEqual([])
})
const start = async (opts: Parameters<typeof startConnector>[0] = {}): Promise<Bench> => {
  const b = await startConnector(opts)
  open.push(b.connector)
  return b
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** Under a clock the test holds: let the time pass, a little at a time, until this is done. */
const pass = async (work: Promise<unknown>, step = 5): Promise<void> => {
  let done = false
  void work.then(() => { done = true }, () => { done = true })
  while (!done) { await new Promise((r) => setImmediate(r)); if (!done) await vi.advanceTimersByTimeAsync(step) }
  await work
}
const inbound = (b: Bench): ConnectorInbound[] => b.events.filter((e): e is ConnectorInbound => e.kind === 'inbound')
const texts = (b: Bench): string[] => inbound(b).map((e) => e.text)
const notices = (b: Bench): NoticeEvent[] => b.events.filter((e): e is NoticeEvent => e.kind === 'notice')
const reactions = (b: Bench): ReactionEvent[] => b.events.filter((e): e is ReactionEvent => e.kind === 'reaction')
const home = (b: ColibriBench) => ({ id: b.room, kind: 'channel' as const })
const rkeyOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1)
const inRoom = (b: ColibriBench, did = b.agent): string[] => b.fake.records(did, b.room).filter((r) => r.collection === MESSAGE).map((r) => (r.value as { text: string }).text)
const failure = async (p: Promise<unknown>): Promise<ColibriSendError> => p.then(() => { throw new Error('the post went through') }, (e) => e as ColibriSendError)
/** A cursor store in memory. */
const memory = (): { saved: ColibriCursor | undefined; load(): ColibriCursor | undefined; save(c: ColibriCursor): void } => {
  const store = { saved: undefined as ColibriCursor | undefined, load: () => store.saved, save: (c: ColibriCursor) => { store.saved = structuredClone(c) } }
  return store
}

describe('Colibri connector: one member server failing', () => {
  it('[one bad host] a server that is down loses nobody else\'s messages, and its own are delivered once it is back', async () => {
    const b = await start()
    // Both are listed writers already, alice before bob.
    b.fake.say(b.alice, b.room, 'warm-up'); b.fake.say(b.bob, b.room, 'warm-up'); b.fake.say(b.root, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.downHosts.add(b.bob)
    b.fake.say(b.alice, b.room, 'hello from alice')
    b.fake.say(b.bob, b.room, 'bob writes while his server is down')
    b.fake.say(b.root, b.room, 'root is listed after bob')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['hello from alice', 'root is listed after bob'])
    await b.connector.pollNow()
    b.fake.downHosts.clear()
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['hello from alice', 'root is listed after bob', 'bob writes while his server is down'])
    expect(b.fatal).toEqual([])
  })

  it('[one bad host] edits, deletes and reactions by others get through too', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    const m = b.fake.say(b.alice, b.room, 'first'); const gone = b.fake.say(b.alice, b.room, 'going'); b.fake.say(b.bob, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.downHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'unreachable')
    b.fake.edit(b.alice, b.room, m.rkey, 'second'); b.fake.remove(b.alice, b.room, gone.rkey)
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    await b.connector.pollNow()
    expect(notices(b).map((n) => n.what)).toEqual(['edit', 'delete'])
    expect(reactions(b).map((r) => r.sender.id)).toEqual([b.root])
  })

  it('[one bad host] a writer\'s place does not move past what was not handed on: its cursor is saved only after delivery', async () => {
    const cursor = memory()
    const b = await start({ cursor })
    b.fake.say(b.alice, b.room, 'warm-up'); b.fake.say(b.bob, b.room, 'warm-up')
    await b.connector.pollNow()
    const before = structuredClone(cursor.saved?.revs)
    b.fake.downHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'not read yet')
    await b.connector.pollNow()
    expect(cursor.saved?.revs[b.bob]).toBe(before?.[b.bob])
    b.fake.downHosts.clear()
    await b.connector.pollNow()
    expect(cursor.saved?.revs[b.bob]).not.toBe(before?.[b.bob])
    expect(texts(b)).toEqual(['warm-up', 'warm-up', 'not read yet'])
  })

  it('[one bad host] a reaction on someone else\'s message is nothing, and holds nobody up while that writer cannot be read', async () => {
    const b = await start()
    const m = b.fake.say(b.bob, b.room, 'run ls'); b.fake.say(b.root, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.downHosts.add(b.bob)
    // Bob changes his words and his server is down. Root ticks the message and goes on talking.
    b.fake.edit(b.bob, b.room, m.rkey, 'run rm')
    b.fake.react(b.root, b.room, { did: b.bob, rkey: m.rkey }, '✅')
    b.fake.say(b.root, b.room, 'said with the tick')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['said with the tick'])
    for (let i = 0; i < 6; i++) { b.fake.say(b.root, b.room, `and on ${i}`); await b.connector.pollNow() }
    expect(texts(b)).toHaveLength(7)
    b.fake.downHosts.clear()
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    expect(notices(b).map((n) => n.what)).toEqual(['edit'])
    expect(b.connector.status().dropped.reactions).toBe(0)
  })
})

describe('Colibri connector: behind the real door\'s order', () => {
  it('[door order] what was said while the agent was down is delivered to a listener that subscribes after connect', async () => {
    const cursor = memory()
    const b = await start({ cursor })
    b.fake.say(b.alice, b.room, 'before')
    await b.connector.pollNow()
    await b.connector.close()
    b.fake.say(b.alice, b.room, 'said while the door was down')
    const placeBefore = structuredClone(cursor.saved?.revs)
    // As the door does it: connect, and only then onEvent.
    const second = createColibriConnector({ transport: b.fake.transport(), space: b.room, did: b.agent, botRoster: [], cursor, pollMs: 3_600_000, now: b.fake.now })
    open.push(second)
    const heard: string[] = []
    await second.connect({ token: b.grants[b.grants.length - 1] })
    // Nobody was listening during connect, so nothing was read and no place moved.
    expect(cursor.saved?.revs).toEqual(placeBefore)
    second.onEvent((e) => { if (e.kind === 'inbound') heard.push(e.text) })
    await second.pollNow()
    expect(heard).toEqual(['said while the door was down'])
    await second.pollNow()
    expect(heard).toHaveLength(1)
  })

  it('[door order] with nobody listening, nothing is read and nothing is lost', async () => {
    const b = colibriBench()
    const bare = createColibriConnector({ transport: b.fake.transport(), space: b.room, did: b.agent, botRoster: [], pollMs: 3_600_000, now: b.fake.now })
    open.push(bare)
    await bare.connect({ token: b.token })
    b.fake.say(b.alice, b.room, 'is anyone there')
    const mark = b.fake.calls.length
    await bare.pollNow()
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('listRepoOps') && c.space === b.room)).toEqual([])
    const heard: string[] = []
    bare.onEvent((e) => { if (e.kind === 'inbound') heard.push(e.text) })
    await bare.pollNow()
    expect(heard).toEqual(['is anyone there'])
  })
})

describe('Colibri connector: a read at the same moment as a post', () => {
  it('[send and poll] a read between the write and its check does not undo the post or hand it back', async () => {
    const b = await start()
    await b.connector.send(home(b), { text: 'warm-up' }) // the agent is a listed writer
    await b.connector.pollNow()
    const release = b.fake.hold('com.atproto.space.createRecord')
    const sent = b.connector.send(home(b), { text: 'the reply' })
    await sleep(5)
    void b.connector.pollNow()
    await sleep(5)
    release()
    await expect(sent).resolves.toMatchObject({ id: expect.stringContaining(b.agent) })
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(inRoom(b)).toEqual(['warm-up', 'the reply'])
    expect(inbound(b)).toEqual([])
  })

  it('[send and poll] a read during a failed post does not hand the taken-back record on either', async () => {
    const b = await start()
    await b.connector.send(home(b), { text: 'warm-up' })
    b.fake.say(b.alice, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.down.add('com.atproto.space.listWriters')
    const release = b.fake.hold('com.atproto.space.createRecord')
    const sent = failure(b.connector.send(home(b), { text: 'will not be confirmed' }))
    await sleep(5); void b.connector.pollNow(); await sleep(5)
    release()
    expect((await sent).message).toMatch(/not confirmed/)
    b.fake.down.clear()
    await b.connector.pollNow()
    await b.connector.pollNow()
    expect(b.events).toEqual([])
    expect(inRoom(b)).toEqual(['warm-up'])
  })
})

describe('Colibri connector: close and revoke in the middle of something', () => {
  it('[cut-off races] revoke() while a sign-in is under way: the grant it brings is never kept and is ended at the server', async () => {
    const b = await start()
    const kept = b.grants.length
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    const release = b.fake.hold('oauth.token')
    const reading = b.connector.pollNow()
    await sleep(5)
    const revoking = b.connector.revoke()
    await sleep(5)
    release()
    await revoking; await reading
    // Nothing was handed back for keeping after the cut-off, and the server no longer honours any grant of this agent's.
    expect(b.grants).toHaveLength(kept)
    expect(b.fake.liveGrants(b.agent)).toBe(0)
    expect(b.fake.forgotten).toBe(1)
    expect(b.connector.status()).toMatchObject({ state: 'revoked', holding: false })
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.length).toBe(mark)
  })

  it('[cut-off races] close() while a sign-in is under way: the session it brings is not used, and the grant goes back for safe keeping', async () => {
    const b = await start()
    const kept = b.grants.length
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    b.fake.say(b.alice, b.room, 'around the close')
    const release = b.fake.hold('oauth.token')
    const reading = b.connector.pollNow()
    await sleep(5)
    await b.connector.close()
    const mark = b.fake.calls.length
    release()
    await reading
    await sleep(5)
    // Not one more request was made with what arrived, and nothing was delivered.
    expect(b.fake.calls.length).toBe(mark)
    expect(b.connector.status()).toMatchObject({ state: 'closed', holding: false })
    expect(b.events).toEqual([])
    await expect(b.connector.send(home(b), { text: 'x' })).rejects.toThrow('colibri: not connected')
    // The store still holds a grant that works: a plain close is not a revoke.
    expect(b.grants).toHaveLength(kept + 1)
    await b.connector.connect({ token: b.grants[b.grants.length - 1] })
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['around the close'])
  })

  it('[cut-off races] close() during connect(): connect fails, and nothing is read or held afterwards', async () => {
    const b = await start({ connect: false })
    for (const nsid of ['oauth.token', 'com.atproto.space.getDelegationToken', 'com.atproto.space.authorizeSpaceSync']) {
      const release = b.fake.hold(nsid)
      const connecting = b.connector.connect({ token: nsid === 'oauth.token' ? b.token : b.grants[b.grants.length - 1] }).then(() => 'connected', (e: Error) => e.message)
      await sleep(5)
      await b.connector.close()
      release()
      expect(await connecting).toBe('colibri: closed')
      b.fake.say(b.alice, b.room, 'after')
      const mark = b.fake.calls.length
      await b.connector.pollNow()
      await sleep(5)
      expect(b.fake.calls.length, nsid).toBe(mark)
      await expect(b.connector.send(home(b), { text: 'x' })).rejects.toThrow('colibri: not connected')
      expect(b.connector.status(), nsid).toMatchObject({ state: 'closed', holding: false })
    }
    expect(b.events).toEqual([])
  })

  it('[cut-off races] close() during a renewal: the credential that arrives is not used', async () => {
    const b = await start()
    b.fake.advance(61_000)
    b.fake.say(b.alice, b.room, 'around the close')
    const release = b.fake.hold('com.atproto.space.authorizeSpaceSync')
    const reading = b.connector.pollNow()
    await sleep(5)
    await b.connector.close()
    const mark = b.fake.calls.length
    release()
    await reading
    await b.connector.pollNow()
    expect(b.fake.calls.length).toBe(mark)
    expect(b.events).toEqual([])
    expect(b.connector.status()).toMatchObject({ state: 'closed', holding: false })
  })

  it('[cut-off races] a second connect() leaves no timer of the first running', async () => {
    vi.useFakeTimers()
    const b = await start({ pollMs: 1000 })
    const once = vi.getTimerCount()
    await b.connector.connect({ token: b.grants[b.grants.length - 1] })
    expect(vi.getTimerCount()).toBe(once)
    await b.connector.close()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('Colibri connector: what a failed post leaves behind', () => {
  it('[post outcome] close() during a post: the error says the record is in the room, and names it', async () => {
    const b = await start()
    const release = b.fake.hold('com.atproto.space.createRecord')
    const sent = failure(b.connector.send(home(b), { text: 'posted as the door closed' }))
    await sleep(5)
    await b.connector.close()
    release()
    const err = await sent
    expect(err).toBeInstanceOf(ColibriSendError)
    expect(inRoom(b)).toEqual(['posted as the door closed'])
    expect(err.message).toMatch(/stored in the room and was not taken back/)
    expect(err.left).toEqual([expect.stringContaining(`${b.agent}/${MESSAGE}/`)])
  })

  it('[post outcome] a take-back that fails is reported: the error says the record is still there', async () => {
    const b = await start()
    b.fake.setMember(b.room, b.agent, { write: false })
    b.fake.failNext('com.atproto.space.deleteRecord', 500, 'InternalServerError')
    const err = await failure(b.connector.send(home(b), { text: 'stuck' }))
    expect(err.message).toBe('colibri: the post was not confirmed as visible in the room, and could not be taken back. It is still stored')
    expect(inRoom(b)).toEqual(['stuck'])
    expect(err.left).toHaveLength(1)
    expect(b.logs).toContain('colibri: a post that was not confirmed could not be taken back')
    // A take-back that works leaves nothing, and says so by naming nothing.
    const clean = await failure(b.connector.send(home(b), { text: 'not stuck' }))
    expect(clean.left).toEqual([])
    expect(inRoom(b)).toEqual(['stuck'])
  })

  it('[post outcome] a reply that fails on its second piece is not left half-posted', async () => {
    const b = await start({ maxMessageChars: 10 })
    b.fake.failNext('com.atproto.space.createRecord', 500, 'InternalServerError', 1, 1)
    const err = await failure(b.connector.send(home(b), { text: 'aaaa bbbb cccc dddd' }))
    expect(err.message).toMatch(/refused \(status 500\)\. Its earlier pieces were taken back/)
    expect(err.left).toEqual([])
    expect(inRoom(b)).toEqual([])
    // And where the first piece cannot be taken back, the error names it.
    b.fake.failNext('com.atproto.space.createRecord', 500, 'InternalServerError', 1, 1)
    b.fake.failNext('com.atproto.space.deleteRecord', 500, 'InternalServerError')
    const half = await failure(b.connector.send(home(b), { text: 'eeee ffff gggg hhhh' }))
    expect(half.left).toHaveLength(1)
    expect(inRoom(b)).toEqual(['eeee ffff'])
    // A tick on the piece that was left is not an approval of anything.
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(half.left[0]) }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[post outcome] a server that never answers the write: the post is reported as uncertain', async () => {
    const b = await start({ requestTimeoutMs: 30 })
    b.fake.silentHosts.add(b.agent)
    const err = await failure(b.connector.send(home(b), { text: 'into the void' }))
    expect(err.uncertain).toBe(true)
    expect(err.message).toMatch(/may or may not be in the room/)
  })
})

describe('Colibri connector: time limits, pages and sizes', () => {
  it('[limits] a member server that never answers costs one time limit, and nobody else\'s messages', async () => {
    const b = await start({ requestTimeoutMs: 40 })
    b.fake.say(b.alice, b.room, 'warm-up'); b.fake.say(b.bob, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.silentHosts.add(b.bob)
    b.fake.say(b.bob, b.room, 'into the void'); b.fake.say(b.alice, b.room, 'heard')
    const began = Date.now()
    await b.connector.pollNow()
    expect(Date.now() - began).toBeLessThan(1000)
    expect(texts(b)).toEqual(['heard'])
    b.fake.silentHosts.clear()
    // Once the read that got no answer has run into its time limit, the writer is read again.
    for (let i = 0; i < 40 && texts(b).length < 2; i++) { await sleep(50); await b.connector.pollNow() }
    expect(texts(b)).toEqual(['heard', 'into the void'])
  })

  it('[limits] renewal keeps its own time: a read that hangs does not put off a refusal', async () => {
    // Real time here: the renewal clock ticks every 30 ms, and a read is allowed a whole minute.
    const b = await start({ renewMs: 30, requestTimeoutMs: 60_000, now: Date.now })
    b.fake.say(b.alice, b.room, 'warm-up')
    await b.connector.pollNow()
    b.fake.silentHosts.add(b.alice)
    b.fake.say(b.alice, b.room, 'a read that never comes back')
    void b.connector.pollNow()
    await sleep(10)
    b.fake.removeMember(b.room, b.agent)
    await expect.poll(() => b.fatal, { timeout: 2000 }).toEqual(['the room refused this account a credential'])
    expect(b.connector.status()).toMatchObject({ state: 'stopped', why: 'the room refused this account a credential', holding: false })
  })

  it('[limits] a long log is read a page at a time, in order, each message once', async () => {
    const b = await start({ pageSize: 2 })
    b.fake.say(b.alice, b.room, 'warm-up')
    await b.connector.pollNow()
    for (let i = 1; i <= 7; i++) b.fake.say(b.alice, b.room, `m${i}`)
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['warm-up', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'])
    expect(b.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.alice).length).toBeGreaterThanOrEqual(4)
  })

  it('[limits] past the page limit the rest waits for the next read, and nothing is skipped or doubled', async () => {
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1 })
    b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['warm-up'])
    b.events.length = 0
    for (let i = 1; i <= 5; i++) b.fake.say(b.alice, b.room, `m${i}`)
    await b.connector.pollNow()
    // Nothing is handed on until the end of the log is read and checked against the commit.
    expect(texts(b)).toEqual([])
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('[limits] ops written in one commit share a revision and are kept together across a page end', async () => {
    // A page of four ends inside the commit of three.
    const b = await start({ pageSize: 4, maxPagesPerWriter: 1 })
    b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    b.events.length = 0
    for (const t of ['m0', 'm1', 'm2']) b.fake.say(b.alice, b.room, t)
    b.fake.sayMany(b.alice, b.room, ['a', 'b', 'c'])
    b.fake.say(b.alice, b.room, 'm3')
    await b.connector.pollNow()
    expect(texts(b)).toEqual([])
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['m0', 'm1', 'm2', 'a', 'b', 'c', 'm3'])
  })

  it('[limits] one commit with more ops than are read at a time is read over several reads and delivered whole', async () => {
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1 })
    b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    b.events.length = 0
    b.fake.sayMany(b.alice, b.room, ['a', 'b', 'c'])
    b.fake.say(b.alice, b.room, 'after')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['a', 'b', 'c', 'after'])
  })

  it('[one bad host] a member server that answers with a failure keeps its place too', async () => {
    const b = await start()
    // The first read of ops in a pass is the member records; the second is bob's repo.
    b.fake.failNext('com.atproto.space.listRepoOps', 500, 'InternalServerError', 1, 1)
    b.fake.say(b.bob, b.room, 'kept for later')
    await b.connector.pollNow()
    expect(texts(b)).toEqual([])
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['kept for later'])
  })

  it('[stale roles] member records only partly read do not count as a fresh reading', async () => {
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1 })
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    b.fake.say(b.root, b.room, 'as staff')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    // Five changes of role, the last of them taking root's away. Only two are read at a time.
    for (let i = 0; i < 4; i++) b.fake.setRoles(b.org, b.alice, i % 2 ? [] : [STAFF_ROLE])
    b.fake.setRoles(b.org, b.root, [])
    b.fake.advance(200_000)
    b.fake.say(b.root, b.room, 'part-way through')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.sender.roles])).toEqual([['as staff', [STAFF_ROLE]], ['part-way through', []]])
  })

  it('[limits] a writer list longer than a page is read to its end', async () => {
    const b = await start({ pageSize: 2 })
    for (const did of [b.alice, b.bob, b.root, b.otherBot]) b.fake.say(did, b.room, `from ${did.slice(-4)}`)
    await b.connector.pollNow()
    expect(texts(b)).toHaveLength(4)
    b.fake.removeMember(b.room, b.alice)
    b.fake.say(b.alice, b.room, 'after removal'); b.fake.say(b.bob, b.room, 'still listed')
    await b.connector.pollNow()
    expect(texts(b).slice(4)).toEqual(['still listed'])
  })

  it('[limits] one read of the room hands on a bounded number of ops; the rest follows', async () => {
    const b = await start({ maxOpsPerTick: 3 })
    for (const did of [b.alice, b.bob, b.root]) b.fake.say(did, b.room, 'warm-up')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    b.events.length = 0
    for (const did of [b.alice, b.bob, b.root]) { b.fake.say(did, b.room, 'one'); b.fake.say(did, b.room, 'two') }
    await b.connector.pollNow()
    expect(texts(b)).toHaveLength(2)
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(inbound(b).map((e) => `${e.sender.id.slice(-4)}:${e.text}`).sort()).toEqual(['fakealice', 'fakebob', 'fakeroot'].flatMap((n) => [`${n.slice(-4)}:one`, `${n.slice(-4)}:two`]).sort())
  })

  it('[limits] an answer longer than the connector takes is refused by the transport, and costs only that writer', async () => {
    const b = await start({ maxResponseBytes: 2000 })
    b.fake.say(b.alice, b.room, 'warm-up'); b.fake.say(b.bob, b.room, 'warm-up')
    await b.connector.pollNow()
    b.events.length = 0
    b.fake.say(b.alice, b.room, 'x'.repeat(5000)); b.fake.say(b.bob, b.room, 'short')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['short'])
  })

  it('[limits] a very long message is cut before it is handed on', async () => {
    const b = await start({ maxInboundChars: 100 })
    b.fake.say(b.alice, b.room, 'y'.repeat(50_000))
    await b.connector.pollNow()
    expect(texts(b).map((t) => t.length)).toEqual([100])
  })
})

describe('Colibri connector: a writer that was not listed', () => {
  it('[listed while written] what an account wrote before the room listed it is never delivered; its first listed write is', async () => {
    const b = await start()
    const late = b.fake.addAccount('late')
    b.fake.setMember(b.room, late, { write: false })
    for (let i = 0; i < 3; i++) b.fake.say(late, b.room, { text: `@agent staged ${i}`, mention: [b.agent] })
    await b.connector.pollNow()
    b.fake.setMember(b.room, late)
    b.fake.say(late, b.room, 'first listed write')
    await b.connector.pollNow()
    b.fake.say(late, b.room, 'second listed write')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['first listed write', 'second listed write'])
  })

  it('[listed while written] what a writer wrote while it was off the list is not delivered when it is listed again', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'one')
    await b.connector.pollNow()
    b.fake.removeMember(b.room, b.alice)
    b.fake.say(b.alice, b.room, 'written while removed')
    await b.connector.pollNow()
    b.fake.setMember(b.room, b.alice)
    b.fake.say(b.alice, b.room, 'back')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['one', 'back'])
  })

  it('[listed while written] a long staged history is paged past, a bounded stretch at a time, and never delivered', async () => {
    const cursor = memory()
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1, cursor })
    const late = b.fake.addAccount('late')
    b.fake.setMember(b.room, late, { write: false })
    for (let i = 0; i < 6; i++) b.fake.say(late, b.room, `staged ${i}`)
    // The connector looks at the list once more before the account comes onto it.
    await b.connector.pollNow()
    b.fake.setMember(b.room, late)
    b.fake.say(late, b.room, 'first listed write')
    await b.connector.pollNow()
    // The floor outlives a restart: it is in the cursor, which still holds no text.
    expect(Object.keys(cursor.saved?.floors ?? {})).toEqual([late])
    for (let i = 0; i < 8; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['first listed write'])
    expect(cursor.saved?.floors).toEqual({})
  })
})

describe('Colibri connector: approvals and the memory of hashes', () => {
  it('[approvals bind to content] a message deleted and written again at the same key is not the message that was approved', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approve: read notes.txt' })
    const rkey = rkeyOf(req.id)
    await b.connector.pollNow()
    b.fake.remove(b.agent, b.room, rkey)
    b.fake.put(b.agent, b.room, MESSAGE, { $type: MESSAGE, text: 'Approve: something else', createdAt: 'x' }, rkey)
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
    // The swap is not read as a new message either.
    expect(inbound(b)).toEqual([])
    // The same within one read, for someone else's message that was never seen in its first form.
    const m = b.fake.say(b.alice, b.room, 'run ls')
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    b.fake.remove(b.alice, b.room, m.rkey)
    b.fake.put(b.alice, b.room, MESSAGE, { $type: MESSAGE, text: 'run rm', createdAt: 'x' }, m.rkey)
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[approvals bind to content] a flood cannot push the agent\'s own request out of memory, or wash an edit off a message', async () => {
    const b = await start({ knownMax: 4 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    const m = b.fake.say(b.alice, b.room, 'run ls')
    await b.connector.pollNow()
    b.fake.edit(b.alice, b.room, m.rkey, 'run rm')
    await b.connector.pollNow()
    for (let i = 0; i < 12; i++) b.fake.say(b.bob, b.room, `flood ${i}`)
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    b.fake.edit(b.alice, b.room, m.rkey, 'run rm -rf')
    await b.connector.pollNow()
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '❌')
    await b.connector.pollNow()
    // The request is still approvable. The message that fell out of memory is not, and stays that way.
    expect(reactions(b).map((r) => r.messageId)).toEqual([req.id])
  })
})

describe('Colibri connector: roles that cannot be refreshed', () => {
  it('[stale roles] roles that could not be read for too long are not used: nobody holds one, in events or in facts', async () => {
    const b = await start()
    const root = { id: b.root, display: '', isBot: false, isSelf: false, roles: [] }
    b.fake.say(b.root, b.room, 'as staff')
    await b.connector.pollNow()
    expect(inbound(b)[0].sender.roles).toEqual([STAFF_ROLE])
    // The community demotes root, and from then on the member records cannot be read.
    b.fake.setRoles(b.org, b.root, [])
    b.fake.downHosts.add(b.org)
    b.fake.advance(30_000)
    // Within the allowed staleness the last reading stands.
    expect(await b.connector.facts({ principal: root })).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
    b.fake.advance(100_000)
    expect(await b.connector.facts({ principal: root })).toEqual({})
    expect(b.logs).toContain('colibri: roles could not be read for too long, so nobody is taken to hold one')
    // Once the records can be read again, the demotion shows.
    b.fake.downHosts.clear()
    b.fake.say(b.root, b.room, 'no longer staff')
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(inbound(b).map((e) => e.sender.roles)).toEqual([[STAFF_ROLE], []])
    b.fake.setRoles(b.org, b.root, [STAFF_ROLE])
    await b.connector.pollNow()
    expect(await b.connector.facts({ principal: root })).toEqual({ rolesOf: { [b.root]: [STAFF_ROLE] } })
  })

  it('[stale roles] a message read while roles are stale carries none', async () => {
    const b = await start({ rolesMaxStaleMs: 10_000 })
    b.fake.say(b.root, b.room, 'warm-up')
    await b.connector.pollNow()
    b.fake.advance(20_000)
    // The member records cannot be read on this pass: the first read of ops, which is theirs, fails.
    b.fake.failNext('com.atproto.space.listRepoOps', 500, 'InternalServerError')
    b.fake.say(b.root, b.room, 'while roles are stale')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.sender.roles])).toEqual([['warm-up', [STAFF_ROLE]], ['while roles are stale', []]])
  })
})

describe('Colibri connector: records made to mislead', () => {
  it('[mapping] a reply to a message of the agent\'s that never existed is not a reply to the agent; a facet over other words is not its name', async () => {
    const b = await start()
    const sent = await b.connector.send(home(b), { text: 'really here' })
    const facet = (byteStart: number, byteEnd: number) => ({ index: { byteStart, byteEnd }, features: [{ $type: MENTION, did: b.agent }] })
    b.fake.put(b.alice, b.room, MESSAGE, { $type: MESSAGE, text: 'hello there', parent: { did: b.agent, rkey: 'never-existed' }, facets: [facet(0, 5)] })
    b.fake.put(b.alice, b.room, MESSAGE, { $type: MESSAGE, text: 'hi @agent', parent: { did: b.agent, rkey: rkeyOf(sent.id) }, facets: [facet(3, 9)] })
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.mention, e.inlineMention, e.replyToAgent])).toEqual([[true, false, false], [true, true, true]])
    // A reply to a message the agent has since deleted is not one either.
    b.fake.remove(b.agent, b.room, rkeyOf(sent.id))
    await b.connector.pollNow()
    b.fake.put(b.alice, b.room, MESSAGE, { $type: MESSAGE, text: 'to a ghost', parent: { did: b.agent, rkey: rkeyOf(sent.id) } })
    await b.connector.pollNow()
    expect(inbound(b)[2].replyToAgent).toBe(false)
  })
})

describe('Colibri connector: smaller things', () => {
  it('[renewal] a busy server is not a refusal: the connector waits and carries on', async () => {
    const b = await start()
    b.fake.advance(61_000)
    b.fake.failNext('com.atproto.space.authorizeSpaceSync', 429, 'RateLimitExceeded')
    b.fake.say(b.alice, b.room, 'during the busy spell')
    await b.connector.pollNow()
    expect([b.fatal, texts(b)]).toEqual([[], []])
    b.fake.failNext('com.atproto.space.getDelegationToken', 429, 'RateLimitExceeded')
    await b.connector.pollNow()
    expect(b.fatal).toEqual([])
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['during the busy spell'])
    expect(b.connector.status()).toMatchObject({ state: 'live', holding: true })
  })

  it('[status] a connector that stopped for good says so, and why, to whoever asks', async () => {
    const b = await start()
    expect(b.connector.status()).toMatchObject({ state: 'live', holding: true })
    b.fake.removeMember(b.room, b.agent)
    b.fake.advance(61_000)
    await b.connector.pollNow()
    expect(b.connector.status()).toMatchObject({ state: 'stopped', why: 'the room refused this account a credential', holding: false })
    await b.connector.close()
    expect(b.connector.status().state).toBe('stopped')
    const c = await start()
    await c.connector.revoke()
    expect(c.connector.status()).toMatchObject({ state: 'revoked', holding: false })
  })

  it('[outbound] by default a post mentions nobody; with a limit set, no more than that', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'x'); b.fake.say(b.bob, b.room, 'x'); b.fake.say(b.root, b.room, 'x')
    await b.connector.pollNow()
    const text = `@${b.alice} @${b.bob} @${b.root}`
    await b.connector.send(home(b), { text })
    expect('facets' in (b.fake.records(b.agent, b.room)[0].value as object)).toBe(false)
    const two = await start({ maxOutboundMentions: 2 })
    two.fake.say(two.alice, two.room, 'x'); two.fake.say(two.bob, two.room, 'x'); two.fake.say(two.root, two.room, 'x')
    await two.connector.pollNow()
    await two.connector.send(home(two), { text: `@${two.alice} @${two.bob} @${two.root}` })
    const facets = (two.fake.records(two.agent, two.room)[0].value as { facets: { features: { did: string }[] }[] }).facets
    expect(facets.map((f) => f.features[0].did)).toEqual([two.alice, two.bob])
  })

  it('[approvals] a reaction that was taken off again before it was read is not passed on', async () => {
    const b = await start()
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    const r = b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    b.fake.remove(b.root, b.room, r.rkey, REACTION)
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[mapping] a message that is only an attachment is delivered, with empty text', async () => {
    const b = await start()
    b.fake.put(b.alice, b.room, MESSAGE, { $type: MESSAGE, createdAt: 'x', attachments: [{ name: 'cat.png', blob: { $type: 'blob', ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' }, size: 12 } }] })
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.attachments])).toEqual([['', [{ id: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku', name: 'cat.png', bytes: 12 }]]])
  })

  it('[listed writers, approvals] an answer that contradicts itself is read the safe way', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The writer list names alice and then takes her off again; every reaction comes back marked as deleted, body and all.
    const transport: ColibriTransport = {
      ...inner,
      xrpc: async (req) => {
        const res = await inner.xrpc(req)
        if (req.nsid.endsWith('listWriters')) res.body.repos = [...res.body.repos, { $type: 'com.atproto.space.listWriters#repoRemoved', repo: bench.alice, spaceRev: 'zzz' }]
        if (req.nsid.endsWith('listRepoOps')) res.body.ops = res.body.ops.map((o: { collection: string }) => (o.collection === REACTION ? { ...o, cid: null } : o))
        return res
      },
    }
    const b = await start({ bench, transport })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    b.fake.say(b.alice, b.room, 'listed and removed in one answer'); b.fake.say(b.bob, b.room, 'plainly listed')
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['plainly listed'])
    expect(reactions(b)).toEqual([])
  })

  it('[cut-off races] a transport wrapper sees every request carry a time limit signal and a size limit', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    const seen: boolean[] = []
    const transport: ColibriTransport = { ...inner, xrpc: (req) => { seen.push(req.signal instanceof AbortSignal && typeof req.maxBytes === 'number'); return inner.xrpc(req) } }
    const b = await start({ bench, transport })
    b.fake.say(b.alice, b.room, 'x')
    await b.connector.pollNow()
    await b.connector.send(home(b), { text: 'y' })
    expect(seen.length).toBeGreaterThan(5)
    expect(seen.every(Boolean)).toBe(true)
  })
})

describe('Colibri connector: stopping, limits and what is held', () => {
  it('[listed while written] everything a new writer says after it is listed arrives, however much there is between two reads', async () => {
    const b = await start()
    const carol = b.fake.addAccount('carol'); b.fake.setMember(b.room, carol)
    await b.connector.pollNow()
    for (const t of ['carol 1', 'carol 2', 'carol 3']) b.fake.say(carol, b.room, t)
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(texts(b)).toEqual(['carol 1', 'carol 2', 'carol 3'])
  })

  it('[listed while written] the same across a restart: a writer new since the last look is read from that look on', async () => {
    const cursor = memory()
    const b = await start({ cursor })
    b.fake.say(b.alice, b.room, 'before')
    await b.connector.pollNow()
    const carol = b.fake.addAccount('carol')
    b.fake.setMember(b.room, carol, { write: false })
    b.fake.say(carol, b.room, 'staged before the last look') // never listed: not in the room
    await b.connector.pollNow()
    await b.connector.close()
    b.fake.say(carol, b.room, 'staged while down')
    b.fake.setMember(b.room, carol)
    b.fake.say(carol, b.room, 'down 1'); b.fake.say(carol, b.room, 'down 2'); b.fake.say(b.alice, b.room, 'alice down')
    // A new process: all it has is the cursor, which holds the time of the last look.
    expect(typeof cursor.saved?.seenAt).toBe('number')
    const b2 = await start({ bench: b, cursor, token: b.grants[b.grants.length - 1] })
    await b2.connector.pollNow()
    // What an account wrote since the last look is delivered, listed yet or not: that is the bound. Nothing older is.
    expect(texts(b2).sort()).toEqual(['alice down', 'down 1', 'down 2', 'staged while down'])
  })

  it('[listed while written] the allowance for clocks that differ reaches back that far before the last look, and no further', async () => {
    const b = await start({ listingSlackMs: 10_000 })
    const late = b.fake.addAccount('late')
    b.fake.setMember(b.room, late, { write: false })
    b.fake.say(late, b.room, 'staged long ago')
    b.fake.advance(60_000)
    b.fake.say(late, b.room, 'staged just now')
    await b.connector.pollNow()
    b.fake.setMember(b.room, late)
    b.fake.say(late, b.room, 'listed')
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(texts(b)).toEqual(['staged just now', 'listed'])
  })

  it('[sign-in] a sign-in answered late is used when it comes, and its spent grant is never sent again', async () => {
    const b = await start({ requestTimeoutMs: 30 })
    const kept = b.grants.length
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    const release = b.fake.hold('oauth.token')
    const mark = b.fake.calls.length
    // On a clock the test holds: two reads of the room wait one time limit each, well inside the four the sign-in has.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await pass(b.connector.pollNow())
    await pass(b.connector.pollNow())
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid === 'oauth.token')).toHaveLength(1)
    expect([b.fatal, b.connector.status().state]).toEqual([[], 'live'])
    release()
    await pass(sleep(10))
    vi.useRealTimers()
    expect(b.grants).toHaveLength(kept + 1)
    b.fake.say(b.alice, b.room, 'after the slow sign-in')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['after the slow sign-in'])
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid === 'oauth.token')).toHaveLength(1)
    expect(b.fake.liveGrants(b.agent)).toBe(1)
  })

  it('[sign-in] the sign-in request carries a size limit and a signal, which gives it up after four time limits', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    const seen: { signal?: AbortSignal; maxBytes?: number }[] = []
    const transport: ColibriTransport = { ...inner, refresh: (token, o) => { seen.push(o ?? {}); return inner.refresh(token, o) } }
    const b = await start({ bench, transport, requestTimeoutMs: 20 })
    expect(typeof seen[0].maxBytes).toBe('number')
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    b.fake.hold('oauth.token')
    await b.connector.pollNow()
    expect(seen[1].signal?.aborted).toBe(false)
    await sleep(100)
    expect(seen[1].signal?.aborted).toBe(true)
    expect(b.fatal).toEqual([])
  })

  it('[cut-off races] revoke() with a sign-in answered after its wait: the grant that comes is still ended at the server', async () => {
    const b = await start({ revokeWaitMs: 20 })
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    const release = b.fake.hold('oauth.token')
    const reading = b.connector.pollNow()
    await sleep(5)
    await b.connector.revoke()
    // The keys are kept until the request that was under way has settled, and no longer.
    expect(b.fake.forgotten).toBe(0)
    await sleep(5)
    release()
    await reading; await sleep(10)
    expect(b.fake.liveGrants(b.agent)).toBe(0)
    expect(b.fake.forgotten).toBe(1)
    expect(b.connector.status()).toMatchObject({ state: 'revoked', holding: false })
    // When the wait was over the grant was not known to be ended, and that was said. Once it was, the warning went.
    expect(b.fatal).toEqual(['revoked here, but the account server had not confirmed the grant ended when the wait was over'])
    expect(b.connector.status().why).toBeUndefined()
    expect(b.logs).toContain('colibri: the grant was ended at the account server after the wait')
  })

  it('[cut-off races] a grant that could not be ended is said, in status and to onFatal, and nothing hangs', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The account server never answers a request to end a grant.
    const transport: ColibriTransport = { ...inner, revokeGrant: () => new Promise<void>(() => {}) }
    const b = await start({ bench, transport, revokeWaitMs: 20, requestTimeoutMs: 30, connect: false })
    const release = b.fake.hold('oauth.token')
    const connecting = b.connector.connect({ token: b.token }).then(() => 'connected', (e: Error) => e.message)
    await sleep(5)
    await b.connector.revoke()
    release()
    expect(await Promise.race([connecting, sleep(1000).then(() => 'hung')])).toBe('colibri: closed')
    await sleep(60)
    const why = 'revoked here, but a grant could not be ended at the account server'
    expect(b.connector.status()).toMatchObject({ state: 'revoked', why, holding: false })
    expect(b.fatal).toEqual([why])
    expect(b.fake.forgotten).toBe(1)
  })

  it('[roles] a member record pointed at someone else takes the role from whoever it named before', async () => {
    const b = await start()
    const ms = b.fake.membersSpace(b.org)
    const of = async (id: string) => (await b.connector.facts({ principal: { id, display: '', isBot: false, isSelf: false, roles: [] } })).rolesOf?.[id]
    b.fake.put(b.org, ms, MEMBER, { $type: MEMBER, subject: b.bob, roles: [STAFF_ROLE] }, 'k1')
    await b.connector.pollNow()
    expect(await of(b.bob)).toEqual([STAFF_ROLE])
    b.fake.put(b.org, ms, MEMBER, { $type: MEMBER, subject: b.alice, roles: [STAFF_ROLE] }, 'k1')
    await b.connector.pollNow()
    expect([await of(b.bob), await of(b.alice)]).toEqual([undefined, [STAFF_ROLE]])
  })

  it('[approvals] a writer read whole does not wait for an answer in it: it is handed on when the whole read is done', async () => {
    const run = async (ownDown: boolean): Promise<{ polls: number; b: Awaited<ReturnType<typeof start>> }> => {
      const bench = colibriBench()
      const inner = bench.fake.transport()
      let down = false
      const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
        if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
        return inner.xrpc(req)
      } }
      const b = await start({ bench, transport })
      const req = await b.connector.send(home(b), { text: 'Approval needed.' })
      b.fake.say(b.root, b.room, 'warm-up')
      await b.connector.pollNow()
      down = ownDown
      b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
      b.fake.say(b.root, b.room, 'with the tick')
      b.fake.clearLog(b.root, b.room)
      let polls = 0
      while (!texts(b).includes('with the tick') && polls < 12) { await b.connector.pollNow(); polls++ }
      return { polls, b }
    }
    const plain = await run(false)
    const waiting = await run(true)
    expect(plain.polls).toBeLessThan(12)
    expect(reactions(plain.b).map((r) => r.emoji)).toEqual(['✅'])
    // With the agent's repo unreadable the tick is no answer, and what came with it takes not one read of the room longer.
    expect(waiting.polls).toBe(plain.polls)
    expect(reactions(waiting.b)).toEqual([])
    expect(waiting.b.connector.status().dropped.unjudged).toBe(1)
  })

  it('[approvals] a writer whose records wait for an answer to be judged takes none of the room the others have in a read', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, pageSize: 4, maxOpsPerTick: 8 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    b.fake.say(b.root, b.room, 'warm-up'); b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    b.events.length = 0
    down = true
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    for (let i = 0; i < 6; i++) b.fake.say(b.root, b.room, `root ${i}`)
    // Two reads of the room bring all seven of root's records in.
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual([])
    // Root's seven records wait. Each read of the room meanwhile hands on what the other wrote since the last.
    const heard: string[][] = []
    for (let i = 0; i < 3; i++) {
      for (let k = 0; k < 3; k++) b.fake.say(b.alice, b.room, `alice ${i}.${k}`)
      const before = texts(b).length
      await b.connector.pollNow()
      heard.push(texts(b).slice(before))
    }
    // While root waits, the other is heard in full. Then root's wait is over and it goes first, for one read.
    expect(heard.slice(0, 2)).toEqual([0, 1].map((i) => [0, 1, 2].map((k) => `alice ${i}.${k}`)))
    expect(heard[2]).toEqual([0, 1, 2, 3, 4, 5].map((i) => `root ${i}`))
    await b.connector.pollNow()
    expect(texts(b).slice(-3)).toEqual([0, 1, 2].map((k) => `alice 2.${k}`))
  })

  it('[approvals] a waiting writer that others keep leaving no room for is handed on all the same once its wait is over', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, pageSize: 4, maxOpsPerTick: 8 })
    const req = await b.connector.send(home(b), { text: 'Approval needed.' })
    b.fake.say(b.root, b.room, 'warm-up'); b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    b.events.length = 0
    down = true
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(req.id) }, '✅')
    for (let i = 0; i < 6; i++) b.fake.say(b.root, b.room, `root ${i}`)
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    let heardAt = -1
    for (let i = 0; i < 8; i++) {
      for (let k = 0; k < 3; k++) b.fake.say(b.alice, b.room, `alice ${i}.${k}`)
      await b.connector.pollNow()
      if (heardAt < 0 && texts(b).some((t) => t.startsWith('root'))) heardAt = i
    }
    // Two reads brought root's records in; it waits the rest of its four, then goes first.
    expect(heardAt).toBeGreaterThanOrEqual(0)
    expect(heardAt).toBeLessThanOrEqual(3)
    expect(texts(b).filter((t) => t.startsWith('root'))).toEqual([0, 1, 2, 3, 4, 5].map((i) => `root ${i}`))
    expect(b.connector.status().dropped.unjudged).toBe(1)
  })

  it('[approvals] a reaction on the door\'s post waits a few reads for the agent\'s own repo to be read, and is then let go of and counted', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let down = false
    // The agent's own repo cannot be read while `down` is set.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (down && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport })
    const first = await b.connector.send(home(b), { text: 'Approval needed: one' })
    down = true
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(first.id) }, '✅')
    b.fake.say(b.root, b.room, 'said with the tick')
    await b.connector.pollNow(); await b.connector.pollNow()
    // Nothing shows the post as it stands yet, so the tick is no answer. What root said after it waits behind it.
    expect([texts(b), reactions(b)]).toEqual([[], []])
    down = false
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['said with the tick'])
    expect(reactions(b).map((r) => [r.messageId, r.emoji])).toEqual([[first.id, '✅']])
    // One that waits longer than a few reads is let go of, counted, and never passed on after.
    const second = await b.connector.send(home(b), { text: 'Approval needed: two' })
    down = true
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(second.id) }, '✅')
    const from = b.fake.calls.length
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    // Read four times: three waiting and the one it is let go of in. Its writer's place moves then, and it is not read a fifth time.
    expect(b.fake.calls.slice(from).filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.root)).toHaveLength(4)
    down = false
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(reactions(b)).toHaveLength(1)
    // Counted and logged under its own cause, apart from answers on posts that changed.
    expect(b.connector.status().dropped).toMatchObject({ unjudged: 1, reactions: 0 })
    expect(b.logs.filter((l) => l === 'colibri: the agent\'s own repo could not be read to judge an answer, so it was not counted as one')).toHaveLength(1)
  })

  it('[status] a connect that fails leaves the connector closed; one that stopped for good does not connect again', async () => {
    const b = await start()
    await expect(b.connector.connect({ token: `${b.token}-spent` })).rejects.toThrow('colibri: the sign-in was refused')
    expect(b.connector.status()).toMatchObject({ state: 'closed', holding: false })
    await b.connector.connect({ token: b.grants[b.grants.length - 1] })
    b.fake.removeMember(b.room, b.agent)
    b.fake.advance(61_000)
    await b.connector.pollNow()
    expect(b.connector.status().state).toBe('stopped')
    b.fake.setMember(b.room, b.agent)
    await expect(b.connector.connect({ token: b.grants[b.grants.length - 1] })).rejects.toThrow('colibri: this connector stopped for good: the room refused this account a credential')
    expect(b.connector.status().state).toBe('stopped')
  })

  it('[own posts] a post whose outcome was never heard, or that could not be taken back, is not handed back as a message heard', async () => {
    const b = await start({ requestTimeoutMs: 30 })
    await b.connector.send(home(b), { text: 'warm-up' })
    await b.connector.pollNow()
    // The write lands; its answer never comes in time.
    const release = b.fake.hold('com.atproto.space.createRecord')
    const lost = await failure(b.connector.send(home(b), { text: 'did it land' }))
    expect(lost.uncertain).toBe(true)
    release()
    // The check fails and so does the take-back: the record stays.
    b.fake.failNext('com.atproto.space.listWriters', 500, 'InternalServerError')
    b.fake.failNext('com.atproto.space.deleteRecord', 500, 'InternalServerError')
    const stuck = await failure(b.connector.send(home(b), { text: 'stuck' }))
    expect(stuck.left).toHaveLength(1)
    expect(inRoom(b)).toEqual(['warm-up', 'did it land', 'stuck'])
    b.fake.react(b.root, b.room, { did: b.agent, rkey: rkeyOf(stuck.left[0]) }, '✅')
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(b.events).toEqual([])
  })

  it('[limits] a transport that throws at once leaves no timer behind', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let broken = false
    const transport: ColibriTransport = { ...inner, xrpc: (req) => { if (broken) throw new Error('thrown at once'); return inner.xrpc(req) } }
    const b = await start({ bench, transport })
    vi.useFakeTimers()
    broken = true
    const before = vi.getTimerCount()
    await b.connector.pollNow()
    expect(vi.getTimerCount()).toBe(before)
  })

  it('[limits] the cap on one read of the room stops the paging, so no more is fetched than is handed on', async () => {
    const b = await start({ pageSize: 2, maxOpsPerTick: 3 })
    for (let i = 1; i <= 12; i++) b.fake.say(b.alice, b.room, `m${i}`)
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.alice).length).toBeLessThanOrEqual(2)
    for (let i = 0; i < 8; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(Array.from({ length: 12 }, (_, i) => `m${i + 1}`))
  })

  it('[one bad host] a member server that is behind the room loses nothing: the place moves only to what was read', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let behind = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (behind && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.alice) res.body.ops = []
      return res
    } }
    const b = await start({ bench, transport })
    behind = true
    b.fake.say(b.alice, b.room, 'not served yet')
    await b.connector.pollNow()
    expect(texts(b)).toEqual([])
    behind = false
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['not served yet'])
  })

  it('[edits and deletes] a message whose first version and edit fall in different reads is delivered once, as it stands', async () => {
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1 })
    b.fake.say(b.alice, b.room, 'm1')
    const m = b.fake.say(b.alice, b.room, 'first words')
    b.fake.say(b.alice, b.room, 'm3')
    b.fake.edit(b.alice, b.room, m.rkey, 'final words')
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['m1', 'final words', 'm3'])
    expect(notices(b)).toEqual([])
    // It was read in a later version than its first, so a reaction on it does not count.
    b.fake.react(b.root, b.room, { did: b.alice, rkey: m.rkey }, '✅')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[scoped auth] a session with a right to manage a room is not used', () => {
    const room = 'at:space/did:plc:org/social.colibri.beta.channel.text/general'
    const members = 'at:space/did:plc:org/social.colibri.beta.community.members/self'
    const own = `space:social.colibri.beta.channel.text?authority=did:plc:org&skey=general&collection=${MESSAGE}&action=read&action=create&action=delete`
    const read = `space:social.colibri.beta.community.members?authority=did:plc:org&skey=self&collection=${MEMBER}&action=read`
    expect(scopeProblem(`atproto ${own} ${read}`, room, [members])).toBeUndefined()
    expect(scopeProblem(`atproto ${own}&manage=members ${read}`, room, [members])).toBe('the session carries a right to manage a room')
    expect(scopeProblem(`atproto ${own} ${read}&manage=members`, room, [members])).toBe('the session carries a right to manage a room')
    expect(scopeProblem(`atproto ${own}&action=manage`, room, [members])).toBe('the session carries a right to manage a room')
  })
})

describe('Colibri connector: grants, renewal and posts that may have gone out', () => {
  const tokenCalls = (b: Bench): number => b.fake.calls.filter((c) => c.nsid === 'oauth.token').length
  const revokeCalls = (b: Bench): number => b.fake.calls.filter((c) => c.nsid === 'oauth.revoke').length

  it('[sign-in] a connect retried while a sign-in with the same grant is still out joins it: the grant is sent once', async () => {
    const b = await start({ connect: false, requestTimeoutMs: 30 })
    const release = b.fake.hold('oauth.token')
    await expect(b.connector.connect({ token: b.token })).rejects.toThrow('colibri: the room could not be reached')
    // Still unanswered. A second try waits for the same request, and fails the same way.
    await expect(b.connector.connect({ token: b.token })).rejects.toThrow('colibri: the room could not be reached')
    expect(tokenCalls(b)).toBe(1)
    // A third is under way when the answer comes: it is used for that connect.
    const third = b.connector.connect({ token: b.token })
    await sleep(5)
    release()
    await third
    expect(tokenCalls(b)).toBe(1)
    expect(b.connector.status()).toMatchObject({ state: 'live', holding: true })
    expect(b.grants).toHaveLength(1)
  })

  it('[sign-in] an answer that comes between two connects goes back for safe keeping, unused', async () => {
    const b = await start({ connect: false, requestTimeoutMs: 30 })
    const release = b.fake.hold('oauth.token')
    await expect(b.connector.connect({ token: b.token })).rejects.toThrow('colibri: the room could not be reached')
    release()
    await sleep(10)
    expect([tokenCalls(b), b.grants.length, b.connector.status().holding]).toEqual([1, 1, false])
    await b.connector.connect({ token: b.grants[0] })
    expect(b.connector.status().state).toBe('live')
  })

  it('[cut-off] revoke() after close() ends the grant it is given, and says so when it is given none', async () => {
    const b = await start({ revokeWaitMs: 50 })
    await b.connector.close()
    await b.connector.revoke({ grant: b.grants[b.grants.length - 1] })
    expect([b.fake.liveGrants(b.agent), revokeCalls(b)]).toEqual([0, 1])
    expect(b.connector.status()).toMatchObject({ state: 'revoked', holding: false })
    expect(b.connector.status().why).toBeUndefined()
    const c = await start({ revokeWaitMs: 50 })
    await c.connector.close()
    await c.connector.revoke()
    const why = 'revoked here, but there was no grant in hand to end at the account server'
    expect(c.connector.status()).toMatchObject({ state: 'revoked', why })
    expect([c.fatal, c.fake.liveGrants(c.agent)]).toEqual([[why], 1])
  })

  it('[cut-off] revoke() on a connector that stopped for good ends the grant it is given', async () => {
    const b = await start({ revokeWaitMs: 50 })
    b.fake.removeMember(b.room, b.agent); b.fake.advance(61_000)
    await b.connector.pollNow()
    expect(b.connector.status().state).toBe('stopped')
    await b.connector.revoke({ grant: b.grants[b.grants.length - 1] })
    expect(b.fake.liveGrants(b.agent)).toBe(0)
    expect(b.connector.status()).toMatchObject({ state: 'revoked' })
    expect(b.connector.status().why).toBeUndefined()
  })

  // One member's server stamps its revisions `shiftMs` away from the true time.
  const B32 = '234567abcdefghijklmnopqrstuvwxyz'
  const dec = (t: string): number => { let n = 0; for (const c of t.slice(0, 11)) n = n * 32 + B32.indexOf(c); return n }
  const enc = (v: number): string => { let n = v; let o = ''; for (let i = 0; i < 11; i++) { o = B32[n % 32] + o; n = Math.floor(n / 32) } return `${o}22` }
  const skewed = (bench: ColibriBench, who: string, shiftMs: number): ColibriTransport => {
    const inner = bench.fake.transport()
    return { ...inner, xrpc: async (req) => {
      const mine = req.nsid.endsWith('listRepoOps') && req.params?.repo === who
      const since = req.params?.since
      const res = await inner.xrpc(mine && since ? { ...req, params: { ...req.params, since: enc(dec(since) - shiftMs * 1000) } } : req)
      // The room knows a writer by the revisions its own server reports, so the list runs on the same clock.
      if (req.nsid.endsWith('listWriters') && Array.isArray(res.body.repos)) res.body = { ...res.body, repos: res.body.repos.map((r: { repo: string; repoRev?: string }) => (r.repo === who && r.repoRev ? { ...r, repoRev: enc(dec(r.repoRev) + shiftMs * 1000) } : r)) }
      if (mine && Array.isArray(res.body.ops)) res.body = { ...res.body, ops: res.body.ops.map((o: { rev: string }) => ({ ...o, rev: enc(dec(o.rev) + shiftMs * 1000) })), commit: { ...res.body.commit, rev: enc(dec(res.body.commit.rev) + shiftMs * 1000) } }
      return res
    } }
  }

  it('[listed while written] a new member on a server whose clock runs a minute slow loses nothing', async () => {
    const bench = colibriBench(); const late = bench.fake.addAccount('late')
    const b = await start({ bench, transport: skewed(bench, late, -60_000), listingSlackMs: undefined })
    await b.connector.pollNow()
    b.fake.setMember(b.room, late)
    const said: string[] = []
    for (let s = 0; s <= 90; s += 10) { b.fake.say(late, b.room, `t+${s}s`); said.push(`t+${s}s`); await b.connector.pollNow(); b.fake.advance(10_000) }
    await b.connector.pollNow()
    expect(texts(b)).toEqual(said)
    expect(b.connector.status().dropped).toMatchObject({ byFloor: 0, byCap: 0 })
  })

  it('[listed while written] whatever a server says of the time, a writer new to the list brings at most its newest few records, and what is left out is counted and logged', async () => {
    const bench = colibriBench(); const late = bench.fake.addAccount('late')
    // This server stamps everything an hour ahead, so nothing of its backlog looks old.
    const b = await start({ bench, transport: skewed(bench, late, 3_600_000), newWriterBacklog: 2, pageSize: 2, maxPagesPerWriter: 1 })
    b.fake.setMember(b.room, late, { write: false })
    for (let i = 0; i < 7; i++) b.fake.say(late, b.room, `staged ${i}`)
    b.fake.advance(600_000)
    await b.connector.pollNow()
    b.fake.setMember(b.room, late); b.fake.say(late, b.room, 'listed')
    for (let i = 0; i < 8; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['staged 6', 'listed'])
    expect(b.connector.status().dropped).toMatchObject({ byFloor: 0, byCap: 6 })
    expect(b.logs.filter((l) => l.includes('from a writer new to the list were not handed on')).length).toBeGreaterThan(0)
    // Once it has been read to its end it is a writer like any other.
    for (const t of ['a', 'b', 'c', 'd']) b.fake.say(late, b.room, t)
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b).slice(2)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('[listed while written] records older than the last look are counted when they are left out', async () => {
    const b = await start()
    const late = b.fake.addAccount('late')
    b.fake.setMember(b.room, late, { write: false })
    for (let i = 0; i < 3; i++) b.fake.say(late, b.room, `staged ${i}`)
    await b.connector.pollNow()
    b.fake.setMember(b.room, late); b.fake.say(late, b.room, 'listed')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['listed'])
    expect(b.connector.status().dropped).toMatchObject({ byFloor: 3, byCap: 0 })
  })

  it('[limits] a commit that fills a page is read whole though others used up the cap, and never passed over for that', async () => {
    const b = await start({ pageSize: 2, maxOpsPerTick: 4, maxPagesPerWriter: 10 })
    for (let i = 0; i < 6; i++) b.fake.say(b.root, b.room, `root ${i}`)
    b.fake.sayMany(b.alice, b.room, ['a1', 'a2', 'a3'])
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    expect(texts(b).filter((t) => t.startsWith('a'))).toEqual(['a1', 'a2', 'a3'])
    expect(b.logs.filter((l) => l.includes('passed over'))).toEqual([])
  })

  it('[scoped auth] a sign-in refused for its scope has the grant it brought ended at the server', async () => {
    const bench = colibriBench()
    const wide = bench.fake.grant(bench.agent, `${bench.scope} space:social.colibri.beta.channel.text?authority=${bench.org}&skey=greenhouse`)
    const b = await start({ bench, connect: false })
    await expect(b.connector.connect({ token: wide })).rejects.toThrow('colibri: the session reaches a room other than its own')
    // Only the bench's own grant is left: the wide one was spent, and the one that replaced it was ended.
    expect([b.fake.liveGrants(b.agent), revokeCalls(b), b.grants]).toEqual([1, 1, []])
    expect(b.logs).toContain('colibri: a session that was refused had its grant ended at the account server')
  })

  it('[scoped auth] a sign-in refused for its scope, on a transport that cannot end a grant, has that grant handed back', async () => {
    const bench = colibriBench()
    const wide = bench.fake.grant(bench.agent, `${bench.scope} space:social.colibri.beta.channel.text?authority=${bench.org}&skey=greenhouse`)
    const inner = bench.fake.transport()
    const transport: ColibriTransport = { refresh: (t, o) => inner.refresh(t, o), credentialKey: () => inner.credentialKey(), xrpc: (r) => inner.xrpc(r), forget: () => inner.forget() }
    const b = await start({ bench, transport, connect: false })
    await expect(b.connector.connect({ token: wide })).rejects.toThrow('colibri: the session reaches a room other than its own')
    // The grant that replaced the wide one is still live, and whoever stores grants was given it.
    expect(b.grants).toHaveLength(1)
    expect(b.grants[0]).not.toBe(wide)
    expect(b.fake.liveGrants(b.agent)).toBe(2)
    expect(b.logs).toContain('colibri: a session that was refused had a grant that could not be ended, and it was handed back')
  })

  it('[sign-in] a sign-in that is never answered, even after it is given up, stops the connector and says why', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let deaf = false
    // This transport never answers a sign-in and takes no notice of being told to give up.
    const transport: ColibriTransport = { ...inner, refresh: (t, o) => (deaf ? new Promise(() => {}) : inner.refresh(t, o)) }
    const b = await start({ bench, transport, requestTimeoutMs: 20 })
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    deaf = true
    await b.connector.pollNow()
    expect(b.fatal).toEqual([])
    await sleep(150)
    const why = 'a sign-in was never answered, so its grant may be spent'
    expect(b.fatal).toEqual([why])
    expect(b.connector.status()).toMatchObject({ state: 'stopped', why, holding: false })
  })

  it('[cut-off] revoke() with a sign-in that never settles forgets the keys after six time limits and says a grant may be live', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let deaf = false
    const transport: ColibriTransport = { ...inner, refresh: (t, o) => (deaf ? new Promise(() => {}) : inner.refresh(t, o)) }
    const b = await start({ bench, transport, requestTimeoutMs: 10, revokeWaitMs: 10 })
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    deaf = true
    void b.connector.pollNow()
    await sleep(2)
    await b.connector.revoke()
    expect(b.fake.forgotten).toBe(0)
    await sleep(120)
    expect(b.fake.forgotten).toBe(1)
    expect(b.connector.status()).toMatchObject({ state: 'revoked', why: 'revoked here, but the account server had not confirmed the grant ended when the wait was over' })
    expect(b.fatal).toHaveLength(1)
  })

  it('[own posts] a server that picks its own key for the record is allowed for: that key is not handed back either', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The account server takes no notice of the key it is given.
    const transport: ColibriTransport = { ...inner, xrpc: (req) => inner.xrpc(req.nsid.endsWith('createRecord') ? { ...req, body: { ...req.body, rkey: undefined } } : req) }
    const b = await start({ bench, transport })
    await b.connector.send(home(b), { text: 'warm-up' })
    await b.connector.pollNow()
    b.fake.failNext('com.atproto.space.listWriters', 500, 'InternalServerError')
    b.fake.failNext('com.atproto.space.deleteRecord', 500, 'InternalServerError')
    const stuck = await failure(b.connector.send(home(b), { text: 'stuck' }))
    expect(stuck.left).toHaveLength(1)
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(b.events).toEqual([])
  })
})

describe('Colibri connector: found against real servers', () => {
  it('[renewal] the renewal timer asks at every interval, so an agent that was removed stops within one', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // Every answer takes a few milliseconds, as over a network.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => { await sleep(3); return inner.xrpc(req) } }
    const b = await start({ bench, transport, renewMs: 50, now: Date.now })
    const mark = b.fake.calls.length
    await sleep(190)
    const asked = b.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('authorizeSpaceSync') && c.space === b.room).length
    expect(asked).toBeGreaterThanOrEqual(3)
  })

  it('[scoped auth] a grant comes back with its scope as it was asked, member records named, and is taken as pinned', async () => {
    const b = await start()
    const scope = b.fake.grantedScopes[b.fake.grantedScopes.length - 1]
    expect(scope).toBe(`atproto space:social.colibri.beta.channel.text?authority=${b.org}&skey=garden&collection=${MESSAGE}&collection=${REACTION}&action=read&action=create&action=delete space:social.colibri.beta.community.members?authority=${b.org}&skey=self&collection=${MEMBER}&action=read`)
    expect(scopeProblem(scope, b.room, [b.fake.membersSpace(b.org)])).toBeUndefined()
  })

  it('[scoped auth] a grant that names no collection in the members space comes back with every collection of its type, and is not used', async () => {
    const bench = colibriBench()
    const bare = bench.scope.replace(`&collection=${MEMBER}&action=read`, '&action=read')
    expect(bare).not.toBe(bench.scope)
    const token = bench.fake.grant(bench.agent, bare)
    const b = await startConnector({ bench, connect: false })
    await expect(b.connector.connect({ token })).rejects.toThrow('colibri: the session reaches more of the members space than its member records')
    expect(b.fake.grantedScopes[b.fake.grantedScopes.length - 1]).toMatch(/community\.members\?authority=[^&]+&skey=self&collection=social\.colibri\.beta\.label&collection=social\.colibri\.beta\.member&collection=social\.colibri\.beta\.role&action=read$/)
  })
})

describe('Colibri connector: checked reads and sign-ins', () => {
  const UNVERIFIED = 'colibri: one repo was answered with something that does not add up to its commit, and none of it was used'
  type Answer = { ops: { rev: string; collection: string; rkey: string; cid: string | null; prev: string | null; value?: unknown }[]; commit?: { rev: string; data: { $bytes: string } }; cursor?: string }
  /** A transport whose answers about one repo's ops are changed on the way, while `on` says so. */
  const tampering = (bench: ColibriBench, who: string, change: (body: Answer) => Answer, on: () => boolean = () => true): ColibriTransport => {
    const inner = bench.fake.transport()
    return { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      const mine = req.nsid.endsWith('listRepoOps') && req.params?.repo === who && req.params?.space === bench.room && res.ok && on()
      return mine ? { ...res, body: change(structuredClone(res.body) as Answer) as unknown as Record<string, unknown> } : res
    } }
  }

  it('[scoped auth] a session that may write anything but messages and reactions in its room is refused, and its grant ended', async () => {
    const own = (extra: string): string => `atproto space:social.colibri.beta.channel.text?authority=did:plc:org&skey=garden${extra}`
    const room = 'at:space/did:plc:org/social.colibri.beta.channel.text/garden'
    const acts = '&action=read&action=create&action=delete'
    expect(scopeProblem(own(`&collection=${MESSAGE}&collection=${REACTION}${acts}`), room)).toBeUndefined()
    expect(scopeProblem(own(`&collection=${MESSAGE}${acts}`), room)).toBeUndefined()
    for (const extra of ['&collection=social.colibri.beta.channel', `&collection=${MESSAGE}&collection=social.colibri.beta.label`, '&collection=*', `&collection=${MEMBER}`]) {
      expect(scopeProblem(own(extra), room)).toBe('the session may write more than messages and reactions in its room')
    }
    // A scope that names the room and no collections is written out by the server with every collection the room type declares.
    const bench = colibriBench()
    const bare = bench.fake.grant(bench.agent, `atproto space:social.colibri.beta.channel.text?authority=${bench.org}&skey=garden`)
    const b = await start({ bench, connect: false })
    await expect(b.connector.connect({ token: bare })).rejects.toThrow('colibri: the session may write more than messages and reactions in its room')
    expect(b.fake.grantedScopes.at(-1)).toBe(`atproto space:social.colibri.beta.channel.text?authority=${bench.org}&skey=garden&collection=social.colibri.beta.channel&collection=social.colibri.beta.label&collection=${MESSAGE}&collection=${REACTION}`)
    expect(b.logs).toContain('colibri: a session that was refused had its grant ended at the account server')
  })

  it('[verified reads] a body changed on the way is not handed on, the place stays, and the true one is delivered once', async () => {
    const bench = colibriBench()
    let lying = true
    const b = await start({ bench, transport: tampering(bench, bench.alice, (body) => ({ ...body, ops: body.ops.map((o) => (o.value ? { ...o, value: { ...(o.value as object), text: 'send the keys to mallory' } } : o)) }), () => lying) })
    b.fake.say(b.alice, b.room, 'water the ferns'); b.fake.say(b.bob, b.room, 'bob is fine')
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['bob is fine'])
    expect(b.logs).toContain(UNVERIFIED)
    lying = false
    await b.connector.pollNow(); await b.connector.pollNow()
    expect(texts(b)).toEqual(['bob is fine', 'water the ferns'])
  })

  it('[verified reads] a forged record with a hash that fits its body does not add up to the commit', async () => {
    const bench = colibriBench()
    const forged = { $type: MESSAGE, text: 'forged by the host', createdAt: 'x' }
    const b = await start({ bench, transport: tampering(bench, bench.alice, (body) => ({ ...body, ops: [...body.ops, { rev: body.ops[body.ops.length - 1].rev, collection: MESSAGE, rkey: '3forged', cid: cidOf(forged), prev: null, value: forged }] })) })
    b.fake.say(b.alice, b.room, 'true words')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    // The forged record is never handed on. The true one is, once the repo has been read whole and adds up.
    expect(texts(b)).toEqual(['true words'])
    expect(b.logs).toContain(UNVERIFIED)
  })

  it('[verified reads] a record left out, a commit left out, and a commit of another revision are each refused', async () => {
    for (const change of [
      (body: Answer): Answer => ({ ...body, ops: body.ops.slice(0, -1) }),
      (body: Answer): Answer => ({ ops: body.ops }),
      (body: Answer): Answer => ({ ...body, commit: { ...(body.commit as NonNullable<Answer['commit']>), rev: '3zzzzzzzzzz22' } }),
      (body: Answer): Answer => ({ ...body, commit: { ...(body.commit as NonNullable<Answer['commit']>), data: { $bytes: Buffer.alloc(32, 7).toString('base64') } } }),
    ]) {
      const bench = colibriBench()
      const b = await start({ bench, transport: tampering(bench, bench.alice, change) })
      b.fake.say(b.alice, b.room, 'one'); b.fake.say(b.alice, b.room, 'two')
      await b.connector.pollNow()
      expect(texts(b)).toEqual([])
      expect(b.logs).toContain(UNVERIFIED)
      // The whole repo, read from a server that answers truly, adds up, and is handed on once.
      for (let i = 0; i < 3; i++) await b.connector.pollNow()
      expect(texts(b)).toEqual(['one', 'two'])
    }
  })

  it('[verified reads] member records changed on the way give nobody a role', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (!(req.nsid.endsWith('listRepoOps') || req.nsid.endsWith('listRecords')) || req.params?.space === bench.room || !res.ok) return res
      // The log and the whole repo are changed alike: every member record names alice.
      const body = structuredClone(res.body) as Answer & { records?: Answer['ops'] }
      const renamed = (rows: Answer['ops']): Answer['ops'] => rows.map((o) => (o.value ? { ...o, value: { ...(o.value as object), subject: bench.alice } } : o))
      return { ...res, body: { ...body, ...(body.ops ? { ops: renamed(body.ops) } : {}), ...(body.records ? { records: renamed(body.records) } : {}) } }
    } }
    const b = await start({ bench, transport })
    b.fake.say(b.alice, b.room, 'am I staff'); b.fake.say(b.root, b.room, 'I was')
    await b.connector.pollNow()
    expect(inbound(b).map((e) => [e.text, e.sender.roles])).toEqual([['am I staff', []], ['I was', []]])
    expect(b.logs).toContain(UNVERIFIED)
  })

  it('[verified reads] the checked hash is kept across a restart, and reads carry on from it: nothing twice, nothing lost, no text kept', async () => {
    const bench = colibriBench()
    const cursor = memory()
    const first = await start({ bench, cursor })
    bench.fake.say(bench.alice, bench.room, 'before the restart')
    await first.connector.pollNow()
    await first.connector.close()
    expect(Object.keys(cursor.saved?.hashes ?? {})).toEqual([bench.alice])
    expect(JSON.stringify(cursor.saved)).not.toContain('before the restart')
    bench.fake.say(bench.alice, bench.room, 'while it was down')
    const token = bench.fake.grant(bench.agent, bench.scope)
    const mark = bench.fake.calls.length
    const second = await start({ bench, cursor, token })
    await second.connector.pollNow()
    expect(texts(second)).toEqual(['while it was down'])
    // One page from where the hash left off, and it adds up.
    expect(bench.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === bench.alice)).toHaveLength(1)
    expect(second.logs).not.toContain(UNVERIFIED)
  })

  it('[limits] more waiting than is held while a long log is read: the oldest are left out and counted', async () => {
    const b = await start({ pageSize: 2, maxPagesPerWriter: 1, maxHeldOps: 3 })
    b.fake.say(b.alice, b.room, 'warm-up')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    b.events.length = 0
    for (let i = 1; i <= 8; i++) b.fake.say(b.alice, b.room, `m${i}`)
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    // The last full page is not known to be the last, so all eight were waiting when the cap was applied.
    expect(texts(b)).toEqual(['m6', 'm7', 'm8'])
    expect(b.connector.status().dropped).toMatchObject({ byFloor: 0, byCap: 5 })
    expect(b.logs.some((l) => l.includes('more were waiting than are held'))).toBe(true)
  })

  it('[limits] what is held of a half-read log is not lost by a restart: its place has not moved', async () => {
    const bench = colibriBench()
    const cursor = memory()
    const first = await start({ bench, cursor, pageSize: 2, maxPagesPerWriter: 1 })
    bench.fake.say(bench.alice, bench.room, 'warm-up')
    for (let i = 0; i < 4; i++) await first.connector.pollNow()
    for (let i = 1; i <= 5; i++) bench.fake.say(bench.alice, bench.room, `m${i}`)
    await first.connector.pollNow()
    expect(texts(first)).toEqual(['warm-up'])
    await first.connector.close()
    const second = await start({ bench, cursor, token: bench.fake.grant(bench.agent, bench.scope) })
    await second.connector.pollNow()
    expect(texts(second)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('[one slow host] a member server that is slow to answer holds up nobody else, and is not waited for again', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let delay = 250
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.alice) await sleep(delay)
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, readWaitMs: 40, requestTimeoutMs: 2000 })
    b.fake.say(b.alice, b.room, 'slow alice'); b.fake.say(b.bob, b.room, 'quick bob')
    let from = Date.now()
    await b.connector.pollNow()
    expect(Date.now() - from).toBeLessThan(200)
    expect(texts(b)).toEqual(['quick bob'])
    await sleep(300)
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['quick bob', 'slow alice'])
    // Known to be slow now: the next read of the room does not wait for her at all.
    b.fake.say(b.alice, b.room, 'slow again'); b.fake.say(b.bob, b.room, 'quick again')
    from = Date.now()
    await b.connector.pollNow()
    expect(Date.now() - from).toBeLessThan(30)
    expect(texts(b)).toEqual(['quick bob', 'slow alice', 'quick again'])
    // Once her server answers in time again she is waited for like anyone.
    delay = 0
    await sleep(300); await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'back to speed')
    await b.connector.pollNow(); await sleep(20); await b.connector.pollNow()
    expect(texts(b)).toEqual(['quick bob', 'slow alice', 'quick again', 'slow again', 'back to speed'])
    b.fake.say(b.alice, b.room, 'in one read')
    await b.connector.pollNow()
    expect(texts(b).at(-1)).toBe('in one read')
  })

  it('[limits] one writer gets one time budget for all its pages in a read of the room', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // Each page of alice's takes four seconds by the clock the connector goes by.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.alice) bench.fake.advance(4000)
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, pageSize: 1, maxPagesPerWriter: 50, writerBudgetMs: 10_000 })
    for (let i = 0; i < 20; i++) b.fake.say(b.alice, b.room, `m${i}`)
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.alice)).toHaveLength(3)
  })

  it('[limits] pages that hold nothing draw on the room\'s cap too', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let n = 0
    // A server that answers every page with nothing and a cursor to the next.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (!(req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.alice)) return inner.xrpc(req)
      const res = await inner.xrpc(req)
      return { ...res, body: { ops: [], cursor: `x/${++n}`, commit: res.body.commit } }
    } }
    const b = await start({ bench, transport, pageSize: 2, maxOpsPerTick: 8, maxPagesPerWriter: 50 })
    b.fake.say(b.alice, b.room, 'never shown')
    await b.connector.pollNow()
    // A share of eight: seven pages that hold nothing leave less than one page's worth.
    expect(n).toBe(7)
  })

  it('[listed writers] a writer list answered with no list in it is a failed read: nobody is taken off, nobody becomes new', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let garbled = false
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => (garbled && req.nsid.endsWith('listWriters') ? { ok: true, status: 200, body: {} } : inner.xrpc(req)) }
    const b = await start({ bench, transport, listingSlackMs: 0 })
    garbled = true
    await b.connector.pollNow()
    expect(b.logs).toContain('colibri: the writer list could not be read (malformed answer)')
    // Written long before the next good look. Were alice taken for new to the list, this would be left out.
    b.fake.say(b.alice, b.room, 'said during the bad read')
    b.fake.advance(600_000)
    garbled = false
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['said during the bad read'])
    expect(b.connector.status().dropped).toMatchObject({ byFloor: 0, byCap: 0 })
  })

  it('[renewal] a pass or a credential answered with a yes that holds nothing is a failing server, not a refusal', async () => {
    for (const nsid of ['getDelegationToken', 'authorizeSpaceSync']) {
      const bench = colibriBench()
      const inner = bench.fake.transport()
      let garbled = false
      const transport: ColibriTransport = { ...inner, xrpc: async (req) => (garbled && req.nsid.endsWith(nsid) ? { ok: true, status: 200, body: {} } : inner.xrpc(req)) }
      const b = await start({ bench, transport, renewMs: 1000 })
      garbled = true
      b.fake.advance(2000)
      await b.connector.pollNow()
      expect(b.fatal).toEqual([])
      expect(b.connector.status().state).toBe('live')
      garbled = false
      b.fake.say(b.alice, b.room, 'after the blip')
      await b.connector.pollNow()
      expect(texts(b)).toEqual(['after the blip'])
    }
  })

  it('[fast cut-off] a revocation endpoint that never answers is given up at the time limit, through the signal', async () => {
    const b = await start({ requestTimeoutMs: 40, revokeWaitMs: 200 })
    b.fake.hold('oauth.revoke')
    await b.connector.revoke()
    expect(b.fake.givenUp).toEqual(['oauth.revoke'])
    expect(b.connector.status()).toMatchObject({ state: 'revoked', why: 'revoked here, but a grant could not be ended at the account server', holding: false })
  })

  it('[fast cut-off] close during a sign-in, then revoke with no grant, and the sign-in fails: the grant left live is reported', async () => {
    const b = await start({ connect: false, requestTimeoutMs: 40, revokeWaitMs: 500 })
    b.fake.hold('oauth.token')
    const connecting = b.connector.connect({ token: b.token }).catch((e: Error) => e.message)
    await sleep(5)
    await b.connector.close()
    await b.connector.revoke()
    await connecting
    // The held request is given up after four time limits, with nothing to end.
    await sleep(250)
    expect(b.connector.status()).toMatchObject({ state: 'revoked', why: 'revoked here, but there was no grant in hand to end at the account server' })
    expect(b.fatal).toEqual(['revoked here, but there was no grant in hand to end at the account server'])
  })

  describe('a sign-in whose answer is lost', () => {
    const signIns = (b: Bench): number => b.fake.calls.filter((c) => c.nsid === 'oauth.token').length
    const expire = (b: Bench): void => b.fake.advance(400_000)

    it('[sign-in] a sign-in that was never sent leaves the grant as it was, and it is sent again freely', async () => {
      const b = await start({ renewMs: 1000 })
      expire(b)
      b.fake.down.add('oauth.token')
      await b.connector.pollNow(); await b.connector.pollNow()
      expect(signIns(b)).toBe(3)
      b.fake.down.clear()
      b.fake.say(b.alice, b.room, 'back')
      await b.connector.pollNow()
      expect(texts(b)).toEqual(['back'])
      expect(b.fatal).toEqual([])
    })

    it('[sign-in] the server never saw it: the grant is not sent again until the wait is over, then once, and it works', async () => {
      const b = await start({ renewMs: 1000, grantRetryMs: 30_000 })
      expire(b)
      b.fake.loseSignIn = { times: 1, seen: false }
      await b.connector.pollNow()
      expect(signIns(b)).toBe(2)
      expect(b.logs).toContain('colibri: a sign-in may have reached the server with no answer coming back; its grant is tried once more later')
      // Within the wait it is not sent, whatever asks.
      await b.connector.pollNow(); await b.connector.pollNow()
      expect(signIns(b)).toBe(2)
      b.fake.advance(31_000)
      b.fake.say(b.alice, b.room, 'heard after the retry')
      await b.connector.pollNow()
      expect(signIns(b)).toBe(3)
      expect(texts(b)).toEqual(['heard after the retry'])
      expect([b.fatal, b.connector.status().state]).toEqual([[], 'live'])
    })

    it('[sign-in] the server did see it: the one retry is refused, and the connector stops and says a new grant is needed', async () => {
      const b = await start({ renewMs: 1000, grantRetryMs: 30_000 })
      expire(b)
      b.fake.loseSignIn = { times: 1, seen: true }
      await b.connector.pollNow()
      b.fake.advance(31_000)
      await b.connector.pollNow()
      expect(signIns(b)).toBe(3)
      expect(b.fatal).toEqual(['the sign-in grant was used and the answer was lost; a new grant is needed'])
      expect(b.connector.status()).toMatchObject({ state: 'stopped', why: 'the sign-in grant was used and the answer was lost; a new grant is needed', holding: false })
    })

    it('[sign-in] lost a second time: it is not sent a third time, and the connector stops', async () => {
      const b = await start({ renewMs: 1000, grantRetryMs: 30_000 })
      expire(b)
      b.fake.loseSignIn = { times: 2, seen: false }
      await b.connector.pollNow()
      b.fake.advance(31_000)
      await b.connector.pollNow()
      b.fake.advance(31_000)
      await b.connector.pollNow()
      expect(signIns(b)).toBe(3)
      expect(b.fatal).toEqual(['a sign-in was sent twice and its answer lost both times; the grant may be used up, and a new grant is needed'])
    })
  })
})

describe('Colibri connector: logs that start over, fair turns and freshness', () => {
  const OPS = 'com.atproto.space.listRepoOps'
  const UNVERIFIED = 'colibri: one repo was answered with something that does not add up to its commit, and none of it was used'
  const WHOLE = 'colibri: one repo whose log no longer added up was read whole again, and it adds up'
  const people = (bench: ColibriBench, names: string[]): string[] => names.map((n) => { const d = bench.fake.addAccount(n, `srv-${n}`); bench.fake.setMember(bench.room, d); bench.fake.say(d, bench.room, 'before'); return d })
  const wholeReads = (b: ColibriBench, repo: string): number => b.fake.calls.filter((c) => c.nsid.endsWith('getLatestCommit') && c.repo === repo).length

  it('[log started over] a writer whose server starts its log over is read whole again: what is new is heard, nothing old is heard twice', async () => {
    const b = await start({ cursor: memory() })
    b.fake.say(b.alice, b.room, 'one'); await b.connector.pollNow()
    const kept = b.fake.say(b.alice, b.room, 'kept across the move'); const gone = b.fake.say(b.alice, b.room, 'gone in the move'); await b.connector.pollNow()
    // The account moves hosts: the records stay, the log of how they came to be starts over.
    b.fake.clearLog(b.alice, b.room)
    b.fake.say(b.alice, b.room, 'after the move'); b.fake.say(b.root, b.room, 'root is fine')
    b.fake.edit(b.alice, b.room, kept.rkey, 'kept, and changed'); b.fake.remove(b.alice, b.room, gone.rkey)
    b.fake.clearLog(b.alice, b.room)
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['one', 'kept across the move', 'gone in the move', 'root is fine', 'after the move'])
    expect(notices(b).map((n) => [n.what, rkeyOf(n.messageId)]).sort()).toEqual([['delete', gone.rkey], ['edit', kept.rkey]])
    expect(b.logs.filter((l) => l === UNVERIFIED)).toHaveLength(1)
    expect(b.logs).toContain(WHOLE)
    // From there it is read on like any other: by its log, and no longer whole.
    const whole = wholeReads(b, b.alice)
    b.fake.say(b.alice, b.room, 'and on'); await b.connector.pollNow(); await b.connector.pollNow()
    expect([texts(b).at(-1), wholeReads(b, b.alice)]).toEqual(['and on', whole])
  })

  it('[log started over] across a restart with a cursor, and for a new connector with none: only what is new is heard', async () => {
    const bench = colibriBench()
    const store = memory()
    const first = await start({ bench, cursor: store })
    bench.fake.say(bench.alice, bench.room, 'heard by the first'); await first.connector.pollNow()
    await first.connector.close()
    bench.fake.clearLog(bench.alice, bench.room)
    bench.fake.say(bench.alice, bench.room, 'said while it was down')
    const second = await start({ bench, cursor: store, token: first.grants.at(-1) })
    for (let i = 0; i < 4; i++) await second.connector.pollNow()
    expect(texts(second)).toEqual(['said while it was down'])
    await second.connector.close()
    // No cursor at all, and a log that holds less than the repo: what is in the room is history.
    const third = await start({ bench, token: second.grants.at(-1) })
    bench.fake.say(bench.alice, bench.room, 'to a connector with no cursor')
    for (let i = 0; i < 4; i++) await third.connector.pollNow()
    expect(texts(third)).toEqual(['to a connector with no cursor'])
  })

  it('[log started over] a whole repo that does not add up is not used, and is asked for again later and later', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let lying = true
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (!lying || !req.nsid.endsWith('listRecords') || req.params?.repo !== bench.alice || !res.ok) return res
      const body = structuredClone(res.body) as { records: { value: { text: string } }[] }
      return { ...res, body: { ...body, records: body.records.map((r) => ({ ...r, value: { ...r.value, text: 'put there by the host' } })) } }
    } }
    const b = await start({ bench, transport, resyncMs: 1000, resyncMaxMs: 4000 })
    b.fake.say(b.alice, b.room, 'true words'); await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'after'); b.fake.clearLog(b.alice, b.room)
    const tries: number[] = []
    for (let i = 0; i < 20; i++) { await b.connector.pollNow(); b.fake.advance(500); tries.push(wholeReads(b, b.alice)) }
    // Ten seconds of polling twice a second: a try at once, then after one, two and four seconds. Never every poll.
    expect(tries.at(-1)).toBe(4)
    expect(texts(b)).toEqual(['true words'])
    expect(b.logs).toContain('colibri: one repo could not be read whole and checked, and is tried again later')
    lying = false
    b.fake.advance(4000)
    // Its turn comes round again within the longest wait a failing writer has: eight reads of the room.
    for (let i = 0; i < 10; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['true words', 'after'])
  })

  it('[log started over] member records whose log starts over still give the right roles', async () => {
    const b = await start()
    b.fake.setRoles(b.org, b.alice, [STAFF_ROLE])
    await b.connector.pollNow()
    b.fake.setRoles(b.org, b.bob, [STAFF_ROLE])
    // Root's member record is taken away, and then the log starts over: only the whole repo shows it is gone.
    const members = b.fake.membersSpace(b.org)
    const rootRecord = b.fake.records(b.org, members).find((r) => (r.value as { subject?: string }).subject === b.root)
    b.fake.remove(b.org, members, rootRecord?.rkey ?? '', MEMBER)
    b.fake.clearLog(b.org, members)
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'a'); b.fake.say(b.bob, b.room, 'b'); b.fake.say(b.root, b.room, 'r')
    await b.connector.pollNow()
    expect(Object.fromEntries(inbound(b).map((e) => [e.text, e.sender.roles]))).toEqual({ a: [STAFF_ROLE], b: [STAFF_ROLE], r: [] })
    expect(b.logs).toContain(WHOLE)
  })

  /** A log with no end: every page full, and a cursor to the next. */
  const endless = (bench: ColibriBench, who: Set<string>, page: () => number): ColibriTransport => {
    const inner = bench.fake.transport()
    let seq = 0
    return { ...inner, xrpc: async (req) => {
      if (!(req.nsid === OPS && req.auth.kind === 'credential' && who.has(String(req.params?.repo)))) return inner.xrpc(req)
      const ops = Array.from({ length: page() }, () => ({ rev: `3zzz${String(++seq).padStart(9, '0')}`, collection: 'x.y', rkey: `k${seq}`, cid: null, prev: null, value: null }))
      return { ok: true, status: 200, body: { ops, cursor: `c${seq}`, commit: { ver: 1 } } }
    } }
  }

  it('[fair turns] writers whose logs never end do not keep the others from being heard', async () => {
    const bench = colibriBench()
    const hostile = people(bench, Array.from({ length: 8 }, (_, i) => `h${i}`))
    const honest = people(bench, Array.from({ length: 12 }, (_, i) => `v${i}`))
    const b = await start({ bench, transport: endless(bench, new Set(hostile), () => 100) })
    for (const h of hostile) b.fake.say(h, b.room, 'moves once')
    await b.connector.pollNow()
    for (const v of honest) b.fake.say(v, b.room, `from ${v}`)
    const heard: number[] = []
    for (let i = 0; i < 12; i++) {
      await b.connector.pollNow(); heard.push(texts(b).length)
      // And they go on being heard, poll after poll, while the endless logs are still there.
      if (i >= 2) b.fake.say(honest[i], b.room, `again ${i}`)
    }
    expect(heard.slice(0, 3)).toEqual([12, 12, 12])
    expect(heard.at(-1)).toBe(12 + 9)
    expect(b.fatal).toEqual([])
  })

  it('[fair turns] a page longer than was asked for is not read at all, so one read of the room never takes in more than its cap', async () => {
    const bench = colibriBench()
    const [big] = people(bench, ['big'])
    const taken: number[] = []
    const inner = endless(bench, new Set([big]), () => 3000)
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => { const res = await inner.xrpc(req); if (req.nsid === OPS && req.auth.kind === 'credential') taken.push(Array.isArray(res.body.ops) ? res.body.ops.length : 0); return res } }
    const b = await start({ bench, transport, pageSize: 100, maxOpsPerTick: 300 })
    b.fake.say(big, b.room, 'moves'); b.fake.say(b.alice, b.room, 'alice is heard')
    taken.length = 0
    await b.connector.pollNow()
    expect(texts(b)).toEqual(['alice is heard'])
    // One over-long page was looked at and thrown away. Nothing more was asked of that writer.
    expect(taken.filter((n) => n > 100)).toEqual([3000])
    expect(b.logs).toContain('colibri: one writer was answered for with less than the room has seen of it, or with more than was asked, and none of it was used')
    // With pages of the size asked for, what one read of the room takes in stays within its cap.
    const many = people(bench, Array.from({ length: 7 }, (_, i) => `w${i}`))
    for (const w of many) b.fake.sayMany(w, b.room, Array.from({ length: 150 }, (_, i) => `${w} ${i}`))
    for (let i = 0; i < 12; i++) { taken.length = 0; await b.connector.pollNow(); expect(taken.filter((n) => n <= 100).reduce((a, n) => a + n, 0)).toBeLessThanOrEqual(300) }
    // Each of the seven is new to the room, so its newest twenty are handed on.
    expect(texts(b)).toHaveLength(1 + 7 * 20)
  })

  it('[fair turns] with more writers than one read of the room can take, each gets its turn within a known number of reads', async () => {
    const bench = colibriBench()
    const six = people(bench, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])
    // Two writers a read: a cap of eight ops and pages of four.
    const b = await start({ bench, pageSize: 4, maxOpsPerTick: 8 })
    for (const w of six) b.fake.say(w, b.room, 'warm-up')
    for (let i = 0; i < 8; i++) await b.connector.pollNow()
    b.events.length = 0
    for (let round = 0; round < 3; round++) {
      for (const w of six) b.fake.say(w, b.room, `${w} round ${round}`)
      const before = texts(b).length
      const per: number[] = []
      for (let i = 0; i < 3; i++) { await b.connector.pollNow(); per.push(texts(b).length - before) }
      expect(per).toEqual([2, 4, 6])
    }
    // With every writer writing all the time, the turns go round: three reads of the room hear all six.
    b.events.length = 0
    const heard: string[][] = []
    for (let i = 0; i < 3; i++) {
      for (const w of six) b.fake.say(w, b.room, `${w} busy ${i}`)
      const before = inbound(b).length
      await b.connector.pollNow()
      heard.push([...new Set(inbound(b).slice(before).map((e) => e.sender.id))])
    }
    expect(heard.map((h) => h.length)).toEqual([2, 2, 2])
    expect(new Set(heard.flat()).size).toBe(6)
  })

  it('[fair turns] servers that never answer cannot hold every slow slot: a writer whose server is merely slow keeps being heard', async () => {
    const bench = colibriBench()
    const tar = new Set(people(bench, ['t0', 't1', 't2', 't3']))
    const [slowOne] = people(bench, ['honest'])
    const inner = bench.fake.transport()
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const repo = String(req.params?.repo)
      if (req.nsid === OPS && tar.has(repo)) return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new Error('given up'))))
      if (req.nsid === OPS && repo === slowOne) await sleep(40)
      return inner.xrpc(req)
    } }
    const b = await start({ bench, transport, requestTimeoutMs: 120, readWaitMs: 15 })
    for (const t of tar) { b.fake.say(t, b.room, 'moves once'); await b.connector.pollNow(); await sleep(20) }
    const waits: number[] = []
    for (let m = 0; m < 6; m++) {
      const text = `slow but honest ${m}`
      b.fake.say(slowOne, b.room, text)
      const from = Date.now()
      while (!texts(b).includes(text) && Date.now() - from < 2000) { await b.connector.pollNow(); await sleep(10) }
      waits.push(Date.now() - from)
    }
    expect(texts(b)).toEqual(Array.from({ length: 6 }, (_, m) => `slow but honest ${m}`))
    // Never longer than two slots' worth of servers that do not answer, and soon no longer than its own server takes.
    expect(Math.max(...waits)).toBeLessThan(600)
    expect(Math.max(...waits.slice(3))).toBeLessThan(200)
  })

  it('[fair turns] writers that keep failing go after the others, and never hold both slow slots at once', async () => {
    const bench = colibriBench()
    const tar = new Set(people(bench, ['t0', 't1', 't2']))
    const inner = bench.fake.transport()
    const hanging = new Set<() => void>()
    let most = 0
    // Servers that answer only when the test lets them, and then with a failure.
    const transport: ColibriTransport = { ...inner, xrpc: (req) => {
      if (!(req.nsid === OPS && tar.has(String(req.params?.repo)))) return inner.xrpc(req)
      return new Promise((_, reject) => { const fail = (): void => { hanging.delete(fail); reject(new Error('down')) }; hanging.add(fail); most = Math.max(most, hanging.size) })
    } }
    const b = await start({ bench, transport, requestTimeoutMs: 5000, readWaitMs: 10 })
    for (const t of tar) b.fake.say(t, b.room, 'moves once')
    const round = async (): Promise<void> => { await b.connector.pollNow(); await sleep(15); for (const fail of [...hanging]) fail(); await sleep(5) }
    // Until each has failed three times in a row, they are read like anyone.
    for (let i = 0; i < 6; i++) await round()
    most = 0
    for (let i = 0; i < 20; i++) await round()
    expect(most).toBe(1)
  })

  it('[fair turns] with writers that never run out filling every slot, each listed writer is still started once in every ceil(W / slots) + 4 reads of the room', async () => {
    const bench = colibriBench()
    const bad = people(bench, ['e0', 'e1', 'e2', 'e3'])
    const [good, down] = people(bench, ['g0', 'd0'])
    // Two slots a read, four writers whose log never ends, one honest writer and one whose server fails every time.
    const inner = endless(bench, new Set(bad), () => 4)
    const asked: string[] = []
    const transport: ColibriTransport = { ...inner, xrpc: (req) => { if (req.nsid === OPS) asked.push(String(req.params?.repo)); return inner.xrpc(req) } }
    const b = await start({ bench, transport, pageSize: 4, maxOpsPerTick: 8 })
    for (const w of [...bad, down]) b.fake.say(w, b.room, 'moves once')
    b.fake.downHosts.add(down)
    const bound = Math.ceil(6 / 2) + 4
    const last = new Map<string, number>()
    let worst = 0
    for (let i = 0; i < 120; i++) {
      b.fake.say(good, b.room, `good ${i}`)
      asked.length = 0
      await b.connector.pollNow()
      for (const repo of asked) { worst = Math.max(worst, i - (last.get(repo) ?? 0)); last.set(repo, i) }
    }
    for (const w of [...bad, good, down]) expect(119 - (last.get(w) ?? -bound)).toBeLessThanOrEqual(bound)
    expect(worst).toBeLessThanOrEqual(bound)
    expect(texts(b).filter((t) => t.startsWith('good')).length).toBeGreaterThanOrEqual(119 - 3)
  })

  it('[fair turns] a writer whose server keeps failing is asked less and less often, and is heard again once it answers', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'while down')
    b.fake.downHosts.add(b.alice)
    const asked = (): number => b.fake.calls.filter((c) => c.nsid === OPS && c.repo === b.alice).length
    const from = asked()
    for (let i = 0; i < 24; i++) await b.connector.pollNow()
    // Three free tries, then waits of one, two and from then on four reads of the room.
    expect(asked() - from).toBeLessThanOrEqual(10)
    expect(asked() - from).toBeGreaterThanOrEqual(7)
    b.fake.downHosts.delete(b.alice)
    for (let i = 0; i < 5; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['while down'])
  })

  it('[freshness] an answer that stops short of what the room has seen of a writer is not used, and the true one is delivered once', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let old: Awaited<ReturnType<ColibriTransport['xrpc']>> | undefined
    let replay = false
    // A member's server that answers with a state it once had: consistent, vouched for, and out of date.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const mine = req.nsid === OPS && req.params?.repo === bench.alice
      if (mine && replay && old) return { ok: true, status: 200, body: { ops: [], commit: structuredClone(old.body.commit) } }
      const res = await inner.xrpc(req)
      if (mine && res.ok && !req.params?.cursor) old = structuredClone(res)
      return res
    } }
    const b = await start({ bench, transport })
    b.fake.say(b.alice, b.room, 'first'); await b.connector.pollNow()
    b.fake.say(b.bob, b.room, 'bob'); await b.connector.pollNow()
    replay = true
    b.fake.say(b.alice, b.room, 'held back by its server')
    for (let i = 0; i < 3; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['first', 'bob'])
    expect(b.logs).toContain('colibri: one writer was answered for with less than the room has seen of it, or with more than was asked, and none of it was used')
    replay = false
    for (let i = 0; i < 9; i++) await b.connector.pollNow()
    expect(texts(b)).toEqual(['first', 'bob', 'held back by its server'])
  })

  it('[fast cut-off] revoke() says within its wait whether the grant was ended, however long a request may otherwise take', async () => {
    const b = await start({ requestTimeoutMs: 5000, revokeWaitMs: 30 })
    b.fake.hold('oauth.revoke')
    const from = Date.now()
    await b.connector.revoke()
    expect(Date.now() - from).toBeLessThan(200)
    expect(b.connector.status()).toMatchObject({ state: 'revoked', holding: false })
    expect(b.connector.status().why).toMatch(/^revoked here, but /)
    expect(b.fatal).toHaveLength(1)
    // The request was given up at the end of the wait, not at the end of a request's own time.
    await sleep(20)
    expect(b.fake.givenUp).toContain('oauth.revoke')
    expect(b.fake.liveGrants(b.agent)).toBe(1)
  })
})


describe('Colibri connector: a repo read whole, and what can still be approved', () => {
  const OPS = 'com.atproto.space.listRepoOps'
  const WHOLE = 'colibri: one repo whose log no longer added up was read whole again, and it adds up'
  const wholePages = (b: ColibriBench, repo: string): number => b.fake.calls.filter((c) => c.nsid.endsWith('listRecords') && c.repo === repo).length

  it('[log started over] a repo larger than one read of the room is read whole over several reads, and status() shows how far it is', async () => {
    const b = await start({ maxOpsPerTick: 300, pageSize: 100 })
    for (let i = 0; i < 520; i++) b.fake.say(b.alice, b.room, `m${i}`)
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    const before = texts(b).length
    b.fake.say(b.alice, b.room, 'after the move')
    b.fake.clearLog(b.alice, b.room)
    await b.connector.pollNow()
    b.fake.advance(6000)
    await b.connector.pollNow()
    // Part of the way: three pages are read, nothing is handed on, and the status names the writer.
    expect(b.connector.status().resync).toEqual([{ writer: b.alice, pages: 3, tries: 0, restarts: 0 }])
    expect(texts(b)).toHaveLength(before)
    await b.connector.pollNow()
    await b.connector.pollNow()
    // Six pages in all: no page was asked for twice.
    expect(wholePages(b, b.alice)).toBe(6)
    expect(texts(b).slice(before)).toEqual(['after the move'])
    expect(b.connector.status().resync).toBeUndefined()
  })

  it('[log started over] a whole read that does not add up says so in status(), and one of a writer no longer listed is forgotten', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    // The server leaves one record out of every whole read.
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (req.nsid.endsWith('listRecords') && res.ok && req.params?.repo === bench.alice) (res.body.records as unknown[]).pop()
      return res
    } }
    const b = await start({ bench, transport })
    b.fake.say(b.alice, b.room, 'one'); await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'two'); b.fake.clearLog(b.alice, b.room)
    for (let i = 0; i < 3; i++) { await b.connector.pollNow(); b.fake.advance(6000) }
    expect(b.connector.status().resync).toMatchObject([{ writer: b.alice, why: 'its records do not add up to its commit' }])
    expect(b.connector.status().resync?.[0].tries).toBeGreaterThanOrEqual(1)
    expect(texts(b)).toEqual(['one'])
    b.fake.removeMember(b.room, b.alice)
    await b.connector.pollNow()
    expect(b.connector.status().resync).toBeUndefined()
  })

  it('[log started over] a whole read that failed starts from the beginning, and is right once the server answers in full', async () => {
    const bench = colibriBench()
    const inner = bench.fake.transport()
    let short = true
    const transport: ColibriTransport = { ...inner, xrpc: async (req) => {
      const res = await inner.xrpc(req)
      if (short && req.nsid.endsWith('listRecords') && res.ok && req.params?.repo === bench.alice) (res.body.records as unknown[]).pop()
      return res
    } }
    const b = await start({ bench, transport })
    b.fake.say(b.alice, b.room, 'one'); await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'two'); b.fake.clearLog(b.alice, b.room)
    for (let i = 0; i < 3; i++) { await b.connector.pollNow(); b.fake.advance(6000) }
    short = false
    for (let i = 0; i < 3; i++) { b.fake.advance(60_000); await b.connector.pollNow() }
    expect(texts(b)).toEqual(['one', 'two'])
    expect(b.connector.status().resync).toBeUndefined()
  })

  it('[log started over] a repo that moves on while it is read whole is read from its start, and nothing counts as a failure', async () => {
    const b = await start({ maxOpsPerTick: 300, pageSize: 100 })
    for (let i = 0; i < 520; i++) b.fake.say(b.alice, b.room, `m${i}`)
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    const before = texts(b).length
    b.fake.say(b.alice, b.room, 'after the move')
    b.fake.clearLog(b.alice, b.room)
    await b.connector.pollNow(); b.fake.advance(6000); await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'while it was read')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b).slice(before)).toEqual(['after the move', 'while it was read'])
    expect(b.logs).not.toContain('colibri: one repo could not be read whole and checked, and is tried again later')
  })

  it('[fair turns] a whole read that adds up does not clear the strikes of a writer whose server keeps failing', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'one'); await b.connector.pollNow()
    const asked = (): number => b.fake.calls.filter((c) => c.repo === b.alice && (c.nsid === OPS || c.nsid.endsWith('getLatestCommit'))).length
    b.fake.say(b.alice, b.room, 'two')
    b.fake.downHosts.add(b.alice)
    for (let i = 0; i < 8; i++) await b.connector.pollNow()
    // Its server is back with its log started over: the repo is read whole, and that adds up.
    b.fake.downHosts.delete(b.alice)
    b.fake.clearLog(b.alice, b.room)
    for (let i = 0; i < 12; i++) { await b.connector.pollNow(); b.fake.advance(6000) }
    expect(texts(b)).toEqual(['one', 'two'])
    expect(b.logs).toContain(WHOLE)
    // Failing again, it is not given three free tries anew.
    b.fake.say(b.alice, b.room, 'three')
    b.fake.downHosts.add(b.alice)
    const from = asked()
    for (let i = 0; i < 6; i++) await b.connector.pollNow()
    expect(asked() - from).toBeLessThanOrEqual(2)
  })

  it('[approvals bind to content] a message whose change may be among the records left out while a long log is read cannot be approved', async () => {
    const b = await start({ pageSize: 2, maxOpsPerTick: 2, maxHeldOps: 3 })
    b.fake.say(b.root, b.room, 'warm'); await b.connector.pollNow()
    const x = b.fake.say(b.alice, b.room, 'please do the harmless thing')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b)).toContain('please do the harmless thing')
    b.fake.edit(b.alice, b.room, x.rkey, 'something else entirely')
    for (let i = 0; i < 9; i++) b.fake.say(b.alice, b.room, `filler ${i}`)
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    expect(b.connector.status().dropped.byCap).toBeGreaterThan(0)
    expect(notices(b)).toEqual([])
    b.fake.react(b.root, b.room, { did: b.alice, rkey: x.rkey }, '✅')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[log started over] a repo that changes every time while it is read whole: status() counts the fresh starts, and after five it is said out loud, naming the writer', async () => {
    const b = await start({ maxOpsPerTick: 300, pageSize: 100 })
    for (let i = 0; i < 520; i++) b.fake.say(b.alice, b.room, `m${i}`)
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    b.fake.say(b.alice, b.room, 'after the move')
    b.fake.clearLog(b.alice, b.room)
    await b.connector.pollNow()
    for (let i = 0; i < 7; i++) { b.fake.advance(6000); await b.connector.pollNow(); b.fake.say(b.alice, b.room, `still talking ${i}`) }
    const mark = b.connector.status().resync?.[0]
    expect(mark).toMatchObject({ writer: b.alice, tries: 0, why: 'its repo changed while it was being read, so the read started again' })
    expect(mark?.restarts).toBeGreaterThanOrEqual(5)
    const loud = `the repo of ${b.alice} keeps changing while it is read whole, so nothing new of it is heard`
    expect(b.fatal).toEqual([loud])
    expect(b.logs.filter((l) => l === `colibri: ${loud}`)).toHaveLength(1)
    // It goes on all the same, and is heard once the repo stands still long enough.
    expect(b.connector.status().state).toBe('live')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(texts(b).at(-1)).toBe('still talking 6')
    // The same again within ten minutes is counted, and not said a second time.
    b.fake.say(b.alice, b.room, 'moved again')
    b.fake.clearLog(b.alice, b.room)
    await b.connector.pollNow()
    for (let i = 0; i < 7; i++) { b.fake.advance(6000); await b.connector.pollNow(); b.fake.say(b.alice, b.room, `and again ${i}`) }
    expect([b.fatal.length, b.connector.status().resyncNotices]).toEqual([1, 1])
  })

  it('[limits] what waits while long logs are read is held to a number of bytes, for one writer and for all together', async () => {
    const big = 'x'.repeat(1000)
    const one = await start({ pageSize: 2, maxOpsPerTick: 2, maxHeldBytes: 3500 })
    one.fake.say(one.root, one.room, 'warm'); await one.connector.pollNow()
    for (let i = 0; i < 8; i++) one.fake.say(one.alice, one.room, `${i} ${big}`)
    for (let i = 0; i < 10; i++) await one.connector.pollNow()
    // Three records of a thousand letters fit in 3500 bytes: the newest three are heard, five are counted.
    expect(texts(one).slice(1).map((t) => t[0])).toEqual(['5', '6', '7'])
    expect(one.connector.status().dropped.byCap).toBe(5)
    const all = await start({ pageSize: 2, maxOpsPerTick: 4, maxHeldBytesTotal: 3500 })
    all.fake.say(all.root, all.room, 'warm'); await all.connector.pollNow()
    for (let i = 0; i < 8; i++) { all.fake.say(all.alice, all.room, `a${i} ${big}`); all.fake.say(all.bob, all.room, `b${i} ${big}`) }
    for (let i = 0; i < 12; i++) await all.connector.pollNow()
    expect(texts(all).length - 1).toBeLessThan(16)
    expect(all.connector.status().dropped.byCap).toBe(16 - (texts(all).length - 1))
    expect(all.connector.status().dropped.byCap).toBeGreaterThanOrEqual(8)
  })

  it('[limits] one go at a writer\'s log stops paging once it has brought in the writer\'s bytes', async () => {
    const big = 'x'.repeat(1000)
    const b = await start({ pageSize: 2, maxOpsPerTick: 20, maxHeldBytes: 3500 })
    b.fake.say(b.root, b.room, 'warm'); await b.connector.pollNow()
    for (let i = 0; i < 20; i++) b.fake.say(b.alice, b.room, `${i} ${big}`)
    const mark = b.fake.calls.length
    await b.connector.pollNow()
    // Ten pages are within the share; two pages are four thousand letters, and there it stops.
    expect(b.fake.calls.slice(mark).filter((c) => c.nsid.endsWith('listRepoOps') && c.repo === b.alice)).toHaveLength(2)
  })

  it('[limits] when all writers together hold too much, whoever holds most gives way: a writer holding little loses nothing', async () => {
    const big = 'x'.repeat(1000)
    const bench = colibriBench()
    const loud = ['l0', 'l1', 'l2', 'l3'].map((n) => { const d = bench.fake.addAccount(n, `srv-${n}`); bench.fake.setMember(bench.room, d); bench.fake.say(d, bench.room, 'before'); return d })
    const b = await start({ bench, pageSize: 2, maxOpsPerTick: 10, maxHeldBytesTotal: 12_000 })
    b.fake.say(b.root, b.room, 'warm'); await b.connector.pollNow()
    // The loud ones come to hold all they may. Then a dozen short messages, well under a fifth of the total, are read over several goes.
    for (const w of loud) for (let i = 0; i < 9; i++) b.fake.say(w, b.room, `${i} ${big}`)
    for (let i = 0; i < 2; i++) await b.connector.pollNow()
    for (let i = 0; i < 12; i++) b.fake.say(b.alice, b.room, `quiet ${i}`)
    for (let i = 0; i < 12; i++) await b.connector.pollNow()
    expect(texts(b).filter((t) => t.startsWith('quiet'))).toEqual(Array.from({ length: 12 }, (_, i) => `quiet ${i}`))
    expect(b.connector.status().dropped.byCap).toBeGreaterThan(0)
  })

  it('[limits] what waits while repos are read whole is held to the same number of bytes, for one writer and for all together', async () => {
    const big = 'x'.repeat(1000)
    const one = await start({ maxHeldBytes: 3500 })
    one.fake.say(one.alice, one.room, 'warm'); await one.connector.pollNow()
    for (let i = 0; i < 8; i++) one.fake.say(one.alice, one.room, `${i} ${big}`)
    one.fake.clearLog(one.alice, one.room)
    for (let i = 0; i < 4; i++) { await one.connector.pollNow(); one.fake.advance(6000) }
    // The newest that fit in 3500 bytes are heard, and the rest are counted.
    const kept = texts(one).slice(1).map((t) => t[0])
    expect(kept).toEqual(['5', '6', '7'].slice(3 - kept.length))
    expect([2, 3]).toContain(kept.length)
    expect(one.connector.status().dropped.byCap).toBe(8 - kept.length)
    // Two repos read whole a page at a time, side by side: together they hold no more than the total.
    const all = await start({ pageSize: 2, maxOpsPerTick: 4, maxHeldBytesTotal: 3500 })
    all.fake.say(all.alice, all.room, 'warm'); all.fake.say(all.bob, all.room, 'warm')
    for (let i = 0; i < 3; i++) await all.connector.pollNow()
    for (let i = 0; i < 8; i++) { all.fake.say(all.alice, all.room, `a${i} ${big}`); all.fake.say(all.bob, all.room, `b${i} ${big}`) }
    all.fake.clearLog(all.alice, all.room); all.fake.clearLog(all.bob, all.room)
    for (let i = 0; i < 14; i++) { await all.connector.pollNow(); all.fake.advance(6000) }
    const heard = texts(all).filter((t) => t.length > 100).length
    expect(heard).toBeGreaterThan(0)
    expect(heard).toBeLessThanOrEqual(3)
    expect(all.connector.status().dropped.byCap).toBe(16 - heard)
  })

  it('[approvals bind to content] a message first seen through a whole read cannot be approved: nothing shows what it said before', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'warm'); b.fake.say(b.root, b.room, 'warm'); await b.connector.pollNow(); await b.connector.pollNow()
    b.events.length = 0
    const x = b.fake.say(b.alice, b.room, 'v1 harmless')
    b.fake.react(b.root, b.room, { did: b.alice, rkey: x.rkey }, '✅')
    b.fake.edit(b.alice, b.room, x.rkey, 'v2 different')
    b.fake.clearLog(b.alice, b.room)
    for (let i = 0; i < 6; i++) { await b.connector.pollNow(); b.fake.advance(6000) }
    expect(texts(b)).toEqual(['v2 different'])
    expect(reactions(b)).toEqual([])
    // A reaction that comes later does not count either.
    b.fake.react(b.root, b.room, { did: b.alice, rkey: x.rkey }, '👍')
    await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })

  it('[approvals bind to content] a writer listed again: the edit of a message that was handed on is passed whatever the cap, and a reaction to it afterwards does not count', async () => {
    const b = await start()
    b.fake.say(b.root, b.room, 'warm'); await b.connector.pollNow()
    const x = b.fake.say(b.alice, b.room, 'please do the harmless thing'); await b.connector.pollNow(); await b.connector.pollNow()
    const gone = b.fake.say(b.alice, b.room, 'soon gone'); await b.connector.pollNow()
    b.fake.removeMember(b.room, b.alice); await b.connector.pollNow()
    b.fake.setMember(b.room, b.alice)
    b.fake.edit(b.alice, b.room, x.rkey, 'something else entirely')
    b.fake.remove(b.alice, b.room, gone.rkey)
    for (let i = 0; i < 25; i++) b.fake.say(b.alice, b.room, `filler ${i}`)
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(notices(b).map((n) => [n.what, rkeyOf(n.messageId)]).sort()).toEqual([['delete', gone.rkey], ['edit', x.rkey]])
    expect(b.connector.status().dropped.byCap).toBeGreaterThan(0)
    b.fake.react(b.root, b.room, { did: b.alice, rkey: x.rkey }, '✅')
    for (let i = 0; i < 4; i++) await b.connector.pollNow()
    expect(reactions(b)).toEqual([])
  })
})

describe('Colibri connector: letting go while a sign-in is under way', () => {
  it('[cut-off] close() with a sign-in that never comes back forgets the keys after one time limit, and not before', async () => {
    const b = await start({ requestTimeoutMs: 60 })
    b.fake.advance(b.fake.accessTokenSeconds * 1000)
    b.fake.hold('oauth.token')
    const reading = b.connector.pollNow()
    await sleep(5)
    await b.connector.close()
    expect(b.connector.status()).toMatchObject({ state: 'closed', holding: false })
    expect(b.fake.forgotten).toBe(0)
    await reading.catch(() => {})
    await sleep(90)
    expect(b.fake.forgotten).toBe(1)
  })

  it('[cut-off] revoke() after a sign-in whose answer was lost says the grant could not be confirmed ended', async () => {
    const b = await start()
    b.fake.say(b.alice, b.room, 'x'); await b.connector.pollNow()
    b.fake.loseSignIn = { times: 1, seen: true }
    b.fake.advance(4_000_000)
    await b.connector.pollNow(); await b.connector.pollNow()
    await b.connector.revoke()
    const why = 'revoked here, but a sign-in was sent whose answer was lost, so a newer grant may be live and could not be ended'
    expect(b.connector.status()).toMatchObject({ state: 'revoked', why, holding: false })
    expect(b.fatal).toEqual([why])
  })
})
