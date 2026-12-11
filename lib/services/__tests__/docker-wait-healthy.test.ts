// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// waitHealthy polls `docker inspect` through the non-blocking execFile and
// waits between polls on a timer, so these tests answer execFile and drive
// the clock with fake timers.
const exec = vi.hoisted(() => ({ fn: vi.fn(), sync: vi.fn() }))
vi.mock('child_process', async (orig) => ({ ...(await orig<typeof import('child_process')>()), execFile: exec.fn, execFileSync: exec.sync }))

import { DockerService } from '../docker'

describe('DockerService.waitHealthy', () => {
  beforeEach(() => {
    exec.fn.mockReset()
    exec.sync.mockReset()
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

  /** Answer each `docker inspect` with `answer()`: a string is stdout, an Error a failed call. */
  const answerWith = (answer: () => string | Error) => {
    exec.fn.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: Error | null, out: string) => void) => {
      const r = answer()
      void Promise.resolve().then(() => (r instanceof Error ? cb(r, '') : cb(null, r)))
      return { unref: vi.fn(), kill: vi.fn(), stdout: { unref: vi.fn() }, stderr: { unref: vi.fn() }, stdin: { end: vi.fn() } }
    })
  }
  const inspectReturns = (...outs: string[]) => {
    let i = 0
    answerWith(() => outs[Math.min(i++, outs.length - 1)])
  }
  /** Run the wait to its end on the fake clock. */
  const settle = async <T,>(p: Promise<T>): Promise<T> => {
    let out: { v: T } | undefined
    void p.then((v) => { out = { v } })
    while (!out) await vi.advanceTimersByTimeAsync(500)
    return out.v
  }

  it('true once healthy and running', async () => {
    inspectReturns('starting|true', 'healthy|true')
    expect(await settle(new DockerService().waitHealthy('gluetun-private', 5000))).toBe(true)
    expect(exec.sync).not.toHaveBeenCalled()
  })

  it('false at once for a missing container or no healthcheck', async () => {
    answerWith(() => new Error('no such container'))
    expect(await settle(new DockerService().waitHealthy('gluetun-private', 60000))).toBe(false)
    expect(Date.now()).toBeLessThan(2000)
    inspectReturns('none|true')
    expect(await settle(new DockerService().waitHealthy('gluetun-private', 60000))).toBe(false)
    expect(Date.now()).toBeLessThan(2000)
  })

  it('false (before the timeout) for a container that stays down', async () => {
    inspectReturns('unhealthy|false')
    expect(await settle(new DockerService().waitHealthy('gluetun-private', 90000))).toBe(false)
    expect(Date.now()).toBeLessThan(30000)
  })

  it('waits between polls on a timer, so the event loop stays free', async () => {
    inspectReturns('starting|true')
    let done = false
    void new DockerService().waitHealthy('gluetun-private', 10000).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(5000)
    // Three polls in five seconds: one at once, then one every two seconds.
    expect(exec.fn).toHaveBeenCalledTimes(3)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(6000)
    expect(done).toBe(true)
  })
})
