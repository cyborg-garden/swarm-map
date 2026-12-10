// @vitest-environment node
/**
 * Discovery with no running compose project costs a fixed number of Docker
 * calls: one availability probe, one project listing, one `compose ps` per
 * compose file, and one batched stats read.
 *
 * Every Docker call is a blocking subprocess on the request path, so the
 * count is pinned here beside the output it produces.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { HarnessService } from '../harness'
import { Storage } from '../storage'
import type { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import fs from 'fs'
import path from 'path'
import os from 'os'

const NOW = new Date('2026-01-02T03:04:05Z')

type ContainerInfo = ReturnType<DockerService['listContainers']>[number]

/**
 * A DockerService stand-in that counts every method call. Reads answer from
 * the given tables; any method outside them throws, so an unexpected call
 * fails the test instead of passing quietly.
 */
function countingDocker(
  byComposeFile: Record<string, ContainerInfo[]> = {},
  stats: ReturnType<DockerService['getAllContainerStats']> = {},
) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const reads: Record<string, (...args: unknown[]) => unknown> = {
    isAvailable: () => true,
    listComposeProjects: () => [],
    inspectContainers: () => [],
    listContainers: (composeFile) => byComposeFile[composeFile as string] ?? [],
    getAllContainerStats: () => stats,
  }
  const docker = new Proxy({}, {
    get: (_target, method) => (...args: unknown[]) => {
      const name = String(method)
      calls.push({ method: name, args })
      const read = reads[name]
      if (!read) throw new Error(`unexpected docker call: ${name}`)
      return read(...args)
    },
  }) as DockerService
  const counts = () => {
    const out: Record<string, number> = {}
    for (const c of calls) out[c.method] = (out[c.method] ?? 0) + 1
    return out
  }
  return { docker, calls, counts }
}

describe('discovery with no running compose project', () => {
  let tmpDir: string
  let storage: Storage
  let composeFiles: string[]

  function serviceWith(docker: DockerService): HarnessService {
    return new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-disc-calls-'))
    vi.spyOn(os, 'homedir').mockReturnValue(tmpDir)
    storage = new Storage(tmpDir)

    composeFiles = ['alpha', 'beta', 'gamma'].map((name) => {
      const file = path.join(tmpDir, 'stacks', name, 'docker-compose.yml')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'services: {}\n')
      return file
    })
    storage.write('settings.json', {
      hermesDir: tmpDir,
      dataDir: tmpDir,
      theme: 'light',
      composeFiles,
    })
    storage.write('harnesses.json', [
      { id: 'h_alpha', name: 'alpha', persona: 'Alpha', models: ['m-1'], tools: ['t-1'] },
      { id: 'h_beta', name: 'beta', status: 'running', apiPort: 8652 },
    ])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('makes one compose ps call per compose file when nothing is running', () => {
    const { docker, calls, counts } = countingDocker()

    const listed = serviceWith(docker).list()

    // Nothing is running, so list() is the stored rows, each forced to stopped.
    expect(listed).toEqual([
      {
        id: 'h_alpha',
        name: 'alpha',
        runtime: 'hermes',
        status: 'stopped',
        health: { errors: 0 },
        persona: 'Alpha',
        lastSeen: 0,
        cpu: 0,
        mem: 0,
        platform: 'hermes',
        channel: '',
        models: ['m-1'],
        tools: ['t-1'],
        costToday: 0,
        invocations: 0,
        composeFile: undefined,
        serviceName: undefined,
      },
      {
        id: 'h_beta',
        name: 'beta',
        runtime: 'hermes',
        status: 'stopped',
        health: { errors: 0 },
        persona: '',
        lastSeen: 0,
        cpu: 0,
        mem: 0,
        platform: 'hermes',
        channel: '',
        models: [],
        tools: [],
        costToday: 0,
        invocations: 0,
        composeFile: undefined,
        serviceName: undefined,
        apiPort: 8652,
      },
    ])

    expect(counts()).toEqual({
      isAvailable: 1,
      listComposeProjects: 1,
      listContainers: composeFiles.length,
      getAllContainerStats: 1,
    })
    expect(calls.filter((c) => c.method === 'listContainers').map((c) => c.args)).toEqual(
      composeFiles.map((f) => [f]),
    )
  })

  it('gives held stats to a running container and none to one that has stopped', () => {
    // The stats answer can be older than the container states beside it.
    const { docker } = countingDocker(
      {
        [composeFiles[0]]: [{ name: 'hermes-alpha', service: 'hermes-alpha', state: 'exited' }],
        [composeFiles[1]]: [{ name: 'hermes-beta', service: 'hermes-beta', state: 'running' }],
      },
      { 'hermes-alpha': { cpu: 12, memMiB: 512 }, 'hermes-beta': { cpu: 3.5, memMiB: 256 } },
    )

    const listed = serviceWith(docker).list()

    expect(listed.map((h) => [h.id, h.status, h.cpu, h.mem])).toEqual([
      ['h_alpha', 'stopped', 0, 0],
      ['h_beta', 'running', 3.5, 256],
    ])
  })

  it('projects containers found per compose file with the same call count', () => {
    const { docker, counts } = countingDocker({
      [composeFiles[1]]: [
        { name: 'hermes-beta', service: 'hermes-beta', state: 'running' },
        { name: 'ollama', service: 'ollama', state: 'running' },
      ],
    })

    const listed = serviceWith(docker).list()

    expect(listed).toEqual([
      {
        id: 'h_beta',
        name: 'beta',
        runtime: 'hermes',
        status: 'running',
        health: { errors: 0 },
        persona: 'Hermes agent: beta',
        lastSeen: NOW.getTime(),
        cpu: 0,
        mem: 0,
        composeFile: composeFiles[1],
        serviceName: 'hermes-beta',
        platform: 'hermes',
        channel: '',
        models: [],
        costToday: 0,
        invocations: 0,
        tools: [],
        apiPort: 8652,
      },
      {
        id: 'h_alpha',
        name: 'alpha',
        runtime: 'hermes',
        status: 'stopped',
        health: { errors: 0 },
        persona: 'Alpha',
        lastSeen: 0,
        cpu: 0,
        mem: 0,
        platform: 'hermes',
        channel: '',
        models: ['m-1'],
        tools: ['t-1'],
        costToday: 0,
        invocations: 0,
        composeFile: undefined,
        serviceName: undefined,
      },
    ])

    expect(counts()).toEqual({
      isAvailable: 1,
      listComposeProjects: 1,
      listContainers: composeFiles.length,
      getAllContainerStats: 1,
    })
  })
})
