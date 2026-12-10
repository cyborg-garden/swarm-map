// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DockerService, STATS_MAX_STALE_MS, STATS_READ_TIMEOUT_MS } from '../docker'

// Container stats are read in the background whenever numbers are held, and
// by one blocking read when none are. These tests run the real DockerService
// over a counting fake of the `docker` CLI. The fake of the async `execFile`
// holds every call open until the test settles it, so a test decides when a
// background read returns; the fake of `execFileSync` counts every blocking
// spawn, and each test says how many it allows.
const mockExecFileSync = vi.hoisted(() => vi.fn())
const mockSpawn = vi.hoisted(() => vi.fn())
const mockExecFile = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({
  default: { execFileSync: mockExecFileSync, spawn: mockSpawn, execFile: mockExecFile },
  execFileSync: mockExecFileSync,
  spawn: mockSpawn,
  execFile: mockExecFile,
}))

const STATS_ARGV = 'docker stats --no-stream --format {{json .}}'
const STATS_TTL_MS = (DockerService as unknown as { STATS_CACHE_TTL_MS: number }).STATS_CACHE_TTL_MS

type FakeChild = {
  unref: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  stdout: { unref: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }
  stderr: { unref: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }
}

const statsLine = (name: string, cpu: string, mem: string) =>
  JSON.stringify({ Name: name, CPUPerc: cpu, MemUsage: `${mem} / 8GiB` })

describe('DockerService container stats', () => {
  let docker: DockerService
  /** What the fake engine prints for `docker stats`. */
  let statsOutput: string
  /** Set to make every stats read fail the way a dead daemon does. */
  let failing: boolean
  /** Every `docker` argv the code started without blocking, joined. */
  let asyncCalls: string[]
  /** Every `docker` argv the code started with a blocking spawn, joined. */
  let syncCalls: string[]
  /** Blocking spawns the test in progress allows; checked after each test. */
  let syncAllowed: number
  /** Every timer set while a test runs. */
  let timers: Array<{ unref: ReturnType<typeof vi.fn> }>
  /** Background stats reads that have started and not yet returned. */
  let pending: Array<{ finish: () => void; child: FakeChild }>
  let unhandled: ReturnType<typeof vi.fn<(reason: unknown) => void>>

  /** Hold numbers the way a process that has been up for a while does: by the one blocking read. */
  const warm = () => {
    docker.getAllContainerStats()
    expect(syncCalls).toEqual([STATS_ARGV])
    expect(asyncCalls).toEqual([])
  }

  /** Let every background read that has started return, and the service take its result. */
  const settle = async () => {
    for (const p of pending.splice(0)) p.finish()
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statsOutput = statsLine('hermes-gamma', '1.50%', '512MiB') + '\n'
    failing = false
    asyncCalls = []
    syncCalls = []
    syncAllowed = 1
    pending = []
    mockExecFileSync.mockImplementation((cmd: string, args: string[]) => {
      syncCalls.push([cmd, ...args].join(' '))
      if (failing) throw new Error('Cannot connect to the Docker daemon')
      return Buffer.from(statsOutput)
    })
    mockExecFile.mockImplementation((
      cmd: string,
      args: string[],
      _opts: unknown,
      done: (err: Error | null, stdout: string, stderr: string) => void,
    ): FakeChild => {
      asyncCalls.push([cmd, ...args].join(' '))
      // The answer is fixed when docker is asked, and handed over when the test says.
      const answer: string | Error = failing ? new Error('Cannot connect to the Docker daemon') : statsOutput
      const pipe = () => ({ unref: vi.fn(), destroy: vi.fn() })
      const child: FakeChild = { unref: vi.fn(), kill: vi.fn(), stdout: pipe(), stderr: pipe() }
      pending.push({
        child,
        finish: () => (answer instanceof Error ? done(answer, '', '') : done(null, answer, '')),
      })
      return child
    })
    // Keep every timer the code sets, with its unref() counted.
    timers = []
    const setFakeTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = setFakeTimeout(...args)
      const unref = vi.spyOn(timer, 'unref')
      timers.push({ unref: unref as unknown as ReturnType<typeof vi.fn> })
      return timer
    }) as typeof setTimeout)
    unhandled = vi.fn<(reason: unknown) => void>()
    process.on('unhandledRejection', unhandled)
    docker = new DockerService()
  })

  afterEach(() => {
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    // A blocking spawn happens only where a test says one may.
    expect(syncCalls.length).toBeLessThanOrEqual(syncAllowed)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('the first call reads the stats itself, once, and returns them', () => {
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(syncCalls).toEqual([STATS_ARGV])
    expect(asyncCalls).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stats inside the TTL are shared without asking Docker again', () => {
    warm()
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    for (let i = 0; i < 10; i++) docker.getAllContainerStats()
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls).toEqual([])
  })

  it('expired stats come back at once with no blocking spawn, and the new numbers appear afterwards', async () => {
    warm()

    statsOutput = statsLine('hermes-gamma', '42.00%', '1.5GiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    // The reader that finds them expired still gets the last numbers.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toEqual([STATS_ARGV])
    // So does every reader until the read returns.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })

    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 42, memMiB: 1536 } })
    expect(asyncCalls).toHaveLength(1)
    expect(syncCalls).toHaveLength(1)
  })

  it('a reader that keeps polling never blocks after the first call', async () => {
    warm()
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(5000)
      expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
      await settle()
    }
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls.length).toBeGreaterThan(10)
  })

  it('one read runs at a time, however many readers find the stats expired', async () => {
    warm()
    vi.advanceTimersByTime(STATS_TTL_MS)
    for (let i = 0; i < 5; i++) docker.getAllContainerStats()
    expect(pending).toHaveLength(1)
    await settle()

    vi.advanceTimersByTime(STATS_TTL_MS)
    for (let i = 0; i < 5; i++) docker.getAllContainerStats()
    expect(pending).toHaveLength(1)
    expect(asyncCalls).toHaveLength(2)
    expect(syncCalls).toHaveLength(1)
  })

  it('the numbers are stamped when the read returns, not when it starts', async () => {
    warm()
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    await settle()
    // One ms short of the TTL after the read started; the read has just returned.
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(1)
  })

  it('a container gone from the next read is gone from the stats', async () => {
    statsOutput = [statsLine('hermes-gamma', '1%', '100MiB'), statsLine('hermes-delta', '2%', '200MiB')].join('\n') + '\n'
    warm()
    expect(Object.keys(docker.getAllContainerStats()).sort()).toEqual(['hermes-delta', 'hermes-gamma'])

    statsOutput = statsLine('hermes-gamma', '1%', '100MiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1, memMiB: 100 } })
  })

  it('stats at the age limit are not shown: the reader reads new ones itself', async () => {
    syncAllowed = 2
    warm()

    vi.advanceTimersByTime(STATS_MAX_STALE_MS - 1)
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    await settle()
    expect(syncCalls).toHaveLength(1)

    statsOutput = statsLine('hermes-gamma', '8%', '80MiB') + '\n'
    vi.advanceTimersByTime(STATS_MAX_STALE_MS)
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 8, memMiB: 80 } })
    expect(syncCalls).toHaveLength(2)
    expect(pending).toHaveLength(0)
    // The numbers it read are held like any others.
    docker.getAllContainerStats()
    expect(syncCalls).toHaveLength(2)
  })

  it('a reader past the age limit while a read is in flight gets no stats and starts nothing', async () => {
    warm()
    vi.advanceTimersByTime(STATS_MAX_STALE_MS - 1)
    docker.getAllContainerStats()
    expect(pending).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls).toHaveLength(1)

    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(syncCalls).toHaveLength(1)
  })

  it('stats stamped later than the clock reads now are not shown', () => {
    syncAllowed = 2
    warm()
    statsOutput = statsLine('hermes-gamma', '8%', '80MiB') + '\n'
    vi.setSystemTime(Date.now() - 60 * 60 * 1000)
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 8, memMiB: 80 } })
    expect(syncCalls).toHaveLength(2)
    expect(asyncCalls).toEqual([])
  })

  it('invalidateReads() leaves the stats and a read in flight alone', async () => {
    warm()
    docker.invalidateReads()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls).toEqual([])

    statsOutput = statsLine('hermes-gamma', '9%', '64MiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    docker.invalidateReads()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 9, memMiB: 64 } })
  })

  it('a failing first read is contained and held for the TTL as no stats', async () => {
    failing = true
    expect(docker.getAllContainerStats()).toEqual({})
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls).toEqual([])

    // The retry runs in the background: a dead daemon blocks one reader, once.
    failing = false
    vi.advanceTimersByTime(1)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(syncCalls).toHaveLength(1)
    expect(asyncCalls).toHaveLength(1)
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
  })

  it('a failing background read is contained, held for the TTL as no stats, and a later one can start', async () => {
    warm()

    failing = true
    vi.advanceTimersByTime(STATS_TTL_MS)
    expect(() => docker.getAllContainerStats()).not.toThrow()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({})

    // A dead daemon is not asked again inside the TTL.
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(1)

    failing = false
    vi.advanceTimersByTime(1)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toHaveLength(2)
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(syncCalls).toHaveLength(1)
  })

  it('output that is not stats lines gives no stats and does not throw', () => {
    statsOutput = 'not json\n{"Name":"hermes-gamma","CPUPerc":"3%","MemUsage":"2048KiB / 1GiB"}\n'
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 3, memMiB: 2 } })
  })

  it('a hung read is over at its time limit, and a later one can start', async () => {
    warm()

    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    // The child is never finished: its callback never runs.
    const [hung] = pending.splice(0)

    await vi.advanceTimersByTimeAsync(STATS_READ_TIMEOUT_MS - 1)
    expect(hung.child.kill).not.toHaveBeenCalled()
    // Readers are still answered at once, and no second read starts beside the hung one.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(hung.child.kill).toHaveBeenCalledTimes(1)
    expect(hung.child.stdout.destroy).toHaveBeenCalledTimes(1)
    expect(hung.child.stderr.destroy).toHaveBeenCalledTimes(1)
    // The read ended as a failed one: no stats, held for the TTL.
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toHaveLength(1)

    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(2)

    // The first child reporting back late changes nothing.
    hung.finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(docker.getAllContainerStats()).toEqual({})
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(syncCalls).toHaveLength(1)
  })

  it('nothing a background read starts can hold the process open', async () => {
    warm()
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    const { child } = pending[0]
    expect(child.unref).toHaveBeenCalledTimes(1)
    expect(child.stdout.unref).toHaveBeenCalledTimes(1)
    expect(child.stderr.unref).toHaveBeenCalledTimes(1)
    // The only timer is the time limit, and it is unref'd.
    expect(vi.getTimerCount()).toBe(1)
    expect(timers).toHaveLength(1)
    expect(timers[0].unref).toHaveBeenCalledTimes(1)
    await settle()
    // It is cleared once the read returns.
    expect(vi.getTimerCount()).toBe(0)
  })
})
