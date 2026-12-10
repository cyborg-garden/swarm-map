// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { FleetDrift } from '@/lib/services/drift'

// The sweep itself is faked: these tests are about how often the route runs
// it. The store files the route keys on live in a temp DATA_DIR.
const fleetDrift = vi.hoisted(() => vi.fn())
vi.mock('@/lib/services/drift', () => ({ fleetDrift }))
vi.mock('@/lib/services', () => ({
  services: {
    config: { getSettings: () => ({ dataDir: '/nonexistent', useLocalBuild: false }) },
    harness: { list: () => [] },
    docker: {},
  },
}))

const answer = (n: number): FleetDrift => ({ checkedAt: n, agents: [] })

describe('GET /api/fleet/drift', () => {
  let dir: string
  let GET: () => Promise<Response>
  let cacheModule: typeof import('@/lib/services/fleet-drift-cache')

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-drift-route-'))
    vi.stubEnv('DATA_DIR', dir)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    vi.resetModules()
    fleetDrift.mockReset()
    let n = 0
    fleetDrift.mockImplementation(async () => answer(++n))
    cacheModule = await import('@/lib/services/fleet-drift-cache')
    ;({ GET } = await import('./route'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const body = async () => (await GET()).json()

  it('runs one sweep for many requests inside the window', async () => {
    expect(await body()).toEqual(answer(1))
    vi.advanceTimersByTime(cacheModule.FLEET_DRIFT_TTL_MS - 1)
    for (let i = 0; i < 10; i++) expect(await body()).toEqual(answer(1))
    expect(fleetDrift).toHaveBeenCalledTimes(1)
  })

  it('runs a new sweep once the window has passed', async () => {
    await body()
    vi.advanceTimersByTime(cacheModule.FLEET_DRIFT_TTL_MS)
    expect(await body()).toEqual(answer(2))
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it('keeps the window under the 60 second poll, counted from the start of a slow sweep', async () => {
    let finish!: (v: FleetDrift) => void
    fleetDrift.mockImplementationOnce(() => new Promise<FleetDrift>((resolve) => { finish = resolve }))
    const first = GET()
    vi.advanceTimersByTime(30_000)
    finish(answer(1))
    expect(await (await first).json()).toEqual(answer(1))
    // The same tab polls again 60 seconds after its first request.
    vi.advanceTimersByTime(30_000)
    await body()
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it('shares one sweep between requests that arrive while it runs', async () => {
    let finish!: (v: FleetDrift) => void
    fleetDrift.mockImplementationOnce(() => new Promise<FleetDrift>((resolve) => { finish = resolve }))
    const pending = Array.from({ length: 20 }, () => GET())
    finish(answer(7))
    for (const res of await Promise.all(pending)) expect(await res.json()).toEqual(answer(7))
    expect(fleetDrift).toHaveBeenCalledTimes(1)
  })

  it('does not keep a sweep that throws', async () => {
    fleetDrift.mockImplementationOnce(async () => { throw new Error('docker is gone') })
    const failed = await GET()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'docker is gone' })

    const next = await GET()
    expect(next.status).toBe(200)
    expect(await next.json()).toEqual(answer(1))
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it('gives every waiting request the failure, then sweeps again', async () => {
    let fail!: (e: Error) => void
    fleetDrift.mockImplementationOnce(() => new Promise<FleetDrift>((_, reject) => { fail = reject }))
    const pending = [GET(), GET()]
    fail(new Error('boom'))
    for (const res of await Promise.all(pending)) expect(res.status).toBe(500)
    expect((await GET()).status).toBe(200)
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it('sweeps again after a change to container state', async () => {
    const { DockerService } = await import('@/lib/services/docker')
    await body()
    new DockerService().invalidateReads()
    expect(await body()).toEqual(answer(2))
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it('does not keep a sweep that was running when container state changed', async () => {
    let finish!: (v: FleetDrift) => void
    fleetDrift.mockImplementationOnce(() => new Promise<FleetDrift>((resolve) => { finish = resolve }))
    const before = GET()
    cacheModule.invalidateFleetDrift()
    // A request after the change does not wait on the sweep from before it.
    expect(await (await GET()).json()).toEqual(answer(1))
    finish(answer(100))
    expect(await (await before).json()).toEqual(answer(100))
    expect(await body()).toEqual(answer(1))
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })

  it.each(['harnesses.json', 'settings.json'])('sweeps again after %s is saved', async (name) => {
    fs.writeFileSync(path.join(dir, name), '[]')
    await body()
    await body()
    expect(fleetDrift).toHaveBeenCalledTimes(1)
    fs.writeFileSync(path.join(dir, name), '[{}]')
    expect(await body()).toEqual(answer(2))
    expect(fleetDrift).toHaveBeenCalledTimes(2)
  })
})
