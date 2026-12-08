// @vitest-environment node
/**
 * What the server does with a damaged store file, above the Storage class.
 *
 * Start-up survives it: every step that reads the store reports the failure
 * and lets the server come up, so one bad file cannot keep the server down.
 * A route that reads the file answers 500 with the message that names it.
 *
 * The store is a scratch folder, the home folder is pointed at it too, and the
 * operator token step is a stub, so nothing outside the scratch folder is
 * read or written. Timers are fake, so no scheduled sweep runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Storage, StoreCorruptError } from '../storage'
import { ConfigService } from '../config'

const state = vi.hoisted(() => ({ services: {} as Record<string, unknown> }))
vi.mock('@/lib/services', () => ({ services: new Proxy({}, { get: (_t, name) => state.services[String(name)] }) }))
vi.mock('@/lib/services/operator-token', () => ({ ensureOperatorToken: () => ({ status: 'present', source: 'env' }) }))

const TRUNCATED = '{\n  "hermesDir": "/nowhere",\n  "defaultIm'
let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-damaged-store-'))
  for (const name of ['settings.json', 'harnesses.json']) fs.writeFileSync(path.join(dir, name), TRUNCATED)
  const storage = new Storage(dir)
  state.services = {
    storage,
    config: new ConfigService(storage),
    harness: { list: () => storage.read('harnesses.json', []) },
    doorAgents: { list: () => [] },
  }
  vi.spyOn(os, 'homedir').mockReturnValue(dir)
  vi.stubEnv('NEXT_RUNTIME', 'nodejs')
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  const flags = globalThis as Record<string, unknown>
  for (const key of Object.keys(flags)) if (/^__hsm.*SchedulerStarted$/.test(key)) delete flags[key]
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('a damaged settings.json and harnesses.json', () => {
  it('are really unreadable through the services this test wires', () => {
    const services = state.services as { config: ConfigService; harness: { list(): unknown } }
    expect(() => services.config.getSettings()).toThrow(StoreCorruptError)
    expect(() => services.harness.list()).toThrow(StoreCorruptError)
  })

  it('do not stop the server from starting, and are left as they are', async () => {
    const { register } = await import('@/instrumentation')
    await expect(register()).resolves.toBeUndefined()
    for (const name of ['settings.json', 'harnesses.json']) {
      expect(fs.readFileSync(path.join(dir, name), 'utf-8')).toBe(TRUNCATED)
    }
  })

  it('answer GET /api/settings with a 500 that names the file', async () => {
    const { GET } = await import('@/app/api/settings/route')
    const res = await GET()
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toContain('settings.json is damaged')
    expect(body.error).toContain('settings.json.corrupt-1')
  })

  it('answer GET /api/harnesses with a 500 that names the file', async () => {
    const { GET } = await import('@/app/api/harnesses/route')
    const res = await GET()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('harnesses.json is damaged')
  })
})
