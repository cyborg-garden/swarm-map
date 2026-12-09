// @vitest-environment node
//
// The signal deploy route runs `docker compose up -d --build` itself, not
// through DockerService, so it is the route that drops DockerService's read
// snapshot. Docker, the home directory, fetch and the clock are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const h = vi.hoisted(() => ({
  home: '',
  order: [] as string[],
  failUp: false,
  invalidateReads: vi.fn(),
}))

vi.mock('child_process', () => {
  const execSync = vi.fn((cmd: string) => {
    h.order.push(cmd.startsWith('docker ps') ? 'ps' : cmd.startsWith('docker rm') ? 'rm' : 'other')
    return Buffer.from('')
  })
  const execFileSync = vi.fn((_cmd: string, args: string[] = []) => {
    if (args.includes('up')) {
      h.order.push('up')
      if (h.failUp) throw new Error('build failed')
    }
    return Buffer.from('')
  })
  return { default: { execSync, execFileSync }, execSync, execFileSync }
})

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const homedir = () => h.home
  return { ...actual, homedir, default: { ...actual, homedir } }
})

vi.mock('@/lib/services', () => ({
  services: { docker: { invalidateReads: h.invalidateReads } },
}))

import { POST } from './route'

describe('signal deploy route: docker read snapshot', () => {
  beforeEach(() => {
    h.home = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-deploy-home-'))
    h.order = []
    h.failUp = false
    h.invalidateReads.mockReset()
    h.invalidateReads.mockImplementation(() => { h.order.push('invalidate') })
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => {
      h.order.push('health')
      return { ok: true }
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    fs.rmSync(h.home, { recursive: true, force: true })
  })

  it('is dropped after the daemon starts and before its health is polled', async () => {
    const pending = POST()
    await vi.advanceTimersByTimeAsync(3000)
    const res = await pending
    expect(await res.json()).toEqual({ status: 'started', healthy: true })

    // Everything the route wrote went under the fake home.
    expect(fs.existsSync(path.join(h.home, '.hermes-swarm', 'docker-compose.signal.yml'))).toBe(true)

    const up = h.order.indexOf('up')
    expect(up).toBeGreaterThanOrEqual(0)
    expect(h.order[up + 1]).toBe('invalidate')
    expect(h.order.indexOf('health')).toBeGreaterThan(up + 1)
  })

  it('is dropped when the daemon fails to start', async () => {
    h.failUp = true
    const res = await POST()
    expect(res.status).toBe(500)
    expect(h.order.slice(h.order.indexOf('up'))).toEqual(['up', 'invalidate'])
  })
})
