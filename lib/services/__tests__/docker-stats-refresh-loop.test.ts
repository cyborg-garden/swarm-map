// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DockerService } from '../docker'

// The stats read over a real child process. `docker` here is a shell script
// in a temp directory put first on PATH: it logs its argv, waits SLOW_MS, and
// prints a canned stats line. Nothing is mocked, so a background stats read
// that blocked the event loop would show as lag in the loop probe below.
const SLOW_MS = 600

describe('DockerService container stats and the event loop', () => {
  let tmpDir: string
  let logFile: string
  let savedPath: string | undefined

  const invocations = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  const dockerScript = (cpu: string, mem: string) => [
    '#!/bin/sh',
    `echo "$*" >> '${logFile}'`,
    `sleep ${SLOW_MS / 1000}`,
    `printf '{"Name":"hermes-gamma","CPUPerc":"${cpu}%%","MemUsage":"${mem} / 8GiB"}\\n'`,
  ].join('\n')

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-stats-loop-'))
    logFile = path.join(tmpDir, 'calls.log')
    fs.writeFileSync(path.join(tmpDir, 'docker'), dockerScript('12.50', '256MiB'), { mode: 0o755 })
    savedPath = process.env.PATH
    process.env.PATH = `${tmpDir}:/bin:/usr/bin`
  })

  afterEach(() => {
    process.env.PATH = savedPath
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('a reader is answered at once and the loop keeps turning while the slow stats read runs', async () => {
    const docker = new DockerService()
    const first = { 'hermes-gamma': { cpu: 12.5, memMiB: 256 } }
    const second = { 'hermes-gamma': { cpu: 50, memMiB: 1024 } }

    // The first call of the process holds numbers by reading them itself.
    expect(docker.getAllContainerStats()).toEqual(first)
    expect(invocations()).toHaveLength(1)
    // Age them past the TTL, and have the engine report something new.
    const held = (docker as unknown as { statsCache: { ts: number } }).statsCache
    held.ts -= 15_000
    fs.writeFileSync(path.join(tmpDir, 'docker'), dockerScript('50.00', '1GiB'), { mode: 0o755 })

    // Probe the loop: the longest gap between two turns of a 5 ms timer.
    let last = performance.now()
    let maxLag = 0
    const probe = setInterval(() => {
      const now = performance.now()
      maxLag = Math.max(maxLag, now - last - 5)
      last = now
    }, 5)

    try {
      const before = performance.now()
      expect(docker.getAllContainerStats()).toEqual(first)
      // A blocking read of the slow fake would take SLOW_MS.
      expect(performance.now() - before).toBeLessThan(SLOW_MS / 2)

      const deadline = Date.now() + 20 * SLOW_MS
      while (Date.now() < deadline && docker.getAllContainerStats()['hermes-gamma']?.cpu !== 50) {
        await sleep(20)
      }
      expect(docker.getAllContainerStats()).toEqual(second)
      expect(performance.now() - before).toBeGreaterThanOrEqual(SLOW_MS)
      // The fake answered, not a real engine: once for each read.
      expect(invocations()).toEqual(Array(2).fill('stats --no-stream --format {{json .}}'))
      expect(maxLag).toBeLessThan(SLOW_MS / 2)
    } finally {
      clearInterval(probe)
    }
  }, 20_000)
})
