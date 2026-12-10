// @vitest-environment node
//
// Starting an agent on Colibri, as far as a start goes without Docker: the
// surface the launcher makes for a Colibri config, handed to a real door with
// an echo shim in the cell's place. The room is the in-memory fake, which
// opens no socket, and nothing here runs until assertFakeColibri() has agreed
// that the grant is this run's fake one (colibriBench does that). The grant
// and its key are in files in a folder made for each test and removed after.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toRoom } from '../../../core/normalise.ts'
import { consentClientId } from '../../../door/connectors/colibri-consent.ts'
import { ColibriConnectRefused, createColibriConnector, type ColibriTransport } from '../../../door/connectors/colibri.ts'
import { createDoor, type Door } from '../../../door/door.ts'
import { createReceiptLog, type ReceiptLog } from '../../../door/receipts.ts'
import { createSanitizer } from '../../../door/sanitizer.ts'
import { colibriBench, STAFF_ROLE, type ColibriBench } from '../../../door/testing/colibri-rig.ts'
import { startEchoShim, type EchoShim } from '../../../door/testing/echo-shim.ts'
import { assertFakeColibri } from '../../../door/testing/fake-colibri.ts'
import { browse, FAKE_AGENT, FAKE_ROOM, startConsentServer, type ConsentServer } from '../../../door/testing/fake-consent-server.ts'
import { consentCommand, cursorFile, DPOP_FILE_ENV, GRANT_FILE_ENV, readSurfaceStatus, refusalOf, START_REFUSALS, START_WARNINGS, startStatusWriter, surfaceStatusFile, surfaceStatusLines, surfaceStatusOf, type SurfaceStatus } from '../colibri.ts'
import { colibriAnswerersOf, parseConfig, policyFor, type ColibriLabConfig } from '../config.ts'
import { joinThenRead, onSignal, openDoor, prepareStateDir, REPO_ROOT, start, startSecrets, startStatusFor, STOPPED_EARLY } from '../launch.ts'
import { announceLine, roomGuard, startRefusal, surfaceFor, type StartSurface } from '../surfaces.ts'

// A made-up key of the right shape. The fake asks for no key proof.
const FAKE_JWK = { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43), d: 'd'.repeat(43) }
const ASKS = { tools: { enabled: ['shell'] } }

interface World {
  bench: ColibriBench
  config: ColibriLabConfig
  env: Record<string, string>
  dir: string
  stateDir: string
  lines: string[]
  fatal: string[]
  sanitizer: ReturnType<typeof createSanitizer>
  /** A transport a test made for this world. */
  slow?: ColibriTransport
  /** The surface a start makes for this config. `over` replaces the fake's transport. */
  surface(over?: { transport?: ColibriTransport; statusEveryMs?: number; guardWaitMs?: number; receipts?: ReceiptLog; closeWaitMs?: number; connector?: Record<string, unknown> }): StartSurface
  /** A door on that surface, with an echo shim where the cell would be. Throws what a start would throw. `beforeCell` runs with the door up and the cell not there yet. */
  up(over?: Parameters<World['surface']>[0] & { beforeCell?: (receipts: ReceiptLog) => Promise<void> }): Promise<{ surface: StartSurface; door: Door; shim: EchoShim; receipts: ReceiptLog }>
}

const doors: { door: Door; shim: EchoShim }[] = []
const surfaces: StartSurface[] = []
const dirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const { door, shim } of doors.splice(0)) { shim.close(); await door.close() }
  for (const s of surfaces.splice(0)) await s.close?.()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A fake room, a config for it, and the grant and its key in their files. `extra` is the config outside the block. */
function world(extra: Record<string, unknown> = {}, o: { admins?: (b: ColibriBench) => string[]; secretsFolder?: (b: ColibriBench) => string; announce?: boolean } = {}): World {
  const bench = colibriBench()
  const parsed = parseConfig({
    agentId: 'pi-lab',
    colibri: { space: 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/garden', did: 'did:plc:agentagentagentagentagen', adminDids: ['did:plc:adminadminadminadminadmi'], mentionNames: ['agent'] },
    budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    ...extra,
  }, { colibri: true })
  if (!parsed.config || !('colibri' in parsed.config)) throw new Error(parsed.errors.join('; '))
  // The fake's accounts are not shaped like real ones, so they are put in after the config was read.
  const config: ColibriLabConfig = { ...parsed.config, colibri: { ...parsed.config.colibri, space: bench.room, did: bench.agent, adminDids: o.admins?.(bench) ?? [bench.root], allowedDids: [bench.alice], announce: o.announce ?? true } }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-start-'))
  dirs.push(dir)
  const stateDir = path.join(dir, 'state')
  mkdirSync(stateDir, { mode: 0o700 })
  const secretsDir = path.join(dir, o.secretsFolder?.(bench) ?? 'secrets')
  mkdirSync(secretsDir, { mode: 0o700 })
  const env = { [GRANT_FILE_ENV]: path.join(secretsDir, 'grant'), [DPOP_FILE_ENV]: path.join(secretsDir, 'dpop.jwk') }
  writeFileSync(env[GRANT_FILE_ENV], `${bench.token}\n`, { mode: 0o600 })
  writeFileSync(env[DPOP_FILE_ENV], `${JSON.stringify({ ...FAKE_JWK, client_id: consentClientId(bench.room) })}\n`, { mode: 0o600 })
  // F7, once more, for the very grant that sits in the file.
  assertFakeColibri({ token: readFileSync(env[GRANT_FILE_ENV], 'utf8').trim(), nonce: bench.fake.nonce, did: config.colibri.did }, env)
  const lines: string[] = []
  const fatal: string[] = []
  const sanitizer = createSanitizer()
  const w: World = {
    bench, config, env, dir, stateDir, lines, fatal, sanitizer,
    surface(over = {}) {
      const s = surfaceFor({
        config, secrets: { discordToken: '', modelKey: 'unused-model-key' }, stateDir, env, log: (line) => lines.push(line), onFatal: (why) => fatal.push(why),
        hold: (secret) => sanitizer.hold(secret), receipts: over.receipts,
        colibri: { transport: over.transport ?? bench.fake.transport(), connector: { pollMs: 15, now: bench.fake.now, listingSlackMs: 0, ...over.connector }, guardWaitMs: over.guardWaitMs ?? 60, ...(over.closeWaitMs === 0 ? {} : { closeWaitMs: over.closeWaitMs ?? 2000 }), statusLookMs: 5, statusEveryMs: over.statusEveryMs ?? 30_000 },
      })
      surfaces.push(s)
      return s
    },
    async up(over) {
      const receipts = createReceiptLog()
      const surface = w.surface({ ...over, receipts })
      const brainToken = `cell-${randomBytes(8).toString('hex')}`
      const door = await createDoor({ policy: policyFor(config), connectors: [surface.connector], creds: surface.creds, live: surface.live, receipts, brainToken, sanitizer })
      try { await over?.beforeCell?.(receipts) } catch (err) { await door.close(); throw err }
      const shim = await startEchoShim({ port: door.brainPort, token: brainToken })
      doors.push({ door, shim })
      await door.shimConnected()
      // As the launcher does once the cell has joined the door.
      surface.agentJoined?.()
      return { surface, door, shim, receipts }
    },
  }
  return w
}

const lockFile = (w: World): string => `${w.env[GRANT_FILE_ENV]}.lock`
const grantNow = (w: World): string => readFileSync(w.env[GRANT_FILE_ENV], 'utf8').trim()
const texts = (w: World): string[] => w.bench.fake.records(w.bench.agent, w.bench.room).map((r) => String((r.value as { text?: string }).text))
const thrown = async (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('it went through') }, (e: Error) => e)
/** The agent's account has posted once, as an operator signed in as it would: the room lists it. */
const agentHasPosted = (w: World): void => { w.bench.fake.say(w.bench.agent, w.bench.room, 'here') }
/** The line a start posts as the agent where the room does not list it. */
const HERE = 'pi-lab is here.'
/** The fake's transport, changed for one kind of request. */
type Answer = Awaited<ReturnType<ColibriTransport['xrpc']>>
const transportWith = (w: World, change: (nsid: string, res: Answer, req: Parameters<ColibriTransport['xrpc']>[0]) => Answer): ColibriTransport => {
  const t = w.bench.fake.transport()
  return { refresh: (g, o) => t.refresh(g, o), credentialKey: () => t.credentialKey(), forget: () => t.forget(), xrpc: async (req) => change(req.nsid, await t.xrpc(req), req) }
}
/** A room that never lists the agent, whatever it posts: its account may not write there as far as the list goes. */
const neverListed = (w: World): ColibriTransport => transportWith(w, (nsid, res) => (nsid === 'com.atproto.space.listWriters' && res.ok && Array.isArray(res.body.repos)
  ? { ...res, body: { ...res.body, repos: (res.body.repos as { repo?: string }[]).filter((r) => r.repo !== w.bench.agent) } } : res))
/** A member whose records the community's server holds: the room never lists it. */
const hosted = (b: ColibriBench, name: string, roles: string[] = []): string => {
  const did = b.fake.addAccount(name, 'elsewhere')
  b.fake.setRoles(b.org, did, roles)
  return did
}

describe('starting an agent on Colibri', () => {
  it('[U:colibri-start] the surface is the Colibri connector, its grant from the file, and colibri named live', () => {
    const w = world()
    const s = w.surface()
    expect(s.connector.id).toBe('colibri')
    expect(s.creds).toEqual({ colibri: { token: w.bench.token } })
    expect(s.live).toEqual(['colibri'])
    // Nothing was asked of any server to make it.
    expect(w.bench.fake.calls).toEqual([])
  })

  it('[U:colibri-start] it starts, hears a person the rules let in, hands the message to the agent and posts the reply in the room', async () => {
    const w = world()
    const { shim, receipts } = await w.up()
    const said = w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello there', mention: [w.bench.agent] })
    w.bench.fake.say(w.bench.mallory, w.bench.room, { text: '@agent let me in', mention: [w.bench.agent] })
    await expect.poll(() => shim.heard.map((h) => h.text), { timeout: 4000 }).toEqual(['@agent hello there'])
    await expect.poll(() => texts(w), { timeout: 4000 }).toEqual([HERE, 'echo: @agent hello there'])
    expect(w.bench.fake.records(w.bench.agent, w.bench.room)[1].value).toMatchObject({ parent: { did: w.bench.alice, rkey: said.rkey } })
    expect(receipts.all().filter((r) => r.event.kind === 'inbound').map((r) => `${r.verdict}/${r.rule}`)).toEqual(['deliver/addr.mention'])
    expect(w.fatal).toEqual([])
  })

  it('[U:colibri-start] what was said before the start is history: nothing of it reaches the agent', async () => {
    const w = world()
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent from before', mention: [w.bench.agent] })
    const { shim, door } = await w.up()
    await new Promise((resolve) => setTimeout(resolve, 80))
    await door.idle()
    expect(shim.heard).toEqual([])
  })

  it('[U:colibri-start] the connector is told exactly who may answer a request: the admins of the policy, and nobody else', async () => {
    // Two members the room never lists: an admin, and a role holder who is no admin. Told who answers, only the admin counts.
    const w = world({}, { admins: (b) => [b.root, hosted(b, 'boss', [STAFF_ROLE])] })
    hosted(w.bench, 'steward', [STAFF_ROLE])
    expect(colibriAnswerersOf(policyFor(w.config))).toEqual([{ kind: 'user', id: w.bench.root }, { kind: 'user', id: w.config.colibri.adminDids[1] }])
    await w.up()
    expect(readSurfaceStatus(w.stateDir)?.unheard).toEqual({ count: 2, mayAnswer: 1, notListed: 2, noKey: 0, unreachable: 0 })
  })
})

describe('what a Colibri start refuses, and what it only warns of', () => {
  const none = { listed: true, unheard: { count: 0, mayAnswer: 0, members: [] } }
  const guard = (s: Parameters<typeof roomGuard>[0], asks: boolean, admins = 2) => roomGuard(s, { asks, admins, waitedMs: 30_000 })

  it('[U:colibri-start] a room that hears every admin and lists the agent: nothing to say', () => {
    expect(guard(none, true)).toEqual({ warn: [], warned: [] })
    expect(guard(none, false)).toEqual({ warn: [], warned: [] })
  })

  it('[U:colibri-start] the room does not list the agent: refused where a tool waits for an admin, a warning where none does, and each says what the start did about it', () => {
    const s = { ...none, listed: false }
    const why = "the room does not list the agent's account as a writer, so no request the agent posts there can be answered"
    const off = 'A room lists an account once it has posted there. A start posts one line as the agent for that, and colibri.announce is false, so nothing was posted'
    expect(guard(s, true).refuse).toBe(`${why}, and a tool that waits for an admin would never run. ${off}. Nothing but a start can post as the agent: set colibri.announce to true for one start`)
    expect(guard(s, false)).toEqual({ warn: [`${why}. ${off}. No tool waits for an admin, so the agent is started all the same`], warned: ['warn-no-first-line'] })
    // One word where the start posted nothing because that is switched off, another where it tried: what to do about each differs.
    const tried: Array<Parameters<typeof roomGuard>[1]['announced']> = [{ reads: 5 }, { error: 'status 403' }]
    expect([guard(s, true).code, roomGuard(s, { asks: true, admins: 2, waitedMs: 30_000, announced: 'off' }).code]).toEqual(['no-first-line', 'no-first-line'])
    for (const announced of tried) {
      expect(roomGuard(s, { asks: true, admins: 2, waitedMs: 30_000, announced }).code).toBe('not-listed')
      expect(roomGuard(s, { asks: false, admins: 2, waitedMs: 30_000, announced }).warned).toEqual(['warn-not-listed'])
    }
    expect(roomGuard(s, { asks: true, admins: 2, waitedMs: 30_000, announced: { reads: 5 } }).refuse).toBe(`${why}, and a tool that waits for an admin would never run. The start posted one line as the agent and read the room 5 more time(s), and the room still does not list it. Check that the agent's account may write in the room, and start again`)
    expect(roomGuard(s, { asks: true, admins: 2, waitedMs: 30_000, announced: { error: 'status 403' } }).refuse).toBe(`${why}, and a tool that waits for an admin would never run. The start tried to post one line as the agent, which lists an account that may write, and the post failed (status 403). Check that the agent's account may write in the room, and start again`)
  })

  it('[U:colibri-start] no admin can be heard: refused where a tool waits for an admin, with what an admin must do; a warning where none does', () => {
    const s = { listed: true, unheard: { count: 5, mayAnswer: 2, members: [] } }
    expect(guard(s, true).refuse).toBe("none of the 2 admin(s) can be heard in the room, so nobody could say yes to a tool. An admin must post once in the channel, which lists the account as a writer; if one has, that admin's account is on a server the agent cannot read. Start again once an admin can be heard")
    expect(guard(s, false)).toEqual({ warn: ['none of the 2 admin(s) can be heard in the room. No tool waits for an admin, so the agent is started all the same'], warned: ['warn-no-approver-heard'] })
  })

  it('[U:colibri-start] some admins unheard, roles withheld, or member records out of date: a warning with counts, and the start goes on', () => {
    expect(guard({ listed: true, unheard: { count: 4, mayAnswer: 1, members: [{ did: 'did:plc:someone', why: 'not-listed' }] } }, true)).toEqual({ warn: ['1 of the 2 admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel'], warned: ['warn-approvers-unheard'] })
    expect(guard({ listed: true, unheard: { count: 3, mayAnswer: 0, members: [], partial: true } }, true)).toEqual({ warn: ['roles are withheld until the member records are read whole; 3 member(s) could not be heard when they were last read to their end'], warned: ['warn-roles-withheld'] })
    expect(guard({ listed: true, unheard: { count: 3, mayAnswer: 0, members: [], stale: true } }, true)).toEqual({ warn: ['the member records could not be read for a while; 3 member(s) could not be heard when they last were'], warned: ['warn-members-stale'] })
    // No warning names an account.
    for (const s of [{ listed: false, unheard: { count: 4, mayAnswer: 1, members: [{ did: 'did:plc:someone', why: 'not-listed' as const }], partial: true as const, stale: true as const } }]) {
      expect(JSON.stringify(guard(s, false))).not.toMatch(/did:/)
    }
  })

  it('[U:colibri-start] member records that were not read to their end: refused where a tool waits for an admin, a warning where none does', () => {
    expect(guard({ listed: true }, true).refuse).toBe("who can be heard in the room is not known: the community's member records were not read to their end in 30 seconds, so it cannot be told whether any admin's yes would be heard. Start again; if it says the same, the member records cannot be read with this grant")
    expect(guard({ listed: true }, false).warn).toEqual(["who can be heard in the room is not known: the community's member records were not read to their end in 30 seconds. No tool waits for an admin, so the agent is started all the same"])
    // Each refusal has its word, and each warning one in step with its line.
    expect([guard({ listed: false, unheard: { count: 0, mayAnswer: 0, members: [] } }, true).code, guard({ listed: true, unheard: { count: 2, mayAnswer: 2, members: [] } }, true).code, guard({ listed: true }, true).code]).toEqual(['no-first-line', 'no-approver-heard', 'members-unread'])
    expect(guard({ listed: true }, false).warned).toEqual(['warn-members-unread'])
  })

  it('[U:colibri-start] a room that does not list the agent gets one fixed line posted as the agent, which lists it, and the start goes on; the next start posts nothing', async () => {
    // A tool waits for an admin, and the agent's account has never posted in the room.
    const w = world(ASKS)
    expect(announceLine(w.config)).toBe(HERE)
    const first = await w.up()
    expect(texts(w)).toEqual([HERE])
    // The line is the whole record: no reply, no mention, nothing else.
    expect(Object.keys(w.bench.fake.records(w.bench.agent, w.bench.room)[0].value as object).sort()).toEqual(['$type', 'createdAt', 'text'])
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', listed: true, announced: true })
    expect(w.lines.filter((l) => l.includes('WARNING'))).toEqual([])
    expect(first.shim.heard).toEqual([])
    doors.splice(0)
    first.shim.close()
    await first.door.close()
    await w.up()
    expect(texts(w)).toEqual([HERE])
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', listed: true })
    expect(readSurfaceStatus(w.stateDir)?.announced).toBeUndefined()
  })

  it('[U:colibri-start] the name in the line is the agent\'s own from the config, and a name with an @ in it is passed over for the agent\'s id', () => {
    expect(announceLine({ agentId: 'pi-lab', persona: { name: 'Pi the helper', description: '' } })).toBe('Pi the helper is here.')
    expect(announceLine({ agentId: 'pi-lab', persona: { name: '@did:plc:someone', description: '' } })).toBe('pi-lab is here.')
  })

  it('[U:colibri-start] a room that already lists the agent gets nothing posted', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    await w.up()
    expect(texts(w)).toEqual(['here'])
    expect(readSurfaceStatus(w.stateDir)?.announced).toBeUndefined()
  })

  it('[U:colibri-start] with announce off nothing is posted, and the start is refused where a tool waits for an admin', async () => {
    const w = world(ASKS, { announce: false })
    const err = await thrown(w.up())
    expect(err.message).toBe("Colibri: the room does not list the agent's account as a writer, so no request the agent posts there can be answered, and a tool that waits for an admin would never run. A room lists an account once it has posted there. A start posts one line as the agent for that, and colibri.announce is false, so nothing was posted. Nothing but a start can post as the agent: set colibri.announce to true for one start")
    expect(texts(w)).toEqual([])
    expect(existsSync(lockFile(w))).toBe(false)
  })

  it('[U:colibri-start] a post the room refuses fails the start with the reason, and nothing is posted', async () => {
    const w = world(ASKS)
    const err = await thrown(w.up({ transport: transportWith(w, (nsid, res) => (nsid === 'com.atproto.space.createRecord' ? { ...res, ok: false, status: 403, body: {} } : res)) }))
    expect(err.message).toMatch(/^Colibri: the room does not list the agent's account as a writer, .* The start tried to post one line as the agent, which lists an account that may write, and the post failed \(.+\)\. Check that the agent's account may write in the room, and start again$/)
    expect(existsSync(lockFile(w))).toBe(false)
  })

  it('[U:colibri-start] a refused start stops cleanly: the room still does not list the agent after its one line, so one plain reason, the connector closed, the lock let go, the grant kept, and nothing handed to the agent', async () => {
    // A tool waits for an admin, and the room never comes to list the agent.
    const w = world(ASKS)
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello', mention: [w.bench.agent] })
    const err = await thrown(w.up({ transport: neverListed(w) }))
    // The connector looks for its own post in the room before it calls it sent, and says so when it is not there.
    expect(err.message).toBe("Colibri: the room does not list the agent's account as a writer, so no request the agent posts there can be answered, and a tool that waits for an admin would never run. The start tried to post one line as the agent, which lists an account that may write, and the post failed (the post was not confirmed as visible in the room, so it counts as failed). Check that the agent's account may write in the room, and start again")
    expect(existsSync(lockFile(w))).toBe(false)
    // The grant in the file is the one the sign-in brought: whole, and good for the next start.
    expect([grantNow(w) !== w.bench.token, grantNow(w).startsWith('FAKECOLIBRI-'), w.bench.fake.liveGrants(w.bench.agent)]).toEqual([true, true, 1])
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'closed', listed: false })
    expect(w.bench.fake.forgotten).toBeGreaterThan(0)
    // Nothing was read of any member's repo. The one line was posted once, and taken back when the room did not show it.
    expect(w.bench.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.space === w.bench.room)).toEqual([])
    expect(w.bench.fake.calls.filter((c) => c.nsid.endsWith('createRecord')).length).toBe(1)
    expect(texts(w)).toEqual([])
    expect(w.fatal).toEqual([])
    // Where the room comes to list the agent, the same start goes through with the grant that was kept.
    await w.up()
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', listed: true })
    expect(w.bench.fake.calls.filter((c) => c.nsid.endsWith('createRecord')).length).toBe(1)
  })

  it('[U:colibri-start] an admin the community has no member record for and the room does not list cannot be heard: refused where a tool waits for an admin', async () => {
    // Named an admin in the config, and unknown to the room: no member record, and never a post.
    const w = world(ASKS, { admins: () => ['did:plc:strangerstrangerstrangerst'] })
    agentHasPosted(w)
    const err = await thrown(w.up())
    expect(err.message).toMatch(/^Colibri: none of the 1 admin\(s\) can be heard in the room, so nobody could say yes to a tool\./)
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, notListed: 1 })
    // One of two such admins heard: a warning, and the start goes on.
    const two = world(ASKS, { admins: (b) => [b.root, 'did:plc:strangerstrangerstrangerst'] })
    agentHasPosted(two)
    await two.up()
    expect(two.lines.filter((l) => l.includes('WARNING'))).toEqual(['colibri: WARNING: 1 of the 2 admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel code=warn-approvers-unheard'])
  })

  it('[U:colibri-start] with a tool that waits for an admin, a start whose only admin cannot be heard is refused; with one more who can, it warns and starts', async () => {
    const w = world(ASKS, { admins: (b) => [hosted(b, 'boss', [STAFF_ROLE])] })
    agentHasPosted(w)
    const err = await thrown(w.up())
    expect(err.message).toMatch(/^Colibri: none of the 1 admin\(s\) can be heard in the room, so nobody could say yes to a tool\. An admin must post once in the channel/)
    expect(err.message).not.toMatch(/did:/)
    expect(existsSync(lockFile(w))).toBe(false)

    const two = world(ASKS, { admins: (b) => [b.root, hosted(b, 'boss', [STAFF_ROLE])] })
    agentHasPosted(two)
    await two.up()
    expect(two.lines.filter((l) => l.includes('WARNING'))).toEqual(['colibri: WARNING: 1 of the 2 admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel code=warn-approvers-unheard'])
  })

  it('[U:colibri-start] with no tool that waits for an admin, the same room is started with a warning', async () => {
    const w = world({}, { admins: (b) => [hosted(b, 'boss', [STAFF_ROLE])] })
    await w.up()
    expect(w.lines.filter((l) => l.includes('WARNING'))).toEqual([
      'colibri: WARNING: none of the 1 admin(s) can be heard in the room. No tool waits for an admin, so the agent is started all the same code=warn-no-approver-heard',
    ])
  })

  it('[U:colibri-start] an admin the room lists whose account has no key to vouch for its repo cannot be heard, and that is known before the agent acts: refused as the only admin, a warning as one of two', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    w.bench.fake.noKeyHosts.add(w.bench.root)
    const err = await thrown(w.up())
    expect(err.message).toMatch(/^Colibri: none of the 1 admin\(s\) can be heard in the room, so nobody could say yes to a tool\./)
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, noKey: 1 })
    // Only the account's key was looked up. No record of the admin's was asked for.
    expect(w.bench.fake.calls.filter((c) => c.nsid.endsWith('listRepoOps') && c.space === w.bench.room)).toEqual([])

    const two = world(ASKS, { admins: (b) => [b.root, b.alice] })
    agentHasPosted(two)
    two.bench.fake.say(two.bench.alice, two.bench.room, 'an admin who can be heard')
    two.bench.fake.noKeyHosts.add(two.bench.root)
    await two.up()
    expect(two.lines.filter((l) => l.includes('WARNING'))).toEqual(['colibri: WARNING: 1 of the 2 admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel code=warn-approvers-unheard'])
  })

  it('[U:colibri-start] the start waits for the member records to be read to their end: a first read that fails is tried again, and the room is judged on the read that got through', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    let failed = 0
    const slowMembers = transportWith(w, (nsid, res, req) => (req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) && failed++ < 2 ? { ok: false, status: 503, body: {} } : res))
    await w.up({ transport: slowMembers, guardWaitMs: 4000 })
    expect(failed).toBeGreaterThanOrEqual(2)
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', unheard: { count: 0, mayAnswer: 0 } })
    expect(w.lines.filter((l) => l.includes('WARNING'))).toEqual([])
  })

  it('[U:colibri-start] a grant for less than the agent does in its room is refused at the start, with where to get a new one', async () => {
    const w = world()
    const less = w.bench.scope.replace('&action=read&action=create&action=delete', '&action=read')
    expect(less).not.toBe(w.bench.scope)
    writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.fake.grant(w.bench.agent, less)}\n`, { mode: 0o600 })
    const err = await thrown(w.up())
    expect(err.message).toBe('colibri: the session leaves out what the agent needs to do in its room (create, delete). The grant is not one this agent can run on. Run consent --replace to end it and get a new one')
    expect(existsSync(lockFile(w))).toBe(false)
    // Said by the connector while the start was still under way: the start fails with the reason, and nothing is told a second time.
    expect(w.fatal).toEqual([])
  })

  it('[U:colibri-start] a sign-in the server refuses fails the start with the reason and where to get a new grant, and lets go of the lock', async () => {
    const w = world()
    writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.token}-r-unknown\n`, { mode: 0o600 })
    const err = await thrown(w.up())
    expect(err.message).toBe("colibri: the sign-in was refused. The stored grant is spent, ended or not this account's. Run consent --replace to get a new one")
    expect(existsSync(lockFile(w))).toBe(false)
    expect(w.fatal).toEqual([])
  })

  it('[U:colibri-start] a stop that comes in the middle of the sign-in waits for it: the grant it brings is in the file, the lock is let go of, and the start fails', async () => {
    const w = world()
    const t = w.bench.fake.transport()
    let answer: () => void = () => {}
    const asked = new Promise<void>((sent) => {
      const slow: ColibriTransport = { credentialKey: () => t.credentialKey(), forget: () => t.forget(), xrpc: (req) => t.xrpc(req), refresh: async (g, o) => { const got = await t.refresh(g, o); sent(); await new Promise<void>((go) => { answer = go }); return got } }
      w.slow = slow
    })
    const s = w.surface({ transport: w.slow })
    const connecting = thrown(s.connector.connect(s.creds.colibri!))
    await asked
    // The server has taken the grant and issued the next. The answer has not come back yet, and the stop comes now.
    const closing = s.close!()
    let closed = false
    void closing.then(() => { closed = true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect([closed, existsSync(lockFile(w)), grantNow(w)]).toEqual([false, true, w.bench.token])
    answer()
    await closing
    expect((await connecting).message).toMatch(/^(colibri|Colibri): /)
    expect([grantNow(w) !== w.bench.token, grantNow(w).startsWith('FAKECOLIBRI-'), w.bench.fake.liveGrants(w.bench.agent), existsSync(lockFile(w))]).toEqual([true, true, 1, false])
    // The next start signs in with what was kept.
    await w.up()
  })

  it('[U:colibri-start] once the agent runs, a stop for good by the connector is told to whoever runs it, in words and with no account in them', async () => {
    const w = world()
    await w.up()
    expect(w.fatal).toEqual([])
    w.bench.fake.removeMember(w.bench.room, w.bench.agent)
    w.bench.fake.revokeCredentials(w.bench.agent)
    w.bench.fake.say(w.bench.alice, w.bench.room, 'after the agent was taken out of the room')
    await expect.poll(() => w.fatal.length, { timeout: 4000 }).toBeGreaterThan(0)
    expect(w.fatal).toEqual(['Colibri stopped the agent: the room refused this account a credential'])
    expect(readSurfaceStatus(w.stateDir)?.state).not.toBe('live')
  })

  it('[U:colibri-start] a stop for good that comes while the start is still under way fails the start with the reason, and is not told a second time', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    // The member records cannot be read, so the start waits; and after the first look at the room the agent is taken out of it.
    let looks = 0
    const cutOff = transportWith(w, (nsid, res, req) => {
      if (nsid === 'com.atproto.space.listWriters' && looks++ === 0) { w.bench.fake.removeMember(w.bench.room, w.bench.agent); w.bench.fake.revokeCredentials(w.bench.agent) }
      return req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) ? { ok: false, status: 503, body: {} } : res
    })
    const err = await thrown(w.up({ transport: cutOff, guardWaitMs: 4000 }))
    expect(err.message).toBe('Colibri: the room refused this account a credential')
    expect(w.fatal).toEqual([])
    expect(existsSync(lockFile(w))).toBe(false)
  })

  it('[U:colibri-start] an admin whose account could not be looked up is not heard, and that may pass: refused as the only admin with the advice to try again, a warning as one of two, and one line with the counts', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    w.bench.fake.downHosts.add(w.bench.root)
    const err = await thrown(w.up())
    expect(err.message).toBe("Colibri: none of the 1 admin(s) can be heard in the room, so nobody could say yes to a tool. An admin must post once in the channel, which lists the account as a writer; if one has, that admin's account is on a server the agent cannot read. Start again once an admin can be heard. 1 of the accounts that cannot be heard could not be looked up just now: no answer from the account's server in time, or an account that does not resolve. That may pass, so try again")
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, noKey: 0, notListed: 0, unreachable: 1 })
    expect(w.lines.filter((l) => l.includes('could not be looked up'))).toEqual(['colibri: 1 of the 1 listed account(s) that may answer a request could not be looked up: no answer in time, or an account that does not resolve. They count as not heard until a look-up gets through, which a later try may do'])
    // The server is back: the same start goes through, and nobody is unheard.
    w.bench.fake.downHosts.delete(w.bench.root)
    await w.up()
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 0, mayAnswer: 0, unreachable: 0 })

    const two = world(ASKS, { admins: (b) => [b.root, b.alice] })
    agentHasPosted(two)
    two.bench.fake.say(two.bench.alice, two.bench.room, 'an admin who can be heard')
    two.bench.fake.downHosts.add(two.bench.root)
    await two.up()
    expect(two.lines.filter((l) => l.includes('WARNING'))).toEqual(["colibri: WARNING: 1 of the 2 admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel. 1 of the accounts that cannot be heard could not be looked up just now: no answer from the account's server in time, or an account that does not resolve. That may pass, so try again code=warn-approvers-unheard"])
  })

  it('[U:colibri-start] an admin the room does not list is not looked up: it is not listed, and nothing is asked about its account', async () => {
    const w = world(ASKS, { admins: (b) => [b.root, 'did:plc:strangerstrangerstrangerst'] })
    agentHasPosted(w)
    await w.up()
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, notListed: 1, unreachable: 0 })
    const looked = w.bench.fake.calls.filter((c) => c.nsid.endsWith('getLatestCommit') && c.space === w.bench.room).map((c) => (c as { repo?: string }).repo)
    expect([...new Set(looked)]).toEqual([w.bench.root])
  })

  it('[U:colibri-start] the look-up of the admins is bounded: eight at a time, thirty seconds in all, and whoever has not answered by then is not heard', async () => {
    // Ten admins the room lists, on servers that take the question and never answer.
    const w = world(ASKS, { admins: (b) => Array.from({ length: 10 }, (_x, i) => { const did = b.fake.addAccount(`admin${i}`); b.fake.setMember(b.room, did); b.fake.setRoles(b.org, did, []); b.fake.say(did, b.room, 'here'); return did }) })
    agentHasPosted(w)
    for (const did of w.config.colibri.adminDids) w.bench.fake.silentHosts.add(did)
    vi.useFakeTimers()
    const s = w.surface({ connector: { requestTimeoutMs: 600_000 } })
    let settled: Error | 'started' | undefined
    void s.connector.connect(s.creds.colibri!).then(() => { settled = 'started' }, (e: Error) => { settled = e })
    await vi.advanceTimersByTimeAsync(29_000)
    const asked = (): number => w.bench.fake.calls.filter((c) => c.nsid.endsWith('getLatestCommit') && c.space === w.bench.room).length
    expect([settled, asked()]).toEqual([undefined, 8])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(asked()).toBe(8)
    expect((settled as Error | undefined)?.message).toMatch(/^Colibri: none of the 10 admin\(s\) can be heard in the room, .* 10 of the accounts that cannot be heard could not be looked up just now/)
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 10, mayAnswer: 10, unreachable: 10 })
    expect(existsSync(lockFile(w))).toBe(false)
  })

  it('[U:colibri-start] before the door listens the admins are looked up once, not at every read of the room: a first start with silent admin servers ends near thirty seconds', async () => {
    // The room does not list the agent, so the start posts its line and reads the room five times more.
    const w = world(ASKS, { admins: (b) => [b.root, b.alice] })
    w.bench.fake.say(w.bench.alice, w.bench.room, 'here')
    for (const did of w.config.colibri.adminDids) w.bench.fake.silentHosts.add(did)
    vi.useFakeTimers()
    const s = w.surface({ connector: { requestTimeoutMs: 600_000 } })
    let settled: Error | 'started' | undefined
    void s.connector.connect(s.creds.colibri!).then(() => { settled = 'started' }, (e: Error) => { settled = e })
    await vi.advanceTimersByTimeAsync(29_000)
    expect(settled).toBe(undefined)
    await vi.advanceTimersByTimeAsync(6_000)
    expect((settled as Error | undefined)?.message).toMatch(/^Colibri: none of the 2 admin\(s\) can be heard in the room, .* 2 of the accounts that cannot be heard could not be looked up just now/)
    // Each admin was asked once, however often the room was read.
    expect(w.bench.fake.calls.filter((c) => c.nsid.endsWith('getLatestCommit') && c.space === w.bench.room).length).toBe(2)
    expect(w.bench.fake.calls.filter((c) => c.nsid === 'com.atproto.space.listWriters').length).toBeGreaterThan(2)
  })

  it('[U:colibri-start] the look-up is made again when the admins the room lists change: one who posts during the start is asked about, and heard', async () => {
    const w = world(ASKS, { admins: (b) => [b.root, b.alice] })
    // At the first look only one admin is listed, on a server that is down. The other posts while the start reads the room again.
    w.bench.fake.downHosts.add(w.bench.root)
    let looks = 0
    const t = transportWith(w, (nsid, res) => { if (nsid === 'com.atproto.space.listWriters' && looks++ === 1) w.bench.fake.say(w.bench.alice, w.bench.room, 'here now'); return res })
    await w.up({ transport: t })
    const asked = w.bench.fake.calls.filter((c) => c.nsid.endsWith('getLatestCommit') && c.space === w.bench.room).map((c) => (c as { repo?: string }).repo)
    expect(asked.filter((repo) => repo === w.bench.alice).length).toBe(1)
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ mayAnswer: 1, unreachable: 1 })
  })

  it('[U:colibri-start] an answer to the look-up that is not a yes counts as unreachable, as no answer does', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    const refusing = transportWith(w, (nsid, res, req) => (nsid === 'com.atproto.space.getLatestCommit' && req.params?.space === w.bench.room ? { ok: false, status: 503, body: {} } : res))
    const err = await thrown(w.up({ transport: refusing }))
    expect(err.message).toMatch(/^Colibri: none of the 1 admin\(s\) can be heard in the room, .* 1 of the accounts that cannot be heard could not be looked up just now/)
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, noKey: 0, notListed: 0, unreachable: 1 })
  })

  it('[U:colibri-start] an admin marked unreachable at the start is heard again once a read of its repo gets through: the mark is cleared', async () => {
    // No tool asks, so the start goes through with a warning and the door listens.
    const w = world()
    agentHasPosted(w)
    w.bench.fake.downHosts.add(w.bench.root)
    await w.up({ statusEveryMs: 20 })
    expect(readSurfaceStatus(w.stateDir)?.unheard).toMatchObject({ count: 1, mayAnswer: 1, unreachable: 1 })
    w.bench.fake.downHosts.delete(w.bench.root)
    w.bench.fake.say(w.bench.root, w.bench.room, 'back again')
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.unheard, { timeout: 4000 }).toMatchObject({ count: 0, mayAnswer: 0, unreachable: 0 })
  })

  it('[U:colibri-start] a second stop waits for the first: a signal fourteen seconds into a sign-in that is answered at sixteen keeps the grant it brings', async () => {
    const w = world()
    const t = w.bench.fake.transport()
    let answer: () => void = () => {}
    let sent: () => void = () => {}
    const asked = new Promise<void>((resolve) => { sent = resolve })
    const slow: ColibriTransport = { credentialKey: () => t.credentialKey(), forget: () => t.forget(), xrpc: (req) => t.xrpc(req), refresh: async (g, o) => { const got = await t.refresh(g, o); sent(); await new Promise<void>((go) => { answer = go }); return got } }
    vi.useFakeTimers()
    // The wait of a real run: fifteen seconds.
    const s = w.surface({ transport: slow, closeWaitMs: 0, connector: { requestTimeoutMs: 600_000 } })
    const connecting = thrown(s.connector.connect(s.creds.colibri!))
    await asked
    await vi.advanceTimersByTimeAsync(14_000)
    // The signal: the command line asks for a stop. The start fails on it and asks again, and must not get ahead of the first.
    const first = s.close!()
    const second = s.close!()
    expect(second).toBe(first)
    let done = false
    void second.then(() => { done = true })
    await vi.advanceTimersByTimeAsync(2_000)
    expect([done, existsSync(lockFile(w)), grantNow(w)]).toEqual([false, true, w.bench.token])
    answer()
    await second
    await connecting
    expect([grantNow(w) !== w.bench.token, grantNow(w).startsWith('FAKECOLIBRI-'), w.bench.fake.liveGrants(w.bench.agent), existsSync(lockFile(w))]).toEqual([true, true, 1, false])
  })

  it('[U:colibri-start] a surface that was closed does not sign in again: the lock is let go of, and the grant is not spent', async () => {
    const w = world()
    const s = w.surface()
    await s.close!()
    expect(existsSync(lockFile(w))).toBe(false)
    const err = await thrown(s.connector.connect(s.creds.colibri!))
    expect(err.message).toBe('Colibri: stopped before the agent was started')
    expect([w.bench.fake.calls.length, grantNow(w)]).toEqual([0, w.bench.token])
  })

  it('[U:colibri-start] a stop that comes while the room is being read fails the start, and nothing goes on writing the status file', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    // The member records cannot be read, so the start waits. The stop comes then.
    const s = w.surface({ guardWaitMs: 4000, transport: transportWith(w, (nsid, res, req) => (req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) ? { ok: false, status: 503, body: {} } : res)) })
    const connecting = thrown(s.connector.connect(s.creds.colibri!))
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.state, { timeout: 4000 }).toBe('live')
    await s.close!()
    expect((await connecting).message).toMatch(/^Colibri: /)
    expect(existsSync(lockFile(w))).toBe(false)
    const written = readFileSync(surfaceStatusFile(w.stateDir), 'utf8')
    expect(JSON.parse(written)).toMatchObject({ state: 'closed' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readFileSync(surfaceStatusFile(w.stateDir), 'utf8')).toBe(written)
  })

  it('[U:colibri-start] a stop before the surface is made makes none, and a door that comes up after a stop is closed again', async () => {
    const w = world()
    let made = 0
    const err = await thrown(openDoor({ stopped: () => true, surface: () => { made++; return w.surface() }, door: async () => ({ close: async () => {} }) }))
    expect([err.message, made, existsSync(lockFile(w)), w.bench.fake.calls.length]).toEqual([STOPPED_EARLY, 0, false, 0])

    // The stop comes while the door is being made: it found no door to close, so the door that then comes up is closed here.
    let stopped = false
    const late = await thrown(openDoor({
      stopped: () => stopped, surface: () => w.surface(),
      door: async (surface) => {
        const door = await createDoor({ policy: policyFor(w.config), connectors: [surface.connector], creds: surface.creds, live: surface.live, receipts: createReceiptLog(), brainToken: 'cell-unused', sanitizer: w.sanitizer })
        expect(existsSync(lockFile(w))).toBe(true)
        stopped = true
        return door
      },
    }))
    expect([late.message, existsSync(lockFile(w))]).toEqual([STOPPED_EARLY, false])
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'closed' })
    // With no stop, the door is handed on.
    const up = await openDoor({ stopped: () => false, surface: () => w.surface(), door: (surface) => createDoor({ policy: policyFor(w.config), connectors: [surface.connector], creds: surface.creds, live: surface.live, receipts: createReceiptLog(), brainToken: 'cell-unused', sanitizer: w.sanitizer }) })
    expect(existsSync(lockFile(w))).toBe(true)
    await up.close()
  })

  it('[U:colibri-start] a signal ends a Colibri start that is under way as a failed start, taking it down when there is something to take down; a running agent and a Discord start end as they did', () => {
    expect(onSignal({ colibri: true, running: false, canHalt: true, code: 0 })).toEqual({ halt: true, code: 1 })
    // Before the start has handed over a way to stop it there is nothing to take down, and it still ends non-zero.
    expect(onSignal({ colibri: true, running: false, canHalt: false, code: 0 })).toEqual({ halt: false, code: 1 })
    expect(onSignal({ colibri: true, running: true, canHalt: true, code: 0 })).toEqual({ halt: false, code: 0 })
    expect(onSignal({ colibri: true, running: true, canHalt: true, code: 1 })).toEqual({ halt: false, code: 1 })
    expect(onSignal({ colibri: false, running: false, canHalt: false, code: 0 })).toEqual({ halt: false, code: 0 })
    expect(onSignal({ colibri: false, running: true, canHalt: false, code: 0 })).toEqual({ halt: false, code: 0 })
  })

  it('[U:colibri-start] a reaction the room does not take is said in the log and counted for status, as a post is', async () => {
    const w = world()
    const { surface } = await w.up({ statusEveryMs: 20 })
    const said = w.bench.fake.say(w.bench.alice, w.bench.room, 'react to this')
    w.bench.fake.failNext('com.atproto.space.createRecord', 403, 'Forbidden', 50)
    const id = `${w.bench.room}/${w.bench.alice}/social.colibri.beta.message/${said.rkey}`
    await thrown(surface.connector.react!({ id: w.bench.room, kind: 'channel' }, id, '👀', true))
    expect(w.lines.filter((l) => l.startsWith('colibri: a reaction could not be made (')).length).toBe(1)
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.failedPosts ?? 0, { timeout: 4000 }).toBe(1)
  })

  it('[U:colibri-start] a post the room does not take while the agent runs is said in the log and counted for status', async () => {
    const w = world()
    const { shim, receipts } = await w.up({ statusEveryMs: 20 })
    w.bench.fake.failNext('com.atproto.space.createRecord', 403, 'Forbidden', 50)
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello there', mention: [w.bench.agent] })
    await expect.poll(() => shim.heard.length, { timeout: 4000 }).toBe(1)
    await expect.poll(() => w.lines.filter((l) => l.startsWith('colibri: a post could not be made (')).length, { timeout: 4000 }).toBeGreaterThan(0)
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.failedPosts ?? 0, { timeout: 4000 }).toBeGreaterThan(0)
    expect(receipts.all().some((r) => r.event.kind === 'outbound' && r.verdict === 'drop')).toBe(true)
  })

  it('[U:colibri-start] the one line of a first start has a receipt of its own: where, how long, and why, and none of its text', async () => {
    const w = world(ASKS)
    const { receipts } = await w.up()
    const mine = receipts.all().filter((r) => r.rule === 'start.announce')
    expect(mine.map((r) => [r.verdict, r.event.kind, r.event.surface, r.event.room, r.event.bytes, r.why])).toEqual([['deliver', 'outbound', 'colibri', w.bench.room, Buffer.byteLength(HERE), 'The start posted its one fixed line as the agent, because the room did not list the agent as a writer.']])
    expect(JSON.stringify(mine)).not.toContain(HERE)
    // A room that lists the agent gets no line and no receipt.
    const listed = world(ASKS)
    agentHasPosted(listed)
    expect((await listed.up()).receipts.all().filter((r) => r.rule === 'start.announce')).toEqual([])
  })
})

describe('the grant of a running Colibri agent', () => {
  it('[U:colibri-start] each sign-in\'s new grant is written in place of the old one, and is redacted from then on', async () => {
    const w = world()
    await w.up()
    const fresh = grantNow(w)
    expect([fresh !== w.bench.token, w.bench.fake.liveGrants(w.bench.agent), statSync(w.env[GRANT_FILE_ENV]).mode & 0o777]).toEqual([true, 1, 0o600])
    // The door's sanitizer was told of it before it was written, and of the one it replaced.
    const ctx = { posture: 'team' as const, room: toRoom(w.bench.room) }
    for (const grant of [fresh, w.bench.token]) expect(w.sanitizer.run('outbound', `the grant is ${grant}`, ctx).text).not.toContain(grant)
    // The key file was not touched, and no temp file is left.
    expect(readdirSync(path.dirname(w.env[GRANT_FILE_ENV])).sort()).toEqual(['dpop.jwk', 'grant', 'grant.lock'])
    for (const line of w.lines) for (const grant of [fresh, w.bench.token]) expect(line).not.toContain(grant)
    expect(w.lines).toContain('colibri: the grant was replaced by the one the last sign-in brought')
  })

  it('[U:colibri-start] a line that would carry a grant is written with the grant taken out', async () => {
    // The folder of the secret files is named for the grant itself, so the reason a write fails there spells the grant out.
    const w = world({}, { secretsFolder: (b) => b.token })
    const s = w.surface()
    chmodSync(path.dirname(w.env[GRANT_FILE_ENV]), 0o500)
    try {
      await s.connector.connect(s.creds.colibri!)
      const said = w.lines.filter((l) => l.startsWith('colibri: the grant the last sign-in brought could NOT be stored'))
      expect(said.length).toBe(1)
      expect(said[0]).toContain('[redacted]')
      for (const line of w.lines) expect(line).not.toContain(w.bench.token)
    } finally { chmodSync(path.dirname(w.env[GRANT_FILE_ENV]), 0o700) }
  })

  it('[U:colibri-start] a second process on the same grant is refused in plain words, and the first keeps it', async () => {
    const w = world()
    await w.up()
    // This process holds it: a second start here is refused.
    expect(() => w.surface()).toThrow('the Colibri grant is already in use by this process')
    // So is one from another process, which sees the lock with a live pid in it.
    const lock = readFileSync(lockFile(w), 'utf8')
    expect(lock).toBe(`${process.pid}\n`)
    const child = (await import('node:child_process')).spawnSync(process.execPath, ['--input-type=module', '-e', `
      const { openGrantStore } = await import(process.env.STORE_MODULE)
      try { openGrantStore({ env: process.env, repoRoot: process.env.REPO_DIR }); console.log('opened') } catch (err) { console.log(err.message) }
    `], { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...w.env, STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts'), REPO_DIR: path.resolve(import.meta.dirname, '..', '..', '..', '..') } as unknown as NodeJS.ProcessEnv })
    expect([child.stderr, child.stdout.trim()]).toEqual(['', `the Colibri grant is in use by another process (pid ${process.pid}). A grant is good for one sign-in, so two processes cannot share it. Stop that one first; if it is not an agent, remove ${lockFile(w)}`])
    expect(readFileSync(lockFile(w), 'utf8')).toBe(lock)
  })

  it('[U:colibri-start] a stop lets go of the lock and keeps the grant, and the next start signs in with it', async () => {
    const w = world()
    const { door, shim } = await w.up()
    doors.splice(0)
    shim.close()
    await door.close()
    expect(existsSync(lockFile(w))).toBe(false)
    const kept = grantNow(w)
    expect([kept.startsWith('FAKECOLIBRI-'), w.bench.fake.liveGrants(w.bench.agent)]).toEqual([true, 1])
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'closed' })
    // The cursor is kept too, so what was said meanwhile is delivered once.
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent while you were out', mention: [w.bench.agent] })
    // The cell joins late: the door is up and the room is looked at a few times first. Nothing is handed
    // on while nobody is in the cell, and no place moves, so the message is still there for the agent.
    const t = w.bench.fake.transport()
    let looks = 0
    const counted: ColibriTransport = { refresh: (g, o) => t.refresh(g, o), credentialKey: () => t.credentialKey(), forget: () => t.forget(), xrpc: (req) => { if (req.nsid === 'com.atproto.space.listWriters') looks++; return t.xrpc(req) } }
    const connects = (): number => w.lines.filter((l) => l === 'colibri: connected').length
    const again = await w.up({
      transport: counted,
      beforeCell: async (receipts) => {
        const from = looks
        const place = readFileSync(cursorFile(w.stateDir), 'utf8')
        await expect.poll(() => looks - from, { timeout: 4000 }).toBeGreaterThanOrEqual(3)
        expect(receipts.all().filter((r) => r.event.kind === 'inbound').map((r) => `${r.verdict}/${r.rule}`)).toEqual([])
        // The place in the room has not moved, so nothing was used up before the agent could get it.
        expect(readFileSync(cursorFile(w.stateDir), 'utf8')).toBe(place)
        // And the wait is said: one word in the status file, a line of `status`, and a line in the log.
        expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', waiting: 'waiting-for-agent' })
        expect(surfaceStatusLines(readSurfaceStatus(w.stateDir))).toContain("agent: waiting-for-agent: the agent's cell has not joined the door yet, and nothing the room says is read until it has")
        expect(w.lines.at(-1)).toBe("colibri: the room is not read until the agent's cell has joined the door (waiting-for-agent)")
      },
    })
    expect(w.lines.at(-1)).toBe("colibri: the agent's cell has joined the door, and the room is read from here on")
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.waiting, { timeout: 4000 }).toBeUndefined()
    expect([again.surface.creds, connects()]).toEqual([{ colibri: { token: kept } }, 2])
    await expect.poll(() => again.shim.heard.map((h) => h.text), { timeout: 4000 }).toEqual(['@agent while you were out'])
    // Once, and to a harness: beside it only the agent's own line from the first start, which is never answered.
    const inbound = (): string[] => again.receipts.all().filter((r) => r.event.kind === 'inbound').map((r) => `${r.verdict}/${r.rule}`).sort()
    expect(inbound()).toEqual(['deliver/addr.mention', 'drop/bots.no-self'])
    // And not a second time, however often the room is read after that.
    const from = looks
    await expect.poll(() => looks - from, { timeout: 4000 }).toBeGreaterThanOrEqual(5)
    expect([again.shim.heard.map((h) => h.text), inbound()]).toEqual([['@agent while you were out'], ['deliver/addr.mention', 'drop/bots.no-self']])
  })

  it('[U:colibri-start] the room is judged before anyone may listen, with the door\'s listener held: each refusal still refuses, nothing is handed on, and a refused start is not said to be waiting', async () => {
    const never = (w: World): ColibriTransport => transportWith(w, (nsid, res, req) => (req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) ? { ok: false, status: 503, body: {} } : res))
    const cases: Array<{ code: string; make: () => { w: World; transport?: ColibriTransport } }> = [
      { code: 'no-first-line', make: () => ({ w: world(ASKS, { announce: false }) }) },
      { code: 'not-listed', make: () => { const w = world(ASKS); return { w, transport: transportWith(w, (nsid, res) => (nsid === 'com.atproto.space.createRecord' ? { ...res, ok: false, status: 403, body: {} } : res)) } } },
      { code: 'no-approver-heard', make: () => { const w = world(ASKS, { admins: () => ['did:plc:strangerstrangerstrangerst'] }); agentHasPosted(w); return { w } } },
      { code: 'members-unread', make: () => { const w = world(ASKS); agentHasPosted(w); return { w, transport: never(w) } } },
    ]
    for (const { code, make } of cases) {
      const { w, transport } = make()
      // Someone the rules let in has spoken, and the door has offered its listener, as it does once the connect returns.
      w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent are you there', mention: [w.bench.agent] })
      const s = w.surface(transport ? { transport } : {})
      const handed: unknown[] = []
      s.connector.onEvent((event) => { handed.push(event) })
      const err = await thrown(s.connector.connect(s.creds.colibri!))
      expect([code, refusalOf(err)]).toEqual([code, code])
      expect(handed, code).toEqual([])
      const status = readSurfaceStatus(w.stateDir)
      expect([status?.refused, status?.waiting, existsSync(lockFile(w))], code).toEqual([code, undefined, false])
      expect(w.lines.filter((l) => l.includes('waiting-for-agent')), code).toEqual([])
    }
  })

  it('[U:colibri-start] a cell that never joins: the surface says it waits, hands nothing on, and a close lets go of the lock and takes the word back', async () => {
    const w = world()
    agentHasPosted(w)
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello', mention: [w.bench.agent] })
    const s = w.surface()
    const handed: unknown[] = []
    await s.connector.connect(s.creds.colibri!)
    s.connector.onEvent((event) => { handed.push(event) })
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent still there', mention: [w.bench.agent] })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', waiting: 'waiting-for-agent' })
    expect(handed).toEqual([])
    // What the launcher does when the cell did not reach the door in time: it closes the surface.
    await s.close?.()
    expect([readSurfaceStatus(w.stateDir)?.waiting, existsSync(lockFile(w)), handed]).toEqual([undefined, false, []])
  })

  it('[U:colibri-start] the door is told the cell has joined only after every cell has, and is not told when one does not', async () => {
    const order: string[] = []
    const told = { agentJoined: () => { order.push('told') } }
    await joinThenRead(told, [async () => { order.push('first') }, async () => { await new Promise((r) => setTimeout(r, 5)); order.push('second') }])
    expect(order).toEqual(['first', 'second', 'told'])
    order.length = 0
    await expect(joinThenRead(told, [async () => { order.push('first') }, async () => { throw new Error('the cell did not reach the door in time') }])).rejects.toThrow('did not reach the door')
    expect(order).toEqual(['first'])
    // A surface that hands on from its connect has nothing to be told.
    await joinThenRead({}, [async () => {}])
    await joinThenRead(undefined, [async () => {}])

    // With the surface of a Colibri start: what was said while the agent was down is handed on once the cells have joined, and not before.
    const w = world()
    agentHasPosted(w)
    const s = w.surface()
    const handed: unknown[] = []
    await s.connector.connect(s.creds.colibri!)
    s.connector.onEvent((event) => { handed.push(event) })
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello', mention: [w.bench.agent] })
    try {
      await joinThenRead(s, [async () => { await new Promise((r) => setTimeout(r, 150)); expect(handed).toEqual([]) }])
      for (let i = 0; i < 100 && handed.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
      expect(handed).toHaveLength(1)
      expect(readSurfaceStatus(w.stateDir)?.waiting).toBeUndefined()
    } finally { await s.close?.() }
  })

  it('[U:colibri-start] told twice that the cell has joined, the door listens once: a message is handed on once', async () => {
    const w = world()
    agentHasPosted(w)
    const s = w.surface()
    const handed: unknown[] = []
    await s.connector.connect(s.creds.colibri!)
    s.connector.onEvent((event) => { handed.push(event) })
    try {
      s.agentJoined?.()
      s.agentJoined?.()
      w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello', mention: [w.bench.agent] })
      for (let i = 0; i < 100 && handed.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
      await new Promise((r) => setTimeout(r, 150))
      expect(handed).toHaveLength(1)
      expect(w.lines.filter((l) => l.includes('has joined the door, and the room is read from here on'))).toHaveLength(1)
    } finally { await s.close?.() }
  })

  it('[U:colibri-start] a grant that cannot be written is said in plain words and shown by status, and the run goes on', async () => {
    const w = world()
    const s = w.surface()
    // The folder cannot be written to once the lock is in it.
    chmodSync(path.dirname(w.env[GRANT_FILE_ENV]), 0o500)
    try {
      await s.connector.connect(s.creds.colibri!)
      expect(w.lines.some((l) => l.startsWith('colibri: the grant the last sign-in brought could NOT be stored'))).toBe(true)
      expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live', grantStored: false })
      expect(grantNow(w)).toBe(w.bench.token)
    } finally { chmodSync(path.dirname(w.env[GRANT_FILE_ENV]), 0o700) }
  })
})

describe('why a Colibri start was refused or what it warned of, as one word', () => {
  /** The word on the error, and the one the status file holds: the same. */
  const wordOf = async (w: World, over?: Parameters<World['up']>[0]): Promise<string | undefined> => {
    const err = await thrown(w.up(over))
    expect([err.message, readSurfaceStatus(w.stateDir)?.refused]).toEqual([err.message, refusalOf(err)])
    return refusalOf(err)
  }
  const membersUnread = (w: World): ColibriTransport => transportWith(w, (nsid, res, req) => (req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) ? { ok: false, status: 503, body: {} } : res))
  const seen = new Set<string>()
  const cases: [string, () => Promise<string | undefined>][] = [
    ['no-grant', () => { const w = world(); rmSync(w.env[GRANT_FILE_ENV]); return wordOf(w) }],
    ['secret-files', () => { const w = world(); chmodSync(path.dirname(w.env[GRANT_FILE_ENV]), 0o777); return wordOf(w) }],
    ['key-unreadable', () => { const w = world(); writeFileSync(w.env[DPOP_FILE_ENV], 'not-a-key-at-all\n', { mode: 0o600 }); return wordOf(w) }],
    ['old-client', () => { const w = world(); writeFileSync(w.env[DPOP_FILE_ENV], `${JSON.stringify(FAKE_JWK)}\n`, { mode: 0o600 }); return wordOf(w) }],
    ['locked', () => { const w = world(); writeFileSync(lockFile(w), 'who knows\n', { mode: 0o600 }); return wordOf(w) }],
    ['sign-in-refused', () => { const w = world(); writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.token}-r-unknown\n`, { mode: 0o600 }); return wordOf(w) }],
    ['scope', () => { const w = world(); writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.fake.grant(w.bench.agent, w.bench.scope.replace('&action=read&action=create&action=delete', '&action=read'))}\n`, { mode: 0o600 }); return wordOf(w) }],
    ['sign-in-failed', () => { const w = world(); const t = w.bench.fake.transport(); return wordOf(w, { transport: { ...t, refresh: () => Promise.reject(new Error('colibri: no answer from the account\'s server')), credentialKey: () => t.credentialKey(), forget: () => t.forget(), xrpc: (req) => t.xrpc(req) } }) }],
    ['stopped-early', async () => {
      const w = world(ASKS)
      agentHasPosted(w)
      let looks = 0
      const cutOff = transportWith(w, (nsid, res, req) => {
        if (nsid === 'com.atproto.space.listWriters' && looks++ === 0) { w.bench.fake.removeMember(w.bench.room, w.bench.agent); w.bench.fake.revokeCredentials(w.bench.agent) }
        return req.params?.space !== undefined && req.params.space !== w.bench.room && /listRepoOps|getLatestCommit/.test(nsid) ? { ok: false, status: 503, body: {} } : res
      })
      return wordOf(w, { transport: cutOff, guardWaitMs: 4000 })
    }],
    ['no-first-line', () => wordOf(world(ASKS, { announce: false }))],
    ['not-listed', () => { const w = world(ASKS); return wordOf(w, { transport: transportWith(w, (nsid, res) => (nsid === 'com.atproto.space.createRecord' ? { ...res, ok: false, status: 403, body: {} } : res)) }) }],
    ['no-approver-heard', () => { const w = world(ASKS); agentHasPosted(w); w.bench.fake.downHosts.add(w.bench.root); return wordOf(w) }],
    ['members-unread', () => { const w = world(ASKS); agentHasPosted(w); return wordOf(w, { transport: membersUnread(w) }) }],
    // A start that ends for a reason the launcher has no word for still says so in the file.
    ['failed', () => { const w = world(); w.sanitizer.hold = () => { throw new Error('the sanitizer could not be told') }; return wordOf(w) }],
  ]
  for (const [word, refusedStart] of cases) {
    it(`[U:colibri-start] ${word}: the refusal carries the word, and so does the status file`, async () => {
      expect(await refusedStart()).toBe(word)
      seen.add(word)
    })
  }
  it('[U:colibri-start] every word a refused start can carry has a start above that carries it', () => {
    expect([...seen].sort()).toEqual([...START_REFUSALS].sort())
  })

  it('[U:colibri-start] a status file left by a refused start is gone once the next start goes through', async () => {
    const w = world(ASKS)
    agentHasPosted(w)
    w.bench.fake.downHosts.add(w.bench.root)
    expect(await wordOf(w)).toBe('no-approver-heard')
    w.bench.fake.downHosts.delete(w.bench.root)
    await w.up()
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'live' })
    expect(readSurfaceStatus(w.stateDir)).not.toHaveProperty('refused')
  })

  it('[U:colibri-start] what a start warned of is in the status file as words, in step with the lines, and each line ends with its word', async () => {
    const quiet = world()
    agentHasPosted(quiet)
    quiet.bench.fake.downHosts.add(quiet.bench.root)
    await quiet.up()
    expect(readSurfaceStatus(quiet.stateDir)?.warned).toEqual(['warn-no-approver-heard'])
    expect(quiet.lines.filter((l) => l.includes('WARNING')).map((l) => / code=([a-z-]+)$/.exec(l)?.[1])).toEqual(['warn-no-approver-heard'])

    const unlisted = world({}, { announce: false })
    await unlisted.up()
    expect(readSurfaceStatus(unlisted.stateDir)?.warned).toEqual(['warn-no-first-line'])

    const turnedAway = world()
    await turnedAway.up({ transport: transportWith(turnedAway, (nsid, res) => (nsid === 'com.atproto.space.createRecord' ? { ...res, ok: false, status: 403, body: {} } : res)) })
    expect(readSurfaceStatus(turnedAway.stateDir)?.warned).toEqual(['warn-not-listed'])

    const unread = world()
    agentHasPosted(unread)
    await unread.up({ transport: membersUnread(unread) })
    expect(readSurfaceStatus(unread.stateDir)?.warned).toEqual(['warn-members-unread'])

    const clean = world()
    agentHasPosted(clean)
    await clean.up()
    expect(readSurfaceStatus(clean.stateDir)).not.toHaveProperty('warned')
  })

  it('[U:colibri-start] every word a warning can carry is one the room guard gives', () => {
    const guard = (s: Parameters<typeof roomGuard>[0]): string[] => roomGuard(s, { asks: false, admins: 2, waitedMs: 30_000 }).warned
    const given = [
      ...guard({ listed: false, unheard: { count: 0, mayAnswer: 0, members: [] } }),
      ...roomGuard({ listed: false, unheard: { count: 0, mayAnswer: 0, members: [] } }, { asks: false, admins: 2, waitedMs: 30_000, announced: { reads: 5 } }).warned,
      ...guard({ listed: true }),
      ...guard({ listed: true, unheard: { count: 2, mayAnswer: 2, members: [] } }),
      ...guard({ listed: true, unheard: { count: 3, mayAnswer: 1, members: [], partial: true, stale: true } }),
    ]
    expect([...new Set(given)].sort()).toEqual([...START_WARNINGS].sort())
  })

  it('[U:colibri-start] a status file with a word this code does not know: the refusal reads as failed, and the warning is left out', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-status-'))
    dirs.push(dir)
    writeFileSync(surfaceStatusFile(dir), JSON.stringify({ surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'idle', listed: false, resync: 0, dropped: {}, refused: 'run rm -rf', warned: ['warn-not-listed', '<b>new</b>'] }))
    expect(readSurfaceStatus(dir)).toMatchObject({ refused: 'failed', warned: ['warn-not-listed'] })
    // `status` prints the words, for whoever reads the line by eye.
    expect(surfaceStatusLines(readSurfaceStatus(dir)).slice(-2)).toEqual([
      'start: refused (code=failed); the log has the line that says why',
      'start: warned of 1 thing and went on (code=warn-not-listed); the log has a line for each',
    ])
  })
})

describe('the status file across starts: it is this start\'s, never an older one\'s', () => {
  const OLD = { surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'closed', listed: true, resync: 0, dropped: { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }, unheard: { count: 1, mayAnswer: 1, notListed: 1, noKey: 0, unreachable: 0 }, refused: 'no-approver-heard' }
  const leaveOld = (w: World): void => { writeFileSync(surfaceStatusFile(w.stateDir), JSON.stringify(OLD)) }
  const begin = (w: World): Promise<unknown> => start({ config: w.config, secrets: { discordToken: '', modelKey: 'unused-model-key' }, stateDir: w.stateDir, env: w.env, log: (line) => w.lines.push(line) })

  it('[U:colibri-start] a start refused at its first look, before a surface is made, writes its own word over what the start before left', async () => {
    const w = world()
    leaveOld(w)
    rmSync(w.env[GRANT_FILE_ENV])
    const err = await thrown(begin(w))
    expect(refusalOf(err)).toBe('no-grant')
    const now = readSurfaceStatus(w.stateDir)
    expect(now).toMatchObject({ state: 'idle', refused: 'no-grant' })
    // Nothing of the older start is shown beside it.
    expect(now).not.toHaveProperty('unheard')
    expect(now?.at).not.toBe(OLD.at)
  })

  it('[U:colibri-start] an earlier refusal is not shown after a later start is refused for another reason', async () => {
    const w = world()
    rmSync(w.env[GRANT_FILE_ENV])
    await thrown(begin(w))
    expect(readSurfaceStatus(w.stateDir)?.refused).toBe('no-grant')
    writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.token}\n`, { mode: 0o600 })
    writeFileSync(w.env[DPOP_FILE_ENV], `${JSON.stringify(FAKE_JWK)}\n`, { mode: 0o600 })
    await thrown(begin(w))
    expect(readSurfaceStatus(w.stateDir)?.refused).toBe('old-client')
  })

  it('[U:colibri-start] the file is cleared before anything that can refuse, and a start that fails with no word of its own is written as failed', () => {
    const w = world()
    leaveOld(w)
    const status = startStatusFor(w.config, w.stateDir)
    status.begin()
    expect(existsSync(surfaceStatusFile(w.stateDir))).toBe(false)
    status.refused(new Error('Docker is not running'))
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ state: 'idle', refused: 'failed' })
  })

  it('[U:colibri-start] what the surface wrote of a refusal, with the connector\'s counts, is kept; a file with no refusal in it gets failed added', () => {
    const w = world()
    const status = startStatusFor(w.config, w.stateDir)
    leaveOld(w)
    status.refused(new Error('the cell did not join'))
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ refused: 'no-approver-heard', unheard: { count: 1 } })
    const { refused: _none, ...live } = OLD
    void _none
    writeFileSync(surfaceStatusFile(w.stateDir), JSON.stringify(live))
    status.refused(new Error('the cell did not join'))
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ refused: 'failed', unheard: { count: 1 } })
  })

  it('[U:colibri-start] a start beside a door that is running leaves that door\'s file alone, and one with no state folder makes none', () => {
    const w = world()
    leaveOld(w)
    writeFileSync(path.join(w.stateDir, 'run.json'), JSON.stringify({ pid: process.pid, project: 'smlab-fake0000', agentId: 'pi-lab', policyHash: 'x', startedAt: OLD.at }))
    const beside = startStatusFor(w.config, w.stateDir)
    beside.begin()
    beside.refused(new Error('this agent is already running'))
    expect(JSON.parse(readFileSync(surfaceStatusFile(w.stateDir), 'utf8'))).toEqual(OLD)
    const nowhere = path.join(w.dir, 'not-made')
    const none = startStatusFor(w.config, nowhere)
    none.begin()
    none.refused(new Error('no'))
    expect(existsSync(nowhere)).toBe(false)
  })

  it('[U:colibri-start] a file that is named by a relative path, or is there and unfit, is refused as secret-files; only one that is not there is no-grant', () => {
    const w = world()
    // A relative name finds nothing, or finds the file from where the tests run: neither is looked at.
    for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
      for (const relative of ['not-here', path.relative(process.cwd(), w.env[name])]) expect([name, relative, startRefusal(w.config, { ...w.env, [name]: relative })?.code]).toEqual([name, relative, 'secret-files'])
    }
    for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
      chmodSync(w.env[name], 0o644)
      expect([name, startRefusal(w.config, w.env)?.code]).toEqual([name, 'secret-files'])
      chmodSync(w.env[name], 0o600)
    }
    expect(startRefusal(w.config, w.env)).toBeUndefined()
    rmSync(w.env[DPOP_FILE_ENV])
    expect(startRefusal(w.config, w.env)?.code).toBe('no-grant')
  })

  it('[U:colibri-start] a state folder that would be refused has no file in it removed or written: one inside the repo, one that is a link, one named by a relative path', () => {
    const w = world()
    const inRepo = mkdtempSync(path.join(REPO_ROOT, 'node_modules', '.smlab-test-state-'))
    dirs.push(inRepo)
    const link = path.join(w.dir, 'state-link')
    symlinkSync(w.stateDir, link)
    leaveOld(w)
    writeFileSync(surfaceStatusFile(inRepo), JSON.stringify(OLD))
    for (const dir of [inRepo, link, path.relative(process.cwd(), w.stateDir)]) {
      const status = startStatusFor(w.config, dir)
      status.begin()
      expect([dir, JSON.parse(readFileSync(surfaceStatusFile(dir), 'utf8'))]).toEqual([dir, OLD])
      rmSync(surfaceStatusFile(dir))
      status.refused(new Error('no'))
      expect([dir, existsSync(surfaceStatusFile(dir))]).toEqual([dir, false])
      writeFileSync(surfaceStatusFile(dir), JSON.stringify(OLD))
    }
    // And the command line refuses the one inside the repo, as before.
    expect(() => prepareStateDir(inRepo)).toThrow('inside the repo')
  })

  it('[U:colibri-start] a start on Discord writes no such file', () => {
    const w = world()
    const discord = parseConfig({ agentId: 'pi-lab', discord: { guildId: '100000000000000002', channelId: '100000000000000003', adminUserIds: ['100000000000000004'] }, budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 } }).config!
    const status = startStatusFor(discord, w.stateDir)
    status.begin()
    status.refused(new Error('no'))
    expect(existsSync(surfaceStatusFile(w.stateDir))).toBe(false)
  })

  it('[U:colibri-start] a refusal is told apart by its kind, not its sentence: the connector says which of the two a failed sign-in was', async () => {
    const w = world()
    const t = w.bench.fake.transport()
    // A server whose sentences are not the ones a start knows: the kind still comes through.
    writeFileSync(w.env[GRANT_FILE_ENV], `${w.bench.token}-r-unknown\n`, { mode: 0o600 })
    const s = w.surface({ transport: t })
    const err = await thrown(s.connector.connect(s.creds.colibri!))
    expect(refusalOf(err)).toBe('sign-in-refused')
    const direct = createColibriConnector({ transport: w.bench.fake.transport(), space: w.bench.room, did: w.bench.agent, botRoster: [] })
    const raw = await thrown(direct.connect({ token: `${w.bench.token}-r-unknown` }))
    expect(raw).toBeInstanceOf(ColibriConnectRefused)
    expect((raw as ColibriConnectRefused).kind).toBe('sign-in')
    const less = createColibriConnector({ transport: w.bench.fake.transport(), space: w.bench.room, did: w.bench.agent, botRoster: [] })
    const narrow = await thrown(less.connect({ token: w.bench.fake.grant(w.bench.agent, w.bench.scope.replace('&action=read&action=create&action=delete', '&action=read')) }))
    expect((narrow as ColibriConnectRefused).kind).toBe('session')
  })
})

describe('surface-status.json', () => {
  const known = (over: Partial<Omit<SurfaceStatus, 'at'>> = {}): Omit<SurfaceStatus, 'at'> => ({
    surface: 'colibri', state: 'live', listed: true, resync: 0, dropped: { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }, ...over,
  })
  const setUp = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-status-'))
    dirs.push(dir)
    let clock = Date.parse('2026-01-01T00:00:00.000Z')
    let now = known()
    const writer = startStatusWriter({ stateDir: dir, read: () => now, now: () => clock, lookMs: 3_600_000 })
    return { dir, writer, set: (next: Omit<SurfaceStatus, 'at'>) => { now = next }, pass: (ms: number) => { clock += ms }, read: () => readSurfaceStatus(dir) }
  }

  it('[U:colibri-start] is written at the start, whole, in a file only this user can read, with no temp file left', () => {
    const t = setUp()
    expect(t.read()).toEqual({ ...known(), at: '2026-01-01T00:00:00.000Z' })
    expect(statSync(surfaceStatusFile(t.dir)).mode & 0o777).toBe(0o600)
    expect(readdirSync(t.dir)).toEqual(['surface-status.json'])
    t.writer.stop()
  })

  it('[U:colibri-start] is written when what is known changed, and not when it did not', () => {
    const t = setUp()
    t.pass(60_000)
    t.writer.look()
    expect(t.read()?.at).toBe('2026-01-01T00:00:00.000Z')
    t.set(known({ listed: false }))
    t.writer.look()
    expect(t.read()).toMatchObject({ listed: false, at: '2026-01-01T00:01:00.000Z' })
    t.writer.stop()
  })

  it('[U:colibri-start] a count that changes is written at most every 30 seconds; a change of state is written at once', () => {
    const t = setUp()
    const dropped = (n: number) => known({ dropped: { byFloor: n, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 } })
    t.pass(1_000)
    t.set(dropped(1))
    t.writer.look()
    expect(t.read()?.dropped.byFloor).toBe(0)
    t.pass(28_000)
    t.set(dropped(2))
    t.writer.look()
    expect(t.read()?.dropped.byFloor).toBe(0)
    t.pass(1_000)
    t.writer.look()
    expect(t.read()).toMatchObject({ dropped: { byFloor: 2 }, at: '2026-01-01T00:00:30.000Z' })
    // Within the next 30 seconds a count waits again, and a stop for good does not.
    t.pass(1_000)
    t.set(dropped(3))
    t.writer.look()
    expect(t.read()?.dropped.byFloor).toBe(2)
    t.set({ ...dropped(3), state: 'stopped', why: 'the room refused this account' })
    t.writer.look()
    expect(t.read()).toMatchObject({ state: 'stopped', why: 'the room refused this account', dropped: { byFloor: 3 }, at: '2026-01-01T00:00:31.000Z' })
    t.writer.stop()
  })

  it('[U:colibri-start] a stop writes what is known then, due or not', () => {
    const t = setUp()
    t.pass(1_000)
    t.set(known({ resync: 2 }))
    t.writer.stop()
    expect(t.read()).toMatchObject({ resync: 2, at: '2026-01-01T00:00:01.000Z' })
  })

  it('[U:colibri-start] holds counts and reasons, and names no account', () => {
    const s = surfaceStatusOf({
      state: 'stopped', why: 'the room refused did:plc:someoneelse and did:web:host.example', holding: false, listed: true, resyncNotices: 0,
      dropped: { byFloor: 1, byCap: 2, reactions: 3, replies: 4, early: 5, unjudged: 6 },
      resync: [{ writer: 'did:plc:writer', pages: 1, tries: 1, restarts: 0 }],
      unheard: { count: 3, mayAnswer: 1, members: [{ did: 'did:plc:a', why: 'not-listed' }, { did: 'did:plc:b', why: 'not-listed' }, { did: 'did:plc:c', why: 'no-key' }], partial: true },
    })
    expect(s).toEqual({
      surface: 'colibri', state: 'stopped', why: 'the room refused [an account] and [an account]', listed: true, resync: 1,
      dropped: { byFloor: 1, byCap: 2, reactions: 3, replies: 4, early: 5, unjudged: 6 },
      unheard: { count: 3, mayAnswer: 1, notListed: 2, noKey: 1, unreachable: 0, partial: true },
    })
    expect(JSON.stringify(s)).not.toMatch(/did:/)
  })

  it('[U:colibri-start] a running agent\'s file says what the connector knows, and follows it', async () => {
    const w = world({}, { announce: false })
    const { shim } = await w.up({ statusEveryMs: 20 })
    expect(readSurfaceStatus(w.stateDir)).toMatchObject({ surface: 'colibri', state: 'live', listed: false, unheard: { count: 0, mayAnswer: 0 } })
    // The agent's first post lists it, and the file follows.
    w.bench.fake.say(w.bench.alice, w.bench.room, { text: '@agent hello', mention: [w.bench.agent] })
    await expect.poll(() => shim.heard.length, { timeout: 4000 }).toBe(1)
    await expect.poll(() => readSurfaceStatus(w.stateDir)?.listed, { timeout: 4000 }).toBe(true)
    expect(readFileSync(surfaceStatusFile(w.stateDir), 'utf8')).not.toMatch(/did:/)
  })
})

describe('the secrets a Colibri start holds', () => {
  const servers: ConsentServer[] = []
  afterEach(async () => { for (const server of servers.splice(0)) await server.close() })

  it('[U:colibri-start] a Colibri run holds no bot token from its first line: the model key, the search key when there is one, and no empty secret', () => {
    const w = world()
    expect(startSecrets({ config: w.config, secrets: { discordToken: '', modelKey: 'model-key-fake' } })).toEqual(['model-key-fake'])
    expect(startSecrets({ config: w.config, secrets: { discordToken: '', modelKey: 'model-key-fake', searchKey: 'search-key-fake' } })).toEqual(['model-key-fake', 'search-key-fake'])
    const discord = parseConfig({
      agentId: 'pi-lab', discord: { guildId: '100000000000000002', channelId: '100000000000000003', adminUserIds: ['100000000000000004'] },
      budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    })
    if (!discord.config) throw new Error(discord.errors.join('; '))
    expect(startSecrets({ config: discord.config, secrets: { discordToken: 'bot-token-fake', modelKey: 'model-key-fake' } })).toEqual(['bot-token-fake', 'model-key-fake'])
  })

  it('[U:colibri-start] the private key the grant is bound to is told to the sanitizer when it is read, and is in no line', async () => {
    // A grant and a real key, from the consent command against a server on this machine. The start then signs in over HTTP.
    const server = await startConsentServer()
    servers.push(server)
    const dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-start-key-'))
    dirs.push(dir)
    const stateDir = path.join(dir, 'state')
    mkdirSync(stateDir, { mode: 0o700 })
    const env = { [GRANT_FILE_ENV]: path.join(dir, 'grant'), [DPOP_FILE_ENV]: path.join(dir, 'dpop.jwk') }
    await consentCommand({
      colibri: { space: FAKE_ROOM, did: FAKE_AGENT, plcUrl: server.base }, env, repoRoot: path.resolve(import.meta.dirname, '..', '..', '..', '..'), net: { allowLoopbackHttp: true, waitMs: 2000 },
      say: (line: string): void => { if (line.trim().startsWith(`${server.base}/oauth/authorize`)) void browse(server.approve(line.trim())).catch(() => {}) },
    })
    const d = (JSON.parse(readFileSync(env[DPOP_FILE_ENV], 'utf8')) as { d: string }).d
    const parsed = parseConfig({
      agentId: 'pi-lab', colibri: { space: FAKE_ROOM, did: FAKE_AGENT, adminDids: ['did:plc:adminadminadminadminadmi'] },
      budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }, { colibri: true })
    if (!parsed.config || !('colibri' in parsed.config)) throw new Error(parsed.errors.join('; '))
    const config: ColibriLabConfig = { ...parsed.config, colibri: { ...parsed.config.colibri, plcUrl: server.base } }
    const lines: string[] = []
    const sanitizer = createSanitizer()
    const told: string[] = []
    const s = surfaceFor({
      config, secrets: { discordToken: '', modelKey: 'unused-model-key' }, stateDir, env, log: (line) => lines.push(line),
      hold: (secret) => { told.push(secret); sanitizer.hold(secret) },
      colibri: { allowLoopbackHttp: true, connector: { requestTimeoutMs: 2000 }, guardWaitMs: 60, closeWaitMs: 2000 },
    })
    surfaces.push(s)
    expect(told).not.toContain(d)
    // The sign-in is sent, signed with the key. This server takes no stored grant, so the start ends there.
    const asked = server.count('/oauth/token')
    const err = await thrown(s.connector.connect(s.creds.colibri!))
    expect(server.count('/oauth/token')).toBe(asked + 1)
    expect(err.message).toMatch(/^colibri: the sign-in was refused\./)
    expect(told).toContain(d)
    expect(sanitizer.run('outbound', `key ${d}`, { posture: 'team', room: { id: FAKE_ROOM, kind: 'channel' } }).text).not.toContain(d)
    for (const line of [...lines, err.message]) expect(line).not.toContain(d)
  })
})
