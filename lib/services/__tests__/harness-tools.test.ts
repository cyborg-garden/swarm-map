// @vitest-environment node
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

describe('HarnessService tools update via updateConfig', () => {
  let tmpDir: string
  let storage: Storage
  let service: HarnessService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-tools-'))
    storage = new Storage(tmpDir)
    const docker = new DockerService()
    const audit = new AuditService(storage)
    const config = new ConfigService(storage)
    service = new HarnessService(storage, docker, audit, config)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('updates harness tools via updateConfig', () => {
    storage.write('harnesses.json', [
      { id: 'h_test', name: 'test', tools: [], tier: 'individual' },
    ])
    const result = service.updateConfig('h_test', { tools: ['t_safe1', 't_safe2'] })
    expect(result).toBeDefined()

    // Verify persisted
    const stored = storage.read<any[]>('harnesses.json', [])
    const harness = stored.find((h: any) => h.id === 'h_test')
    expect(harness.tools).toEqual(['t_safe1', 't_safe2'])
  })

  it('loads a stored row that carries a tools list', () => {
    storage.write('harnesses.json', [
      { id: 'h_test', name: 'test', tools: ['t_safe1', 't_safe2'] },
    ])
    const harness = service.get('h_test')
    expect(harness).toBeDefined()
    expect(harness!.tools).toEqual(['t_safe1', 't_safe2'])
    // Reading leaves the stored list as it is.
    expect(storage.read<Array<{ tools: string[] }>>('harnesses.json', [])[0].tools).toEqual(['t_safe1', 't_safe2'])
  })

  it('returns undefined for non-existent harness', () => {
    storage.write('harnesses.json', [])
    const result = service.updateConfig('h_nonexistent', { tools: ['t_safe1'] })
    expect(result).toBeUndefined()
  })
})
