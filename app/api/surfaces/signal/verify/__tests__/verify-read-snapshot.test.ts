// @vitest-environment node
//
// The signal verify route runs `docker restart` itself, not through
// DockerService, so it is the route that drops DockerService's read snapshot.
// Docker, fetch and the clock are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  order: [] as string[],
  failRestart: false,
  invalidateReads: vi.fn(),
}))

vi.mock('child_process', () => {
  type Done = (err: Error | null, out?: { stdout: string; stderr: string }) => void
  const execFile = vi.fn((_cmd: string, args: string[], _opts: unknown, done: Done) => {
    if (args[0] === 'restart') {
      h.order.push('restart')
      if (h.failRestart) return done(new Error('restart timed out'))
    } else if (args.includes('verify')) {
      h.order.push('verify')
    } else if (args.includes('updateProfile')) {
      h.order.push('updateProfile')
    }
    done(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

vi.mock('@/lib/services', () => ({
  services: { docker: { invalidateReads: h.invalidateReads } },
}))

import { POST } from '../route'

const PHONE = '+15550001111'

function post(): Request {
  return new Request('http://localhost/api/surfaces/signal/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: PHONE, code: '123456' }),
  })
}

describe('signal verify route: docker read snapshot', () => {
  beforeEach(() => {
    h.order = []
    h.failRestart = false
    h.invalidateReads.mockReset()
    h.invalidateReads.mockImplementation(() => { h.order.push('invalidate') })
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => {
      h.order.push('poll')
      return { json: async () => ({ result: [{ number: PHONE }] }) }
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function run() {
    const pending = POST(post())
    await vi.advanceTimersByTimeAsync(2000)
    const res = await pending
    expect(await res.json()).toEqual({ success: true, pinSet: false })
  }

  it('is dropped after the daemon restarts and before it is polled', async () => {
    await run()
    expect(h.order).toEqual(['verify', 'restart', 'invalidate', 'poll', 'updateProfile'])
  })

  it('is dropped when the restart fails', async () => {
    h.failRestart = true
    await run()
    expect(h.order).toEqual(['verify', 'restart', 'invalidate', 'poll', 'updateProfile'])
  })
})
