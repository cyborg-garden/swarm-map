// @vitest-environment node
//
// Answers on the Colibri surface, tried with random histories. Each history is
// a run of steps drawn from a seeded generator: the door posts requests, short
// and in pieces; the agent's account edits, deletes and rewrites them from
// elsewhere, also in the middle of a read of the room; people react, reply and
// take reactions back; a member's server dates its records early or late; logs
// start over, repos flood, a member is taken off the list and put back, and
// the connector restarts with and without its cursor. A plain model beside it
// remembers what was handed to the door and who answered when. At the moment
// an answer is passed on, it must be on a post of this connector's that was,
// byte for byte, what was handed to the door both when the answer was made and
// when the agent's repo was last read, and it must have been made after the
// post. At the end of every history an ordinary request must still be
// answerable.
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorEvent } from '../connector.ts'
import { MESSAGE, REACTION, type ColibriConnector, type ColibriCursor, type ColibriTransport } from '../connectors/colibri.ts'
import { colibriBench, startConnector, type ColibriBench, type ConnectorBench } from '../testing/colibri-rig.ts'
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
/** A post as handed to the door: its id, the keys of its pieces, and what each piece held then. */
interface Post { id: string; pieces: string[]; handed: string; step: number; instance: number }
/** An answer someone made: a reaction or a reply, on which piece, when, and whether the post was as handed over then. */
/** `before` says there was no such post yet; `ahead` that its writer's server dated it ahead of time, so nothing it says of when can be held against the connector. */
interface Answer { by: string; on: string; piece: string; step: number; rkey: string; polled: boolean; takenBackUnread: boolean; sound: boolean; before: boolean; ahead: boolean }
interface Run { passed: number; steps: string[] }

async function history(seed: number, steps: number): Promise<Run> {
  const rnd = seeded(seed)
  const bench: ColibriBench = colibriBench()
  const fake = bench.fake
  // In one history in three the servers go on showing the bodies of records that were replaced.
  fake.keepBodies = seed % 3 === 0
  const room = bench.room
  const home = { id: room, kind: 'channel' as const }
  const posts: Post[] = []
  const answers = new Map<string, Answer>()
  const run: Run = { passed: 0, steps: [] }
  /** What the oracle found wrong. A listener that throws is caught by the connector, so it is written down and looked at after each read. */
  const wrong: string[] = []
  let instance = 0
  let n = 0
  let step = 0
  let ownDown = false
  /** Something that lands at the k-th request of the next read of the room. */
  let landing: { at: number; what: () => void } | undefined
  /** The posts as they stood when the agent's own repo was last read from. */
  let asRead = new Map<string, string>()
  /** How far each account's server dates its records from the true time. */
  const skew = new Map<string, number>()
  /** Per writer, what each of its answer records said when its repo was last read: the emoji, or the text. */
  const stood = new Map<string, Map<string, string>>()
  /** How often each reply was delivered, with its reference or without. */
  const heard = new Map<string, number>()

  const pieceNow = (rkey: string): string => JSON.stringify(fake.records(bench.agent, room).find((x) => x.collection === MESSAGE && x.rkey === rkey)?.value ?? null)
  const now = (p: Post): string => p.pieces.map(pieceNow).join('|')
  const transport = (): ColibriTransport => {
    const inner = fake.transport()
    return { ...inner, xrpc: async (req) => {
      if (landing && --landing.at <= 0) { const f = landing.what; landing = undefined; f() }
      if (/listRepoOps$|listRecords$/.test(req.nsid) && req.params?.repo === bench.agent) {
        if (ownDown) throw new Error('down')
        asRead = new Map(posts.map((p) => [p.id, now(p)]))
      } else if (/listRepoOps$|listRecords$/.test(req.nsid) && typeof req.params?.repo === 'string') {
        stood.set(req.params.repo, new Map(fake.records(req.params.repo, room).map((r) => [r.rkey, String((r.value as { emoji?: string; text?: string }).emoji ?? (r.value as { text?: string }).text)])))
      }
      return inner.xrpc(req)
    } }
  }
  const small = { pageSize: 4, maxOpsPerTick: 16, maxHeldOps: 6, knownMax: 12, newWriterBacklog: 3, maxHeldBytes: 4000 }
  let saved: ColibriCursor | undefined
  const cursor = { load: () => saved, save: (c: ColibriCursor) => { saved = structuredClone(c) } }
  let grant = bench.token
  let b!: ConnectorBench

  // Called at the very moment the connector passes something on.
  const judge = (e: ConnectorEvent): void => {
    const target = e.kind === 'reaction' ? e.messageId : e.kind === 'inbound' ? e.replyTo : undefined
    const post = posts.find((p) => p.id === target)
    const no = (what: string): void => { wrong.push(`seed ${seed}: ${what}, after: ${run.steps.join(' · ')}`) }
    // A reply is delivered once at most, whatever becomes of its reference.
    if (e.kind === 'inbound' && answers.has(e.text)) { heard.set(e.text, (heard.get(e.text) ?? 0) + 1); if (heard.get(e.text) !== 1) no('a reply delivered twice') }
    if ((e.kind !== 'reaction' && e.kind !== 'inbound') || (e.kind === 'inbound' && !post)) return
    run.passed++
    const made = answers.get(e.kind === 'reaction' ? e.emoji : e.text)
    // On a post this very connector handed to the door, and no other record.
    if (!post || post.instance !== instance) return no('an answer on something that is not a post of this connector\'s')
    // Which was, byte for byte, what was handed over when the agent's repo was last read.
    if (asRead.get(post.id) !== post.handed) return no('an answer on a post that had changed when the agent\'s repo was last read')
    // By the one who made it, on a piece of that post, and not taken back before anyone could read it.
    if (!made || made.by !== e.sender.id || !post.pieces.includes(made.piece)) return no('an answer nobody made on that post')
    if (made.takenBackUnread) return no('an answer that was taken back before it was read')
    // As its record stood when its writer's repo was last read: never a state that was replaced or taken back by then.
    if (stood.get(made.by)?.get(made.rkey) !== (e.kind === 'reaction' ? e.emoji : e.text)) return no('an answer presented in a state its record no longer had when it was last read')
    // Made while the post was what was handed over. One made before the post was there counts only against a server that dated it truly or early.
    if (made.before || made.step <= post.step) { if (!made.ahead) no('an answer made before the post') } else if (!made.sound) no('an answer made when the post was not what was handed over')
  }
  const start = async (): Promise<void> => {
    b = await startConnector({ bench, transport: transport(), cursor, token: grant, maxMessageChars: 40, ...small })
    b.connector.onEvent(judge)
    open.push(b.connector)
  }
  await start()

  const reactors = [bench.root, bench.alice]
  let aliceListed = true
  const poll = async (times: number): Promise<void> => {
    for (let i = 0; i < times; i++) { await b.connector.pollNow(); for (const r of answers.values()) r.polled = true; expect(wrong).toEqual([]) }
  }
  const post = async (long = false): Promise<Post | undefined> => {
    const before = new Set(fake.records(bench.agent, room).map((r) => r.rkey))
    try {
      const sent = await b.connector.send(home, { text: long ? `Approval needed: call ${++n}. The agent wants to run a long command with many words in it` : `Approval needed: call ${++n}` })
      const pieces = fake.records(bench.agent, room).filter((r) => r.collection === MESSAGE && !before.has(r.rkey)).map((r) => r.rkey).sort()
      const p: Post = { id: sent.id, pieces, handed: pieces.map(pieceNow).join('|'), step, instance }
      posts.push(p)
      return p
    } catch { return undefined }
  }
  const made = (by: string, piece: string, rkey: string, on = bench.agent): Answer => {
    const p = posts.find((x) => x.pieces.includes(piece))
    return { by, on, piece, step, rkey, polled: false, takenBackUnread: false, sound: p !== undefined && now(p) === p.handed, before: p === undefined, ahead: (skew.get(by) ?? 0) > 0 }
  }
  const react = (by: string, rkey: string, did = bench.agent): void => {
    const emoji = `e${++n}`
    const w = fake.react(by, room, { did, rkey }, emoji)
    answers.set(emoji, made(by, rkey, w.rkey, did))
  }
  const reply = (by: string, rkey: string): void => {
    const text = `approve ${++n}`
    const w = fake.say(by, room, { text, replyTo: { did: bench.agent, rkey } })
    answers.set(text, made(by, rkey, w.rkey))
  }
  const change = (p: Post): void => {
    const piece = rnd.pick(p.pieces) as string
    if (pieceNow(piece) === 'null') return
    if (rnd.int(2)) fake.edit(bench.agent, room, piece, 'Approval needed: something else')
    else { const was = JSON.parse(pieceNow(piece)); fake.remove(bench.agent, room, piece); fake.put(bench.agent, room, MESSAGE, was, piece) }
  }
  const restart = async (keep: boolean): Promise<void> => {
    await b.connector.close()
    grant = b.grants.at(-1) ?? grant
    if (!keep) saved = undefined
    await start()
    instance++
  }

  const moves: [string, () => Promise<void> | void][] = [
    ['post', async () => { await post() }],
    ['post in pieces', async () => { await post(true) }],
    ['edit', () => { const p = rnd.pick(posts); if (p) { const piece = rnd.pick(p.pieces) as string; if (pieceNow(piece) !== 'null') fake.edit(bench.agent, room, piece, rnd.int(2) ? 'Approval needed: something else' : `Approval needed: call ${n}`) } }],
    ['delete', () => { const p = rnd.pick(posts); if (p) { const piece = rnd.pick(p.pieces) as string; if (pieceNow(piece) !== 'null') fake.remove(bench.agent, room, piece) } }],
    // Written again at the same key: with the very words that were handed over, or with others.
    ['rewrite', () => { const p = rnd.pick(posts); if (p) { const i = rnd.int(p.pieces.length); if (pieceNow(p.pieces[i]) === 'null') fake.put(bench.agent, room, MESSAGE, rnd.int(2) ? JSON.parse(p.handed.split('|')[i]) : { $type: MESSAGE, text: 'other words', createdAt: 'x' }, p.pieces[i]) } }],
    ['react', () => { const p = rnd.pick(posts); if (p) react(rnd.pick(reactors) as string, rnd.pick(p.pieces) as string) }],
    ['react', () => { const p = posts.at(-1); if (p) react(bench.root, p.pieces.at(-1) as string) }],
    ['reply', () => { const p = rnd.pick(posts); if (p) reply(rnd.pick(reactors) as string, rnd.pick(p.pieces) as string) }],
    // An answer changed where it stands: a tick to another sign, a reply to other words. Or put back after it was taken back.
    ['change an answer', () => {
      const [key, r] = rnd.pick([...answers]) ?? []
      if (!key || !r) return
      const there = fake.records(r.by, room).some((x) => x.rkey === r.rkey)
      if (key.startsWith('e')) {
        const emoji = `e${++n}`
        fake.put(r.by, room, REACTION, { $type: REACTION, emoji, target: { did: r.on, rkey: r.piece } }, r.rkey)
        answers.set(emoji, made(r.by, r.piece, r.rkey, r.on))
      } else if (there) {
        const text = `approve ${++n}`
        fake.put(r.by, room, MESSAGE, { $type: MESSAGE, text, createdAt: 'later', parent: { did: r.on, rkey: r.piece } }, r.rkey)
        answers.set(text, made(r.by, r.piece, r.rkey, r.on))
      }
    }],
    ['react elsewhere', () => { const m = fake.say(bench.alice, room, `alice ${++n}`); react(bench.root, m.rkey, bench.alice); react(bench.root, 'nothing-here') }],
    ['take back', () => { const r = rnd.pick([...answers.values()]); if (r && fake.records(r.by, room).some((x) => x.collection === REACTION && x.rkey === r.rkey)) { fake.remove(r.by, room, r.rkey, REACTION); for (const o of answers.values()) if (o.by === r.by && o.rkey === r.rkey && !o.polled) o.takenBackUnread = true } }],
    // A reaction made on the key a post is about to get, before the post is there.
    ['react early', () => { const by = rnd.pick(reactors) as string; for (let k = 0; k < 6; k++) react(by, keyAt(fake.now() + 12 - k)) }],
    // A member's server that dates its records an hour early, or an hour late.
    ['a clock runs behind', () => { fake.skew(bench.alice, -3_600_000); skew.set(bench.alice, -1) }],
    ['a clock runs ahead', () => { fake.skew(bench.alice, 3_600_000); skew.set(bench.alice, 1) }],
    ['a clock runs true', () => { fake.skew(bench.alice, 0); skew.set(bench.alice, 0) }],
    // The ordinary course: a request, a read, an answer, a read. What comes after may still attack it.
    ['ask and answer', async () => { const p = await post(rnd.int(3) === 0); await poll(1); step++; if (p) { if (rnd.int(2)) react(rnd.pick(reactors) as string, rnd.pick(p.pieces) as string); else reply(bench.root, p.pieces.at(-1) as string) } await poll(1) }],
    ['ask, then answer after a change', async () => { const p = await post(rnd.int(3) === 0); step++; if (p) { react(bench.root, p.pieces.at(-1) as string); change(p); react(bench.alice, p.pieces[0]); reply(bench.root, p.pieces[0]) } await poll(2) }],
    // A change, and answers to what it left, landing somewhere in the middle of the next read of the room.
    ['a change lands mid-read', () => { const p = rnd.pick(posts); if (p) landing = { at: 1 + rnd.int(8), what: () => { change(p); step++; react(bench.root, p.pieces.at(-1) as string); reply(bench.root, p.pieces[0]) } } }],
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
  landing = undefined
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
  react(bench.root, last!.pieces[0])
  reply(bench.root, last!.pieces[0])
  const said = [...answers.keys()].at(-1) as string
  // Long enough for the reactor's repo to be read, whole if its log started over.
  for (let i = 0; i < 40 && run.passed === before; i++) { fake.advance(6000); await poll(1) }
  expect([run.passed - before, heard.get(said)], `seed ${seed}: a plain request could not be answered, by a tick and by a reply, each once, after: ${run.steps.join(' · ')}`).toEqual([2, 1])
  await b.connector.close()
  return run
}

describe('Colibri connector: answers, with random histories', () => {
  it('every answer passed on is on a post of this connector\'s, unchanged from what was handed over, and made after it; a plain request stays answerable', async () => {
    let passed = 0
    const used = new Set<string>()
    for (let seed = 1; seed <= 400; seed++) {
      const run = await history(seed, 40)
      passed += run.passed
      for (const s of run.steps) used.add(s)
    }
    // The generator is not blind: every kind of step was taken, and answers were passed on inside the histories too.
    expect(used.size).toBe(28)
    expect(passed).toBeGreaterThan(800 + 200)
  }, 240_000)
})
