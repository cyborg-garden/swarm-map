// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DockerService, READ_SNAPSHOT_TTL_MS } from '../docker'

// The background refresh over real child processes. `docker` here is a shell
// script in a temp directory put first on PATH: it logs its argv, waits
// SLOW_MS, and prints a canned answer. Nothing is mocked, so a refresh that
// blocked the event loop would show as lag in the loop probe below.
const SLOW_MS = 300
const PROJECTS = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']

describe('DockerService background refresh and the event loop', () => {
  let tmpDir: string
  let logFile: string
  let stateFile: string
  let savedPath: string | undefined

  const invocations = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-refresh-loop-'))
    logFile = path.join(tmpDir, 'calls.log')
    stateFile = path.join(tmpDir, 'state')
    fs.writeFileSync(stateFile, 'running')
    const script = [
      '#!/bin/sh',
      `echo "$*" >> '${logFile}'`,
      `if [ -f '${tmpDir}/slow' ]; then sleep ${SLOW_MS / 1000}; fi`,
      'if [ "$1" = "version" ]; then echo "Docker version 27"; exit 0; fi',
      `state=$(cat '${stateFile}')`,
      'printf \'{"Name":"hermes-%s","Service":"hermes-%s","State":"%s","Status":"%s","Publishers":[]}\\n\' "$3" "$3" "$state" "$state"',
    ].join('\n')
    fs.writeFileSync(path.join(tmpDir, 'docker'), script, { mode: 0o755 })
    savedPath = process.env.PATH
    process.env.PATH = `${tmpDir}:/bin:/usr/bin`
  })

  afterEach(() => {
    process.env.PATH = savedPath
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('a reader gets the held answer at once and the loop keeps turning while the refresh runs', async () => {
    const docker = new DockerService()
    const states = () => PROJECTS.map((p) => docker.inspectContainers(p)[0]?.state)

    // First fill: blocking, against the fast fake.
    expect(states()).toEqual(PROJECTS.map(() => 'running'))
    // The fake answered, not a real engine.
    expect(invocations()).toEqual(PROJECTS.map((p) => `compose -p ${p} ps --format json`))

    fs.writeFileSync(stateFile, 'exited')
    fs.writeFileSync(path.join(tmpDir, 'slow'), '')
    await sleep(READ_SNAPSHOT_TTL_MS + 50)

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
      expect(states()).toEqual(PROJECTS.map(() => 'running'))
      const readTook = performance.now() - before
      // Six blocking reads of the slow fake would take 6 x SLOW_MS.
      expect(readTook).toBeLessThan(SLOW_MS)

      // Six slow reads, four at a time, are two rounds.
      const deadline = Date.now() + 20 * SLOW_MS
      while (Date.now() < deadline && docker.inspectContainers('p0')[0]?.state !== 'exited') {
        await sleep(20)
      }
      const refreshTook = performance.now() - before
      expect(states()).toEqual(PROJECTS.map(() => 'exited'))
      expect(refreshTook).toBeGreaterThanOrEqual(SLOW_MS)
      // One read per project in the refresh, and none blocked.
      expect(invocations()).toHaveLength(PROJECTS.length * 2)
      expect(maxLag).toBeLessThan(SLOW_MS / 2)
    } finally {
      clearInterval(probe)
    }
  }, 20_000)
})
