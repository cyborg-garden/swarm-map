// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DockerService, STATS_MAX_STALE_MS, STATS_READ_TIMEOUT_MS } from '../docker'

// Container stats are read in the background only. These tests run the real
// DockerService over a counting fake of the `docker` CLI. The fake of the
// async `execFile` holds every call open until the test settles it, so a test
// decides when a stats read returns; the fake of `execFileSync` counts any
// blocking spawn, and there must be none.
const mockExecFileSync = vi.hoisted(() => vi.fn())
const mockSpawn = vi.hoisted(() => vi.fn())
const mockExecFile = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({
  default: { execFileSync: mockExecFileSync, spawn: mockSpawn, execFile: mockExecFile },
  execFileSync: mockExecFileSync,
  spawn: mockSpawn,
  execFile: mockExecFile,
}))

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
  let failAsync: boolean
  /** Every `docker` argv the code started without blocking, joined. */
  let asyncCalls: string[]
  /** Stats reads that have started and not yet returned. */
  let pending: Array<{ finish: () => void; child: FakeChild }>
  let unhandled: ReturnType<typeof vi.fn<(reason: unknown) => void>>

  /** Let every read that has started return, and the service take its result. */
  const settle = async () => {
    for (const p of pending.splice(0)) p.finish()
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statsOutput = statsLine('hermes-gamma', '1.50%', '512MiB') + '\n'
    failAsync = false
    asyncCalls = []
    pending = []
    mockExecFile.mockImplementation((
      cmd: string,
      args: string[],
      _opts: unknown,
      done: (err: Error | null, stdout: string, stderr: string) => void,
    ): FakeChild => {
      asyncCalls.push([cmd, ...args].join(' '))
      // The answer is fixed when docker is asked, and handed over when the test says.
      const answer: string | Error = failAsync ? new Error('Cannot connect to the Docker daemon') : statsOutput
      const pipe = () => ({ unref: vi.fn(), destroy: vi.fn() })
      const child: FakeChild = { unref: vi.fn(), kill: vi.fn(), stdout: pipe(), stderr: pipe() }
      pending.push({
        child,
        finish: () => (answer instanceof Error ? done(answer, '', '') : done(null, answer, '')),
      })
      return child
    })
    unhandled = vi.fn<(reason: unknown) => void>()
    process.on('unhandledRejection', unhandled)
    docker = new DockerService()
  })

  afterEach(() => {
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    // No test here may spawn `docker` in a way that blocks.
    expect(mockExecFileSync).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('the first call returns no stats at once and the numbers follow the background read', async () => {
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toEqual(['docker stats --no-stream --format {{json .}}'])

    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toHaveLength(1)
  })

  it('stats inside the TTL are shared without asking Docker again', async () => {
    docker.getAllContainerStats()
    await settle()
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    for (let i = 0; i < 10; i++) docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(1)
  })

  it('expired stats come back at once and the new numbers appear afterwards', async () => {
    docker.getAllContainerStats()
    await settle()

    statsOutput = statsLine('hermes-gamma', '42.00%', '1.5GiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    // The reader that finds them expired still gets the last numbers.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toHaveLength(2)
    // So does every reader until the read returns.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })

    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 42, memMiB: 1536 } })
    expect(asyncCalls).toHaveLength(2)
  })

  it('one read runs at a time, however many readers find the stats expired', async () => {
    for (let i = 0; i < 5; i++) docker.getAllContainerStats()
    expect(pending).toHaveLength(1)
    await settle()

    vi.advanceTimersByTime(STATS_TTL_MS)
    for (let i = 0; i < 5; i++) docker.getAllContainerStats()
    expect(pending).toHaveLength(1)
    expect(asyncCalls).toHaveLength(2)
  })

  it('the numbers are stamped when the read returns, not when it starts', async () => {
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
    docker.getAllContainerStats()
    await settle()
    expect(Object.keys(docker.getAllContainerStats()).sort()).toEqual(['hermes-delta', 'hermes-gamma'])

    statsOutput = statsLine('hermes-gamma', '1%', '100MiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1, memMiB: 100 } })
  })

  it('stats older than the age limit are not shown', async () => {
    docker.getAllContainerStats()
    await settle()

    vi.advanceTimersByTime(STATS_MAX_STALE_MS - 1)
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    await settle()

    vi.advanceTimersByTime(STATS_MAX_STALE_MS)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(pending).toHaveLength(1)
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
  })

  it('stats stamped later than the clock reads now are not shown', async () => {
    docker.getAllContainerStats()
    await settle()
    vi.setSystemTime(Date.now() - 60 * 60 * 1000)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toHaveLength(2)
  })

  it('invalidateReads() leaves the stats and a read in flight alone', async () => {
    docker.getAllContainerStats()
    await settle()
    docker.invalidateReads()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toHaveLength(1)

    statsOutput = statsLine('hermes-gamma', '9%', '64MiB') + '\n'
    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    docker.invalidateReads()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 9, memMiB: 64 } })
  })

  it('a failing read is contained, held for the TTL as no stats, and a later one can start', async () => {
    docker.getAllContainerStats()
    await settle()

    failAsync = true
    vi.advanceTimersByTime(STATS_TTL_MS)
    expect(() => docker.getAllContainerStats()).not.toThrow()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({})

    // A dead daemon is not asked again inside the TTL.
    vi.advanceTimersByTime(STATS_TTL_MS - 1)
    docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(2)

    failAsync = false
    vi.advanceTimersByTime(1)
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toHaveLength(3)
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
  })

  it('output that is not stats lines gives no stats and does not throw', async () => {
    statsOutput = 'not json\n{"Name":"hermes-gamma","CPUPerc":"3%","MemUsage":"2048KiB / 1GiB"}\n'
    docker.getAllContainerStats()
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 3, memMiB: 2 } })
  })

  it('a hung read is over at its time limit, and a later one can start', async () => {
    docker.getAllContainerStats()
    await settle()

    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    // The child is never finished: its callback never runs.
    const [hung] = pending.splice(0)

    await vi.advanceTimersByTimeAsync(STATS_READ_TIMEOUT_MS - 1)
    expect(hung.child.kill).not.toHaveBeenCalled()
    // Readers are still answered at once, and no second read starts beside the hung one.
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
    expect(asyncCalls).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(hung.child.kill).toHaveBeenCalledTimes(1)
    expect(hung.child.stdout.destroy).toHaveBeenCalledTimes(1)
    expect(hung.child.stderr.destroy).toHaveBeenCalledTimes(1)
    // The read ended as a failed one: no stats, held for the TTL.
    expect(docker.getAllContainerStats()).toEqual({})
    expect(asyncCalls).toHaveLength(2)

    vi.advanceTimersByTime(STATS_TTL_MS)
    docker.getAllContainerStats()
    expect(asyncCalls).toHaveLength(3)

    // The first child reporting back late changes nothing.
    statsOutput = statsLine('hermes-gamma', '7%', '70MiB') + '\n'
    hung.finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(docker.getAllContainerStats()).toEqual({})
    await settle()
    expect(docker.getAllContainerStats()).toEqual({ 'hermes-gamma': { cpu: 1.5, memMiB: 512 } })
  })

  it('nothing a read starts can hold the process open', async () => {
    docker.getAllContainerStats()
    const { child } = pending[0]
    expect(child.unref).toHaveBeenCalledTimes(1)
    expect(child.stdout.unref).toHaveBeenCalledTimes(1)
    expect(child.stderr.unref).toHaveBeenCalledTimes(1)
    // The only timer is the time limit, and it is unref'd.
    expect(vi.getTimerCount()).toBe(1)
    await settle()
    expect(vi.getTimerCount()).toBe(0)
  })
})
