// @vitest-environment node
//
// On 11 Dec 2026 a test fixture with `composeFile: '/c.yml'` and a mocked
// Docker made remove(id, true) run `rm -rf path.dirname('/c.yml')`, which is
// `rm -rf /`. remove() now deletes only through lib/safe-remove.ts: a compose
// folder strictly inside Swarm Map's compose base, and `~/.hermes-<name>`.
//
// Every fs.rmSync in this file goes through a spy that records the path and
// passes the call on only when it is inside this test's own tmpDir, so these
// tests stay harmless even when the guard they check is switched off.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { HarnessService } from '../harness'
import { Storage } from '../storage'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import fs from 'fs'
import path from 'path'
import os from 'os'

vi.mock('../docker')

describe('HarnessService.remove() deletes only inside Swarm Map\'s own folders', () => {
  let tmpDir: string
  let homeDir: string
  let composeBase: string
  let outside: string
  let service: HarnessService
  let storage: Storage
  let rmCalls: string[]

  const inTmp = (p: string): boolean => {
    const rel = path.relative(fs.realpathSync(tmpDir), path.resolve(p))
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  function addRow(name: string, composeFile: string) {
    storage.write('harnesses.json', [{ id: `h_${name}`, name, runtime: 'hermes', serviceName: `hermes-${name}`, composeFile }])
  }

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-remove-safety-')))
    homeDir = path.join(tmpDir, 'home')
    composeBase = path.join(tmpDir, 'compose')
    outside = path.join(tmpDir, 'outside')
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(composeBase, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'canary'), 'still here\n')
    vi.spyOn(os, 'homedir').mockReturnValue(homeDir)

    const realRmSync = fs.rmSync.bind(fs)
    rmCalls = []
    vi.spyOn(fs, 'rmSync').mockImplementation(((p: fs.PathLike, opts?: fs.RmOptions) => {
      rmCalls.push(String(p))
      if (inTmp(String(p))) realRmSync(p, opts)
    }) as typeof fs.rmSync)

    storage = new Storage(tmpDir)
    storage.write('settings.json', { dataDir: tmpDir }) // the compose base is <tmpDir>/compose
    service = new HarnessService(storage, new DockerService(), new AuditService(storage), new ConfigService(storage))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  for (const composeFile of ['/c.yml', '/x/docker-compose.yml']) {
    it(`refuses to delete path.dirname(${JSON.stringify(composeFile)})`, async () => {
      addRow('a', composeFile)
      const res = await service.remove('h_a', true)
      expect(res.removed).toBe(true)
      expect(rmCalls).not.toContain(path.dirname(composeFile))
      expect(rmCalls.filter((p) => !inTmp(p))).toEqual([])
      expect(service.get('h_a')).toBeUndefined()
    })
  }

  it('refuses a compose path that climbs out of the compose base with ..', async () => {
    addRow('a', path.join(composeBase, 'a', '..', '..', 'outside', 'docker-compose.yml'))
    await service.remove('h_a', true)
    expect(fs.existsSync(path.join(outside, 'canary'))).toBe(true)
  })

  it('refuses a compose folder that is a symlink to a folder outside the compose base', async () => {
    fs.symlinkSync(outside, path.join(composeBase, 'evil'))
    addRow('evil', path.join(composeBase, 'evil', 'docker-compose.yml'))
    const res = await service.remove('h_evil', true)
    expect(res.filesDeleted).toBe(false)
    expect(fs.existsSync(path.join(outside, 'canary'))).toBe(true)
    expect(fs.lstatSync(path.join(composeBase, 'evil')).isSymbolicLink()).toBe(true)
  })

  it('refuses a compose folder reached through a symlinked parent that points outside', async () => {
    fs.mkdirSync(path.join(outside, 'sub'))
    fs.writeFileSync(path.join(outside, 'sub', 'canary'), 'still here\n')
    fs.symlinkSync(outside, path.join(composeBase, 'link'))
    addRow('a', path.join(composeBase, 'link', 'sub', 'docker-compose.yml'))
    await service.remove('h_a', true)
    expect(fs.existsSync(path.join(outside, 'sub', 'canary'))).toBe(true)
  })

  it('refuses an agent data folder that is a symlink to somewhere else', async () => {
    fs.symlinkSync(outside, path.join(homeDir, '.hermes-b'))
    addRow('b', path.join(composeBase, 'b', 'docker-compose.yml'))
    const res = await service.remove('h_b', true)
    expect(res.filesDeleted).toBe(false)
    expect(fs.existsSync(path.join(outside, 'canary'))).toBe(true)
  })

  it('control: deletes a real compose folder inside the compose base and ~/.hermes-<name>', async () => {
    const composeDir = path.join(composeBase, 'c')
    const dataDir = path.join(homeDir, '.hermes-c')
    fs.mkdirSync(composeDir)
    fs.writeFileSync(path.join(composeDir, 'docker-compose.yml'), 'services: {}\n')
    fs.mkdirSync(dataDir)
    addRow('c', path.join(composeDir, 'docker-compose.yml'))
    const res = await service.remove('h_c', true)
    expect(res.filesDeleted).toBe(true)
    expect(fs.existsSync(composeDir)).toBe(false)
    expect(fs.existsSync(dataDir)).toBe(false)
    expect(fs.existsSync(composeBase)).toBe(true)
  })

  it('never deletes the compose base itself', async () => {
    addRow('a', path.join(composeBase, 'docker-compose.yml'))
    await service.remove('h_a', true)
    expect(fs.existsSync(composeBase)).toBe(true)
    expect(rmCalls).not.toContain(composeBase)
  })
})
