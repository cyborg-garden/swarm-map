// One door, the real Colibri connector, a fake Colibri and an echo shim.
// Nothing here can start until assertFakeColibri() has agreed that the grant
// is this run's fake one and no real credential is about. The fake opens no
// socket, so the only thing listening is the door's own loopback port.
import { randomBytes } from 'node:crypto'
import { applyPatch, loadFixturePolicy } from '../../../conformance/scenarios/load.ts'
import { withHash } from '../../core/policy/canonical.ts'
import type { PolicyRecord } from '../../core/policy/types.ts'
import type { ConnectorEvent } from '../connector.ts'
import { createColibriConnector, MEMBER, MEMBERS_SPACE_TYPE, MESSAGE, REACTION, type ColibriConnector, type ColibriOptions } from '../connectors/colibri.ts'
import { createDoor, type Door, type DoorOptions } from '../door.ts'
import type { Capabilities } from '../protocol.ts'
import { createReceiptLog, type ReceiptLog } from '../receipts.ts'
import { createSanitizer } from '../sanitizer.ts'
import { startEchoShim, type EchoMode, type EchoShim } from './echo-shim.ts'
import { assertFakeColibri, createFakeColibri, type FakeColibri } from './fake-colibri.ts'

/** The role key the bench gives its admin. */
export const STAFF_ROLE = 'r-staff'

export interface ColibriBench {
  fake: FakeColibri
  /** The community account: it owns every room. */
  org: string
  agent: string
  /** A member with the staff role, on the same server as the agent. */
  root: string
  /** A member with no role. */
  alice: string
  /** A member whose account is on another server. */
  bob: string
  /** A member that is on the door's roster of agents. */
  otherBot: string
  /** An account that is in no room. */
  mallory: string
  /** The agent's room. */
  room: string
  /** Another room of the same community. The agent is not in it. */
  other: string
  /** The scope an owner would grant this agent: its room, and read access to who holds which role. */
  scope: string
  /** The agent's grant. */
  token: string
}

/** A community, its rooms and its people, with a grant for the agent pinned to its one room. */
export function colibriBench(env: Record<string, string | undefined> = process.env): ColibriBench {
  const fake = createFakeColibri()
  const org = fake.addAccount('org')
  const agent = fake.addAccount('agent')
  const root = fake.addAccount('root')
  const alice = fake.addAccount('alice')
  const bob = fake.addAccount('bob', 'outside')
  const otherBot = fake.addAccount('otherbot')
  const mallory = fake.addAccount('mallory', 'outside')
  const room = fake.createSpace(org, 'garden')
  const other = fake.createSpace(org, 'greenhouse')
  for (const did of [agent, root, alice, bob, otherBot]) fake.setMember(room, did)
  // Everyone but the agent has spoken here before, so the room lists them as writers from the start.
  for (const did of [root, alice, bob, otherBot]) fake.say(did, room, 'said before the agent came')
  fake.setMember(other, alice)
  const members = fake.membersSpace(org)
  fake.setMember(members, agent, { write: false })
  fake.setRoles(org, root, [STAFF_ROLE])
  fake.setRoles(org, alice, [])
  const scope = `atproto space:social.colibri.beta.channel.text?authority=${org}&skey=garden&collection=${MESSAGE}&collection=${REACTION}&action=read&action=create&action=delete space:${MEMBERS_SPACE_TYPE}?authority=${org}&skey=self&collection=${MEMBER}&action=read`
  const token = fake.grant(agent, scope)
  assertFakeColibri({ token, nonce: fake.nonce, did: agent }, env)
  return { fake, org, agent, root, alice, bob, otherBot, mallory, room, other, scope, token }
}

/** The team fixture, moved onto the Colibri surface: alice is heard, root is the admin. */
export function colibriPolicy(b: ColibriBench, patch: Record<string, unknown> = {}): PolicyRecord {
  const base = loadFixturePolicy('policy-team.json')
  const surface = {
    ...(base.surfaces.fake as object),
    account: b.agent,
    users: [{ kind: 'user', id: b.alice }, { kind: 'user', id: b.bob }],
    rooms: [{ match: { room: b.room }, mode: 'mention' }],
    admins: [{ kind: 'user', id: b.root }],
  }
  return withHash(applyPatch(base, { 'surfaces.fake': null, 'surfaces.colibri': surface, ...patch }))
}

export interface ColibriRig extends ColibriBench {
  connector: ColibriConnector
  door: Door
  shim: EchoShim
  receipts: ReceiptLog
  logs: string[]
  /** Read the room once, then wait for the door to finish with what was read. */
  settle(): Promise<void>
  close(): Promise<void>
}

export async function startColibriRig(opts: {
  patch?: Record<string, unknown>
  mode?: EchoMode
  door?: Partial<DoorOptions>
  connector?: Partial<ColibriOptions>
  shimCaps?: Partial<Capabilities>
  verdictTimeoutMs?: number
  env?: Record<string, string | undefined>
} = {}): Promise<ColibriRig> {
  const b = colibriBench(opts.env)
  const logs: string[] = []
  const connector = createColibriConnector({
    transport: b.fake.transport(), space: b.room, did: b.agent, botRoster: [b.otherBot], mentionNames: ['agent'], listingSlackMs: 0,
    pollMs: 3_600_000, now: b.fake.now, log: (line) => logs.push(line), ...opts.connector,
  })
  const receipts = createReceiptLog()
  const brainToken = `cell-${randomBytes(8).toString('hex')}`
  // The surface is named live only here, after the bench has proved the grant is the fake's.
  const door = await createDoor({
    policy: colibriPolicy(b, opts.patch), connectors: [connector], creds: { colibri: { token: b.token } }, live: ['colibri'],
    receipts, brainToken, sanitizer: createSanitizer({ extraSecrets: [b.token] }), ...opts.door,
  })
  const shim = await startEchoShim({ port: door.brainPort, token: brainToken, mode: opts.mode, caps: opts.shimCaps, verdictTimeoutMs: opts.verdictTimeoutMs })
  await door.shimConnected()
  return {
    ...b, connector, door, shim, receipts, logs,
    async settle() { await connector.pollNow(); await door.idle() },
    close: async () => { shim.close(); await door.close() },
  }
}

export interface ConnectorBench extends ColibriBench {
  connector: ColibriConnector
  events: ConnectorEvent[]
  logs: string[]
  fatal: string[]
  /** Every grant the connector handed back for safe keeping, newest last. */
  grants: string[]
}

/**
 * The connector on its own, on a fresh bench or a given one. It is connected first and listened to
 * after, in the order the door does it. `connect: false` leaves it unconnected, and listened to.
 */
export async function startConnector(opts: Partial<ColibriOptions> & { connect?: boolean; bench?: ColibriBench; token?: string } = {}): Promise<ConnectorBench> {
  const { connect = true, bench, token, ...rest } = opts
  const base = bench ?? colibriBench()
  const b: ConnectorBench = { ...base, events: [], logs: [], fatal: [], grants: [], connector: undefined as never }
  b.connector = createColibriConnector({
    transport: base.fake.transport(), space: base.room, did: base.agent, botRoster: [base.otherBot], mentionNames: ['agent'], listingSlackMs: 0,
    pollMs: 3_600_000, now: base.fake.now, log: (l) => b.logs.push(l), onFatal: (why) => b.fatal.push(why),
    onGrantRotated: (g) => b.grants.push(g), ...rest,
  })
  if (connect) await b.connector.connect({ token: token ?? base.token })
  b.connector.onEvent((e) => b.events.push(e))
  return b
}
