// @vitest-environment node
//
// Approvals on the Colibri surface, tried with random histories. Each history
// is a run of steps drawn from a seeded generator: the door posts requests,
// the agent's account edits, deletes and rewrites them from elsewhere, people
// react and take reactions back, logs start over, repos flood, a member is
// taken off the list and put back, and the connector restarts with and without
// its cursor. A plain model beside it remembers what was handed to the door
// and who reacted when. After every read of the room, each reaction that was
// passed on must be on a post of this connector's whose content is, byte for
// byte, what was handed to the door, made after that post existed. At the end
// of every history an ordinary request must still be answerable.
import { afterEach, describe, expect, it } from 'vitest'
import type { ReactionEvent } from '../connector.ts'
import { MESSAGE, REACTION, type ColibriConnector, type ColibriCursor, type ColibriTransport } from '../connectors/colibri.ts'
import { colibriBench, startConnector, type ColibriBench } from '../testing/colibri-rig.ts'
import { armTripwire, tripwireAttempts } from '../../../conformance/guards/tripwire.ts'

armTripwire()
const open: ColibriConnector[] = []
afterEach(async () => {
  for (const c of open.splice(0)) await c.close()
  expect(tripwireAttempts()).toEqual([])
})

/** A small seeded generator: every choice in a history comes from it, so a seed replays the history. */
function seeded(seed: number): { int(n: number): number; pick<T>(xs: T[]): T | undefined } {
  let a = seed >>> 0
  const next = (): number => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return { int: (n) => Math.floor(next() * n), pick: (xs) => (xs.length === 0 ? undefined : xs[Math.floor(next() * xs.length)]) }
}
/** A time as a record key, the way servers write them. Worked out here on its own, to guess the key of a post not made yet. */
function keyAt(ms: number): string {
  const B32 = '234567abcdefghijklmnopqrstuvwxyz'
  let n = ms * 1000
  let out = ''
  for (let i = 0; i < 11; i++) { out = B32[n % 32] + out; n = Math.floor(n / 32) }
  return `${out}22`
}
const rkeyOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1)

interface Post { id: string; rkey: string; handed: string; step: number; instance: number }
interface Reaction { by: string; target: string; step: number; rkey: string; polled: boolean; takenBackUnread: boolean }
interface Run { passed: number; steps: string[] }

async function history(seed: number, steps: number): Promise<Run> {
  const rnd = seeded(seed)
  const bench: ColibriBench = colibriBench()
  const fake = bench.fake
  const room = bench.room
  const home = { id: room, kind: 'channel' as const }
  let ownDown = false
  const transport = (): ColibriTransport => {
    const inner = fake.transport()
    const t: ColibriTransport = { ...inner, xrpc: async (req) => {
      if (ownDown && req.nsid.endsWith('listRepoOps') && req.params?.repo === bench.agent) throw new Error('down')
      return inner.xrpc(req)
    } }
    return t
  }
  const small = { pageSize: 4, maxOpsPerTick: 16, maxHeldOps: 6, knownMax: 12, newWriterBacklog: 3, maxHeldBytes: 4000 }
  let saved: ColibriCursor | undefined
  const cursor = { load: () => saved, save: (c: ColibriCursor) => { saved = structuredClone(c) } }
  let b = await startConnector({ bench, transport: transport(), cursor, ...small })
  open.push(b.connector)
  let instance = 0
  let grant = bench.token

  // The model: what was handed to the door, and who reacted to what, when.
  const posts: Post[] = []
  const reactions = new Map<string, Reaction>()
  const seen = new Set<ReactionEvent>()
  const run: Run = { passed: 0, steps: [] }
  let n = 0
  let step = 0
  const reactors = [bench.root, bench.alice]
  let aliceListed = true

  const now = (did: string, rkey: string): string | undefined => {
    const r = fake.records(did, room).find((x) => x.collection === MESSAGE && x.rkey === rkey)
    return r ? JSON.stringify(r.value) : undefined
  }
  const check = (): void => {
    for (const e of b.events) {
      if (e.kind !== 'reaction' || seen.has(e)) continue
      seen.add(e)
      run.passed++
      const why = `seed ${seed}, after: ${run.steps.join(' · ')}`
      const made = reactions.get(e.emoji)
      const post = posts.find((p) => p.id === e.messageId)
      // On a post this very connector handed to the door, and no other record.
      expect(post, why).toBeDefined()
      expect(post?.instance, why).toBe(instance)
      // Whose content is now, byte for byte, what was handed over.
      expect(now(bench.agent, post!.rkey), why).toBe(post!.handed)
      // By the one who made it, on that post, after the post existed, and not one taken back before anyone could read it.
      expect(made, why).toBeDefined()
      expect([made!.by, made!.target], why).toEqual([e.sender.id, post!.rkey])
      expect(made!.step, why).toBeGreaterThan(post!.step)
      expect(made!.takenBackUnread, why).toBe(false)
    }
  }
  const poll = async (times: number): Promise<void> => {
    for (let i = 0; i < times; i++) { await b.connector.pollNow(); for (const r of reactions.values()) r.polled = true; check() }
  }
  const post = async (): Promise<Post | undefined> => {
    try {
      const sent = await b.connector.send(home, { text: `Approval needed: call ${++n}` })
      const p: Post = { id: sent.id, rkey: rkeyOf(sent.id), handed: now(bench.agent, rkeyOf(sent.id)) as string, step, instance }
      posts.push(p)
      return p
    } catch { return undefined }
  }
  const react = (by: string, rkey: string, did = bench.agent): void => {
    const emoji = `e${++n}`
    const w = fake.react(by, room, { did, rkey }, emoji)
    reactions.set(emoji, { by, target: rkey, step, rkey: w.rkey, polled: false, takenBackUnread: false })
  }
  const restart = async (keep: boolean): Promise<void> => {
    await b.connector.close()
    grant = b.grants.at(-1) ?? grant
    if (!keep) saved = undefined
    b = await startConnector({ bench, transport: transport(), cursor, token: grant, ...small })
    open.push(b.connector)
    instance++
  }

  const moves: [string, () => Promise<void> | void][] = [
    ['post', async () => { await post() }],
    ['post', async () => { await post() }],
    ['edit', () => { const p = rnd.pick(posts); if (p && now(bench.agent, p.rkey)) fake.edit(bench.agent, room, p.rkey, rnd.int(2) ? 'Approval needed: something else' : `Approval needed: call ${n}`) }],
    ['delete', () => { const p = rnd.pick(posts); if (p && now(bench.agent, p.rkey)) fake.remove(bench.agent, room, p.rkey) }],
    // Written again at the same key: with the very words that were handed over, or with others.
    ['rewrite', () => { const p = rnd.pick(posts); if (p && !now(bench.agent, p.rkey)) fake.put(bench.agent, room, MESSAGE, rnd.int(2) ? JSON.parse(p.handed) : { $type: MESSAGE, text: 'other words', createdAt: 'x' }, p.rkey) }],
    ['react', () => { const p = rnd.pick(posts); if (p) react(rnd.pick(reactors) as string, p.rkey) }],
    ['react', () => { const p = posts.at(-1); if (p) react(bench.root, p.rkey) }],
    // The ordinary course: a request, a read, an answer, a read. What comes after may still attack it.
    ['ask and answer', async () => { const p = await post(); await poll(1); step++; if (p) react(rnd.pick(reactors) as string, p.rkey); await poll(1) }],
    ['ask, then answer after a change', async () => { const p = await post(); step++; if (p) { react(bench.root, p.rkey); if (rnd.int(2)) fake.edit(bench.agent, room, p.rkey, 'Approval needed: something else'); else { fake.remove(bench.agent, room, p.rkey); fake.put(bench.agent, room, MESSAGE, JSON.parse(p.handed), p.rkey) } react(bench.alice, p.rkey) } await poll(2) }],
    ['react elsewhere', () => { const m = fake.say(bench.alice, room, `alice ${++n}`); react(bench.root, m.rkey, bench.alice); react(bench.root, 'nothing-here') }],
    ['take back', () => { const r = rnd.pick([...reactions.values()]); if (r && fake.records(r.by, room).some((x) => x.collection === REACTION && x.rkey === r.rkey)) { fake.remove(r.by, room, r.rkey, REACTION); if (!r.polled) r.takenBackUnread = true } }],
    // A reaction made on the key a post is about to get, before the post is there.
    ['react early', () => { for (let k = 0; k < 6; k++) react(bench.root, keyAt(fake.now() + 12 - k)) }],
    ['own log starts over', () => fake.clearLog(bench.agent, room)],
    ['a log starts over', () => fake.clearLog(rnd.pick(reactors) as string, room)],
    ['own flood', () => { for (let i = 0; i < 12; i++) fake.say(bench.agent, room, `own filler ${++n}`) }],
    ['flood', () => { for (let i = 0; i < 14; i++) fake.say(bench.alice, room, `filler ${++n}`) }],
    ['relist', () => { if (aliceListed) fake.removeMember(room, bench.alice); else fake.setMember(room, bench.alice); aliceListed = !aliceListed }],
    ['restart with its cursor', () => restart(true)],
    ['restart without', () => restart(false)],
    // The same connector, closed and connected again: what it posted before counts for nothing after.
    ['close and connect again', async () => { await b.connector.close(); grant = b.grants.at(-1) ?? grant; await b.connector.connect({ token: grant }); instance++ }],
    ['own repo unreadable', () => { ownDown = !ownDown }],
    ['time passes', () => fake.advance(1 + rnd.int(700_000))],
    ['read', () => poll(1 + rnd.int(3))],
    ['read', () => poll(1)],
  ]
  for (step = 1; step <= steps; step++) {
    const [name, move] = moves[rnd.int(moves.length)]
    run.steps.push(name)
    await move()
  }
  await poll(4)
  // After any history, an ordinary request is still answerable: nothing was closed for good.
  ownDown = false
  // A first post gives the agent's repo something new, so that a repo whose log started over is read whole and settled.
  step++
  await post()
  for (let i = 0; i < 40; i++) { fake.advance(700_000); await poll(1) }
  step++
  const last = await post()
  expect(last, `seed ${seed}: a plain post failed after: ${run.steps.join(' · ')}`).toBeDefined()
  await poll(1)
  step++
  const before = run.passed
  react(bench.root, last!.rkey)
  // Long enough for the reactor's repo to be read, whole if its log started over.
  for (let i = 0; i < 40 && run.passed === before; i++) { fake.advance(6000); await poll(1) }
  expect(run.passed - before, `seed ${seed}: a plain request could not be answered after: ${run.steps.join(' · ')}`).toBe(1)
  await b.connector.close()
  return run
}

describe('Colibri connector: approvals, with random histories', () => {
  it('every reaction passed on is on a post of this connector\'s, unchanged from what was handed over, and made after it; a plain request stays answerable', async () => {
    let passed = 0
    const used = new Set<string>()
    for (let seed = 1; seed <= 400; seed++) {
      const run = await history(seed, 40)
      passed += run.passed
      for (const s of run.steps) used.add(s)
    }
    // The generator is not blind: every kind of step was taken, and reactions were passed on inside the histories too.
    expect(used.size).toBe(21)
    expect(passed).toBeGreaterThan(400 + 200)
  }, 120_000)
})
