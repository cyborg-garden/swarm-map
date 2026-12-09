// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DockerService, READ_SNAPSHOT_TTL_MS } from '../docker'
import { HarnessService } from '../harness'
import { Storage } from '../storage'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import { isRestarting, clearRestarting } from '../restart-tracker'

// The discovery reads (docker version, compose ls, compose ps) are shared for
// READ_SNAPSHOT_TTL_MS. These tests run the real DockerService and the real
// HarnessService over a counting fake of the `docker` CLI: the fake holds the
// one agent container's state, and every spawn is recorded.
const mockExecFileSync = vi.hoisted(() => vi.fn())
const mockSpawn = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({
  default: { execFileSync: mockExecFileSync, spawn: mockSpawn, execFile: vi.fn() },
  execFileSync: mockExecFileSync,
  spawn: mockSpawn,
  execFile: vi.fn(),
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

  const count = (needle: string) => calls.filter((c) => c.includes(needle)).length
  /** Spawns of the three reads one discovery makes. */
  const discoveryReads = () => ({
    version: count('docker version'),
    ls: count('compose ls'),
    ps: count('compose -p'),
  })
  const ONE_DISCOVERY = { version: 1, ls: 1, ps: 1 }
  const TWO_DISCOVERIES = { version: 2, ls: 2, ps: 2 }

  function fakeDocker(cmd: string, args: string[] = []): Buffer {
    const line = [cmd, ...args].join(' ')
    calls.push(line)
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
    mockExecFileSync.mockImplementation(fakeDocker)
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

  it('stop() then list() asks Docker again and reports the stopped agent', () => {
    expect(service.get('h_gamma')?.status).toBe('running')
    service.stop('h_gamma')
    expect(service.list().find((h) => h.id === 'h_gamma')?.status).toBe('stopped')
    // One discovery for the first get(), which stop() reuses to find its
    // compose target, and one for the list() after it.
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })

  it('start() then list() asks Docker again and reports the running agent', () => {
    containerState = 'exited'
    expect(service.get('h_gamma')?.status).toBe('stopped')
    service.start('h_gamma')
    expect(service.get('h_gamma')?.status).toBe('running')
    expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
  })

  it('a mutation that throws still drops the snapshot', () => {
    expect(service.get('h_gamma')?.status).toBe('running')
    failMutations = true
    expect(() => service.stop('h_gamma')).toThrow(/timed out/)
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
  ])('%s drops the snapshot, whether it returns or throws', (_name, mutate) => {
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
    mutate(docker)
    reads()
    expect(spawned()).toBe(8)

    // The same again with docker failing every command.
    mockExecFileSync.mockImplementation((cmd: string, args: string[] = []) => {
      const reading = args[0] === 'version' || args.includes('ls') || args.includes('ps')
      if (!reading) throw new Error('boom')
      return fakeDocker(cmd, args)
    })
    mockSpawn.mockImplementation(() => { throw new Error('spawn docker ENOENT') })
    try { mutate(docker) } catch { /* the throw is the case under test */ }
    reads()
    expect(spawned()).toBe(12)
  })

  it('a restart whose build-source sync fails still drops the snapshot', () => {
    docker.isAvailable()
    mockExecFileSync.mockImplementation((cmd: string, args: string[] = []) => {
      if (cmd === 'git') throw new Error('not a git repository')
      return fakeDocker(cmd, args)
    })
    expect(() => docker.restart('/c.yml', 'svc', 'rebuild', undefined, '/src')).toThrow(/not a git repo/)
    docker.isAvailable()
    expect(count('docker version')).toBe(2)
  })

  describe('with fake timers', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    })

    it('reuses the snapshot until the TTL, then runs a new discovery', () => {
      service.get('h_gamma')
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS - 1)
      service.get('h_gamma')
      expect(discoveryReads()).toEqual(ONE_DISCOVERY)

      vi.advanceTimersByTime(1)
      service.get('h_gamma')
      expect(discoveryReads()).toEqual(TWO_DISCOVERIES)
    })

    it('a change made outside Swarm Map shows once the TTL has passed, not before', () => {
      expect(service.get('h_gamma')?.status).toBe('running')
      containerState = 'exited' // someone ran `docker stop` in a terminal
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS - 1)
      expect(service.get('h_gamma')?.status).toBe('running')
      vi.advanceTimersByTime(1)
      expect(service.get('h_gamma')?.status).toBe('stopped')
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

    it('a failed read is shared for the TTL too, then retried', () => {
      mockExecFileSync.mockImplementation((cmd: string, args: string[] = []) => {
        calls.push([cmd, ...args].join(' '))
        throw new Error('Cannot connect to the Docker daemon')
      })
      expect(docker.isAvailable()).toBe(false)
      expect(docker.isAvailable()).toBe(false)
      expect(count('docker version')).toBe(1)

      mockExecFileSync.mockImplementation(fakeDocker)
      vi.advanceTimersByTime(READ_SNAPSHOT_TTL_MS)
      expect(docker.isAvailable()).toBe(true)
      expect(count('docker version')).toBe(2)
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
      composeFile: undefined,
      project: undefined,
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
