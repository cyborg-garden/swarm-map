// @vitest-environment node
/**
 * A door agent on Discord answers the same bytes as before the routes for a
 * Colibri agent were added, with SWARM_MAP_COLIBRI off and with it on.
 *
 * The stored snapshot was written by running this file against the services
 * and routes as they were before that change (it uses nothing newer), so a
 * difference here is a difference from then. The launcher is a stub, the data
 * folder is this file's scratch folder, and the two "secret" files hold
 * made-up text.
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DATA_DIR } from '@/lib/services/data-dir'
import { Storage } from '@/lib/services/storage'
import { AuditService } from '@/lib/services/audit'
import { DoorAgentService } from '@/lib/services/door-agents'
import type { DoorLauncher } from '@/lib/services/door-launcher'

const state = vi.hoisted(() => ({ services: {} as Record<string, unknown> }))
vi.mock('@/lib/services', () => ({ services: new Proxy({}, { get: (_t, name) => state.services[String(name)] }) }))

const RULES = {
  agentId: 'pi-one',
  persona: { name: 'Pi', description: 'Answers questions.' },
  discord: {
    guildId: '100000000000000000', channelId: '100000000000000001', adminUserIds: ['100000000000000002'],
    allowedUserIds: [], allowedRoleIds: [], anyoneInChannel: false, mentionRequired: true,
    bots: 'none', allowedBotIds: [], botLoopLimit: 4, readAllMessages: false,
  },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}
const keysDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-discord-unchanged-keys-')))
const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-discord-unchanged-repo-')))
const secrets = { discordTokenFile: path.join(keysDir, 'token'), modelKeyFile: path.join(keysDir, 'key') }
fs.writeFileSync(secrets.discordTokenFile, 'FAKE-TOKEN-VALUE-1\n', { mode: 0o600 })
fs.writeFileSync(secrets.modelKeyFile, 'FAKE-KEY-VALUE-22\n', { mode: 0o600 })
afterAll(() => { for (const dir of [keysDir, repoDir]) fs.rmSync(dir, { recursive: true, force: true }) })
afterEach(() => { vi.unstubAllEnvs() })

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

/** Make a Discord door agent, fill it in, and walk every route it has. Every status and body, as text. */
async function walk(): Promise<string[]> {
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const storage = new Storage(DATA_DIR)
  let live = false
  const launcher: DoorLauncher = {
    command: () => ({ node: '/fake/node', cli: '/fake/cli.ts' }),
    nodeProblem: () => undefined,
    dryRun: async () => ({ code: 0, output: 'RESULT: ready to start.\n' }),
    start: async (o) => {
      live = true
      fs.mkdirSync(o.stateDir, { recursive: true })
      fs.writeFileSync(path.join(o.stateDir, 'run.json'), JSON.stringify({ pid: 4242, project: 'smlab-fake0000', policyHash: 'x', startedAt: '2026-11-16T12:00:00.000Z' }))
    },
    stop: async () => { live = false; return { ok: true, output: '' } },
    alive: () => live,
  }
  const harness = { list: () => [], get: () => undefined, nameTaken: () => false }
  state.services = {
    harness,
    doorAgents: new DoorAgentService({ storage, audit: new AuditService(storage), dataDir: DATA_DIR, launcher, repoRoot: repoDir, nameTaken: harness.nameTaken, now: () => new Date('2026-11-16T12:00:00Z') }),
  }
  const answers: string[] = []
  const call = async (file: string, method: string, id: string | undefined, body?: unknown): Promise<void> => {
    const mod = (await import(/* @vite-ignore */ file)) as Record<string, Handler>
    const init = method === 'GET' ? undefined : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }
    const res = await mod[method](new Request('http://localhost/api/x', init), { params: Promise.resolve((id ? { id } : {}) as Record<string, string>) })
    answers.push(`${method} ${file} ${res.status} ${await res.text()}`.split(DATA_DIR).join('<data>').split(keysDir).join('<keys>'))
  }
  await call('./door/route.ts', 'POST', undefined, { name: 'pi-one', description: 'Answers questions.' })
  await call('./door/route.ts', 'POST', undefined, { name: 'pi-one' })
  await call('./[id]/door/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/door/rules/route.ts', 'PUT', 'h_pi_one', { rules: RULES, secrets, version: 1 })
  await call('./[id]/door/rules/route.ts', 'PUT', 'h_pi_one', { rules: { ...RULES, budget: { monthlyUsd: -1 } }, secrets, version: 2 })
  await call('./route.ts', 'GET', undefined)
  await call('./[id]/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/door/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/start/route.ts', 'POST', 'h_pi_one')
  await call('./[id]/start/route.ts', 'POST', 'h_pi_one')
  await call('./[id]/door/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/usage/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/door/receipts/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/door/memory/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/logs/route.ts', 'GET', 'h_pi_one')
  await call('./[id]/stop/route.ts', 'POST', 'h_pi_one')
  await call('./[id]/route.ts', 'DELETE', 'h_pi_one')
  await call('./[id]/door/route.ts', 'GET', 'h_pi_one')
  // What was kept on disk for it along the way is part of what must not change.
  answers.push(`audit ${fs.readFileSync(path.join(DATA_DIR, 'audit.jsonl'), 'utf8').replace(/"(ts|at|when|time)":"?[^",}]+"?/g, '"$1":"<when>"').replace(/"id":"[^"]+"/g, '"id":"<id>"')}`)
  return answers
}

describe('a door agent on Discord, through its routes', () => {
  it('answers what it answered before Colibri agents could be signed in from the dashboard, with the switch off', async () => {
    vi.stubEnv('SWARM_MAP_COLIBRI', '')
    expect(await walk()).toMatchSnapshot()
  })

  it('answers the same with the switch on', async () => {
    vi.stubEnv('SWARM_MAP_COLIBRI', '')
    const off = await walk()
    vi.stubEnv('SWARM_MAP_COLIBRI', '1')
    const on = await walk()
    expect(on).toEqual(off)
  })
})
