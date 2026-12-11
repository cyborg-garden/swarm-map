// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DockerService, READ_SNAPSHOT_TTL_MS, READ_SNAPSHOT_MAX_STALE_MS, READ_REFRESH_CONCURRENCY } from '../docker'
import { HarnessService } from '../harness'
import { Storage } from '../storage'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import { isRestarting, clearRestarting } from '../restart-tracker'

// The discovery reads (docker version, compose ls, compose ps) are shared for
// READ_SNAPSHOT_TTL_MS. These tests run the real DockerService and the real
// HarnessService over a counting fake of the `docker` CLI: the fake holds the
// one agent container's state, and every spawn is recorded.
//
// A read older than the TTL is refreshed in the background through the async
// `execFile`. The fake of it holds every call open until the test settles
// it, so a test decides when a background read returns.
const mockExecFileSync = vi.hoisted(() => vi.fn())
const mockSpawn = vi.hoisted(() => vi.fn())
const mockExecFile = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({
  default: { execFileSync: mockExecFileSync, spawn: mockSpawn, execFile: mockExecFile },
  execFileSync: mockExecFileSync,
  spawn: mockSpawn,
  execFile: mockExecFile,
}))

describe('DockerService read snapshot', () => {
  let tmpDir: string
  let composeFile: string
  let docker: DockerService
  let service: HarnessService
  let storage: Storage

  /** What the fake engine says the agent's container is doing. */
  let containerState: string
  /** Every `docker` argv the code spawned synchronously, joined. */
  let calls: string[]
  /** Set to make the next state-changing command fail the way docker does. */
  let failMutations: boolean

  /** Every `docker` argv the code started without blocking, joined. */
  let asyncCalls: string[]
  /** Background reads that have started and not yet returned. */
  let pending: Array<{ line: string; finish: () => void; child: FakeChild }>
  /** The most background reads that were open at one moment. */
  let maxOpen: number
  /** Set to make every background read fail the way a dead daemon does. */
  let failAsync: boolean
  /** Set to make every non-blocking state-changing command fail. */
  let failAsyncMutations: boolean

  type FakeChild = {
    unref: ReturnType<typeof vi.fn>
    kill: ReturnType<typeof vi.fn>
    stdout: { unref: ReturnType<typeof vi.fn> }
    stderr: { unref: ReturnType<typeof vi.fn> }
  }

  const count = (needle: string) => calls.filter((c) => c.includes(needle)).length
  const asyncCount = (needle: string) => asyncCalls.filter((c) => c.includes(needle)).length
  /** Let every background read that has started return, and the refresh take its result. */
  const settleRefresh = async () => {
    while (pending.length > 0) {
      for (const p of pending.splice(0)) p.finish()
      await vi.advanceTimersByTimeAsync(0)
    }
    await vi.advanceTimersByTimeAsync(0)
  }
  /** Spawns of the three reads one discovery makes. */
  const discoveryReads = () => ({
    version: count('docker version'),
    ls: count('compose ls'),
    ps: count('compose -p'),
  })
  const ONE_DISCOVERY = { version: 1, ls: 1, ps: 1 }
  const TWO_DISCOVERIES = { version: 2, ls: 2, ps: 2 }

  function fakeDocker(cmd: string, args: string[] = []): Buffer {
    calls.push([cmd, ...args].join(' '))
    return dockerAnswer(cmd, args)
  }

  /** The async fake: the answer is fixed when docker is asked, and handed over when the test says. */
  function fakeDockerAsync(
    cmd: string,
    args: string[],
    _opts: unknown,
    done: (err: Error | null, stdout: string, stderr: string) => void,
  ): FakeChild {
    const line = [cmd, ...args].join(' ')
    // Container stats are not part of the read snapshot
    // (docker-stats-refresh.test.ts covers them): a background stats read
    // returns at once and is left out of the counts here.
    if (args[0] === 'stats') {
      done(null, '', '')
      return { unref: vi.fn(), kill: vi.fn(), stdout: { unref: vi.fn() }, stderr: { unref: vi.fn() } }
    }
    // A state-changing command (stop, up, pull, git, ...) runs without
    // blocking too; it answers on the next microtask, from the same fake
    // engine, and is counted with the blocking calls.
    const reading = args[0] === 'version' || args.includes('ls') || args.includes('ps')
    if (!reading) {
      calls.push(line)
      let result: string | Error
      try {
        if (failAsyncMutations) throw new Error('boom')
        result = dockerAnswer(cmd, args).toString()
      } catch (err) {
        result = err as Error
      }
      void Promise.resolve().then(() => (result instanceof Error ? done(result, '', '') : done(null, result, '')))
      return { unref: vi.fn(), kill: vi.fn(), stdout: { unref: vi.fn() }, stderr: { unref: vi.fn() } }
    }
    asyncCalls.push(line)
    let answer: string | Error
    try {
      if (failAsync) throw new Error('Cannot connect to the Docker daemon')
      answer = dockerAnswer(cmd, args).toString()
    } catch (err) {
      answer = err as Error
    }
    const child: FakeChild = { unref: vi.fn(), kill: vi.fn(), stdout: { unref: vi.fn() }, stderr: { unref: vi.fn() } }
    pending.push({
      line,
      child,
      finish: () => (answer instanceof Error ? done(answer, '', '') : done(null, answer, '')),
    })
    maxOpen = Math.max(maxOpen, pending.length)
    return child
  }

  function dockerAnswer(cmd: string, args: string[] = []): Buffer {
    if (cmd !== 'docker') return Buffer.from('')
    if (args[0] === 'version') return Buffer.from('Docker version 27')
    if (args[0] === 'stats') return Buffer.from('')
    if (args[0] === 'compose' && args[1] === 'ls') {
      return Buffer.from(JSON.stringify([{ Name: 'gamma', Status: 'running(1)', ConfigFiles: composeFile }]))
    }
    if (args[0] === 'compose' && args.includes('ps')) {
      return Buffer.from(JSON.stringify({
        Name: 'hermes-gamma',
        Service: 'hermes-gamma',
        State: containerState,
        Status: containerState,
        Publishers: [{ PublishedPort: 8642, TargetPort: 8642 }],
        Labels: `com.docker.compose.project=gamma,com.docker.compose.project.config_files=${composeFile},x=y`,
      }) + '\n')
    }
    if (args[0] === 'compose' && args.includes('stop')) {
      if (failMutations) throw new Error('docker compose stop: timed out')
      containerState = 'exited'
      return Buffer.from('')
    }
    if (args[0] === 'compose' && args.includes('up')) {
      if (failMutations) throw new Error('docker compose up: no such image')
      containerState = 'running'
      return Buffer.from('')
    }
    return Buffer.from('')
  }

  beforeEach(() => {
    vi.clearAllMocks()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-snapshot-'))
    const home = path.join(tmpDir, 'home')
    fs.mkdirSync(home)
    vi.spyOn(os, 'homedir').mockReturnValue(home)

    composeFile = path.join(tmpDir, 'compose', 'gamma', 'docker-compose.yml')
    fs.mkdirSync(path.dirname(composeFile), { recursive: true })
    fs.writeFileSync(composeFile, 'services:\n  hermes-gamma:\n    image: x\n')

    storage = new Storage(tmpDir)
    storage.write('settings.json', { dataDir: tmpDir })
    storage.write('harnesses.json', [{ id: 'h_gamma', name: 'gamma' }])

    containerState = 'running'
    calls = []
    failMutations = false
    asyncCalls = []
    pending = []
    maxOpen = 0
    failAsync = false
    failAsyncMutations = false
    mockExecFileSync.mockImplementation(fakeDocker)
    mockExecFile.mockImplementation(fakeDockerAsync)
    // A detached step: the test decides when it exits, and what it did.
    mockSpawn.mockImplementation(() => ({ unref: vi.fn(), on: vi.fn() }))

    docker = new DockerService()
    service = new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    clearRestarting('h_gamma')
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  /** Fire the exit handlers the Nth detached child registered. */
  const fireExit = (spawnIndex: number, code: number) => {
    const on = mockSpawn.mock.results[spawnIndex].value.on
    const handlers = on.mock.calls.filter((c: unknown[]) => c[0] === 'exit').map((c: unknown[]) => c[1])
    expect(handlers.length).toBeGreaterThan(0)
    for (const h of handlers) (h as (code: number) => void)(code)
  }

  it('ten get() calls inside the TTL spawn one discovery', () => {
    for (let i = 0; i < 10; i++) {
      expect(service.get('h_gamma')?.status).toBe('running')
    }
    expect(discoveryReads()).toEqual(ONE_DISCOVERY)
  })

  it('list() and get() share the snapshot with each other', () => {
    service.list()
    service.get('h_gamma')
    service.composeTarget('h_gamma')
    expect(discoveryReads()).toEqual(ONE_DISCOVERY)
  })

  it('stop() then list() asks Docker again and reports the stopped agent', async () => {
    expect(service.get('h_gamma')?.status).toBe('running')
    await service.stop('h_gamma')
    expect(service.list().find((h) => h.id === 'h_gamma')?.status).toBe('stopped')
    // One discovery for the first get(), which stop() reuses to find its
    // compose target, and one for the list() after it.
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })

  it('start() then list() asks Docker again and reports the running agent', async () => {
    containerState = 'exited'
    expect(service.get('h_gamma')?.status).toBe('stopped')
    await service.start('h_gamma')
    expect(service.get('h_gamma')?.status).toBe('running')
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })

  it('a mutation that throws still drops the snapshot', async () => {
    expect(service.get('h_gamma')?.status).toBe('running')
    failMutations = true
    await expect(service.stop('h_gamma')).rejects.toThrow(/timed out/)
    // The engine may have got part of the way: the next read must be its own.
    containerState = 'exited'
    expect(service.get('h_gamma')?.status).toBe('stopped')
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })

  it.each([
    ['start', (d: DockerService) => d.start('/c.yml', 'svc')],
    ['stop', (d: DockerService) => d.stop('/c.yml', 'svc')],
    ['down', (d: DockerService) => d.down('/c.yml')],
    ['upNoRecreate', (d: DockerService) => d.upNoRecreate('/c.yml', 'proj')],
    ['removeVolume', (d: DockerService) => d.removeVolume('vol')],
    ['runOneShot', (d: DockerService) => d.runOneShot('img', [], 'true')],
    ['pullImage', (d: DockerService) => d.pullImage('img')],
    ['restart quick', (d: DockerService) => d.restart('/c.yml', 'svc', 'quick')],
    ['restart recreate', (d: DockerService) => d.restart('/c.yml', 'svc', 'recreate')],
    ['restart rebuild', (d: DockerService) => d.restart('/c.yml', 'svc', 'rebuild')],
    ['restart purge', (d: DockerService) => d.restart('/c.yml', 'svc', 'purge')],
  ])('%s drops the snapshot, whether it returns or throws', async (_name, mutate) => {
    const reads = () => {
      docker.isAvailable()
      docker.listComposeProjects()
      docker.inspectContainers('gamma')
      docker.listContainers(composeFile)
    }
    const spawned = () => calls.filter((c) => /docker (version|compose ls|compose -p gamma ps|compose -f \S+ ps)/.test(c)).length

    reads()
    reads()
    expect(spawned()).toBe(4)
    // A read while the step is in flight finds the snapshot dropped.
    const step = mutate(docker)
    reads()
    expect(spawned()).toBe(8)
    await step
    // And so does the first read after it.
    reads()
    expect(spawned()).toBe(12)

    // The same again with docker failing every command.
    mockExecFileSync.mockImplementation((cmd: string, args: string[] = []) => {
      const reading = args[0] === 'version' || args.includes('ls') || args.includes('ps')
      if (!reading) throw new Error('boom')
      return fakeDocker(cmd, args)
    })
    failAsyncMutations = true
    mockSpawn.mockImplementation(() => { throw new Error('spawn docker ENOENT') })
    try { await mutate(docker) } catch { /* the throw is the case under test */ }
    reads()
    expect(spawned()).toBe(16)
  })

  it('a restart whose build-source sync fails still drops the snapshot', async () => {
    docker.isAvailable()
    failAsyncMutations = true // every git call fails, as outside a repository
    await expect(docker.restart('/c.yml', 'svc', 'rebuild', undefined, '/src')).rejects.toThrow(/not a git repo/)
    docker.isAvailable()
    expect(count('docker version')).toBe(2)
  })

  describe('with fake timers', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    })

    it('reuses the snapshot until the TTL without asking Docker at all', () => {
      service.get('h_gamma')
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS - 1)
      service.get('h_gamma')
      expect(discoveryReads()).toEqual(ONE_DISCOVERY)
      expect(asyncCalls).toEqual([])
    })

    it('a change made outside Swarm Map shows after the refresh the first late read starts', async () => {
      expect(service.get('h_gamma')?.status).toBe('running')
      containerState = 'exited' // someone ran `docker stop` in a terminal
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS - 1)
      expect(service.get('h_gamma')?.status).toBe('running')
      expect(asyncCalls).toEqual([])

      vi.advanceTimersByTime(1)
      // The held answer comes back at once, and the refresh is started.
      expect(service.get('h_gamma')?.status).toBe('running')
      expect(asyncCalls.length).toBeGreaterThan(0)
      await settleRefresh()
      expect(service.get('h_gamma')?.status).toBe('stopped')
      // No read after the first discovery blocked on Docker.
      expect(discoveryReads()).toEqual(ONE_DISCOVERY)
    })

    it('an answer stamped later than the clock now reads is not reused', () => {
      expect(service.get('h_gamma')?.status).toBe('running')
      containerState = 'exited'
      // The system clock is set back an hour.
      vi.setSystemTime(new Date(Date.now() - 3_600_000))
      expect(service.get('h_gamma')?.status).toBe('stopped')
      expect(discoveryReads()).toEqual(TWO_DISCOVERIES)

      // The new answer carries the new clock's stamp and is shared as usual.
      service.get('h_gamma')
      expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
    })

    it('a failed read is shared for the TTL too, then retried in the background', async () => {
      mockExecFileSync.mockImplementation((cmd: string, args: string[] = []) => {
        calls.push([cmd, ...args].join(' '))
        throw new Error('Cannot connect to the Docker daemon')
      })
      expect(docker.isAvailable()).toBe(false)
      expect(docker.isAvailable()).toBe(false)
      expect(count('docker version')).toBe(1)

      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      expect(docker.isAvailable()).toBe(false)
      await settleRefresh()
      expect(docker.isAvailable()).toBe(true)
      expect(count('docker version')).toBe(1)
      expect(asyncCount('docker version')).toBe(1)
    })
  })

  describe('background refresh', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    })

    /** Every read one discovery makes, plus the per-file one. */
    const readAll = () => ({
      available: docker.isAvailable(),
      projects: docker.listComposeProjects(),
      containers: docker.inspectContainers('gamma'),
      byFile: docker.listContainers(composeFile),
    })
    const blockingReads = () => calls.filter((c) => /^docker (version|compose)/.test(c)).length

    it('an expired answer comes back at once with no blocking spawn, and the new one follows', async () => {
      expect(service.get('h_gamma')?.status).toBe('running')
      const blockedBefore = blockingReads()
      containerState = 'exited'
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)

      for (let i = 0; i < 5; i++) expect(service.get('h_gamma')?.status).toBe('running')
      expect(blockingReads()).toBe(blockedBefore)
      // One refresh, however many readers found the answer expired.
      expect(asyncCalls.sort()).toEqual(['docker compose -p gamma ps --format json', 'docker compose ls --format json', 'docker version'])

      await settleRefresh()
      expect(service.get('h_gamma')?.status).toBe('stopped')
      expect(blockingReads()).toBe(blockedBefore)
      expect(asyncCalls).toHaveLength(3)
    })

    it('a background read gives the same answer as a blocking read of the same output', async () => {
      const blocking = readAll()
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      readAll()
      await settleRefresh()
      expect(asyncCalls).toHaveLength(4)
      const refreshed = readAll()
      expect(refreshed).toEqual(blocking)
      expect(refreshed.containers[0].composeFile).toBe(composeFile)
      expect(refreshed.containers[0].project).toBe('gamma')
      expect(blockingReads()).toBe(4)
    })

    it('runs one refresh at a time, with a bound on the docker processes open at once', async () => {
      const projects = Array.from({ length: 11 }, (_, i) => `p${i}`)
      for (const p of projects) docker.inspectContainers(p)
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)

      for (const p of projects) docker.inspectContainers(p)
      expect(pending).toHaveLength(READ_REFRESH_CONCURRENCY)
      await settleRefresh()
      expect(asyncCalls).toHaveLength(projects.length)
      expect(new Set(asyncCalls).size).toBe(projects.length)
      expect(maxOpen).toBe(READ_REFRESH_CONCURRENCY)

      // The answers are new: no reader starts another refresh inside the TTL.
      for (const p of projects) docker.inspectContainers(p)
      expect(asyncCalls).toHaveLength(projects.length)
    })

    it('the new answers are swapped in together, when the last read returns', async () => {
      docker.inspectContainers('gamma')
      docker.isAvailable()
      containerState = 'exited'
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.isAvailable()
      expect(pending).toHaveLength(2)

      pending.splice(pending.findIndex((p) => p.line.includes('ps')), 1)[0].finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(docker.inspectContainers('gamma')[0].state).toBe('running')
      await settleRefresh()
      expect(docker.inspectContainers('gamma')[0].state).toBe('exited')
    })

    it('invalidateReads() during a refresh discards what the refresh read', async () => {
      expect(docker.inspectContainers('gamma')[0].state).toBe('running')
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      containerState = 'paused'
      // Starts the refresh; docker answers it "paused".
      expect(docker.inspectContainers('gamma')[0].state).toBe('running')
      expect(pending).toHaveLength(1)

      // A lifecycle action lands while the refresh is out.
      containerState = 'exited'
      docker.invalidateReads()
      expect(docker.inspectContainers('gamma')[0].state).toBe('exited')
      expect(count('compose -p gamma ps')).toBe(2)

      await settleRefresh()
      expect(docker.inspectContainers('gamma')[0].state).toBe('exited')
      expect(count('compose -p gamma ps')).toBe(2)
    })

    it('a refresh retired by invalidateReads() starts no further reads', async () => {
      const projects = Array.from({ length: 9 }, (_, i) => `p${i}`)
      for (const p of projects) docker.inspectContainers(p)
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.inspectContainers('p0')
      expect(asyncCalls).toHaveLength(READ_REFRESH_CONCURRENCY)

      docker.invalidateReads()
      await settleRefresh()
      expect(asyncCalls).toHaveLength(READ_REFRESH_CONCURRENCY)
      // Nothing was written over the cleared snapshot: the next read blocks.
      docker.inspectContainers('p0')
      expect(count('compose -p p0 ps')).toBe(2)
    })

    it('a read after the first refresh has been retired can start the next one', async () => {
      docker.isAvailable()
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.isAvailable()
      docker.invalidateReads()
      await settleRefresh()

      docker.isAvailable()
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.isAvailable()
      expect(asyncCount('docker version')).toBe(2)
      await settleRefresh()
    })

    it('an answer at the age limit is never served: the reader blocks on Docker', () => {
      expect(service.get('h_gamma')?.status).toBe('running')
      containerState = 'exited'
      vi.advanceTimersByTime(READ_SNAPSHOT_MAX_STALE_MS - 1)
      expect(docker.inspectContainers('gamma')[0].state).toBe('running')

      vi.advanceTimersByTime(1)
      expect(service.get('h_gamma')?.status).toBe('stopped')
      expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
    })

    it('a refresh that never returns stops being served at the age limit', async () => {
      expect(docker.inspectContainers('gamma')[0].state).toBe('running')
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.inspectContainers('gamma')
      const hung = pending.splice(0)
      expect(hung).toHaveLength(1)

      containerState = 'exited'
      vi.advanceTimersByTime(READ_SNAPSHOT_MAX_STALE_MS - READ_SNAPSHOT_TTL_MS)
      expect(docker.inspectContainers('gamma')[0].state).toBe('exited')
      expect(count('compose -p gamma ps')).toBe(2)

      // The hung read returns at last, with the answer from when it was
      // asked. The reader's own newer answer stays.
      hung[0].finish()
      await settleRefresh()
      expect(docker.inspectContainers('gamma')[0].state).toBe('exited')
    })

    it('a background read past its time limit is killed', async () => {
      docker.inspectContainers('gamma')
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.inspectContainers('gamma')
      const { child } = pending[0]
      expect(child.kill).not.toHaveBeenCalled()
      vi.advanceTimersByTime(10_000)
      expect(child.kill).toHaveBeenCalledTimes(1)
      await settleRefresh()
    })

    it('a background read is over at its time limit even when the child never reports back', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        docker.inspectContainers('gamma')
        vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
        docker.inspectContainers('gamma')
        // The child is never finished: its callback never runs.
        const hung = pending.splice(0)
        expect(hung).toHaveLength(1)
        const destroy = vi.fn()
        Object.assign(hung[0].child.stdout, { destroy })

        // A reader keeps the answer in use, so the refresh still owns it.
        await vi.advanceTimersByTimeAsync(5_000)
        docker.inspectContainers('gamma')
        await vi.advanceTimersByTimeAsync(5_000)
        expect(hung[0].child.kill).toHaveBeenCalledTimes(1)
        expect(destroy).toHaveBeenCalledTimes(1)

        // The refresh ended with the failed answer, without a blocking read,
        // and the next late reader starts a new refresh.
        expect(docker.inspectContainers('gamma')).toEqual([])
        expect(count('compose -p gamma ps')).toBe(1)
        vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
        docker.inspectContainers('gamma')
        expect(asyncCount('compose -p gamma ps')).toBe(2)

        // The first child reporting back late changes nothing.
        hung[0].finish()
        await settleRefresh()
        expect(docker.inspectContainers('gamma')).toEqual([{
          name: 'hermes-gamma', service: 'hermes-gamma', state: 'running', status: 'running',
          ports: [{ published: 8642, target: 8642 }], composeFile, project: 'gamma',
        }])
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('a failing refresh is contained, and its failed answers are shared like a failed blocking read', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        expect(readAll().available).toBe(true)
        failAsync = true
        vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
        expect(readAll().available).toBe(true)
        await settleRefresh()

        expect(readAll()).toEqual({ available: false, projects: [], containers: [], byFile: [] })
        expect(service.discover()).toEqual({ harnesses: [], error: 'Docker is not available' })
        expect(blockingReads()).toBe(4)

        // The daemon comes back: the next refresh picks it up.
        failAsync = false
        vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
        readAll()
        await settleRefresh()
        expect(readAll().available).toBe(true)
        expect(service.get('h_gamma')?.status).toBe('running')
        await vi.advanceTimersByTimeAsync(0)
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('an execFile that throws outright is contained the same way', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        expect(docker.isAvailable()).toBe(true)
        mockExecFile.mockImplementation(() => { throw new Error('spawn docker EAGAIN') })
        vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
        expect(docker.isAvailable()).toBe(true)
        await settleRefresh()
        expect(docker.isAvailable()).toBe(false)
        expect(count('docker version')).toBe(1)
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('holds nothing that keeps the process open: child and pipes are unref\'d, the timer is cleared', async () => {
      docker.isAvailable()
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.isAvailable()
      const { child } = pending[0]
      expect(child.unref).toHaveBeenCalledTimes(1)
      expect(child.stdout.unref).toHaveBeenCalledTimes(1)
      expect(child.stderr.unref).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(1)
      docker.invalidateReads()
      await settleRefresh()
      // The time-limit timer is cleared once the read returns.
      expect(vi.getTimerCount()).toBe(0)
    })

    it('an answer nobody reads any more is dropped, not refreshed', async () => {
      docker.inspectContainers('gone')
      docker.isAvailable()
      vi.advanceTimersByTime(READ_SNAPSHOT_MAX_STALE_MS - 1)
      docker.isAvailable()
      await settleRefresh()
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      docker.isAvailable()
      await settleRefresh()
      expect(asyncCount('compose -p gone ps')).toBe(1)
      expect(asyncCount('docker version')).toBe(2)
    })
  })

  describe('the "restarting" flag', () => {
    it('is not cleared by a snapshot taken before the restart', () => {
      // The snapshot says "running", from before the restart.
      expect(service.get('h_gamma')?.status).toBe('running')

      // The detached `compose restart` takes the container down at once.
      mockSpawn.mockImplementation(() => {
        containerState = 'restarting'
        return { unref: vi.fn(), on: vi.fn() }
      })
      service.restart('h_gamma', 'quick')

      // The refetch the UI fires right after the action.
      expect(service.get('h_gamma')?.status).toBe('restarting')
      expect(isRestarting('h_gamma')).toBe(true)
      expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
    })

    it('clears once a detached step exits and the container is running again', () => {
      mockSpawn.mockImplementation(() => {
        containerState = 'restarting'
        return { unref: vi.fn(), on: vi.fn() }
      })
      service.restart('h_gamma', 'quick')
      expect(service.get('h_gamma')?.status).toBe('restarting')

      // `compose restart` finishes: well inside the TTL of the read above.
      containerState = 'running'
      fireExit(0, 0)
      expect(service.get('h_gamma')?.status).toBe('running')
      expect(isRestarting('h_gamma')).toBe(false)
    })

    it('every step of a detached chain drops the snapshot when it exits', () => {
      docker.restart('/c.yml', 'svc', 'recreate')
      docker.isAvailable()
      expect(count('docker version')).toBe(1)

      fireExit(0, 0) // stop finished; up is spawned
      expect(mockSpawn).toHaveBeenCalledTimes(2)
      docker.isAvailable()
      expect(count('docker version')).toBe(2)

      fireExit(1, 0) // up finished: the last step
      docker.isAvailable()
      expect(count('docker version')).toBe(3)
    })

    it('a failed chain step drops the snapshot and still stops the chain', () => {
      docker.restart('/c.yml', 'svc', 'recreate')
      docker.isAvailable()
      fireExit(0, 1)
      expect(mockSpawn).toHaveBeenCalledTimes(1)
      docker.isAvailable()
      expect(count('docker version')).toBe(2)
    })
  })

  it('only Docker state is shared: harnesses.json is read on every call', () => {
    expect(service.get('h_gamma')?.platform).toBe('hermes')
    storage.write('harnesses.json', [{ id: 'h_gamma', name: 'gamma', platform: 'discord', parentId: 'h_parent' }])
    const after = service.get('h_gamma')
    expect(after?.platform).toBe('discord')
    expect(after?.parentId).toBe('h_parent')
    expect(discoveryReads()).toEqual(ONE_DISCOVERY)
  })

  it('reads are keyed by their argument', () => {
    docker.inspectContainers('gamma')
    docker.inspectContainers('delta')
    docker.inspectContainers('gamma')
    docker.listContainers('/a.yml')
    docker.listContainers('/b.yml')
    docker.listContainers('/a.yml')
    expect(count('compose -p gamma ps')).toBe(1)
    expect(count('compose -p delta ps')).toBe(1)
    expect(count('compose -f /a.yml ps')).toBe(1)
    expect(count('compose -f /b.yml ps')).toBe(1)
  })

  it('each caller gets its own copy of a shared answer', () => {
    const first = docker.inspectContainers('gamma')
    first[0].state = 'tampered'
    first[0].ports.push({ published: 1, target: 1 })
    first.push({ ...first[0], name: 'extra' })

    const second = docker.inspectContainers('gamma')
    expect(second).toHaveLength(1)
    expect(second[0].state).toBe('running')
    expect(second[0].ports).toEqual([{ published: 8642, target: 8642 }])
    expect(count('compose -p gamma ps')).toBe(1)
  })

  it('a cached answer is the same value a fresh read gives', () => {
    const fresh = {
      available: docker.isAvailable(),
      projects: docker.listComposeProjects(),
      containers: docker.inspectContainers('gamma'),
      byFile: docker.listContainers(composeFile),
    }
    const cached = {
      available: docker.isAvailable(),
      projects: docker.listComposeProjects(),
      containers: docker.inspectContainers('gamma'),
      byFile: docker.listContainers(composeFile),
    }
    expect(cached).toEqual(fresh)
    expect(fresh.containers[0]).toEqual({
      name: 'hermes-gamma',
      service: 'hermes-gamma',
      state: 'running',
      status: 'running',
      ports: [{ published: 8642, target: 8642 }],
      composeFile,
      project: 'gamma',
    })
  })

  it('two DockerService instances never share a snapshot', () => {
    docker.isAvailable()
    const other = new DockerService()
    other.isAvailable()
    expect(count('docker version')).toBe(2)

    other.invalidateReads()
    docker.isAvailable()
    expect(count('docker version')).toBe(2)
  })

  it('invalidateReads() makes the next read ask Docker', () => {
    service.get('h_gamma')
    docker.invalidateReads()
    service.get('h_gamma')
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })
})
