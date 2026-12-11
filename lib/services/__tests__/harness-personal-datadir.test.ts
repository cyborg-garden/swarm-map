// @vitest-environment node
//
// D1: the `personal` harness's data lives at ~/.hermes (guessDataDir special-
// cases it), but duplicateOverlay() and remove() hardcoded ~/.hermes-${name} →
// ~/.hermes-personal, which doesn't exist. Duplicating personal produced an
// empty clone; deleting it targeted the wrong dir. Reachable once personal has
// been persisted as an overlay (e.g. after setting its model cascade).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { HarnessService, AgentBeingRemovedError } from '../harness'
import { Storage } from '../storage'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import fs from 'fs'
import path from 'path'
import os from 'os'

vi.mock('../docker')

describe('HarnessService — personal data dir (D1)', () => {
  let tmpDir: string
  let homeDir: string
  let storage: Storage
  let service: HarnessService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-personal-'))
    homeDir = path.join(tmpDir, 'home')
    fs.mkdirSync(homeDir, { recursive: true })
    vi.spyOn(os, 'homedir').mockReturnValue(homeDir)
    storage = new Storage(tmpDir)
    storage.write('settings.json', { dataDir: tmpDir }) // keep compose in tmp
    service = new HarnessService(storage, new DockerService(), new AuditService(storage), new ConfigService(storage))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('duplicates personal from ~/.hermes, not the nonexistent ~/.hermes-personal', async () => {
    // personal's real data — note it lives at ~/.hermes
    const personalDir = path.join(homeDir, '.hermes')
    fs.mkdirSync(personalDir, { recursive: true })
    fs.writeFileSync(
      path.join(personalDir, '.env'),
      'HERMES_AGENT_NAME=personal\nAPI_SERVER_PORT=8642\nCUSTOM_MARKER=copied-from-personal\n',
      { mode: 0o600 },
    )
    fs.writeFileSync(path.join(personalDir, 'SOUL.md'), '# personal\n')
    storage.write('harnesses.json', [{ id: 'h_personal', name: 'personal', tier: 'individual' }])

    await service.duplicateOverlay('h_personal', 'personal-copy')

    // The clone must be a real copy of ~/.hermes — the marker proves it, an
    // empty scaffold would not contain it.
    const env = fs.readFileSync(path.join(homeDir, '.hermes-personal-copy', '.env'), 'utf-8')
    expect(env).toContain('CUSTOM_MARKER=copied-from-personal')
  })

  it('remove() deletes a normal harness data dir at ~/.hermes-<name>', async () => {
    const dir = path.join(homeDir, '.hermes-foo')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n')
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo' }])

    const res = await service.remove('h_foo', true)
    expect(res.filesDeleted).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('remove() never deletes the personal base dir ~/.hermes', async () => {
    const personalDir = path.join(homeDir, '.hermes')
    fs.mkdirSync(personalDir, { recursive: true })
    fs.writeFileSync(path.join(personalDir, '.env'), 'HERMES_AGENT_NAME=personal\n')
    storage.write('harnesses.json', [{ id: 'h_personal', name: 'personal' }])

    await service.remove('h_personal', true)
    // ~/.hermes is the base install — a dashboard delete must not nuke it.
    expect(fs.existsSync(personalDir)).toBe(true)
  })

  // Copying a migrated source's databases can wait minutes on a one-shot
  // container, and other requests write the agent list meanwhile.
  it('duplicateOverlay() adds only its own row to the list as it is after the copy', async () => {
    const dir = path.join(homeDir, '.hermes-foo')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.env'), 'API_SERVER_PORT=8642\n')
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo' }, { id: 'h_bar', name: 'bar' }])
    let release!: () => void
    const hydrate = vi.spyOn(service as unknown as { hydrateMigratedDbCopies: () => Promise<void> }, 'hydrateMigratedDbCopies')
      .mockImplementation(() => new Promise<void>((r) => { release = r }))

    const duplicating = service.duplicateOverlay('h_foo', 'foo-copy')
    await vi.waitFor(() => expect(hydrate).toHaveBeenCalled())
    // Meanwhile: h_bar is deleted and another agent is added.
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo', persona: 'edited meanwhile' }, { id: 'h_new', name: 'new' }])
    release()
    expect((await duplicating)?.id).toBe('h_foo_copy')

    const rows = storage.read<Array<{ id: string; persona?: string }>>('harnesses.json', [])
    expect(rows.map((h) => h.id)).toEqual(['h_foo', 'h_new', 'h_foo_copy'])
    expect(rows[0].persona).toBe('edited meanwhile')
  })

  // While a delete stops the container, a restart or start of the same agent
  // would bring back a container the delete then forgets.
  it('remove(): restart and start of the agent are refused until the delete is over', async () => {
    const composeFile = path.join(tmpDir, 'compose', 'foo', 'docker-compose.yml')
    fs.mkdirSync(path.dirname(composeFile), { recursive: true })
    fs.writeFileSync(composeFile, 'services:\n  hermes-foo:\n    image: x\n')
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo', composeFile, serviceName: 'hermes-foo' }])
    let release!: () => void
    const docker = (service as unknown as { docker: DockerService }).docker
    vi.mocked(docker.down).mockImplementation(() => new Promise<void>((r) => { release = r }))
    vi.mocked(docker.restart).mockResolvedValue()
    vi.mocked(docker.start).mockResolvedValue()

    const removing = service.remove('h_foo', true)
    await vi.waitFor(() => expect(docker.down).toHaveBeenCalled())
    await expect(service.restart('h_foo', 'quick')).rejects.toBeInstanceOf(AgentBeingRemovedError)
    await expect(service.start('h_foo')).rejects.toBeInstanceOf(AgentBeingRemovedError)
    expect(docker.restart).not.toHaveBeenCalled()
    expect(docker.start).not.toHaveBeenCalled()
    release()
    await removing
    // Over: the agent is simply gone, and the mark is cleared.
    await expect(service.restart('h_foo', 'quick')).rejects.not.toBeInstanceOf(AgentBeingRemovedError)
  })

  it('remove() waits for the state volume removal and reports it as it ended', async () => {
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo' }])
    const docker = (service as unknown as { docker: DockerService }).docker
    vi.mocked(docker.removeVolume).mockImplementation(() => new Promise<void>((_r, reject) => {
      setTimeout(() => reject(Object.assign(new Error('Command failed: docker volume rm'), { stderr: 'Error: get hermes-state-foo: no such volume' })), 5)
    }))
    expect((await service.remove('h_foo', true)).volumeRemoved).toBe(false)
    vi.mocked(docker.removeVolume).mockImplementation(() => new Promise<void>((r) => setTimeout(r, 5)))
    storage.write('harnesses.json', [{ id: 'h_foo', name: 'foo' }])
    expect((await service.remove('h_foo', true)).volumeRemoved).toBe(true)
  })

  // `compose down` runs without blocking, so other requests write the agent
  // list while it runs. remove() must not write back the list it read before.
  it('remove() keeps a change another request made to the agent list while the container stopped', async () => {
    storage.write('harnesses.json', [
      { id: 'h_foo', name: 'foo', composeFile: path.join(tmpDir, 'compose', 'foo', 'docker-compose.yml'), serviceName: 'hermes-foo' },
      { id: 'h_bar', name: 'bar' },
    ])
    let release!: () => void
    const docker = (service as unknown as { docker: DockerService }).docker
    vi.mocked(docker.down).mockImplementation(() => new Promise<void>((r) => { release = r }))

    const removing = service.remove('h_foo', true)
    let settled = false
    void removing.then(() => { settled = true })
    await vi.waitFor(() => expect(docker.down).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 10))
    // remove() waits for the container to stop before it forgets the agent.
    expect(settled).toBe(false)
    expect(storage.read<Array<{ id: string }>>('harnesses.json', []).map((h) => h.id)).toContain('h_foo')
    storage.write('harnesses.json', [
      ...storage.read<Record<string, unknown>[]>('harnesses.json', []).filter((h) => h.id !== 'h_bar'),
      { id: 'h_bar', name: 'bar', persona: 'edited meanwhile' },
      { id: 'h_new', name: 'new' },
    ])
    release()
    expect((await removing).removed).toBe(true)

    const rows = storage.read<Array<{ id: string; persona?: string }>>('harnesses.json', [])
    expect(rows.map((h) => h.id).sort()).toEqual(['h_bar', 'h_new'])
    expect(rows.find((h) => h.id === 'h_bar')?.persona).toBe('edited meanwhile')
  })
})
