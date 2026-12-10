// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { agentEntries, compareAgentEntries } from '@/vitest.global-setup'
import { DATA_DIR } from '@/lib/services/data-dir'

describe('where tests keep Swarm Map state', () => {
  it('DATA_DIR is a scratch directory, not the default under the home directory', () => {
    // vitest.setup.ts sets it. Code that reads harnesses.json through DATA_DIR
    // (the shared id step, the services singleton) must not depend on the
    // machine a test happens to run on.
    expect(DATA_DIR.startsWith(os.tmpdir())).toBe(true)
    expect(DATA_DIR).not.toContain('.hermes-swarm-map')
  })
})

describe('where tests find the home directory', () => {
  const realHome = process.env.SWARM_MAP_TEST_REAL_HOME

  it('os.homedir() is a scratch directory, not the real home', () => {
    // vitest.setup.ts sets HOME. Agent folders (~/.hermes, ~/.hermes-<name>)
    // resolve from it, so a test that forgets to stub the home directory
    // still works in scratch.
    expect(realHome).toBeTruthy()
    expect(os.homedir()).not.toBe(realHome)
    expect(os.homedir().startsWith(os.tmpdir())).toBe(true)
    expect(process.env.HOME).toBe(os.homedir())
    expect(process.env.USERPROFILE).toBe(os.homedir())
    expect(fs.readdirSync(os.homedir())).toEqual([])
  })

  it('a child process inherits the scratch home', async () => {
    const { execFileSync } = await import('child_process')
    const seen = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], { encoding: 'utf-8' })
    expect(seen).toBe(os.homedir())
  })
})

describe('the check on the real home (vitest.global-setup.ts)', () => {
  it('reports an agent folder created during the run, and nothing else', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-guard-'))
    try {
      fs.mkdirSync(path.join(home, '.hermes'))
      fs.mkdirSync(path.join(home, 'Documents'))
      const before = agentEntries(home)
      expect([...before.keys()]).toEqual(['.hermes'])

      fs.mkdirSync(path.join(home, '.hermes-personal-copy'))
      fs.mkdirSync(path.join(home, 'Downloads'))
      const { created, touched } = compareAgentEntries(before, agentEntries(home))
      expect(created).toEqual(['.hermes-personal-copy'])
      expect(touched).toEqual([])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports an existing agent folder whose modification time moved as touched, not created', () => {
    const before = new Map([['.hermes', 1], ['.hermes-a', 2]])
    const after = new Map([['.hermes', 1], ['.hermes-a', 3]])
    expect(compareAgentEntries(before, after)).toEqual({ created: [], touched: ['.hermes-a'] })
  })
})
