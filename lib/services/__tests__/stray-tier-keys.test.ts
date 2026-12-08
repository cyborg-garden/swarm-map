// @vitest-environment node
//
// A harnesses.json or tools.json row may carry a `tier` or `allowedTiers` key.
// Swarm Map has no use for either: the row loads, the key is not part of what
// the services return, and a harness row keeps it on disk through an edit.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { HarnessService } from '../harness'
import { ToolsService } from '../tools'
import { Storage } from '../storage'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'

vi.mock('../docker')

let tmpDir: string
let home: string
let storage: Storage

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-stray-tier-'))
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-stray-tier-home-'))
  vi.spyOn(os, 'homedir').mockReturnValue(home)
  storage = new Storage(tmpDir)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
})

describe('a harnesses.json row with a tier key', () => {
  const ROWS = [
    { id: 'h_heron', name: 'heron', tier: 'orgpublic', platform: 'discord', persona: 'A heron' },
    { id: 'h_wren', name: 'wren', tier: 'not-a-tier' },
  ]

  it('loads, and the tier is not part of the harness', () => {
    storage.write('harnesses.json', ROWS)
    const service = new HarnessService(storage, new DockerService(), new AuditService(storage))
    const list = service.list()
    expect(list.map((h) => h.id).sort()).toEqual(['h_heron', 'h_wren'])
    for (const h of list) expect(h).not.toHaveProperty('tier')
    expect(service.get('h_heron')).toMatchObject({ name: 'heron', platform: 'discord', persona: 'A heron' })
  })

  it('is not part of a running agent either', () => {
    const composeFile = path.join(tmpDir, 'docker-compose.yml')
    fs.writeFileSync(composeFile, 'services: {}\n')
    storage.write('settings.json', { hermesDir: home, dataDir: tmpDir, theme: 'light', composeFiles: [composeFile] })
    storage.write('harnesses.json', ROWS)
    const docker = new DockerService()
    vi.mocked(docker.isAvailable).mockReturnValue(true)
    vi.mocked(docker.listComposeProjects).mockReturnValue([{ name: 'heron', status: 'running', configFiles: [composeFile] }])
    vi.mocked(docker.inspectContainers).mockReturnValue([
      { name: 'hermes-heron', service: 'hermes-heron', state: 'running', status: 'Up 3 days', ports: [], composeFile },
    ])
    vi.mocked(docker.getAllContainerStats).mockReturnValue({})
    vi.mocked(docker.listContainers).mockReturnValue([])
    const service = new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))

    // 'running' shows this row is built from the live container, and the
    // platform shows the stored row was merged onto it.
    const heron = service.get('h_heron')
    expect(heron).toMatchObject({ status: 'running', platform: 'discord' })
    expect(heron).not.toHaveProperty('tier')
    for (const h of service.list()) expect(h).not.toHaveProperty('tier')
  })

  it('stays editable, and an edit leaves the key where it is on disk', () => {
    storage.write('harnesses.json', ROWS)
    const service = new HarnessService(storage, new DockerService(), new AuditService(storage))
    expect(service.updateConfig('h_heron', { persona: 'Edited' })?.persona).toBe('Edited')
    expect(storage.read('harnesses.json', [])).toEqual([{ ...ROWS[0], persona: 'Edited' }, ROWS[1]])
  })
})

describe('a tools.json row with an allowedTiers key', () => {
  it('loads, applies the risk and reviewed values it has, and adds no allowedTiers to the tool', () => {
    const agentDir = path.join(home, '.hermes-heron')
    fs.mkdirSync(agentDir, { recursive: true })
    fs.writeFileSync(path.join(agentDir, 'config.yaml'), 'mcp_servers:\n  github:\n    command: fake\n')
    // update() reads back through the default agent list.
    vi.stubEnv('SWARM_MAP_DEFAULT_HARNESSES', 'heron')
    const tools = new ToolsService(storage)

    const [found] = tools.list(['heron'])
    expect(found).toMatchObject({ name: 'mcp:github', risk: 2, reviewed: true })

    storage.write('tools.json', [{ id: found.id, risk: 4, allowedTiers: ['individual'], reviewed: false }])
    const [loaded] = tools.list(['heron'])
    expect(loaded).toMatchObject({ id: found.id, name: 'mcp:github', risk: 4, reviewed: false })
    expect(loaded).not.toHaveProperty('allowedTiers')

    // A row with neither field leaves the discovered values in place.
    storage.write('tools.json', [{ id: found.id, allowedTiers: ['org'] }])
    const [bare] = tools.list(['heron'])
    expect(bare).toStrictEqual(found)

    // A row with one field applies that one.
    storage.write('tools.json', [{ id: found.id, reviewed: false }])
    expect(tools.list(['heron'])[0]).toStrictEqual({ ...found, reviewed: false })

    const updated = tools.update(found.id, { risk: 3, reviewed: true })
    expect(updated).toMatchObject({ risk: 3, reviewed: true })
    expect(updated).not.toHaveProperty('allowedTiers')
  })
})
