// @vitest-environment node
/**
 * The routes for a door agent on Colibri, end to end over a real
 * DoorAgentService: make it, sign in as the bot, see how that stands, cancel,
 * start and stop, read its view, sign the bot out, and remove it.
 *
 * The launcher is a stub that says what a test tells it to, and the data
 * folder is this test file's scratch folder. Nothing here starts a container,
 * opens a chat connection, calls a model, listens on a port or reads a real
 * secret: the grant, the key, the code and the state are made-up text, and the
 * tests check that none of it, and no path to the two files, ever comes back.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import { DATA_DIR } from '@/lib/services/data-dir'
import { Storage } from '@/lib/services/storage'
import { AuditService } from '@/lib/services/audit'
import { DoorAgentService } from '@/lib/services/door-agents'
import { COLIBRI_NOT_OFFERED, COLIBRI_OFF, COLIBRI_SWITCH, colibriSecretFiles, CONSENT_GUIDANCE, LOOK_UP_GUIDANCE, LOOK_UPS_AT_ONCE, LOOK_UP_EVERY_MS, REVOKE_GUIDANCE } from '@/lib/services/door-colibri'
import { HANDLE_REFUSALS, type HandleAnswer } from '@/lib/door/connectors/colibri-handle'
import { doorAgentPaths } from '@/lib/services/door-record'
import type { DoorLauncher, LauncherGrantEvent } from '@/lib/services/door-launcher'
import { proxy } from '@/proxy'

const state = vi.hoisted(() => ({ services: {} as Record<string, unknown> }))
vi.mock('@/lib/services', () => ({ services: new Proxy({}, { get: (_t, name) => state.services[String(name)] }) }))

const BASE = {
  agentId: 'pi-one',
  persona: { name: 'Pi', description: 'Answers questions.' },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}
const DISCORD_RULES = {
  ...BASE,
  discord: {
    guildId: '100000000000000000', channelId: '100000000000000001', adminUserIds: ['100000000000000002'],
    allowedUserIds: [], allowedRoleIds: [], anyoneInChannel: false, mentionRequired: true,
    bots: 'none', allowedBotIds: [], botLoopLimit: 4, readAllMessages: false,
  },
}
// Made-up accounts, as in the launcher's own example config.
const COLIBRI_RULES = { ...BASE, colibri: { space: 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general', did: 'did:plc:agentagentagentagentagen', adminDids: ['did:plc:adminadminadminadminadmi'] } }
const FAKE_GRANT = 'FAKE-GRANT-not-a-real-one-0001'
const FAKE_KEY_D = 'FAKE-KEY-PRIVATE-PART-not-real-0002'
const FAKE_MODEL_KEY = 'FAKE-KEY-VALUE-22'
const FAKE_DISCORD_LINE = 'FAKE-TOKEN-VALUE-1'
const FAKE_CODE = 'FAKE-CODE-not-real-0004'
const FAKE_STATE = 'FAKE-STATE-not-real-0005'
const CONSENT_PAGE = 'https://signin.example.com/oauth/authorize?client_id=x&request_uri=urn%3Areq-1'
const MADE_UP = new RegExp([FAKE_GRANT, FAKE_KEY_D, FAKE_MODEL_KEY, FAKE_DISCORD_LINE, FAKE_CODE, FAKE_STATE].join('|'))
const SIGN_IN = { 'x-sm-door': 'sign-in' }
const LOOKED_UP = 'did:plc:lookeduplookeduplookedup'

const keysDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-colibri-routes-keys-')))
const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-colibri-routes-repo-')))
const secrets = { discordTokenFile: path.join(keysDir, 'token'), modelKeyFile: path.join(keysDir, 'key') }
fs.writeFileSync(secrets.discordTokenFile, `${FAKE_DISCORD_LINE}\n`, { mode: 0o600 })
fs.writeFileSync(secrets.modelKeyFile, `${FAKE_MODEL_KEY}\n`, { mode: 0o600 })
afterAll(() => { for (const dir of [keysDir, repoDir]) fs.rmSync(dir, { recursive: true, force: true }) })

interface StubChild { signals: string[]; say(event: LauncherGrantEvent): void; end(code: number | null): void }
let calls: string[]
let live: boolean
let responses: string[]
let children: StubChild[]
let revokeAnswer: { code: number | null; events: LauncherGrantEvent[] }
/** What a look-up of a handle comes to, every look-up that was made, and the clock its allowance runs on. */
let lookUpAnswer: HandleAnswer
let lookUps: [string, { plcUrl?: string }][]
let clock: number
const paths = doorAgentPaths(DATA_DIR, 'h_pi_one')
const files = colibriSecretFiles(DATA_DIR, 'h_pi_one')
/** As the launcher's `consent` leaves the two files. */
const signedIn = (): void => {
  fs.writeFileSync(files.grantFile, `${FAKE_GRANT}\n`, { mode: 0o600 })
  fs.writeFileSync(files.dpopFile, `${JSON.stringify({ kty: 'EC', crv: 'P-256', d: FAKE_KEY_D })}\n`, { mode: 0o600 })
}

const launcher: DoorLauncher = {
  command: () => ({ node: '/fake/node', cli: '/fake/cli.ts' }),
  nodeProblem: () => undefined,
  dryRun: async () => { calls.push('dryRun'); return { code: 0, output: 'RESULT: ready to start.\n' } },
  start: async (o) => {
    calls.push('start')
    live = true
    fs.mkdirSync(o.stateDir, { recursive: true })
    fs.writeFileSync(path.join(o.stateDir, 'run.json'), JSON.stringify({ pid: 4242, project: 'smlab-fake0000', policyHash: 'x', startedAt: '2026-11-16T12:00:00.000Z' }))
  },
  stop: async () => { calls.push('stop'); live = false; return { ok: true, output: '' } },
  alive: () => live,
  consent(o) {
    calls.push('consent')
    let done: (code: number | null) => void = () => {}
    let over = false
    const child: StubChild = { signals: [], say: (event) => { if (!over) o.onEvent(event) }, end: (code) => { over = true; done(code) } }
    children.push(child)
    const ended = new Promise<number | null>((resolve) => { done = resolve })
    // A line the real child could never print, with made-up secrets in it: only its word may get through.
    o.onEvent({ event: 'url', url: CONSENT_PAGE, code: FAKE_CODE, state: FAKE_STATE } as LauncherGrantEvent)
    return { ended, kill(signal) { if (over) return; child.signals.push(signal); child.say({ event: 'failed', code: 'interrupted' }); child.end(1) } }
  },
  revoke: async (o) => { calls.push(o.local ? 'revoke --local' : 'revoke'); return revokeAnswer },
}

beforeEach(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const storage = new Storage(DATA_DIR)
  calls = []; responses = []; children = []
  live = false
  revokeAnswer = { code: 0, events: [{ event: 'revoked' }] }
  lookUpAnswer = { ok: true, did: LOOKED_UP, handle: 'name.example.com' }
  lookUps = []
  clock = 0
  const harness = { list: () => [], get: () => undefined, nameTaken: () => false }
  state.services = {
    harness,
    doorAgents: new DoorAgentService({
      storage, audit: new AuditService(storage), dataDir: DATA_DIR, launcher, repoRoot: repoDir,
      nameTaken: harness.nameTaken, now: () => new Date('2026-11-16T12:00:00Z'),
      lookUp: { handle: async (typed, o) => { lookUps.push([typed, o]); return lookUpAnswer }, now: () => clock },
    }),
  }
  vi.stubEnv(COLIBRI_SWITCH, '1')
})
afterEach(() => { vi.unstubAllEnvs() })

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
// A response body is read loosely here: each test says what it expects of it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any
async function call(file: string, method: string, id: string | undefined, body?: unknown, headers: Record<string, string> = SIGN_IN): Promise<{ status: number; json: Body; text: string }> {
  const mod = (await import(/* @vite-ignore */ file)) as Record<string, Handler>
  const init = method === 'GET' ? { headers } : { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) }
  const res = await mod[method](new Request('http://localhost:4100/api/x', init), { params: Promise.resolve((id ? { id } : {}) as Record<string, string>) })
  const text = await res.text()
  responses.push(text)
  return { status: res.status, json: text ? JSON.parse(text) : undefined, text }
}
const CONSENT = './[id]/door/consent/route.ts'
const REVOKE = './[id]/door/revoke/route.ts'
const VIEW = './[id]/door/colibri/route.ts'
const LOOKUP = './[id]/door/lookup/route.ts'
const lookUp = (handle: unknown, headers: Record<string, string> = SIGN_IN) => call(LOOKUP, 'POST', 'h_pi_one', { handle }, headers)
const create = (surface?: string, name = 'pi-one', headers: Record<string, string> = surface === 'colibri' ? SIGN_IN : {}) => call('./door/route.ts', 'POST', undefined, { name, ...(surface ? { surface } : {}) }, headers)
const save = (rules: unknown, id = 'h_pi_one', s: unknown = { modelKeyFile: secrets.modelKeyFile }) => call('./[id]/door/rules/route.ts', 'PUT', id, { rules, secrets: s, version: 1 }, {})
const filled = async (): Promise<void> => { await create('colibri'); expect((await save(COLIBRI_RULES)).status).toBe(200) }
const auditLines = (): string => { try { return fs.readFileSync(path.join(DATA_DIR, 'audit.jsonl'), 'utf8') } catch { return '' } }

describe('making an agent on Colibri', () => {
  it('the create route takes surface: colibri, and the agent is listed on Colibri', async () => {
    const made = await create('colibri')
    expect([made.status, made.json]).toEqual([201, { id: 'h_pi_one', name: 'pi-one', runtime: 'pi', surface: 'colibri' }])
    expect((await call('./route.ts', 'GET', undefined)).json.find((h: Body) => h.id === 'h_pi_one')).toMatchObject({ platform: 'colibri', status: 'stopped' })
  })

  it('without the header, or from another origin, a Colibri agent is not made and nothing is written', async () => {
    for (const headers of [{}, { 'x-sm-door': '1' }, { ...SIGN_IN, origin: 'http://localhost:5199', host: 'localhost:4100' }, { ...SIGN_IN, 'sec-fetch-site': 'same-site' }] as Record<string, string>[]) {
      const r = await create('colibri', 'pi-one', headers)
      expect([r.status, r.json], JSON.stringify(headers)).toEqual([403, { error: 'This request did not come from a Swarm Map page' }])
    }
    // As a page on another port would send it: a body that needs no preflight.
    const plain = await call('./door/route.ts', 'POST', undefined, { name: 'pi-one', surface: 'colibri' }, { 'content-type': 'text/plain' })
    expect(plain.status).toBe(403)
    expect(fs.existsSync(paths.dir)).toBe(false)
    expect(auditLines()).toBe('')
  })

  it('a Discord agent is made as before, with no header: surface left out, or named', async () => {
    expect((await create(undefined)).json).toEqual({ id: 'h_pi_one', name: 'pi-one', runtime: 'pi' })
    const named = await create('discord', 'pi-two', {})
    expect([named.status, named.json]).toEqual([201, { id: 'h_pi_two', name: 'pi-two', runtime: 'pi', surface: 'discord' }])
  })

  it('says which surfaces it makes agents on, for the form that makes one: both with the switch on, Discord alone with it off or set to anything but 1', async () => {
    expect((await call('./door/route.ts', 'GET', undefined, undefined, {})).json).toEqual({ surfaces: ['discord', 'colibri'] })
    for (const value of ['', '0', 'true', 'on']) {
      vi.stubEnv(COLIBRI_SWITCH, value)
      expect((await call('./door/route.ts', 'GET', undefined, undefined, {})).json, value).toEqual({ surfaces: ['discord'] })
    }
  })

  it('refuses a surface it has no door for', async () => {
    const r = await create('matrix', 'pi-one', SIGN_IN)
    expect([r.status, r.json.error]).toEqual([400, 'Swarm Map has no door for "matrix". Only: discord, colibri'])
  })
})

describe('the view of an agent on Colibri', () => {
  it('holds the rules, whether a sign-in is stored, how a sign-in stands and the room, and no path to the two files and no command', async () => {
    await filled()
    const before = await call(VIEW, 'GET', 'h_pi_one')
    expect(before.status).toBe(200)
    expect(before.json.colibri).toEqual({ signIn: { stored: false }, consent: { state: 'none', signedIn: false }, room: null })
    expect(before.json.record.rules.colibri.space).toBe(COLIBRI_RULES.colibri.space)
    expect(before.json.problems.secrets).toEqual(['Sign in as the bot first: no sign-in is stored for this agent. Start a sign-in here, signed in as the bot account, then start again'])
    expect(Object.keys(before.json.supervisor)).toEqual(['command'])
    signedIn()
    const after = await call(VIEW, 'GET', 'h_pi_one')
    expect(after.json.colibri.signIn).toEqual({ stored: true })
    for (const text of [before.text, after.text]) {
      expect(text).not.toContain(files.dir)
      expect(text).not.toMatch(/SMLAB_COLIBRI_(GRANT|DPOP)_FILE=/)
    }
  })

  it('is not for an agent on Discord, whose own view is unchanged', async () => {
    await create(undefined)
    await save(DISCORD_RULES, 'h_pi_one', secrets)
    const r = await call(VIEW, 'GET', 'h_pi_one')
    expect([r.status, r.json.error]).toEqual([409, 'This agent is on Discord. It is read with view'])
    expect((await call('./[id]/door/route.ts', 'GET', 'h_pi_one')).status).toBe(200)
  })
})

describe('signing in as the bot', () => {
  it('POST starts it and answers with the address of the consent page; GET says how it stands; once the launcher has stored the grant it is stored and the address is gone', async () => {
    await filled()
    const started = await call(CONSENT, 'POST', 'h_pi_one')
    expect([started.status, started.json]).toEqual([202, { state: 'waiting', url: CONSENT_PAGE, startedAt: '2026-11-16T12:00:00.000Z', signedIn: false }])
    expect((await call(CONSENT, 'GET', 'h_pi_one', undefined, {})).json).toEqual(started.json)
    expect((await call(VIEW, 'GET', 'h_pi_one')).json.colibri.consent).toEqual(started.json)
    signedIn()
    children[0].say({ event: 'stored' })
    children[0].end(0)
    await expect.poll(async () => (await call(CONSENT, 'GET', 'h_pi_one', undefined, {})).json.state).toBe('stored')
    const done = await call(CONSENT, 'GET', 'h_pi_one', undefined, {})
    expect(done.json).toEqual({ state: 'stored', startedAt: '2026-11-16T12:00:00.000Z', endedAt: '2026-11-16T12:00:00.000Z', signedIn: true })
    // Signed in, it starts and stops through the routes every door agent has.
    expect((await call('./[id]/start/route.ts', 'POST', 'h_pi_one', undefined, {})).json).toEqual({ ok: true, by: 'page' })
    expect((await call('./[id]/stop/route.ts', 'POST', 'h_pi_one', undefined, {})).status).toBe(200)
  })

  it('a sign-in that failed says so with the launcher\'s word and what to do next', async () => {
    await filled()
    await call(CONSENT, 'POST', 'h_pi_one')
    children[0].say({ event: 'failed', code: 'wrong-account' })
    children[0].end(1)
    await expect.poll(async () => (await call(CONSENT, 'GET', 'h_pi_one', undefined, {})).json.state).toBe('failed')
    expect((await call(CONSENT, 'GET', 'h_pi_one', undefined, {})).json).toMatchObject({ code: 'wrong-account', guidance: CONSENT_GUIDANCE['wrong-account'] })
  })

  it('DELETE cancels it: the child is stopped, and it is cancelled', async () => {
    await filled()
    await call(CONSENT, 'POST', 'h_pi_one')
    const r = await call(CONSENT, 'DELETE', 'h_pi_one')
    expect([r.status, r.json.state, r.json.url]).toEqual([200, 'cancelled', undefined])
    expect(children[0].signals).toEqual(['SIGTERM'])
  })

  it('a second POST while one is under way is refused, and so is a start', async () => {
    await filled()
    await call(CONSENT, 'POST', 'h_pi_one')
    expect((await call(CONSENT, 'POST', 'h_pi_one')).status).toBe(409)
    expect((await call('./[id]/start/route.ts', 'POST', 'h_pi_one', undefined, {})).status).toBe(409)
    expect(calls).toEqual(['consent'])
  })

  it('is refused while the door runs', async () => {
    await filled()
    signedIn()
    await call('./[id]/start/route.ts', 'POST', 'h_pi_one', undefined, {})
    const r = await call(CONSENT, 'POST', 'h_pi_one')
    expect([r.status, r.json.error]).toEqual([409, 'Not started. Stop the agent first: its door is running on the sign-in that is stored'])
  })
})

describe('signing the bot out', () => {
  it('POST runs the launcher\'s revoke and says revoked; the agent can then be removed', async () => {
    await filled()
    signedIn()
    const kept = await call('./[id]/route.ts', 'DELETE', 'h_pi_one', undefined, {})
    expect([kept.status, kept.json.details]).toEqual([409, undefined])
    expect(kept.json.error).toContain('Sign the bot out first, then remove the agent')
    // As the launcher's revoke leaves it.
    fs.rmSync(files.grantFile)
    const out = await call(REVOKE, 'POST', 'h_pi_one')
    expect([out.status, out.json]).toEqual([200, { outcome: 'revoked', signedIn: false }])
    expect(calls).toEqual(['revoke'])
    expect((await call('./[id]/route.ts', 'DELETE', 'h_pi_one', undefined, {})).json).toEqual({ removed: true })
    expect(fs.existsSync(paths.dir)).toBe(false)
  })

  it('a revoke that fails answers 409 with its word and what to do next, and offers local clearing only for damaged files', async () => {
    await filled()
    signedIn()
    revokeAnswer = { code: 1, events: [{ event: 'failed', code: 'not-confirmed' }] }
    const unreachable = await call(REVOKE, 'POST', 'h_pi_one')
    expect([unreachable.status, unreachable.json]).toEqual([409, { error: REVOKE_GUIDANCE['not-confirmed'], outcome: 'failed', code: 'not-confirmed', guidance: REVOKE_GUIDANCE['not-confirmed'], localClearing: false, signedIn: true }])
    revokeAnswer = { code: 1, events: [{ event: 'failed', code: 'key-unreadable' }] }
    expect((await call(REVOKE, 'POST', 'h_pi_one')).json).toMatchObject({ code: 'key-unreadable', localClearing: true })
    expect(calls).toEqual(['revoke', 'revoke'])
  })

  it('clears the files on this machine only when the body asks for exactly that', async () => {
    await filled()
    signedIn()
    revokeAnswer = { code: 0, events: [{ event: 'cleared' }] }
    for (const body of [{ local: 'true' }, { local: 1 }, { local: false }, {}]) await call(REVOKE, 'POST', 'h_pi_one', body)
    expect(calls).toEqual(['revoke', 'revoke', 'revoke', 'revoke'])
    fs.rmSync(files.grantFile); fs.rmSync(files.dpopFile)
    const cleared = await call(REVOKE, 'POST', 'h_pi_one', { local: true })
    expect(cleared.status).toBe(200)
    expect(cleared.json.outcome).toBe('cleared')
    expect(cleared.json.note).toMatch(/was not ended at the bot account's server/)
    expect(calls[calls.length - 1]).toBe('revoke --local')
  })
})

describe('looking a handle up', () => {
  it('answers with the account id and the handle as it was checked, and nothing else the look-up held', async () => {
    await filled()
    const before = auditLines()
    lookUpAnswer = { ok: true, did: LOOKED_UP, handle: 'name.example.com', note: 'REMOTE-TEXT-not-for-the-page', document: { service: [] } } as HandleAnswer
    const r = await lookUp('@Name.Example.com')
    expect([r.status, r.json]).toEqual([200, { account: LOOKED_UP, handle: 'name.example.com' }])
    expect(lookUps).toEqual([['@Name.Example.com', { plcUrl: undefined }]])
    // Nothing is saved, and nothing is written down.
    expect(auditLines()).toBe(before)
    expect((await call(VIEW, 'GET', 'h_pi_one')).json.record.rules.colibri.did).toBe(COLIBRI_RULES.colibri.did)
  })

  it('reads the account at the directory the agent\'s own record names', async () => {
    await create('colibri')
    expect((await save({ ...COLIBRI_RULES, colibri: { ...COLIBRI_RULES.colibri, plcUrl: 'https://directory.example.org' } })).status).toBe(200)
    await lookUp('name.example.com')
    expect(lookUps).toEqual([['name.example.com', { plcUrl: 'https://directory.example.org' }]])
  })

  it.each(HANDLE_REFUSALS)('a handle refused with "%s" is one plain sentence, and nothing else', async (why) => {
    await filled()
    lookUpAnswer = { ok: false, why, note: 'REMOTE-TEXT-not-for-the-page' } as HandleAnswer
    const r = await lookUp('name.example.com')
    expect([r.status, r.json]).toEqual([422, { error: LOOK_UP_GUIDANCE[why] }])
    expect(LOOK_UP_GUIDANCE[why]).toMatch(/^[A-Z][^\n]{20,160}\.$/)
  })

  it('a look-up that breaks is the same plain sentence as an account that could not be read', async () => {
    await filled()
    state.services.doorAgents = new DoorAgentService({
      storage: new Storage(DATA_DIR), audit: new AuditService(new Storage(DATA_DIR)), dataDir: DATA_DIR, launcher, repoRoot: repoDir, nameTaken: () => false,
      lookUp: { handle: async () => { throw new Error('REMOTE-TEXT-not-for-the-page at /a/path') } },
    })
    const r = await lookUp('name.example.com')
    expect([r.status, r.json]).toEqual([422, { error: LOOK_UP_GUIDANCE['not-read'] }])
  })

  it('asks nothing for what is not a handle: an account id, an address in numbers, a link, a name with a path, and no text at all', async () => {
    await filled()
    for (const typed of [COLIBRI_RULES.colibri.did, '127.0.0.1', 'localhost', 'https://name.example.com', 'name.example.com/xrpc', 'name.example.com:8080', 'user@name.example.com', '', 5, null, undefined, ['name.example.com'], { handle: 'name.example.com' }, 'n'.repeat(4000)]) {
      const r = await lookUp(typed)
      expect([JSON.stringify(typed)?.slice(0, 40), r.status, r.json]).toEqual([JSON.stringify(typed)?.slice(0, 40), 422, { error: LOOK_UP_GUIDANCE['not-a-handle'] }])
    }
    // A body that is no JSON object is the same.
    const mod = (await import(/* @vite-ignore */ LOOKUP)) as Record<string, Handler>
    const res = await mod.POST(new Request('http://localhost:4100/api/x', { method: 'POST', headers: SIGN_IN, body: 'handle=name.example.com' }), { params: Promise.resolve({ id: 'h_pi_one' }) })
    expect([res.status, await res.json()]).toEqual([422, { error: LOOK_UP_GUIDANCE['not-a-handle'] }])
    expect(lookUps).toEqual([])
  })

  it('lets one person look up a few in a row and then says to wait; time gives one more, and what was no handle cost nothing', async () => {
    await filled()
    for (let i = 0; i < 20; i++) expect((await lookUp('not a handle')).status).toBe(422)
    for (let i = 0; i < LOOK_UPS_AT_ONCE; i++) expect((await lookUp(`name${i}.example.com`)).status, String(i)).toBe(200)
    const r = await lookUp('one-more.example.com')
    expect([r.status, r.json]).toEqual([429, { error: LOOK_UP_GUIDANCE['too-many'] }])
    expect((await lookUp('one-more.example.com')).status).toBe(429)
    expect(lookUps).toHaveLength(LOOK_UPS_AT_ONCE)
    clock += LOOK_UP_EVERY_MS
    expect((await lookUp('one-more.example.com')).status).toBe(200)
    expect((await lookUp('one-more.example.com')).status).toBe(429)
    // A refused handle costs as much as one that was taken.
    clock += LOOK_UP_EVERY_MS * 100
    lookUpAnswer = { ok: false, why: 'no-account' }
    for (let i = 0; i < LOOK_UPS_AT_ONCE; i++) expect((await lookUp(`name${i}.example.com`)).status).toBe(422)
    expect((await lookUp('one-more.example.com')).status).toBe(429)
  })

  it('counts each signed-in person on their own', async () => {
    await filled()
    const as = (name: string) => ({ ...SIGN_IN, 'x-sm-actor-id': name, 'x-sm-actor-name': name, 'x-sm-actor-role': 'admin' })
    for (let i = 0; i < LOOK_UPS_AT_ONCE; i++) expect((await lookUp('name.example.com', as('ada'))).status).toBe(200)
    expect((await lookUp('name.example.com', as('ada'))).status).toBe(429)
    expect((await lookUp('name.example.com', as('grace'))).status).toBe(200)
  })

  it('counts by the account, not by the name it shows: two accounts with one name are counted apart, and one account under two names is counted once', async () => {
    await filled()
    const as = (id: string, name: string) => ({ ...SIGN_IN, 'x-sm-actor-id': id, 'x-sm-actor-name': name, 'x-sm-actor-role': 'admin' })
    for (let i = 0; i < LOOK_UPS_AT_ONCE; i++) expect((await lookUp('name.example.com', as('acct_one', 'Ada'))).status).toBe(200)
    expect((await lookUp('name.example.com', as('acct_one', 'Ada'))).status).toBe(429)
    expect((await lookUp('name.example.com', as('acct_two', 'Ada'))).status).toBe(200)
    // A new name does not give the first account a new allowance.
    expect((await lookUp('name.example.com', as('acct_one', 'Grace'))).status).toBe(429)
    // The shared operator token is one person, however many pages use it.
    const operator = { ...SIGN_IN, 'x-sm-actor-id': 'operator', 'x-sm-actor-name': 'operator', 'x-sm-actor-role': 'owner' }
    for (let i = 0; i < LOOK_UPS_AT_ONCE; i++) expect((await lookUp('name.example.com', operator)).status).toBe(200)
    expect((await lookUp('name.example.com', operator)).status).toBe(429)
  })

  it('is not for an agent whose id is not one, or is not listed', async () => {
    await filled()
    expect((await call(LOOKUP, 'POST', '../etc', { handle: 'name.example.com' })).status).toBe(400)
    expect((await call(LOOKUP, 'POST', 'h_nobody', { handle: 'name.example.com' })).status).toBe(404)
    expect(lookUps).toEqual([])
  })
})

describe('a request that did not come from a Swarm Map page', () => {
  const CHANGING: [string, string, unknown?][] = [[CONSENT, 'POST'], [CONSENT, 'DELETE'], [REVOKE, 'POST'], [LOOKUP, 'POST', { handle: 'name.example.com' }]]

  it.each(CHANGING)('%s %s without the header is refused, and nothing is run', async (file, method, body) => {
    await filled()
    signedIn()
    for (const headers of [{}, { 'x-sm-door': '1' }, { 'x-sm-doors': 'sign-in' }, { 'x-sm-sign-out': 'everywhere' }] as Record<string, string>[]) {
      const r = await call(file, method, 'h_pi_one', body, headers)
      expect([r.status, r.json], JSON.stringify(headers)).toEqual([403, { error: 'This request did not come from a Swarm Map page' }])
    }
    expect([calls, lookUps]).toEqual([[], []])
    expect(auditLines()).not.toMatch(/sign-in|sign-out/)
  })

  it.each(CHANGING)('%s %s from another port of this machine is refused even with the header, and nothing is run', async (file, method, body) => {
    await filled()
    signedIn()
    for (const origin of ['http://localhost:5199', 'http://127.0.0.1:4100', 'https://localhost:4101', 'http://evil.example.com', 'null', 'not an origin']) {
      const r = await call(file, method, 'h_pi_one', body, { ...SIGN_IN, origin, host: 'localhost:4100' })
      expect(r.status, origin).toBe(403)
    }
    for (const site of ['same-site', 'cross-site']) {
      expect((await call(file, method, 'h_pi_one', body, { ...SIGN_IN, 'sec-fetch-site': site })).status, site).toBe(403)
    }
    expect([calls, lookUps]).toEqual([[], []])
  })

  it('a request from the page\'s own origin goes through, with or without an Origin header', async () => {
    await filled()
    expect((await call(CONSENT, 'POST', 'h_pi_one', undefined, { ...SIGN_IN, origin: 'http://localhost:4100', host: 'localhost:4100', 'sec-fetch-site': 'same-origin' })).status).toBe(202)
    expect((await call(CONSENT, 'DELETE', 'h_pi_one', undefined, { ...SIGN_IN, origin: 'http://LOCALHOST:4100', host: 'localhost:4100' })).status).toBe(200)
    expect((await call(CONSENT, 'POST', 'h_pi_one', undefined, SIGN_IN)).status).toBe(202)
  })

  it('reading how a sign-in stands needs no header', async () => {
    await filled()
    expect((await call(CONSENT, 'GET', 'h_pi_one', undefined, {})).status).toBe(200)
    expect((await call(VIEW, 'GET', 'h_pi_one', undefined, {})).status).toBe(200)
  })
})

describe('with the switch off', () => {
  it('no Colibri agent is made, in one plain sentence', async () => {
    vi.stubEnv(COLIBRI_SWITCH, '')
    const r = await create('colibri')
    expect([r.status, r.json]).toEqual([400, { error: COLIBRI_NOT_OFFERED }])
    expect(fs.existsSync(paths.dir)).toBe(false)
  })

  it('every new route answers 409 for a Colibri agent that is on disk, says only that Colibri is off, and runs nothing', async () => {
    await filled()
    signedIn()
    vi.stubEnv(COLIBRI_SWITCH, '')
    const before = auditLines()
    for (const [file, method, body] of [[VIEW, 'GET'], [CONSENT, 'GET'], [CONSENT, 'POST'], [CONSENT, 'DELETE'], [REVOKE, 'POST'], [REVOKE, 'POST', { local: true }], [LOOKUP, 'POST', { handle: 'name.example.com' }], [LOOKUP, 'POST', { handle: 'not a handle' }]] as [string, string, unknown?][]) {
      const r = await call(file, method, 'h_pi_one', body)
      expect([r.status, r.json], `${method} ${file}`).toEqual([409, { error: COLIBRI_OFF }])
    }
    expect([calls, lookUps]).toEqual([[], []])
    expect(auditLines()).toBe(before)
  })

  it.each(['', '1'])('the new routes are not for a Discord agent, with the switch "%s"', async (value) => {
    vi.stubEnv(COLIBRI_SWITCH, value)
    await create(undefined)
    await save(DISCORD_RULES, 'h_pi_one', secrets)
    for (const [file, method] of [[VIEW, 'GET'], [CONSENT, 'GET'], [CONSENT, 'POST'], [CONSENT, 'DELETE'], [REVOKE, 'POST']]) {
      expect((await call(file, method, 'h_pi_one')).status, `${method} ${file}`).toBe(409)
    }
    expect((await lookUp('name.example.com')).status).toBe(409)
    expect([calls, lookUps]).toEqual([[], []])
  })
})

describe('secrets', () => {
  it('no response and no audit line holds the grant, the key, a code, a state, the model key or a path to the two files', async () => {
    await filled()
    await call(VIEW, 'GET', 'h_pi_one')
    await call(CONSENT, 'POST', 'h_pi_one')
    await call(CONSENT, 'GET', 'h_pi_one')
    await call(CONSENT, 'DELETE', 'h_pi_one')
    await call(CONSENT, 'POST', 'h_pi_one')
    signedIn()
    children[1].say({ event: 'stored', grant: FAKE_GRANT } as LauncherGrantEvent)
    children[1].end(0)
    await expect.poll(async () => (await call(CONSENT, 'GET', 'h_pi_one')).json.state).toBe('stored')
    await call(VIEW, 'GET', 'h_pi_one')
    await call('./[id]/start/route.ts', 'POST', 'h_pi_one', undefined, {})
    await call(REVOKE, 'POST', 'h_pi_one')
    await call('./[id]/stop/route.ts', 'POST', 'h_pi_one', undefined, {})
    await call('./[id]/route.ts', 'DELETE', 'h_pi_one', undefined, {})
    revokeAnswer = { code: 1, events: [{ event: 'failed', code: 'grant-unreadable' }] }
    await call(REVOKE, 'POST', 'h_pi_one')
    revokeAnswer = { code: 0, events: [{ event: 'cleared' }] }
    await call(REVOKE, 'POST', 'h_pi_one', { local: true })
    await call(VIEW, 'GET', 'h_pi_one')
    expect(responses.length).toBeGreaterThan(14)
    const audit = auditLines()
    expect(audit).toMatch(/door:sign-in/)
    expect(audit).toMatch(/door:sign-out/)
    for (const text of [...responses, audit]) {
      expect(text).not.toMatch(MADE_UP)
      expect(text).not.toContain(files.dir)
    }
    // An audit line of a sign-in or a sign-out holds the action, who, the agent and words: nothing else.
    for (const line of audit.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => /sign-(in|out)/.test(l.what))) {
      expect(Object.keys(line.meta).sort().join(',')).toMatch(/^(code,)?outcome$/)
      expect(String(line.meta.outcome)).toMatch(/^[a-z-]+$/)
      expect(JSON.stringify(line)).not.toContain(CONSENT_PAGE)
    }
    // The address is in a response only while the sign-in waits.
    expect(responses.filter((t) => t.includes(CONSENT_PAGE)).every((t) => t.includes('"waiting"'))).toBe(true)
  })
})

describe('authorisation comes before any of it', () => {
  const TOKEN = 'made up for this test'
  const req = (p: string, method: string) => new NextRequest(new URL(`http://localhost:4100${p}`), { method, headers: SIGN_IN })

  it.each([
    ['GET', '/api/harnesses/h_pi_one/door/colibri'],
    ['GET', '/api/harnesses/h_pi_one/door/consent'],
    ['POST', '/api/harnesses/h_pi_one/door/consent'],
    ['DELETE', '/api/harnesses/h_pi_one/door/consent'],
    ['POST', '/api/harnesses/h_pi_one/door/revoke'],
    ['POST', '/api/harnesses/h_pi_one/door/lookup'],
  ])('%s %s needs the operator session', async (method, p) => {
    process.env.HSM_OPERATOR_TOKEN = TOKEN
    try { expect((await proxy(req(p, method))).status).toBe(401) } finally { delete process.env.HSM_OPERATOR_TOKEN }
    expect((await proxy(req(p, method))).status).toBe(503)
  })
})
