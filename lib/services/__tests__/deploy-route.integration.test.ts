// @vitest-environment node
//
// Route-level integration test for POST /api/setup/deploy. Docker, the services
// singleton, baseline-template install, and os.homedir are mocked; everything
// else (the route logic, .env + compose templating, fs writes) runs for real
// against temp dirs. This exercises the full Phase 1 wiring end-to-end in-process
// — the only thing not covered is the actual `docker compose up` (no Docker here).
import { scanEnvText } from '../../../scripts/token-broker/rollout.mjs'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

const h = vi.hoisted(() => ({
  tmpHome: '',
  tmpData: '',
  hermesDir: '',
  settings: { useLocalBuild: false, defaultImage: 'ghcr.io/x:latest' } as Record<string, unknown>,
  getDecryptedValue: vi.fn((id: string) => (id === 'k_known' ? 'sk-ant-api-REALVALUE123' : undefined)),
  list: vi.fn(() => [{ id: 'k_known', provider: 'anthropic', assignedTo: [], maskedValue: 'sk-a…123', health: 'good' }]),
  update: vi.fn(),
  setAssignment: vi.fn(),
  add: vi.fn(),
  createOverlay: vi.fn(async () => ({ id: 'h_matilde' })),
  nameTaken: vi.fn<(name: string) => boolean>(() => false),
  dockerStart: vi.fn(),
  waitAgentHealth: vi.fn<(container: string, url: string, timeoutMs?: number) => string>(() => 'starting'),
  hostInfo: vi.fn<() => Record<string, string> | null>(() => null),
  invalidateReads: vi.fn(),
  execAsync: vi.fn<(file: string, args: string[], timeoutMs: number) => Promise<string>>(async () => ''),
}))

vi.mock('child_process', () => ({
  execSync: vi.fn(() => Buffer.from('')),
  execFileSync: vi.fn(() => Buffer.from('')),
}))

// The route runs `docker compose build` / `up` through the non-blocking
// execAsync.
vi.mock('@/lib/services/docker', () => ({ execAsync: h.execAsync }))

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const homedir = () => h.tmpHome
  return { ...actual, homedir, default: { ...actual, homedir } }
})

const baseline = vi.hoisted(() => ({ install: vi.fn(async () => []) }))
vi.mock('@/lib/services/templates', () => ({ installBaselineTemplates: baseline.install }))

const tmpl = vi.hoisted(() => ({ get: vi.fn(), install: vi.fn(async () => []) }))
vi.mock('@/lib/services/usecase-templates', () => ({
  getUseCaseTemplate: tmpl.get,
  installUseCaseTemplate: tmpl.install,
  templateEnabledPlugins: () => ['matilde'],
}))

vi.mock('@/lib/services', () => ({
  services: {
    docker: { isAvailable: () => true, pullImage: () => ({ ok: true }), waitAgentHealth: h.waitAgentHealth, start: h.dockerStart, hostInfo: h.hostInfo, invalidateReads: h.invalidateReads },
    config: { getSettings: () => ({ ...h.settings, dataDir: h.tmpData }) },
    keys: { getDecryptedValue: h.getDecryptedValue, list: h.list, update: h.update, setAssignment: h.setAssignment, add: h.add },
    harness: { createOverlay: h.createOverlay, list: () => [], nameTaken: h.nameTaken },
  },
}))

import { POST } from '@/app/api/setup/deploy/route'

function deploy(body: Record<string, unknown>) {
  return POST(new Request('http://localhost/api/setup/deploy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

describe('POST /api/setup/deploy — Phase 1 wiring', () => {
  beforeEach(() => {
    h.tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-home-'))
    h.tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-data-'))
    h.hermesDir = ''
    h.settings = { useLocalBuild: false, defaultImage: 'ghcr.io/x:latest' }
    h.getDecryptedValue.mockClear()
    h.update.mockClear()
    h.setAssignment.mockClear()
    h.add.mockClear()
    h.createOverlay.mockClear()
    h.createOverlay.mockResolvedValue({ id: 'h_matilde' })
    h.nameTaken.mockReset()
    h.nameTaken.mockReturnValue(false)
    h.dockerStart.mockClear()
    h.waitAgentHealth.mockReset()
    h.waitAgentHealth.mockReturnValue('starting')
    h.hostInfo.mockReset()
    h.hostInfo.mockReturnValue(null)
    h.invalidateReads.mockReset()
    h.execAsync.mockReset()
    h.execAsync.mockResolvedValue('')
    tmpl.get.mockReset()
    tmpl.install.mockReset()
    tmpl.install.mockResolvedValue([])
  })

  afterEach(() => {
    fs.rmSync(h.tmpHome, { recursive: true, force: true })
    fs.rmSync(h.tmpData, { recursive: true, force: true })
    if (h.hermesDir) fs.rmSync(h.hermesDir, { recursive: true, force: true })
  })

  it.each([[undefined, 60], [120, 120]])('writes the fleet turn limit when the setting is %s', async (defaultMaxTurns, expected) => {
    h.settings.defaultMaxTurns = defaultMaxTurns
    const result = await deploy({
      name: 'turn-limit', provider: 'anthropic', primaryModel: 'claude-opus-4-6', existingKeyId: 'k_known',
    })
    expect((await result.json()).ok).toBe(true)
    const config = fs.readFileSync(path.join(h.tmpHome, '.hermes-turn-limit', 'config.yaml'), 'utf-8')
    expect(config).toContain(`\nagent:\n  max_turns: ${expected}\n`)
  })

  it('local-build: builds the image as a separate step (build-appropriate timeout) before up -d', async () => {
    // useLocalBuild on, pointing at a source dir that has a Dockerfile.
    h.hermesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-src-'))
    fs.writeFileSync(path.join(h.hermesDir, 'Dockerfile'), 'FROM alpine\n')
    h.settings = { useLocalBuild: true, hermesDir: h.hermesDir }

    const res = await deploy({
      name: 'lb', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X',
    })
    expect((await res.json()).ok).toBe(true)

    // Compose runs in argv form (execFile, no shell), so the path is one
    // argument whatever characters settings.dataDir contains.
    const calls = h.execAsync.mock.calls
    const cmds = calls.map(c => [c[0], ...((c[1] as string[] | undefined) ?? [])].join(' '))
    const buildIdx = cmds.findIndex(c => /compose -f .* build$/.test(c))
    const upIdx = cmds.findIndex(c => /compose -f .* up -d/.test(c))

    // A dedicated build step runs, before the container start.
    expect(buildIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThan(buildIdx)
    // The build gets a build-appropriate timeout, not the short start timeout —
    // this is the fix for cold first-time builds blowing the 60s start window.
    expect(calls[buildIdx][0]).toBe('docker')
    const buildArgs = calls[buildIdx][1] as string[]
    expect(buildArgs.slice(0, 2)).toEqual(['compose', '-f'])
    expect(buildArgs[2]).toBe(path.join(h.tmpData, 'compose', 'lb', 'docker-compose.yml'))
    expect(calls[buildIdx][2]).toBeGreaterThanOrEqual(600000)
    expect(calls[upIdx][2]).toBe(120000)
  })

  // The route runs `docker compose up -d` itself, not through DockerService,
  // so it is the route that drops DockerService's read snapshot.
  describe('docker read snapshot', () => {
    const isUp = (args: unknown) => Array.isArray(args) && args.includes('up')


    it('is dropped after the container starts and before the first read that follows', async () => {
      const order: string[] = []
      h.execAsync.mockImplementation(async (_cmd: string, args: string[]) => {
        if (isUp(args)) order.push('up')
        return ''
      })
      h.invalidateReads.mockImplementation(() => { order.push('invalidate') })
      h.waitAgentHealth.mockImplementation(() => { order.push('healthCheck'); return 'starting' })
      h.createOverlay.mockImplementation(async () => { order.push('createOverlay'); return { id: 'h_matilde' } })

      const res = await deploy({ name: 'snap-ok', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect((await res.json()).ok).toBe(true)

      const up = order.indexOf('up')
      expect(up).toBeGreaterThanOrEqual(0)
      expect(order[up + 1]).toBe('invalidate')
      expect(order.indexOf('healthCheck')).toBeGreaterThan(up + 1)
      expect(order.indexOf('createOverlay')).toBeGreaterThan(up + 1)
    })

    it('is dropped when the container fails to start', async () => {
      h.execAsync.mockImplementation(async (_cmd: string, args: string[]) => {
        if (isUp(args)) throw new Error('no such image')
        return ''
      })

      const res = await deploy({ name: 'snap-fail', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toMatch(/Failed to start container/)
      expect(h.invalidateReads).toHaveBeenCalled()
    })

    it('is dropped when a local build fails', async () => {
      h.hermesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-src-'))
      fs.writeFileSync(path.join(h.hermesDir, 'Dockerfile'), 'FROM alpine\n')
      h.settings = { useLocalBuild: true, hermesDir: h.hermesDir }
      h.execAsync.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('build')) throw new Error('build failed')
        return ''
      })

      const res = await deploy({ name: 'snap-build', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect(res.status).toBe(500)
      expect(h.invalidateReads).toHaveBeenCalled()
    })
  })

  // A failed start hands back the research keys this deploy assigned. The
  // start can run for minutes, so a key may be reassigned meanwhile: then
  // only this agent's id comes off it.
  describe('research keys on a failed start', () => {
    type K = { id: string; provider: string; assignedTo: string[]; maskedValue: string; health: string }
    let store: K[]
    beforeEach(() => {
      store = [{ id: 'k_brave', provider: 'brave', assignedTo: ['h_other'], maskedValue: 'B…1', health: 'good' }]
      h.list.mockImplementation(() => structuredClone(store) as never)
      h.setAssignment.mockImplementation(((id: string, to: string[]) => { store.find((k) => k.id === id)!.assignedTo = [...to]; return [] }) as never)
      h.update.mockImplementation(((id: string, patch: { assignedTo: string[] }) => { store.find((k) => k.id === id)!.assignedTo = [...patch.assignedTo] }) as never)
    })
    afterEach(() => {
      h.list.mockReset()
      h.list.mockReturnValue([{ id: 'k_known', provider: 'anthropic', assignedTo: [], maskedValue: 'sk-a…123', health: 'good' }])
      h.setAssignment.mockReset()
      h.update.mockReset()
    })

    it('puts the key back as it was when nothing changed it meanwhile', async () => {
      h.execAsync.mockImplementation(async (_f: string, args: string[]) => {
        expect(store[0].assignedTo).toEqual(['h_other', 'h_keyback'])
        if (args.includes('up')) throw new Error('no such image')
        return ''
      })
      const res = await deploy({ name: 'keyback', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect(res.status).toBe(500)
      expect(store[0].assignedTo).toEqual(['h_other'])
    })

    it('keeps a reassignment made while the container was starting, and takes only this agent off', async () => {
      h.execAsync.mockImplementation(async (_f: string, args: string[]) => {
        if (args.includes('up')) {
          store[0].assignedTo = ['h_keyback2', 'h_third'] // someone reassigned the key meanwhile
          throw new Error('no such image')
        }
        return ''
      })
      const res = await deploy({ name: 'keyback2', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect(res.status).toBe(500)
      expect(store[0].assignedTo).toEqual(['h_third'])
    })
  })

  // A second deploy of a name already being deployed is refused. The guard is
  // on the agent's name as it will be stored, so spellings that become the same
  // name are one deploy.
  it('refuses a second deploy of the same agent name while one is in flight, whatever its spelling', async () => {
    let releaseUp!: () => void
    h.execAsync.mockImplementation(async (_f: string, args: string[]) => {
      if (args.includes('up')) await new Promise<void>((r) => { releaseUp = r })
      return ''
    })
    const first = deploy({ name: 'twin-agent', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
    await vi.waitFor(() => expect(releaseUp).toBeTypeOf('function'))
    const second = await deploy({ name: 'Twin Agent', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
    expect(second.status).toBe(409)
    expect((await second.json()).error).toMatch(/already being deployed/)
    releaseUp()
    expect((await first).status).toBe(200)
  })

  // The gateway listens on loopback inside the container, so the published
  // port answers nothing from the host. The deploy reads Docker's health,
  // which comes from the healthcheck that runs inside the container.
  describe('health in the response', () => {
    it('healthy when the container reports healthy, asking about the agent container and its published port', async () => {
      h.waitAgentHealth.mockReturnValue('healthy')
      const data = await (await deploy({ name: 'inside', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })).json()
      expect(data).toMatchObject({ ok: true, healthy: true, health: 'healthy' })
      const [container, url] = h.waitAgentHealth.mock.calls[0]
      expect(container).toBe('hermes-inside')
      expect(url).toBe(`http://localhost:${data.port}/health`)
    })

    it.each(['starting', 'unhealthy', 'stopped'])('%s: healthy is false and the state is reported', async (state) => {
      h.waitAgentHealth.mockReturnValue(state)
      const data = await (await deploy({ name: `s-${state}`, provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })).json()
      expect(data).toMatchObject({ ok: true, healthy: false, health: state })
    })

    it('registers the agent on the port its compose publishes', async () => {
      const data = await (await deploy({ name: 'portpin', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })).json()
      expect(h.createOverlay).toHaveBeenCalledWith(expect.objectContaining({ name: 'portpin', port: data.port }))
      const compose = fs.readFileSync(path.join(h.tmpData, 'compose', 'portpin', 'docker-compose.yml'), 'utf-8')
      expect(compose).toContain(`published: ${data.port}`)
    })
  })

  it('writes the API port on loopback by default and on settings.apiBindHost when set', async () => {
    const read = (slug: string) => fs.readFileSync(path.join(h.tmpData, 'compose', slug, 'docker-compose.yml'), 'utf-8')

    const a = await deploy({ name: 'bind-a', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
    expect((await a.json()).ok).toBe(true)
    expect(read('bind-a')).toMatch(/- host_ip: "127\.0\.0\.1"\n {8}published: \d+\n {8}target: 8642/)

    h.settings = { ...h.settings, apiBindHost: '100.64.0.9' }
    const b = await deploy({ name: 'bind-b', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
    expect((await b.json()).ok).toBe(true)
    expect(read('bind-b')).toMatch(/- host_ip: "100\.64\.0\.9"\n {8}published: \d+\n {8}target: 8642/)
  })

  // The state-volume layout follows the Docker ENGINE the deploy runs on
  // (lib/services/state-volume.ts): off on native Linux (#273), on for an
  // engine in a VM or one that cannot be identified, with settings.useStateVolume
  // as the override either way.
  describe('state-volume layout', () => {
    const NATIVE = { operatingSystem: 'Ubuntu 24.04.1 LTS', kernelVersion: '6.8.0-45-generic', osType: 'linux', endpoint: 'unix:///var/run/docker.sock' }
    const realPlatform = process.platform
    const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true })
    afterEach(() => setPlatform(realPlatform))

    const deployed = async (name: string) => {
      const res = await deploy({ name, provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect((await res.json()).ok).toBe(true)
      const compose = fs.readFileSync(path.join(h.tmpData, 'compose', name, 'docker-compose.yml'), 'utf-8')
      const on = compose.includes(`  state-init-${name}:`)
      expect(compose.includes(`- hermes-state-${name}:/state`)).toBe(on)
      expect(/^volumes:\s*$/m.test(compose)).toBe(on)
      return on
    }

    it('native Linux engine: plain bind mounts', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue(NATIVE)
      expect(await deployed('sv-native')).toBe(false)
    })

    it('Linux process, VM engine: the layout', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue({ ...NATIVE, operatingSystem: 'Docker Desktop', kernelVersion: '6.10.14-linuxkit' })
      expect(await deployed('sv-desktop')).toBe(true)
    })

    it('Linux process, engine not answering: the layout (the safe side)', async () => {
      setPlatform('linux')
      expect(await deployed('sv-unknown')).toBe(true)
    })

    it('macOS: the layout', async () => {
      setPlatform('darwin')
      h.hostInfo.mockReturnValue(NATIVE)
      expect(await deployed('sv-mac')).toBe(true)
    })

    it('settings.useStateVolume overrides in both directions', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue(NATIVE)
      h.settings = { ...h.settings, useStateVolume: true }
      expect(await deployed('sv-forced-on')).toBe(true)
      setPlatform('darwin')
      h.settings = { ...h.settings, useStateVolume: false }
      expect(await deployed('sv-forced-off')).toBe(false)
    })
  })

  // On a native Linux engine a bind mount keeps the host's file ownership, and
  // the agent's read-only root filesystem keeps the image from moving its user
  // onto the owning uid at boot. The deploy then adds the user-init service and
  // creates the two files it writes. Every other engine gets the file it
  // always got.
  describe('user-init service', () => {
    const NATIVE = { operatingSystem: 'Ubuntu 24.04.1 LTS', kernelVersion: '6.8.0-45-generic', osType: 'linux', endpoint: 'unix:///var/run/docker.sock' }
    const realPlatform = process.platform
    const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true })
    afterEach(() => setPlatform(realPlatform))

    const deployed = async (name: string) => {
      const res = await deploy({ name, provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect((await res.json()).ok).toBe(true)
      const composeDir = path.join(h.tmpData, 'compose', name)
      return { composeDir, compose: fs.readFileSync(path.join(composeDir, 'docker-compose.yml'), 'utf-8') }
    }

    it('native Linux engine: the service, its two files created empty, both mounted read-only', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue(NATIVE)
      const { composeDir, compose } = await deployed('ui-native')
      const dir = path.join(composeDir, 'user-init')
      expect(compose).toContain('  user-init-ui-native:')
      expect(compose).toContain(`      - ${dir}:/out`)
      expect(compose).toContain(`      - ${dir}/passwd:/etc/passwd:ro`)
      expect(compose).toContain(`      - ${dir}/group:/etc/group:ro`)
      expect(compose).toContain('    read_only: true')
      for (const f of ['passwd', 'group']) {
        const st = fs.lstatSync(path.join(dir, f))
        expect(st.isFile()).toBe(true)
        expect(st.size).toBe(0)
      }
      // The uid and gid: the ones written to the agent's .env, once more in the
      // compose file, where both services read them.
      const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-ui-native', '.env'), 'utf-8')
      const ids = [env.match(/^HERMES_UID=\d+$/m)![0], env.match(/^HERMES_GID=\d+$/m)![0]]
      expect(compose.split('\n').filter((l) => /^ {6}- HERMES_[UG]ID=/.test(l))).toEqual([...ids, ...ids].map((l) => `      - ${l}`))
      // The service gets nothing else of the agent's.
      expect(compose.slice(compose.indexOf('  user-init-ui-native:'), compose.indexOf('  hermes-ui-native:'))).not.toContain('.hermes-ui-native')
      // The files are outside the agent's data dir.
      expect(dir.startsWith(path.join(h.tmpHome, '.hermes-ui-native'))).toBe(false)
      // One probe answers both engine questions.
      expect(h.hostInfo).toHaveBeenCalledTimes(1)
    })

    it('user files that cannot be prepared: the deploy fails and leaves no agent behind', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue(NATIVE)
      // Something that is not a regular file where a user file has to go.
      fs.mkdirSync(path.join(h.tmpData, 'compose', 'ui-blocked', 'user-init', 'passwd'), { recursive: true })
      const res = await deploy({ name: 'ui-blocked', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
      expect(res.status).toBe(500)
      expect((await res.json()).ok).toBe(false)
      expect(fs.existsSync(path.join(h.tmpHome, '.hermes-ui-blocked'))).toBe(false)
      expect(fs.existsSync(path.join(h.tmpData, 'compose', 'ui-blocked', 'docker-compose.yml'))).toBe(false)
      expect(h.createOverlay).not.toHaveBeenCalled()
    })

    it('native Linux engine with the state volume forced on: still the service', async () => {
      setPlatform('linux')
      h.hostInfo.mockReturnValue(NATIVE)
      h.settings = { ...h.settings, useStateVolume: true }
      const { compose } = await deployed('ui-forced')
      expect(compose).toContain('  user-init-ui-forced:')
      expect(compose).toContain('  state-init-ui-forced:')
    })

    it.each([
      ['macOS', 'darwin', NATIVE],
      ['Windows', 'win32', NATIVE],
      ['Linux process, Docker Desktop engine', 'linux', { ...NATIVE, operatingSystem: 'Docker Desktop', kernelVersion: '6.10.14-linuxkit' }],
      ['Linux process, engine not answering', 'linux', null],
    ])('%s: no service, no files, no extra capability', async (_label, platform, info) => {
      setPlatform(platform)
      h.hostInfo.mockReturnValue(info)
      const { composeDir, compose } = await deployed('ui-other')
      expect(compose).not.toContain('user-init')
      expect(compose).not.toContain('/etc/passwd')
      expect(compose).not.toContain('FOWNER')
      expect(fs.readdirSync(composeDir)).toEqual(['docker-compose.yml'])
    })
  })

  // ── Base package (v1) ─────────────────────────────────────────────────────
  it('never re-hands the port of an agent on the shared VPN (it publishes nothing to docker ps)', async () => {
    // A shared-VPN agent keeps its port only as the stashed `#~ published:`
    // line in its compose; docker shows no published port for it.
    const { generateAgentCompose } = await import('@/lib/services/agent-deploy-templates')
    const dir = path.join(h.tmpData, 'compose', 'otter')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'),
      generateAgentCompose('otter', 8642, path.join(h.tmpHome, '.hermes-otter'), { image: 'x' }, { sharedVpn: 'private' }))
    const res = await deploy({ name: 'newbie', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })
    expect((await res.json()).ok).toBe(true)
    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-newbie', '.env'), 'utf-8')
    expect(env).toMatch(/^API_SERVER_PORT=8652$/m)
  })

  it('base package: passes the surface + packs to the shared injection point', async () => {
    baseline.install.mockClear()
    const res = await deploy({ name: 'pub', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X', surface: 'public' })
    expect((await res.json()).ok).toBe(true)
    expect(baseline.install).toHaveBeenCalledWith(path.join(h.tmpHome, '.hermes-pub'), { surface: 'public', packs: [] })
  })

  it('base package: a public agent still gets the browser config (browser is base research)', async () => {
    const res = await deploy({ name: 'pubbrw', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X', surface: 'public' })
    expect((await res.json()).ok).toBe(true)
    const config = fs.readFileSync(path.join(h.tmpHome, '.hermes-pubbrw', 'config.yaml'), 'utf-8')
    expect(config).toMatch(/^browser:\n/m)
  })

  it('base package: browser tools imply the browser-ops pack', async () => {
    baseline.install.mockClear()
    await deploy({ name: 'brw', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X', browserEnabled: true })
    expect(baseline.install).toHaveBeenCalledWith(expect.any(String), { surface: 'team', packs: ['browser-ops'] })
  })

  it('base package: refuses a public agent with browser tools or GitHub, before writing anything', async () => {
    for (const extra of [{ browserEnabled: true }, { githubToken: 'x' }, { packs: ['browser-ops'] }]) {
      const res = await deploy({ name: 'bad', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X', surface: 'public', ...extra })
      expect(res.status).toBe(400)
      expect(fs.existsSync(path.join(h.tmpHome, '.hermes-bad'))).toBe(false)
    }
    const res = await deploy({ name: 'bad', provider: 'anthropic', primaryModel: 'claude-opus-4-6', surface: 'galaxy' })
    expect(res.status).toBe(400)
  })

  it('refuses a GitHub token on a host that runs the token broker, before writing anything', async () => {
    fs.mkdirSync(path.join(h.tmpHome, '.config/hermes/github-app'), { recursive: true })
    fs.writeFileSync(path.join(h.tmpHome, '.config/hermes/github-app/private-key.pem'), 'unused')
    const res = await deploy({ name: 'brokered', provider: 'anthropic', primaryModel: 'm', llmKey: 'k', githubToken: 'not-a-real-token' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/ghkey roll brokered/)
    expect(fs.existsSync(path.join(h.tmpHome, '.hermes-brokered'))).toBe(false)
  })

  it('writes no GitHub credential for a new agent on a broker host, so a roll has nothing to strip', async () => {
    fs.mkdirSync(path.join(h.tmpHome, '.config/hermes/github-app'), { recursive: true })
    fs.writeFileSync(path.join(h.tmpHome, '.config/hermes/github-app/private-key.pem'), 'unused')
    const res = await deploy({ name: 'pixel', provider: 'anthropic', primaryModel: 'm', llmKey: 'k' })
    expect((await res.json()).ok).toBe(true)
    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-pixel', '.env'), 'utf-8')
    expect(env).not.toMatch(/GITHUB|GH_TOKEN/)
    expect(fs.readFileSync(path.join(h.tmpHome, '.hermes-pixel', 'config.yaml'), 'utf-8')).not.toMatch(/GITHUB_PERSONAL_ACCESS_TOKEN/)
    expect(scanEnvText(env)).toEqual([])
  })

  it('base package: SOUL is the shared default (no false per-group memory isolation claim)', async () => {
    await deploy({ name: 'soul', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X', persona: 'Warm and curious.' })
    const soul = fs.readFileSync(path.join(h.tmpHome, '.hermes-soul', 'SOUL.md'), 'utf-8')
    expect(soul).not.toMatch(/isolat/i)
    expect(soul).not.toMatch(/Mattermost/)
    expect(soul).toContain('Warm and curious.')
  })

  it('image mode (no local build) does not run a separate build step', async () => {
    await deploy({ name: 'img', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X' })

    const cmds = h.execAsync.mock.calls.map(c => [c[0], ...((c[1] as string[] | undefined) ?? [])].join(' '))
    expect(cmds.some(c => /compose -f .* build$/.test(c))).toBe(false)
    expect(cmds.some(c => /compose -f .* up -d/.test(c))).toBe(true)
  })

  it('refuses a name a stored agent already has, before writing anything', async () => {
    // The stored agent has no data dir on disk, so only the name check can
    // tell the name is taken.
    h.nameTaken.mockImplementation((name: string) => name === 'matilde')
    for (const name of ['matilde', 'Matilde']) {
      const res = await deploy({
        name, provider: 'anthropic', primaryModel: 'claude-opus-4-6',
        existingKeyId: 'k_known',
      })
      expect(res.status, name).toBe(409)
      expect((await res.json()).error, name).toContain('already exists')
    }
    expect(fs.readdirSync(h.tmpHome)).toEqual([])
    expect(fs.readdirSync(h.tmpData)).toEqual([])
    expect(h.createOverlay).not.toHaveBeenCalled()
    expect(h.getDecryptedValue).not.toHaveBeenCalled()
    expect(h.setAssignment).not.toHaveBeenCalled()
    expect(h.add).not.toHaveBeenCalled()
  })

  it('1A: resolves an existing key server-side, writes it to .env, records assignment', async () => {
    const res = await deploy({
      name: 'matilde', provider: 'anthropic', primaryModel: 'claude-opus-4-6',
      existingKeyId: 'k_known',
    })
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.harnessId).toBe('h_matilde')
    expect(h.getDecryptedValue).toHaveBeenCalledWith('k_known')

    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-matilde', '.env'), 'utf-8')
    expect(env).toContain('ANTHROPIC_API_KEY=sk-ant-api-REALVALUE123')

    // setAssignment (not the registry-only update) so the reused key's value is
    // written into the new agent's .env, keeping keys.json and .env in lockstep.
    expect(h.setAssignment).toHaveBeenCalledWith('k_known', ['h_matilde'], { who: 'unknown' })
  })

  it('1A: rejects an unknown existing key id', async () => {
    const res = await deploy({
      name: 'x', provider: 'anthropic', primaryModel: 'claude-opus-4-6', existingKeyId: 'k_missing',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).ok).toBe(false)
  })

  it('1A: saves a freshly-pasted key to the registry when asked', async () => {
    await deploy({
      name: 'fresh', provider: 'anthropic', primaryModel: 'claude-opus-4-6',
      llmKey: 'sk-ant-api-PASTED', saveKeyToRegistry: true,
    })
    expect(h.add).toHaveBeenCalledWith({ provider: 'anthropic', value: 'sk-ant-api-PASTED', assignedTo: ['h_matilde'] }, { who: 'unknown' })
  })

  it('1B: bundled ollama emits the sidecar compose + sidecar OLLAMA_BASE_URL', async () => {
    await deploy({
      name: 'sci', provider: 'ollama', primaryModel: 'qwen2.5:0.5b', bundledOllama: true,
    })
    const compose = fs.readFileSync(path.join(h.tmpData, 'compose', 'sci', 'docker-compose.yml'), 'utf-8')
    expect(compose).toContain('ollama-sci:')
    expect(compose).toContain('qwen2.5:0.5b')

    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-sci', '.env'), 'utf-8')
    expect(env).toContain('OLLAMA_BASE_URL=http://ollama-sci:11434/v1')
  })

  it('1B: host ollama (default) points at host.docker.internal and adds no sidecar', async () => {
    await deploy({ name: 'host', provider: 'ollama', primaryModel: 'qwen3:8b' })
    const compose = fs.readFileSync(path.join(h.tmpData, 'compose', 'host', 'docker-compose.yml'), 'utf-8')
    expect(compose).not.toContain('ollama-host:')
    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-host', '.env'), 'utf-8')
    expect(env).toContain('OLLAMA_BASE_URL=http://host.docker.internal:11434/v1')
  })

  it('notion: enabled + key → notion MCP server in config.yaml, literal key in .env', async () => {
    const res = await deploy({
      name: 'ntn', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-x',
      notionEnabled: true, notionKey: 'ntn_test123',
    })
    expect((await res.json()).ok).toBe(true)

    // Command-based server, same shape the github MCP uses (npx works in-image).
    const cfg = fs.readFileSync(path.join(h.tmpHome, '.hermes-ntn', 'config.yaml'), 'utf-8')
    expect(cfg).toContain('  notion:')
    expect(cfg).toContain('command: npx')
    expect(cfg).toContain('@notionhq/notion-mcp-server')
    // MCP server reads NOTION_TOKEN, mapped from the canonical NOTION_API_KEY.
    expect(cfg).toContain('NOTION_TOKEN: "${NOTION_API_KEY}"')

    // Only the canonical NOTION_API_KEY is written as a literal (env_file, never
    // a compose override); no duplicate NOTION_TOKEN literal that could go stale.
    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-ntn', '.env'), 'utf-8')
    expect(env).toContain('NOTION_API_KEY=ntn_test123')
    expect(env).not.toContain('NOTION_TOKEN=')
  })

  it('notion: disabled → no notion MCP server and no notion env vars', async () => {
    await deploy({
      name: 'nono', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-x',
    })
    const cfg = fs.readFileSync(path.join(h.tmpHome, '.hermes-nono', 'config.yaml'), 'utf-8')
    expect(cfg).not.toContain('notion')
    const env = fs.readFileSync(path.join(h.tmpHome, '.hermes-nono', '.env'), 'utf-8')
    expect(env).not.toContain('NOTION')
  })

  it('notion: enabled without a key → server omitted (gated like github)', async () => {
    await deploy({
      name: 'nokey', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-x',
      notionEnabled: true,
    })
    const cfg = fs.readFileSync(path.join(h.tmpHome, '.hermes-nokey', 'config.yaml'), 'utf-8')
    expect(cfg).not.toContain('notion')
  })

  // Phase 2: use-case template (e.g. Matilde)
  it('P2: installs the chosen use-case template after baseline', async () => {
    const template = { id: 'matilde', name: 'Matilde', description: '', artifacts: [], recommends: {} }
    tmpl.get.mockReturnValue(template)
    const res = await deploy({
      name: 'sci', provider: 'anthropic', primaryModel: 'claude-opus-4-6', template: 'matilde', llmKey: 'sk-ant-api-x',
    })
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(tmpl.get).toHaveBeenCalledWith('matilde')
    // The harness name is passed through so the template SOUL's {{AGENT_NAME}} gets filled.
    expect(tmpl.install).toHaveBeenCalledWith(path.join(h.tmpHome, '.hermes-sci'), template, { agentName: 'sci' })
    // template's enabled plugin is written into config.yaml plugins.enabled
    const cfg = fs.readFileSync(path.join(h.tmpHome, '.hermes-sci', 'config.yaml'), 'utf-8')
    expect(cfg).toContain('matilde')
  })

  it('P2: a template install failure removes the half-written agent dir (no leftover .env)', async () => {
    tmpl.get.mockReturnValue({ id: 'matilde', name: 'Matilde', description: '', artifacts: [], recommends: {} })
    tmpl.install.mockRejectedValue(new Error('Refused: injection scan'))
    const res = await deploy({
      name: 'sci', provider: 'anthropic', primaryModel: 'claude-opus-4-6', template: 'matilde', llmKey: 'sk-ant-api-x',
    })
    expect(res.status).toBe(500)
    expect(fs.existsSync(path.join(h.tmpHome, '.hermes-sci'))).toBe(false)
  })

  it('P2: rejects an unknown template id with 400 and installs nothing', async () => {
    tmpl.get.mockReturnValue(undefined)
    const res = await deploy({
      name: 'x', provider: 'anthropic', primaryModel: 'claude-opus-4-6', template: 'bogus', llmKey: 'sk-ant-api-x',
    })
    expect(res.status).toBe(400)
    expect(tmpl.install).not.toHaveBeenCalled()
  })

  // ── Only Hermes can be deployed. The Hermes-to-Letta bridge is gone ───
  // A request for a retired or unknown runtime is refused before any side
  // effect: no agent dir, no compose, no overlay row, no Docker call, no key
  // written, nothing under <dataDir>/letta.
  const expectNothingCreated = async () => {
    const { execFileSync, execSync } = await import('child_process')
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled()
    expect(vi.mocked(execSync)).not.toHaveBeenCalled()
    expect(h.execAsync).not.toHaveBeenCalled()
    expect(h.dockerStart).not.toHaveBeenCalled()
    expect(h.createOverlay).not.toHaveBeenCalled()
    expect(h.add).not.toHaveBeenCalled()
    expect(h.update).not.toHaveBeenCalled()
    expect(h.setAssignment).not.toHaveBeenCalled()
    expect(h.getDecryptedValue).not.toHaveBeenCalled()
    expect(fs.readdirSync(h.tmpHome)).toEqual([])
    expect(fs.readdirSync(h.tmpData)).toEqual([])
  }

  it.each(['letta', 'letta-server'])('runtime %s: 400 "retired", creates nothing', async (runtime) => {
    h.waitAgentHealth.mockReturnValue('healthy') // would let the old brain-then-door path succeed
    const { execFileSync, execSync } = await import('child_process')
    vi.mocked(execFileSync).mockClear()
    vi.mocked(execSync).mockClear()

    const res = await deploy({
      name: 'scout', runtime, lettaModel: 'anthropic/claude-3-5-sonnet',
      provider: 'anthropic', primaryModel: 'claude-opus-4-6', existingKeyId: 'k_known',
    })
    const data = await res.json()
    expect(res.status).toBe(400)
    expect(data.ok).toBe(false)
    expect(data.error).toMatch(/retired/i)
    expect(data.error).toContain(runtime)
    await expectNothingCreated()
  })

  it('unknown runtime: 400, creates nothing (never defaults to Hermes)', async () => {
    const { execFileSync, execSync } = await import('child_process')
    vi.mocked(execFileSync).mockClear()
    vi.mocked(execSync).mockClear()
    const res = await deploy({
      name: 'scout', runtime: 'pi-from-the-future', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'FAKE-key',
    })
    const data = await res.json()
    expect(res.status).toBe(400)
    expect(data.error).toMatch(/unknown runtime/i)
    await expectNothingCreated()
  })

  it('control: the same body with runtime "hermes" deploys', async () => {
    // Proves expectNothingCreated can fail: this request does create things.
    h.createOverlay.mockResolvedValue({ id: 'h_scout' })
    const res = await deploy({
      name: 'scout', runtime: 'hermes', provider: 'anthropic', primaryModel: 'claude-opus-4-6', llmKey: 'sk-ant-api-X',
    })
    const data = await res.json()
    expect(res.status).toBe(200)
    expect(data).not.toHaveProperty('brainAgentId')
    expect(data.runtime).toBeUndefined()
    expect(h.createOverlay).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(h.tmpHome, '.hermes-scout', '.env'))).toBe(true)
    expect(fs.readFileSync(path.join(h.tmpHome, '.hermes-scout', '.env'), 'utf-8')).not.toMatch(/LETTA/i)
  })
})
