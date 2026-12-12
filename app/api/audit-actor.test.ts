// @vitest-environment node
/**
 * The audit log names the person whose request caused an entry: the account's
 * name, or `operator` for the shared token. One route per service family,
 * against the real service and a real audit file.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const holder = vi.hoisted(() => ({ svc: {} as Record<string, unknown> }))
vi.mock('@/lib/services', () => ({ services: holder.svc }))
vi.mock('@/lib/services/docker')

import { POST as addKey } from './keys/route'
import { POST as createDoor } from './harnesses/door/route'
import { POST as stopHarness } from './harnesses/[id]/stop/route'
import { POST as startHarness } from './harnesses/[id]/start/route'
import { PUT as setModelAutoUpdate } from './settings/model-auto-update/route'
import { KeysService } from '@/lib/services/keys'
import { HarnessService } from '@/lib/services/harness'
import { DockerService } from '@/lib/services/docker'
import { DoorAgentService } from '@/lib/services/door-agents'
import { ConfigService } from '@/lib/services/config'
import { AuditService } from '@/lib/services/audit'
import { Storage } from '@/lib/services/storage'
import type { Harness } from '@/lib/types'
import { applyIdentityHeaders, OPERATOR_IDENTITY, type Identity } from '@/lib/auth/identity'

const ROWAN: Identity = { id: 'acct_bbbbbbbbbbbb', name: 'Rowan', role: 'admin', kind: 'account' }

class StubHarness extends HarnessService {
  get(id: string): Harness {
    return { id, name: id.replace(/^h_/, ''), runtime: 'hermes', serviceName: `hermes-${id.replace(/^h_/, '')}`, composeFile: path.join(dir, 'compose', id.replace(/^h_/, ''), 'docker-compose.yml') } as Harness
  }
}

let dir: string
let home: string
let prevHome: string | undefined

function as(identity: Identity | null, url: string, body: unknown): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (identity) applyIdentityHeaders(headers, identity)
  return new Request(url, { method: 'POST', headers, body: JSON.stringify(body) })
}
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const audited = () =>
  fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { who: string; what: string })
const whoDid = (what: string) => audited().filter((e) => e.what === what).map((e) => e.who)

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-audit-actor-'))
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-audit-actor-home-'))
  prevHome = process.env.HOME
  process.env.HOME = home
  const storage = new Storage(dir)
  const audit = new AuditService(storage)
  const config = new ConfigService(storage)
  const harness = new StubHarness(storage, new DockerService(), audit, config)
  holder.svc.audit = audit
  holder.svc.config = config
  holder.svc.keys = new KeysService(storage, audit)
  holder.svc.harness = harness
  holder.svc.doorAgents = new DoorAgentService({
    storage, audit, dataDir: dir, launcher: {} as never, repoRoot: dir, nameTaken: () => false,
  })
})
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
})

describe('audit entries name the signed-in person', () => {
  it('keys: adding a key', async () => {
    await addKey(as(ROWAN, 'http://x/api/keys', { provider: 'openai', value: 'test-value-0000000000000001' }))
    await addKey(as(OPERATOR_IDENTITY, 'http://x/api/keys', { provider: 'openai', value: 'test-value-0000000000000002' }))
    expect(whoDid('key:add')).toEqual(['Rowan', 'operator'])
  })

  it('harness lifecycle: stop and start', async () => {
    await stopHarness(as(ROWAN, 'http://x', {}), params('h_alpha'))
    await startHarness(as(OPERATOR_IDENTITY, 'http://x', {}), params('h_alpha'))
    expect(whoDid('stop')).toEqual(['Rowan'])
    expect(whoDid('start')).toEqual(['operator'])
  })

  it('door agents: making one', async () => {
    const res = await createDoor(as(ROWAN, 'http://x/api/harnesses/door', { name: 'pi-one' }))
    expect(res.status).toBe(201)
    expect(whoDid('door:create')).toEqual(['Rowan'])
  })

  it('settings: the model update policy', async () => {
    const req = as(ROWAN, 'http://x/api/settings/model-auto-update', { enabled: true, mode: 'notify' })
    const res = await setModelAutoUpdate(new Request(req, { method: 'PUT' }))
    expect(res.status).toBe(200)
    expect(whoDid('settings:model-auto-update')).toEqual(['Rowan'])
  })

  it('a handler reached without the gate records unknown, never a real-looking name', async () => {
    await addKey(as(null, 'http://x/api/keys', { provider: 'openai', value: 'test-value-0000000000000003' }))
    expect(whoDid('key:add')).toEqual(['unknown'])
  })
})
