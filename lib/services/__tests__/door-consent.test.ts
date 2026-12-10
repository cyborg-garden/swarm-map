// @vitest-environment node
/**
 * Signing in as the bot of a door agent on Colibri, and signing it out, from
 * the dashboard's services, behind SWARM_MAP_COLIBRI.
 *
 * The services never hold the grant, its key, the code or the answer: they run
 * the launcher as a child and read the words it prints. Two kinds of child
 * here. A stub that prints what a test tells it to. And the launcher's own
 * code as a real process (lib/door/testing/grant-child.ts) against a sign-in
 * server this file starts on 127.0.0.1 and stops. Every grant, key, code and
 * account is made up. No Docker, no chat platform, no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { CONSENT_FAILURES } from '@/lib/door/connectors/colibri-consent'
import { browse, FAKE_AGENT, FAKE_ROOM, startConsentServer, type ConsentServer } from '@/lib/door/testing/fake-consent-server'
import { REVOKE_FAILURES } from '@/lib/lab/pi-discord/colibri'
import { AuditService } from '../audit'
import { DoorAgentService, DoorError } from '../door-agents'
import { COLIBRI_GUIDANCE, COLIBRI_PAGE_GUIDANCE, COLIBRI_OFF, SIGN_IN_PLACE_PROBLEM, COLIBRI_SWITCH, CONSENT_BAD_ADDRESS, CONSENT_GUIDANCE, colibriSecretFiles, consentUrlProblem, REVOKE_GUIDANCE } from '../door-colibri'
import { grantEventOf, runGrantChild, spawnGrantChild, type DoorLauncher, type GrantChild, type LauncherGrantEvent } from '../door-launcher'
import { doorAgentPaths } from '../door-record'
import { Storage } from '../storage'

const BASE = {
  agentId: 'pi-one',
  persona: { name: 'Pi', description: 'Answers questions.' },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}
const COLIBRI_RULES = { ...BASE, colibri: { space: FAKE_ROOM, did: FAKE_AGENT, adminDids: ['did:plc:adminadminadminadminadmi'] } }
const FAKE_GRANT = 'FAKE-GRANT-not-a-real-one-0001'
const FAKE_KEY_D = 'FAKE-KEY-PRIVATE-PART-not-real-0002'
const FAKE_MODEL_KEY = 'FAKE-MODEL-KEY-VALUE-0003'
const CONSENT_PAGE = 'https://signin.example.com/oauth/authorize?client_id=x&request_uri=urn%3Areq-1'
const NOW = new Date('2026-11-16T12:00:00Z')
const CHILD = path.resolve(__dirname, '..', '..', 'door', 'testing', 'grant-child.ts')

/** A child of the stub launcher: what it was handed, the signals it was sent, and how a test makes it speak and end. */
interface StubChild { configPath: string; env: Record<string, string>; signals: string[]; say(event: LauncherGrantEvent): void; end(code: number | null): void }

let tmp: string
let calls: string[]
let livePids: Set<number>
let children: StubChild[]
/** What a stub child does as soon as it is started. Default: it gives the address of the consent page and waits. */
let onStart: (child: StubChild) => void
let revokeAnswer: { code: number | null; events: LauncherGrantEvent[] }
let revokes: Array<{ local: boolean; env: Record<string, string> }>
const worlds: ConsentServer[] = []
const realChildren: GrantChild[] = []

function stubLauncher(): DoorLauncher {
  return {
    command: () => ({ node: '/fake/node', cli: '/fake/repo/lib/lab/pi-discord/cli.ts' }),
    nodeProblem: () => undefined,
    dryRun: async () => { calls.push('dryRun'); return { code: 0, output: 'RESULT: ready to start.\n' } },
    async start(o) {
      calls.push('start')
      fs.mkdirSync(o.stateDir, { recursive: true })
      fs.writeFileSync(path.join(o.stateDir, 'run.json'), JSON.stringify({ pid: 4242, policyHash: 'x', startedAt: NOW.toISOString() }))
      livePids.add(4242)
    },
    async stop(o) { calls.push('stop'); livePids.clear(); fs.rmSync(path.join(o.stateDir, 'run.json'), { force: true }); return { ok: true, output: '' } },
    alive: (pid) => livePids.has(pid),
    consent(o) {
      calls.push('consent')
      let done: (code: number | null) => void = () => {}
      let over = false
      const ended = new Promise<number | null>((resolve) => { done = resolve })
      const child: StubChild = {
        configPath: o.configPath, env: o.env, signals: [],
        say: (event) => { if (!over) o.onEvent(event) },
        end: (code) => { over = true; done(code) },
      }
      children.push(child)
      onStart(child)
      return {
        ended,
        kill(signal) {
          if (over) return
          child.signals.push(signal)
          // As the launcher does: told to stop while it waits, it says so and ends with 1. Killed, it says nothing.
          if (signal === 'SIGTERM') { child.say({ event: 'failed', code: 'interrupted' }); child.end(1) } else child.end(null)
        },
      }
    },
    async revoke(o) { calls.push(o.local ? 'revoke --local' : 'revoke'); revokes.push({ local: o.local, env: o.env }); return revokeAnswer },
  }
}

/** A launcher whose consent and revoke are the launcher's own code, run as a real child against `w`. */
function realLauncher(w: ConsentServer, extra: Record<string, string> = {}): DoorLauncher {
  const env = { NODE_NO_WARNINGS: '1', TEST_PLC_URL: w.base, ...extra }
  return {
    ...stubLauncher(),
    consent(o) {
      const child = spawnGrantChild(process.execPath, [CHILD, 'consent', '--config', o.configPath], { ...o.env, ...env }, o.onEvent)
      realChildren.push(child)
      return child
    },
    revoke: (o) => runGrantChild(process.execPath, [CHILD, 'revoke', '--config', o.configPath, ...(o.local ? ['--local'] : [])], { ...o.env, ...env }, 30_000),
  }
}

function world(launcher: DoorLauncher = stubLauncher(), consent: ConstructorParameters<typeof DoorAgentService>[0]['consent'] = {}) {
  const dataDir = path.join(tmp, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(path.join(tmp, 'repo'), { recursive: true })
  const storage = new Storage(dataDir)
  const svc = new DoorAgentService({
    storage, audit: new AuditService(storage), dataDir, launcher, repoRoot: path.join(tmp, 'repo'), now: () => NOW, consent,
    nameTaken: (n) => storage.read<Array<{ name?: string }>>('harnesses.json', []).some((h) => h.name === n),
  })
  const paths = doorAgentPaths(dataDir, 'h_pi_one')
  const files = colibriSecretFiles(dataDir, 'h_pi_one')
  /** As the launcher's `consent` leaves them: one line each, for this user only. */
  const signIn = (): void => {
    fs.writeFileSync(files.grantFile, `${FAKE_GRANT}\n`, { mode: 0o600 })
    fs.writeFileSync(files.dpopFile, `${JSON.stringify({ kty: 'EC', crv: 'P-256', d: FAKE_KEY_D })}\n`, { mode: 0o600 })
  }
  const audit = (): Array<{ what: string; target?: string; who?: string; meta?: Record<string, unknown> }> =>
    fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { dataDir, storage, svc, paths, files, signIn, audit }
}
type World = ReturnType<typeof world>

const modelKeyFile = (): string => path.join(tmp, 'keys', 'key')
const refusal = async (work: () => unknown): Promise<DoorError> => {
  try { await work() } catch (err) { if (err instanceof DoorError) return err; throw err }
  throw new Error('expected a refusal')
}
/** A Colibri agent, made and filled in. Nobody has signed in as the bot. */
const filled = async (w: World): Promise<void> => {
  w.svc.create('pi-one', 'pi', '', {}, 'colibri')
  await w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 1 })
}
const portOpen = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-consent-')))
  fs.mkdirSync(path.join(tmp, 'keys'))
  fs.writeFileSync(modelKeyFile(), `${FAKE_MODEL_KEY}\n`, { mode: 0o600 })
  calls = []; children = []; revokes = []
  livePids = new Set()
  onStart = (child) => child.say({ event: 'url', url: CONSENT_PAGE })
  revokeAnswer = { code: 0, events: [{ event: 'revoked' }] }
  vi.stubEnv(COLIBRI_SWITCH, '1')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const c of realChildren.splice(0)) { c.kill('SIGKILL'); await c.ended }
  for (const w of worlds.splice(0)) await w.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('signing in as the bot, with a launcher that says what it is told to', () => {
  it('starts the launcher\'s consent on the rendered config with the two fixed paths, and waits with the address of the consent page', async () => {
    const w = world()
    await filled(w)
    expect(w.svc.consentState('h_pi_one')).toEqual({ state: 'none', signedIn: false })
    const view = await w.svc.consentStart('h_pi_one', { who: 'tester' })
    expect(view).toEqual({ state: 'waiting', url: CONSENT_PAGE, startedAt: NOW.toISOString(), signedIn: false })
    expect(w.svc.consentState('h_pi_one')).toEqual(view)
    expect(children.length).toBe(1)
    expect(children[0].configPath).toBe(w.paths.config)
    expect(children[0].env).toEqual({ SMLAB_COLIBRI_GRANT_FILE: w.files.grantFile, SMLAB_COLIBRI_DPOP_FILE: w.files.dpopFile })
    expect(fs.statSync(w.files.dir).mode & 0o777).toBe(0o700)
    expect(fs.existsSync(w.paths.config)).toBe(true)
  })

  it('once the launcher says stored, the sign-in is stored: the address is gone from the state, and the audit trail has the action and the two words', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one', { who: 'tester' })
    w.signIn()
    children[0].say({ event: 'stored' })
    children[0].end(0)
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('stored')
    expect(w.svc.consentState('h_pi_one')).toEqual({ state: 'stored', startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), signedIn: true })
    expect(w.audit().filter((a) => a.what === 'door:sign-in')).toMatchObject([
      { who: 'tester', target: 'pi-one', meta: { outcome: 'waiting' } },
      { who: 'tester', target: 'pi-one', meta: { outcome: 'stored' } },
    ])
  })

  it.each(CONSENT_FAILURES.filter((word) => word !== 'timed-out'))('a consent that fails with %s is failed, with that word and what to do next', async (word) => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    children[0].say({ event: 'failed', code: word })
    children[0].end(1)
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('failed')
    expect(w.svc.consentState('h_pi_one')).toEqual({ state: 'failed', code: word, guidance: CONSENT_GUIDANCE[word], startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), signedIn: false })
    expect(w.audit().filter((a) => a.what === 'door:sign-in').map((a) => a.meta)).toEqual([{ outcome: 'waiting' }, { outcome: 'failed', code: word }])
  })

  it('a consent that fails before it has an address is answered as failed, with its word', async () => {
    const w = world()
    await filled(w)
    onStart = (child) => { child.say({ event: 'failed', code: 'server-not-found' }); child.end(1) }
    expect(await w.svc.consentStart('h_pi_one')).toMatchObject({ state: 'failed', code: 'server-not-found', guidance: CONSENT_GUIDANCE['server-not-found'] })
  })

  it('a consent the launcher gave up on is timed-out', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    children[0].say({ event: 'failed', code: 'timed-out' })
    children[0].end(1)
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('timed-out')
    expect(w.svc.consentState('h_pi_one')).toMatchObject({ code: 'timed-out', guidance: CONSENT_GUIDANCE['timed-out'] })
  })

  it('a word the launcher does not have, or a child that ends having said nothing, is failed with the word failed', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    children[0].say({ event: 'failed', code: 'some-new-word' })
    children[0].end(1)
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('failed')
    expect(w.svc.consentState('h_pi_one')).toMatchObject({ code: 'failed', guidance: CONSENT_GUIDANCE.failed })
    onStart = (child) => child.end(2)
    expect(await w.svc.consentStart('h_pi_one')).toMatchObject({ state: 'failed', code: 'failed' })
  })

  it('cancel stops the child, waits until it has ended, and the sign-in is cancelled', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one', { who: 'tester' })
    const view = await w.svc.consentCancel('h_pi_one', { who: 'someone-else' })
    expect(children[0].signals).toEqual(['SIGTERM'])
    expect(view).toEqual({ state: 'cancelled', startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), signedIn: false })
    expect(w.audit().filter((a) => a.what === 'door:sign-in').map((a) => [a.who, a.meta])).toEqual([['tester', { outcome: 'waiting' }], ['someone-else', { outcome: 'cancelled' }]])
    // With nothing under way, cancel changes nothing.
    expect(await w.svc.consentCancel('h_pi_one')).toEqual(view)
    expect(children[0].signals).toEqual(['SIGTERM'])
    // And a new sign-in can be started.
    expect((await w.svc.consentStart('h_pi_one')).state).toBe('waiting')
  })

  it('a child that does not stop when asked is ended, and cancel still waits for it', async () => {
    const w = world(stubLauncher(), { cancelWaitMs: 30 })
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    const child = children[0]
    // It ignores the first signal.
    const say = child.say
    child.say = () => {}
    const end = child.end
    child.end = (code) => { if (code === null) end(code) }
    expect((await w.svc.consentCancel('h_pi_one')).state).toBe('cancelled')
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    void say
  })

  it('a sign-in that was stored a moment before the cancel is stored, not cancelled', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    w.signIn()
    children[0].say({ event: 'stored' })
    expect((await w.svc.consentCancel('h_pi_one')).state).toBe('stored')
  })

  it('a second sign-in is refused while one is under way, and no second child is started', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    const err = await refusal(() => w.svc.consentStart('h_pi_one'))
    expect([err.status, err.message]).toEqual([409, 'Not started. A sign-in as the bot is already under way for this agent. Finish it in the browser, or cancel it'])
    expect(children.length).toBe(1)
  })

  it('is refused while the door runs, and while a sign-in is stored', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    const kept = await refusal(() => w.svc.consentStart('h_pi_one'))
    expect([kept.status, kept.message]).toEqual([409, 'Not started. A sign-in as the bot is already stored for this agent. Sign the bot out first, then sign in again'])
    await w.svc.start('h_pi_one')
    const running = await refusal(() => w.svc.consentStart('h_pi_one'))
    expect([running.status, running.message]).toEqual([409, 'Not started. Stop the agent first: its door is running on the sign-in that is stored'])
    expect(children).toEqual([])
  })

  it('while a sign-in is under way the agent is not started, signed out or removed', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    for (const work of [() => w.svc.start('h_pi_one'), () => w.svc.revoke('h_pi_one'), () => w.svc.revokeLocal('h_pi_one'), () => w.svc.remove('h_pi_one')]) {
      const err = await refusal(work)
      expect([err.status, err.message]).toEqual([409, 'A sign-in as the bot is under way for this agent. Finish it in the browser, or cancel it, then try again'])
    }
    expect(calls).toEqual(['consent'])
    expect(fs.existsSync(w.paths.dir)).toBe(true)
  })

  it('is refused for a draft with no rules yet, for an agent on Discord, and for an id that is no door agent', async () => {
    const w = world()
    w.svc.create('pi-one', 'pi', '', {}, 'colibri')
    const draft = await refusal(() => w.svc.consentStart('h_pi_one'))
    expect([draft.status, draft.message]).toEqual([422, 'Not started. Fill in the rules first'])
    w.svc.create('pi-two', 'pi')
    for (const work of [() => w.svc.consentStart('h_pi_two'), () => w.svc.consentState('h_pi_two'), () => w.svc.consentCancel('h_pi_two'), () => w.svc.revoke('h_pi_two'), () => w.svc.revokeLocal('h_pi_two')]) {
      const err = await refusal(work)
      expect([err.status, err.message]).toEqual([409, 'This agent is on Discord. Its bot signs in with a token file, not here'])
    }
    expect((await refusal(() => w.svc.consentStart('h_nobody'))).status).toBe(404)
    expect(children).toEqual([])
  })

  it('with the switch off every one of them is refused as the view is, and nothing is run', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    vi.stubEnv(COLIBRI_SWITCH, '')
    for (const work of [() => w.svc.consentStart('h_pi_one'), () => w.svc.consentState('h_pi_one'), () => w.svc.consentCancel('h_pi_one'), () => w.svc.revoke('h_pi_one'), () => w.svc.revokeLocal('h_pi_one')]) {
      const err = await refusal(work)
      expect([err.status, err.message]).toEqual([409, COLIBRI_OFF])
    }
    expect(calls.filter((c) => c !== 'dryRun')).toEqual([])
  })

  it('a launcher that cannot be run at all leaves no sign-in behind: the next start is not refused as a second one', async () => {
    const w = world()
    await filled(w)
    onStart = () => { throw new Error('spawn failed') }
    const err = await refusal(() => w.svc.consentStart('h_pi_one'))
    expect([err.status, err.message]).toEqual([500, 'Not started. The sign-in could not be run'])
    expect(w.svc.consentState('h_pi_one')).toEqual({ state: 'none', signedIn: false })
    onStart = (child) => child.say({ event: 'url', url: CONSENT_PAGE })
    expect((await w.svc.consentStart('h_pi_one')).state).toBe('waiting')
  })

  it('a child that never gives an address is ended, and the start says so', async () => {
    const w = world(stubLauncher(), { startWaitMs: 30 })
    await filled(w)
    onStart = () => {}
    expect(await w.svc.consentStart('h_pi_one')).toMatchObject({ state: 'failed', code: 'failed' })
    expect(children[0].signals).toEqual(['SIGKILL'])
  })

  it('a child that outlives the launcher\'s own limit is ended, and the sign-in is timed-out', async () => {
    const w = world(stubLauncher(), { waitMs: 30 })
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('timed-out')
    expect(children[0].signals).toEqual(['SIGKILL'])
    expect(w.svc.consentState('h_pi_one')).toMatchObject({ code: 'timed-out', guidance: CONSENT_GUIDANCE['timed-out'] })
  })
})

describe('saving rules, and removing, around a sign-in', () => {
  const save = (w: World, colibri: Record<string, unknown>, version: number) =>
    w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, colibri: { ...COLIBRI_RULES.colibri, ...colibri } }, secrets: { modelKeyFile: modelKeyFile() }, version })

  it('a rules save is refused while a sign-in is under way, and goes through once it has ended', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    const err = await refusal(() => save(w, { botLoopLimit: 3 }, 2))
    expect([err.status, err.message]).toEqual([409, 'Not saved. A sign-in as the bot is under way for this agent. Finish it in the browser, or cancel it, then save again'])
    await w.svc.consentCancel('h_pi_one')
    expect((await save(w, { botLoopLimit: 3 }, 2)).record.version).toBe(3)
  })

  it('with a sign-in stored, a save that changes the bot account, the room or the account directory is refused: sign the bot out first', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    // The account, the room, and the directory the account's server is looked up in: all a stored sign-in is tied to.
    for (const change of [{ did: 'did:plc:otherotherotherotherothe' }, { space: FAKE_ROOM.replace('/garden', '/greenhouse') }, { plcUrl: 'https://directory.example.com' }]) {
      const err = await refusal(() => save(w, change, 2))
      expect([err.status, err.message]).toEqual([409, 'Not saved. The stored sign-in was given by the bot account for the channel on record, and would not fit the new one. Sign the bot out first, then save again'])
    }
    expect(w.svc.colibriView('h_pi_one').record.version).toBe(2)
  })

  it('with a sign-in stored, any other rule change still saves, and with none stored the account and the room can change', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    expect((await save(w, { botLoopLimit: 3, adminDids: ['did:plc:adminadminadminadminadmi', 'did:plc:otherotherotherotherothe'] }, 2)).record.version).toBe(3)
    fs.rmSync(w.files.grantFile)
    expect((await save(w, { did: 'did:plc:otherotherotherotherothe', space: FAKE_ROOM.replace('/garden', '/greenhouse'), plcUrl: 'https://directory.example.com' }, 3)).record.version).toBe(4)
  })

  it('an agent that is removed and made again under the same name starts with no sign-in on record', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    children[0].say({ event: 'failed', code: 'denied' })
    children[0].end(1)
    await expect.poll(() => w.svc.consentState('h_pi_one').state).toBe('failed')
    await w.svc.remove('h_pi_one')
    await filled(w)
    expect(w.svc.consentState('h_pi_one')).toEqual({ state: 'none', signedIn: false })
  })
})

describe('what a page is given for an agent on Colibri', () => {
  it('says to sign in from here and gives the supervisor command as a Discord page has it: no sign-in command, no sign-in file path', async () => {
    const w = world()
    await filled(w)
    const page = w.svc.colibriPage('h_pi_one')
    expect(page.problems.secrets).toEqual(['Sign in as the bot first: no sign-in is stored for this agent. Start a sign-in here, signed in as the bot account, then start again'])
    expect(page.colibri).toEqual({ signIn: { stored: false }, consent: { state: 'none', signedIn: false }, room: null })
    // The command a supervisor is given, start script and log named in it, as on a Discord page.
    expect(page.supervisor).toEqual({ command: w.svc.colibriView('h_pi_one').supervisor.command })
    expect(page.supervisor.command).toContain(w.paths.startScript)
    expect(JSON.stringify(page)).not.toContain(w.files.dir)
    // The service's own view keeps what a terminal needs.
    expect(w.svc.colibriView('h_pi_one').colibri.signIn.grantFile).toBe(w.files.grantFile)
  })

  it('a line of the launcher reaches the page as its word and what to do next, or not at all: no text of the launcher is passed on', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    const lock = `${w.files.grantFile}.lock`
    const real = `/private${w.files.grantFile}`
    const lines = [
      `FAIL  the Colibri grant is in use by another process (pid 77). Stop that one first; if it is not an agent, remove ${lock} code=locked`,
      `FAIL  something about ${w.files.dpopFile} with no word`,
      'FAIL  cannot read /Users/someone/My Data/door-agents/h_pi_one/secrets/grant just now',
      `FAIL  ${real} is not a file`,
      'FAIL  the server at https://pds.example.com/xrpc said: FAKE-REMOTE-TEXT <b>try again</b>',
      'FAIL  a word that is not the launcher\'s code=made-up-word',
      'FAIL  S1   only the door answers',
      'RESULT: the cell is sealed, but the secret files are not in place yet.',
    ]
    fs.writeFileSync(w.paths.dryRun, JSON.stringify({ at: NOW.toISOString(), result: 'secrets-missing', lines }))
    const page = w.svc.colibriPage('h_pi_one')
    expect(page.dryRun).toMatchObject({ result: 'secrets-missing', lines: [`locked: ${COLIBRI_PAGE_GUIDANCE.locked}`, 'The start was refused. The log, under More, says why'] })
    const text = JSON.stringify(page.dryRun)
    for (const gone of [w.files.dir, 'My Data', '/private', 'pds.example.com', 'FAKE-REMOTE-TEXT', 'made-up-word', 'only the door answers']) expect(text.includes(gone), gone).toBe(false)
    // The service's own view keeps every line as the launcher wrote it.
    expect(w.svc.colibriView('h_pi_one').dryRun?.lines).toEqual(lines)
  })

  it('a dry run that found nothing wrong gives the page its result and no line', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    fs.writeFileSync(w.paths.dryRun, JSON.stringify({ at: NOW.toISOString(), result: 'ready', lines: ['PASS  S1   only the door answers', 'RESULT: ready to start.'] }))
    expect(w.svc.colibriPage('h_pi_one').dryRun).toMatchObject({ result: 'ready', lines: [] })
  })

  it("a problem with the folder of the sign-in files is said in the page's own sentence", async () => {
    const w = world()
    await filled(w)
    fs.chmodSync(w.files.dir, 0o777)
    const raw = w.svc.colibriView('h_pi_one').problems.secrets
    // The launcher's sentence names its own variable, which a page has no use for.
    expect(raw.some((l) => l.includes('SMLAB_COLIBRI_'))).toBe(true)
    const page = w.svc.colibriPage('h_pi_one')
    expect(page.problems.secrets).toContain(SIGN_IN_PLACE_PROBLEM)
    expect(JSON.stringify(page.problems)).not.toContain('SMLAB_COLIBRI_')
    expect(JSON.stringify(page)).not.toContain(w.files.dir)
  })
})

describe('the address of the consent page', () => {
  it('is taken only when it is an https address with no sign-in in it', () => {
    expect(consentUrlProblem(CONSENT_PAGE)).toBeUndefined()
    for (const bad of ['http://signin.example.com/oauth/authorize', 'http://127.0.0.1:4000/oauth/authorize', 'http://localhost:4000/x', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://user:pass@signin.example.com/', 'not an address', '', `https://signin.example.com/${'a'.repeat(4000)}`, 'https://signin.example.com/a\nb']) {
      expect(consentUrlProblem(bad), bad).toBeDefined()
    }
  })

  it('may be plain http on this machine only where the tests-only allowance is on', () => {
    for (const ok of ['http://127.0.0.1:4000/oauth/authorize?x=1', 'http://localhost:4000/oauth/authorize', 'https://signin.example.com/x']) expect(consentUrlProblem(ok, { allowLoopback: true }), ok).toBeUndefined()
    for (const bad of ['http://signin.example.com/x', 'http://127.0.0.1.example.com/x', 'http://[::1]:4000/x', 'ftp://127.0.0.1/x']) expect(consentUrlProblem(bad, { allowLoopback: true }), bad).toBeDefined()
  })

  it.each(['http://signin.example.com/oauth/authorize', 'http://127.0.0.1:4000/oauth/authorize', 'javascript:alert(1)'])('a child that gives %s is stopped, the address is never handed on, and the sign-in is failed', async (url) => {
    const w = world()
    await filled(w)
    onStart = (child) => child.say({ event: 'url', url })
    const view = await w.svc.consentStart('h_pi_one')
    expect(view).toEqual({ state: 'failed', code: 'bad-address', guidance: CONSENT_BAD_ADDRESS, startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), signedIn: false })
    expect(children[0].signals).toEqual(['SIGTERM'])
    expect(JSON.stringify([view, w.audit()])).not.toContain(url)
  })

  it('only the first address is taken: one given later is not handed on', async () => {
    const w = world()
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    children[0].say({ event: 'url', url: 'https://elsewhere.example.com/second' })
    expect(w.svc.consentState('h_pi_one').url).toBe(CONSENT_PAGE)
  })
})

describe('what is read of what the child prints', () => {
  it('is a word, and for the address an address: anything else on a line is dropped', () => {
    expect(grantEventOf('{"event":"url","url":"https://a.example/x","state":"S","code":"C"}')).toEqual({ event: 'url', url: 'https://a.example/x' })
    expect(grantEventOf('{"event":"stored","grant":"G"}')).toEqual({ event: 'stored' })
    expect(grantEventOf('{"event":"failed","code":"denied","why":"a sentence"}')).toEqual({ event: 'failed', code: 'denied' })
    expect(grantEventOf('{"event":"failed","code":"Not A Word /etc/passwd"}')).toEqual({ event: 'failed', code: 'failed' })
    for (const line of ['', 'consent: a sentence', '{"event":"url"}', '{"event":"other"}', '[1]', 'null', `{"event":"stored","pad":"${'x'.repeat(9000)}"}`]) expect(grantEventOf(line), line).toBeUndefined()
  })
})

describe('what to do next, for each word a sign-in or a sign-out can fail with', () => {
  it.each([...CONSENT_FAILURES.map((w) => [w, CONSENT_GUIDANCE[w]]), ...REVOKE_FAILURES.map((w) => [`revoke ${w}`, REVOKE_GUIDANCE[w]]), ['bad-address', CONSENT_BAD_ADDRESS]])('%s has one short plain sentence', (_word, sentence) => {
    expect(typeof sentence).toBe('string')
    expect(sentence).toMatch(/^[A-Z][^\n]{20,}\.$/)
    expect(sentence.length).toBeLessThanOrEqual(200)
    // It says what to do, and carries no account, path, variable or command of its own.
    expect(sentence).not.toMatch(/did:|SMLAB_|\/Users\/|code=|--/)
  })

  it('every word the launcher can give has a sentence, no sentence is for a word it cannot give, and no two words share one', () => {
    expect(Object.keys(CONSENT_GUIDANCE).sort()).toEqual([...CONSENT_FAILURES].sort())
    expect(new Set(Object.values(CONSENT_GUIDANCE)).size).toBe(CONSENT_FAILURES.length)
    expect(Object.keys(REVOKE_GUIDANCE).sort()).toEqual([...REVOKE_FAILURES].sort())
    expect(new Set(Object.values(REVOKE_GUIDANCE)).size).toBe(REVOKE_FAILURES.length)
  })
})

describe('signing the bot out, with a launcher that says what it is told to', () => {
  it('runs the launcher\'s revoke with the two fixed paths, and says revoked', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    // As the launcher's revoke leaves it.
    fs.rmSync(w.files.grantFile)
    expect(await w.svc.revoke('h_pi_one', { who: 'tester' })).toEqual({ outcome: 'revoked', signedIn: false })
    expect(revokes).toEqual([{ local: false, env: { SMLAB_COLIBRI_GRANT_FILE: w.files.grantFile, SMLAB_COLIBRI_DPOP_FILE: w.files.dpopFile } }])
    expect(w.audit().filter((a) => a.what === 'door:sign-out')).toMatchObject([{ who: 'tester', target: 'pi-one', meta: { outcome: 'revoked' } }])
  })

  it.each([...REVOKE_FAILURES])('a revoke that fails with %s says so with what to do next, and offers local clearing only where the stored files are damaged', async (word) => {
    const w = world()
    await filled(w)
    w.signIn()
    revokeAnswer = { code: 1, events: [{ event: 'failed', code: word }] }
    expect(await w.svc.revoke('h_pi_one')).toEqual({ outcome: 'failed', code: word, guidance: REVOKE_GUIDANCE[word], localClearing: word === 'grant-unreadable' || word === 'key-unreadable', signedIn: true })
    expect(w.audit().filter((a) => a.what === 'door:sign-out').map((a) => a.meta)).toEqual([{ outcome: 'failed', code: word }])
  })

  it('a revoke that says nothing, or a word the launcher does not have, is failed with the word failed', async () => {
    const w = world()
    await filled(w)
    for (const answer of [{ code: null, events: [] }, { code: 1, events: [{ event: 'failed' as const, code: 'some-new-word' }] }, { code: 0, events: [{ event: 'cleared' as const }] }]) {
      revokeAnswer = answer
      expect(await w.svc.revoke('h_pi_one')).toMatchObject({ outcome: 'failed', code: 'failed', localClearing: false })
    }
  })

  it('clearing the files on this machine is its own call: it runs revoke --local, and says the sign-in was not ended at the server', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    revokeAnswer = { code: 0, events: [{ event: 'cleared' }] }
    fs.rmSync(w.files.grantFile); fs.rmSync(w.files.dpopFile)
    expect(await w.svc.revokeLocal('h_pi_one', { who: 'tester' })).toEqual({ outcome: 'cleared', signedIn: false })
    expect(calls).toEqual(['revoke --local'])
    expect(w.audit().filter((a) => a.what === 'door:sign-out').map((a) => a.meta)).toEqual([{ outcome: 'cleared' }])
    // A revoke never clears locally by itself, whatever the launcher answers.
    revokeAnswer = { code: 1, events: [{ event: 'failed', code: 'key-unreadable' }] }
    await w.svc.revoke('h_pi_one')
    expect(calls).toEqual(['revoke --local', 'revoke'])
  })

  it('is refused while the door runs: the door is using the sign-in', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    await w.svc.start('h_pi_one')
    for (const work of [() => w.svc.revoke('h_pi_one'), () => w.svc.revokeLocal('h_pi_one')]) {
      const err = await refusal(work)
      expect([err.status, err.message]).toEqual([409, 'Not signed out. Stop the agent first: its door is running on this sign-in'])
    }
    expect(revokes).toEqual([])
  })

  it('an agent with a sign-in stored is not removed, and is told to sign the bot out first, with no path or command; signed out, it is removed', async () => {
    const w = world()
    await filled(w)
    w.signIn()
    const err = await refusal(() => w.svc.remove('h_pi_one'))
    expect([err.status, err.details]).toEqual([409, undefined])
    expect(err.message).toBe('Not removed. A sign-in as the bot is still stored for this agent, and removing it here would leave it good at the account\'s server with nothing to end it. Sign the bot out first, then remove the agent')
    expect(err.message).not.toContain(w.dataDir)
    fs.rmSync(w.files.grantFile)
    expect(await w.svc.revoke('h_pi_one')).toMatchObject({ outcome: 'revoked' })
    expect(await w.svc.remove('h_pi_one')).toEqual({ removed: true })
    expect(fs.existsSync(w.paths.dir)).toBe(false)
  })
})

describe('with the launcher\'s own code as the child, against a sign-in server on this machine', () => {
  async function server(): Promise<ConsentServer> { const s = await startConsentServer(); worlds.push(s); return s }
  /** Every file under the data folder but the two secret files, as text. */
  const kept = (w: World): string => {
    const out: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(at)
        else if (at !== w.files.grantFile && at !== w.files.dpopFile) out.push(`${at}\n${fs.readFileSync(at, 'utf8')}`)
      }
    }
    walk(w.dataDir)
    return out.join('\n')
  }

  it('a sign-in is refused an address on this machine unless the allowance is on, and the child is stopped with nothing left behind', async () => {
    const s = await server()
    const w = world(realLauncher(s))
    await filled(w)
    expect(await w.svc.consentStart('h_pi_one')).toMatchObject({ state: 'failed', code: 'bad-address' })
    expect(fs.readdirSync(w.files.dir)).toEqual([])
    expect(s.issued).toEqual([])
  })

  it('the person says yes as the bot: the grant and its key are stored by the child, the sign-in is stored, the door then starts, and nothing answered or kept holds a secret', async () => {
    const s = await server()
    const w = world(realLauncher(s), { allowLoopbackUrl: true })
    await filled(w)
    const answered: unknown[] = []
    const waiting = await w.svc.consentStart('h_pi_one', { who: 'tester' })
    answered.push(waiting)
    expect(waiting.state).toBe('waiting')
    const url = new URL(waiting.url as string)
    expect(url.origin + url.pathname).toBe(`${s.base}/oauth/authorize`)
    expect([...url.searchParams.keys()].sort()).toEqual(['client_id', 'request_uri'])
    await browse(s.approve(waiting.url as string))
    await expect.poll(() => w.svc.consentState('h_pi_one').state, { timeout: 20_000 }).toBe('stored')
    answered.push(w.svc.consentState('h_pi_one'), w.svc.colibriView('h_pi_one').colibri.signIn.stored)
    expect(w.svc.consentState('h_pi_one')).toMatchObject({ state: 'stored', signedIn: true })
    expect(fs.readFileSync(w.files.grantFile, 'utf8')).toBe(`${s.issued[0]}\n`)
    expect([fs.statSync(w.files.grantFile).mode & 0o777, fs.statSync(w.files.dpopFile).mode & 0o777]).toEqual([0o600, 0o600])
    expect(fs.readdirSync(w.files.dir).sort()).toEqual(['dpop.jwk', 'grant'])
    answered.push(await w.svc.start('h_pi_one'))
    await w.svc.stop('h_pi_one')
    // Signed out through the same child, the server is told, and the agent can then be removed.
    answered.push(await w.svc.revoke('h_pi_one', { who: 'tester' }))
    expect(answered[answered.length - 1]).toEqual({ outcome: 'revoked', signedIn: false })
    expect(s.revoked).toEqual(s.issued)
    const keyD = String(JSON.parse(fs.readFileSync(w.files.dpopFile, 'utf8')).d)
    const everything = [JSON.stringify(answered), JSON.stringify(w.audit()), kept(w)].join('\n')
    for (const secret of [s.issued[0], keyD, s.pushed[0].state, s.pushed[0].code_challenge, 'CODE-1', FAKE_MODEL_KEY]) {
      expect(secret.length).toBeGreaterThan(5)
      expect(everything.includes(secret), secret.slice(0, 6)).toBe(false)
    }
    expect(await w.svc.remove('h_pi_one')).toEqual({ removed: true })
  })

  it('consent given as another account than the bot\'s is failed with wrong-account, and nothing is stored', async () => {
    const s = await server()
    s.tokenAnswer = { sub: 'did:plc:alcealcealcealcealcealce' }
    const w = world(realLauncher(s), { allowLoopbackUrl: true })
    await filled(w)
    const waiting = await w.svc.consentStart('h_pi_one')
    await browse(s.approve(waiting.url as string))
    await expect.poll(() => w.svc.consentState('h_pi_one').state, { timeout: 20_000 }).toBe('failed')
    expect(w.svc.consentState('h_pi_one')).toMatchObject({ code: 'wrong-account', guidance: CONSENT_GUIDANCE['wrong-account'], signedIn: false })
    expect(fs.readdirSync(w.files.dir)).toEqual([])
    expect(s.revoked).toEqual(s.issued)
  })

  it('cancel ends the child: its listener is closed, the lock beside the grant is gone, and a new sign-in can start at once', async () => {
    const s = await server()
    const w = world(realLauncher(s), { allowLoopbackUrl: true })
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    const port = Number(new URL(s.pushed[0].redirect_uri).port)
    expect(await portOpen(port)).toBe(true)
    expect(fs.existsSync(`${w.files.grantFile}.lock`)).toBe(true)
    expect((await w.svc.consentCancel('h_pi_one')).state).toBe('cancelled')
    expect(await portOpen(port)).toBe(false)
    expect(fs.readdirSync(w.files.dir)).toEqual([])
    const again = await w.svc.consentStart('h_pi_one')
    expect(again.state).toBe('waiting')
    await w.svc.consentCancel('h_pi_one')
  })

  it('the launcher gives up on its own when nobody answers, and the sign-in is timed-out', async () => {
    const s = await server()
    const w = world(realLauncher(s, { TEST_WAIT_MS: '300' }), { allowLoopbackUrl: true })
    await filled(w)
    await w.svc.consentStart('h_pi_one')
    await expect.poll(() => w.svc.consentState('h_pi_one').state, { timeout: 20_000 }).toBe('timed-out')
    expect(fs.readdirSync(w.files.dir)).toEqual([])
  })

  it('a damaged grant file cannot be ended from here: revoke says so and offers local clearing, which removes both files', async () => {
    const s = await server()
    const w = world(realLauncher(s), { allowLoopbackUrl: true })
    await filled(w)
    w.signIn()
    fs.writeFileSync(w.files.grantFile, 'two lines\nof text\n', { mode: 0o600 })
    expect(await w.svc.revoke('h_pi_one')).toEqual({ outcome: 'failed', code: 'grant-unreadable', guidance: REVOKE_GUIDANCE['grant-unreadable'], localClearing: true, signedIn: true })
    expect(await w.svc.revokeLocal('h_pi_one')).toEqual({ outcome: 'cleared', signedIn: false })
    expect(fs.readdirSync(w.files.dir)).toEqual([])
    expect(s.seen.filter((r) => r.url === '/oauth/revoke')).toEqual([])
  })
})
