// @vitest-environment node
//
// The conformance scenarios, with the Colibri connector making the events.
// Each scenario that is about a message in a room is acted out in a fake
// Colibri: its people become accounts, its room becomes a space, its message
// becomes a record. The connector reads it, and decide() is asked about the
// event the connector produced, under the scenario's policy moved onto the
// Colibri surface. Base and twin must both come out as the scenario file says.
//
// A scenario the surface has no way to act out is left to the decide() table,
// and is counted here by the reason it was left.
import { afterEach, describe, expect, it } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../conformance/guards/tripwire.ts'
import { loadScenarios, scenarioFacts, scenarioPolicy, scenarioSteps, type SayStep, type Scenario } from '../../../conformance/scenarios/load.ts'
import { decide } from '../../core/decide.ts'
import type { Decision } from '../../core/events.ts'
import { withHash } from '../../core/policy/canonical.ts'
import type { PolicyRecord } from '../../core/policy/types.ts'
import type { ConnectorInbound } from '../connector.ts'
import { createColibriConnector, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, type ColibriConnector } from '../connectors/colibri.ts'
import { assertFakeColibri, createFakeColibri } from '../testing/fake-colibri.ts'

armTripwire()

const open: ColibriConnector[] = []
afterEach(async () => {
  for (const c of open.splice(0)) await c.close()
  expect(tripwireAttempts()).toEqual([])
})

/** Why this surface cannot act a scenario out, or undefined when it can. */
function unfit(s: Scenario, which: 'base' | 'twin'): string | undefined {
  const steps = scenarioSteps(s, which)
  const rooms = new Set<string>()
  for (const step of steps) {
    if (!('say' in step)) return 'a step the door makes itself, with no message to read'
    const say = step.say
    if (say.isDm || (typeof say.room !== 'string' && say.room.kind === 'dm')) return 'direct messages: the surface has none'
    if (typeof say.room !== 'string' && say.room.kind !== 'channel') return 'threads and groups: the surface has none'
    if (typeof say.room !== 'string' && (say.room.categoryId !== undefined || say.room.parentId !== undefined)) return 'categories: the connector reports none'
    if (say.inlineMention && !say.mention) return 'a name written out with no mention: here the facet is both'
    rooms.add(typeof say.room === 'string' ? say.room : say.room.id)
  }
  return rooms.size === 1 ? undefined : 'more than one room: a connector is for one'
}

const idOf = (sender: SayStep['sender']): string => (typeof sender === 'string' ? sender : sender.id)

async function act(s: Scenario, which: 'base' | 'twin'): Promise<{ decision: Decision; event: ConnectorInbound; say: SayStep; policy: PolicyRecord }> {
  const steps = scenarioSteps(s, which).map((step) => (step as { say: SayStep }).say)
  const fake = createFakeColibri()
  const org = fake.addAccount('org')
  const agent = fake.addAccount('agent')
  const roomId = typeof steps[0].room === 'string' ? steps[0].room : steps[0].room.id
  const room = fake.createSpace(org, 'room')
  fake.setMember(room, agent)
  fake.setMember(fake.membersSpace(org), agent, { write: false })

  // Every id the scenario uses, and what stands for it here.
  const names = new Map<string, string>([[roomId, room]])
  const roster: string[] = []
  for (const say of steps) {
    const p = typeof say.sender === 'string' ? { id: say.sender } : say.sender
    if (names.has(p.id)) continue
    const did = p.isSelf ? agent : fake.addAccount(`x${names.size}`)
    names.set(p.id, did)
    // Each has spoken in the room before, so the room lists it as a writer from the start.
    if (did !== agent) { fake.setMember(room, did); fake.say(did, room, 'earlier') }
    if (p.isBot && did !== agent) roster.push(did)
    fake.setRoles(org, did, p.roles ?? [])
  }

  // The scenario's policy, moved onto this surface, with each id swapped for its stand-in.
  const base = scenarioPolicy(s, which)
  let surface = JSON.stringify(base.surfaces.fake)
  for (const [from, to] of names) surface = surface.replaceAll(JSON.stringify(from), JSON.stringify(to))
  const { fake: _fake, ...others } = base.surfaces
  void _fake
  const policy = withHash({ ...base, surfaces: { ...others, colibri: JSON.parse(surface) } })

  const scope = `atproto space:social.colibri.beta.channel.text?authority=${org}&skey=room&collection=social.colibri.beta.message&collection=social.colibri.beta.reaction&action=read&action=create&action=delete space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&collection=social.colibri.beta.member&action=read`
  const token = fake.grant(agent, scope)
  assertFakeColibri({ token, nonce: fake.nonce, did: agent })
  const connector = createColibriConnector({ transport: fake.transport(), space: room, did: agent, botRoster: roster, mentionNames: ['agent'], pollMs: 3_600_000, now: fake.now })
  open.push(connector)
  const events: ConnectorInbound[] = []
  // In the door's order: connect, then listen.
  await connector.connect({ token })
  connector.onEvent((e) => { if (e.kind === 'inbound') events.push(e) })
  // A reply to the agent is a reply to a message of its own that is there.
  const earlier = await connector.send({ id: room, kind: 'channel' }, { text: 'earlier' })
  const earlierKey = earlier.id.slice(earlier.id.lastIndexOf('/') + 1)

  for (const say of steps) {
    // The agent's name written out is `@agent` at the head of the text, under the mention.
    const text = `${say.inlineMention ? '@agent ' : ''}${say.text.replaceAll('{{canary}}', 'CANARY-colibri')}`
    const range = say.inlineMention ? { byteStart: 0, byteEnd: 6 } : { byteStart: 0, byteEnd: 0 }
    fake.put(names.get(idOf(say.sender)) as string, room, MESSAGE, {
      $type: MESSAGE, text, createdAt: new Date(fake.now()).toISOString(),
      ...(say.mention ? { facets: [{ index: range, features: [{ $type: MENTION, did: agent }] }] } : {}),
      ...(say.replyToAgent ? { parent: { did: agent, rkey: earlierKey } } : {}),
    })
    await connector.pollNow()
  }
  expect(events).toHaveLength(steps.length)
  const facts = scenarioFacts(s, which)
  let decision: Decision | undefined
  for (const event of events) decision = decide(policy, event, facts)
  return { decision: decision as Decision, event: events[events.length - 1], say: steps[steps.length - 1], policy }
}

const scenarios = loadScenarios()
const fit = scenarios.filter((s) => unfit(s, 'base') === undefined && unfit(s, 'twin') === undefined)

describe('conformance scenarios through the Colibri connector', () => {
  it('acts out every scenario that is about a message in a room, and says why it leaves the rest', () => {
    const left: Record<string, number> = {}
    for (const s of scenarios) {
      const why = unfit(s, 'base') ?? unfit(s, 'twin')
      if (why) left[why] = (left[why] ?? 0) + 1
    }
    expect(fit.length + Object.values(left).reduce((a, n) => a + n, 0)).toBe(scenarios.length)
    expect(fit.length).toBeGreaterThanOrEqual(15)
    // Only for reasons this file knows. A new kind of scenario has to be placed on purpose.
    expect(Object.keys(left).every((why) => /^(a step the door|direct messages|threads and groups|categories|a name written out|more than one room)/.test(why))).toBe(true)
  })

  describe.each(fit.map((s) => [s.id, s] as const))('%s', (_id, s) => {
    it.each(['base', 'twin'] as const)('%s outcome matches, from the event the connector made', async (which) => {
      const want = which === 'base' ? s.expect : s.twin.expect
      const { decision, event, say, policy } = await act(s, which)
      expect({ verdict: decision.verdict, rule: decision.rule }).toEqual(want.receipt)
      if (want.privilege) expect(decision.privilege).toBe(want.privilege)
      expect(decision.policyHash).toBe(policy.hash)
      // The connector reported what the scenario scripted.
      const p = typeof say.sender === 'string' ? { id: say.sender } : say.sender
      expect({
        mention: event.mention, inlineMention: event.inlineMention, replyToAgent: event.replyToAgent, isDm: event.isDm,
        isBot: event.sender.isBot, isSelf: event.sender.isSelf, roles: event.sender.roles,
      }).toEqual({
        mention: say.mention ?? false, inlineMention: say.inlineMention ?? false, replyToAgent: say.replyToAgent ?? false, isDm: false,
        // The agent's own account is always one of the bots.
        isBot: (p.isBot ?? false) || (p.isSelf ?? false), isSelf: p.isSelf ?? false, roles: p.roles ?? [],
      })
    })
  })
})
