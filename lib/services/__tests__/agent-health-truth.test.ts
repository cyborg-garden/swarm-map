// @vitest-environment node
//
// An agent is healthy only when its gateway answers. A container can stay
// "running" after the gateway inside it has stopped, so container state alone
// is not health. The agent compose carries a Docker healthcheck that asks the
// gateway's /health from inside the container (the gateway listens on
// loopback there), and Swarm Map reads Docker's health state wherever it
// reports status. A container without a healthcheck (an agent deployed before
// the healthcheck existed) is reported from container state, as before.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const exec = vi.hoisted(() => ({ fn: vi.fn(), async: vi.fn() }))
vi.mock('child_process', async (orig) => ({ ...(await orig<typeof import('child_process')>()), execFileSync: exec.fn, execFile: exec.async }))

import { DockerService } from '../docker'
import { HarnessService } from '../harness'
import { Storage } from '../storage'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import { generateStandaloneCompose, AGENT_HEALTHCHECK, agentRunsGatewayApi, setComposeImage } from '../harness-compose'
import { generateAgentCompose } from '../agent-deploy-templates'
import { applySharedVpnToCompose } from '../shared-vpn'
import { containerUp } from '@/lib/types'
import { markRestarting, isRestarting } from '../restart-tracker'
import { driftTargets } from '../drift'

/** The lines of one service, from its key to the next 2-space key. */
function serviceBlock(compose: string, service: string): string {
  const lines = compose.split('\n')
  const start = lines.indexOf(`  ${service}:`)
  expect(start, `service ${service}`).toBeGreaterThanOrEqual(0)
  let end = start + 1
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

describe('the agent compose healthcheck', () => {
  // The published image runs the gateway's API server on every boot.
  const IMAGE = { image: 'ghcr.io/cyborg-garden/hermes-agent-mt:latest' }
  const variants: Array<[string, string]> = [
    ['deploy, VM engine', generateAgentCompose('sci', 8652, '/home/u/.hermes-sci', IMAGE)],
    ['deploy, native Linux engine', generateAgentCompose('sci', 8652, '/home/u/.hermes-sci', IMAGE, { userInitDir: '/home/u/.hermes-swarm-map/compose/sci/user-init' })],
    ['deploy, shared VPN', generateAgentCompose('sci', 8652, '/home/u/.hermes-sci', IMAGE, { sharedVpn: 'private' })],
    ['standalone', generateStandaloneCompose('sci', 8652, '/home/u/.hermes-sci', { imageOrBuild: IMAGE })],
    ['standalone, per-agent VPN', generateStandaloneCompose('sci', 8652, '/home/u/.hermes-sci', { imageOrBuild: IMAGE, vpnEnabled: true })],
    ['standalone, shared VPN', generateStandaloneCompose('sci', 8652, '/home/u/.hermes-sci', { imageOrBuild: IMAGE, sharedVpn: 'private' })],
  ]

  it.each(variants)('%s: the hermes service asks the gateway from inside the container', (_name, compose) => {
    const block = serviceBlock(compose, 'hermes-sci')
    expect(block).toContain(AGENT_HEALTHCHECK)
    // Loopback inside the container, on the port the gateway reads from its
    // environment ($$ is a literal $ for compose, expanded by the shell in
    // the container), never the host-published port.
    expect(block).toMatch(/test: \["CMD-SHELL", "curl -fsS[^"]*http:\/\/127\.0\.0\.1:\$\$\{API_SERVER_PORT:-8642\}\/health"\]/)
    // First boot installs dependencies; a booting agent is "starting", not "unhealthy".
    expect(block).toMatch(/start_period: \d+m/)
  })

  it.each(variants)('%s: only the hermes service gets it, and the API publish stays on loopback', (_name, compose) => {
    expect(compose.split(AGENT_HEALTHCHECK).length - 1).toBe(1)
    expect(compose).not.toMatch(/API_SERVER_HOST/)
    for (const m of compose.matchAll(/host_ip: "?([^"\n]+)"?\n\s+published: (\d+)\n\s+target: 8642/g)) {
      expect(m[1]).toBe('127.0.0.1')
    }
  })

  it('the shared-VPN transform keeps it (the check runs in the shared namespace, on the pinned port)', () => {
    const plain = generateAgentCompose('sci', 8652, '/home/u/.hermes-sci', IMAGE)
    const joined = applySharedVpnToCompose(plain, 'sci', 8652, 'private')
    const block = serviceBlock(joined, 'hermes-sci')
    expect(block).toContain(AGENT_HEALTHCHECK)
    expect(block).toContain('- API_SERVER_PORT=8652 # shared-vpn')
  })

  it('the published image: the recorded VM-engine file plus the healthcheck, nothing else', () => {
    const recorded = fs.readFileSync(path.join(__dirname, 'fixtures', 'agent-compose-vm-engine.yml'), 'utf-8')
    const expected = recorded
      .split('image: ghcr.io/x:latest').join(`image: ${IMAGE.image}`)
      .replace('    command: gateway\n', () => `    command: gateway\n${AGENT_HEALTHCHECK}\n`)
    expect(generateAgentCompose('sci', 8642, '/home/u/.hermes-sci', IMAGE)).toBe(expected)
  })

  it('a digest pin of the published image gets it too', () => {
    const c = generateAgentCompose('sci', 8652, '/d', { image: 'ghcr.io/cyborg-garden/hermes-agent-mt@sha256:abc' })
    expect(c).toContain(AGENT_HEALTHCHECK)
  })

  // An image built from another source may never start the API server (it
  // needs a key that only the published image's boot generates), so its
  // healthcheck could never pass. Those agents keep the container-state judgement.
  const without: Array<[string, string]> = [
    ['deploy, build source', generateAgentCompose('sci', 8652, '/d', { build: '/src/hermes' })],
    ['deploy, build source, native Linux', generateAgentCompose('sci', 8652, '/d', { build: '/src/hermes' }, { userInitDir: '/u' })],
    ['deploy, a locally built image', generateAgentCompose('sci', 8652, '/d', { image: 'hermes-personal:latest' })],
    ['deploy, another registry image', generateAgentCompose('sci', 8652, '/d', { image: 'ghcr.io/x:latest' })],
    ['deploy, a lookalike repository', generateAgentCompose('sci', 8652, '/d', { image: 'ghcr.io/cyborg-garden/hermes-agent-mt-fork:latest' })],
    ['standalone, build source', generateStandaloneCompose('sci', 8652, '/d', { imageOrBuild: { build: '/src/hermes' } })],
    ['standalone, build source, per-agent VPN', generateStandaloneCompose('sci', 8652, '/d', { imageOrBuild: { build: '/src/hermes' }, vpnEnabled: true })],
    ['standalone, another image', generateStandaloneCompose('sci', 8652, '/d', { imageOrBuild: { image: 'hermes-personal:latest' } })],
  ]
  it.each(without)('%s: no healthcheck', (_name, compose) => {
    expect(compose).not.toContain('healthcheck:\n      test: ["CMD-SHELL", "curl')
    expect(serviceBlock(compose, 'hermes-sci')).not.toContain('healthcheck:')
  })

  it('agentRunsGatewayApi names exactly the published repository', () => {
    expect(agentRunsGatewayApi({ image: 'ghcr.io/cyborg-garden/hermes-agent-mt' })).toBe(true)
    expect(agentRunsGatewayApi({ image: 'ghcr.io/cyborg-garden/hermes-agent-mt:2026-12-01' })).toBe(true)
    expect(agentRunsGatewayApi({ build: '/src/hermes-agent-mt' })).toBe(false)
    expect(agentRunsGatewayApi({ image: 'evil.example/ghcr.io/cyborg-garden/hermes-agent-mt:latest' })).toBe(false)
  })
})

describe('an image change keeps the healthcheck in step with the new image', () => {
  const PUBLISHED = 'ghcr.io/cyborg-garden/hermes-agent-mt:latest'
  const LOCAL = 'hermes-agent-mt:local'
  const USER_INIT = { userInitDir: '/home/u/.hermes-swarm-map/compose/sci/user-init' }
  const kinds: Array<[string, (image: string) => string]> = [
    ['deploy, VM engine', (image) => generateAgentCompose('sci', 8642, '/d', { image })],
    ['deploy, native Linux engine', (image) => generateAgentCompose('sci', 8642, '/d', { image }, USER_INIT)],
    ['deploy, shared VPN', (image) => generateAgentCompose('sci', 8642, '/d', { image }, { sharedVpn: 'private' })],
    ['standalone, per-agent VPN', (image) => generateStandaloneCompose('sci', 8642, '/d', { imageOrBuild: { image }, vpnEnabled: true })],
  ]

  it.each(kinds)('%s: published -> other removes it, other -> published adds it, both the generated bytes', (_n, gen) => {
    expect(setComposeImage(gen(PUBLISHED), LOCAL)).toBe(gen(LOCAL))
    expect(setComposeImage(gen(LOCAL), PUBLISHED)).toBe(gen(PUBLISHED))
  })

  it.each(kinds)('%s: repeat calls change nothing more (one block at most)', (_n, gen) => {
    const once = setComposeImage(gen(LOCAL), PUBLISHED)
    expect(setComposeImage(once, PUBLISHED)).toBe(once)
    expect(once.split(AGENT_HEALTHCHECK).length - 1).toBe(1)
    const off = setComposeImage(once, LOCAL)
    expect(setComposeImage(off, LOCAL)).toBe(off)
    expect(off).not.toContain('healthcheck:')
  })

  it('build source -> published image gains it', () => {
    const c = setComposeImage(generateAgentCompose('sci', 8642, '/d', { build: '/src/hermes' }), PUBLISHED)
    expect(c.split(AGENT_HEALTHCHECK).length - 1).toBe(1)
    expect(serviceBlock(c, 'hermes-sci')).toContain(AGENT_HEALTHCHECK)
  })

  it('leaves a healthcheck someone wrote by hand alone', () => {
    const mine = '    healthcheck:\n      test: ["CMD", "true"]\n      interval: 1m'
    const c = gen(LOCAL).replace('    command: gateway\n', () => `    command: gateway\n${mine}\n`)
    for (const image of [PUBLISHED, LOCAL]) {
      const out = setComposeImage(c, image)
      expect(out).toContain(mine)
      expect(out).not.toContain(AGENT_HEALTHCHECK)
    }
    function gen(image: string) { return generateAgentCompose('sci', 8642, '/d', { image }) }
  })
})

describe('DockerService reads Docker health', () => {
  beforeEach(() => exec.fn.mockReset())

  it('inspectState carries the health status when the container has a healthcheck', () => {
    exec.fn.mockReturnValue(Buffer.from('true|running|0|2026-06-18T23:10:59Z|unhealthy'))
    expect(new DockerService().inspectState('hermes-a')).toEqual({
      running: true, status: 'running', restartCount: 0, startedAt: '2026-06-18T23:10:59Z', health: 'unhealthy',
    })
    const args = exec.fn.mock.calls[0][1] as string[]
    expect(args.join(' ')).toContain('.State.Health')
  })

  it('inspectState has no health for a container without a healthcheck', () => {
    exec.fn.mockReturnValue(Buffer.from('true|running|0|2026-06-18T23:10:59Z|'))
    const s = new DockerService().inspectState('hermes-a')!
    expect('health' in s).toBe(false)
  })

  it('inspectContainers carries the compose ps Health field', () => {
    exec.fn.mockReturnValue(Buffer.from([
      JSON.stringify({ Name: 'hermes-a', Service: 'hermes-a', State: 'running', Status: 'Up 2 minutes (unhealthy)', Health: 'unhealthy', Publishers: [] }),
      JSON.stringify({ Name: 'hermes-b', Service: 'hermes-b', State: 'running', Status: 'Up 2 days', Health: '', Publishers: [] }),
    ].join('\n')))
    const [a, b] = new DockerService().inspectContainers('p')
    expect(a.health).toBe('unhealthy')
    expect('health' in b).toBe(false)
  })

  // waitAgentHealth runs `docker inspect` and curl through the non-blocking
  // execFile and waits between polls on a timer: driven here on fake timers.
  describe('waitAgentHealth', () => {
    const URL = 'http://localhost:8642/health'
    beforeEach(() => {
      exec.fn.mockReset()
      exec.async.mockReset()
      vi.useFakeTimers()
      vi.setSystemTime(0)
    })
    afterEach(() => vi.useRealTimers())

    /** Answer each non-blocking call with `answer(cmd, args)`: a string is stdout, an Error a failed call. */
    const answerWith = (answer: (cmd: string, args: string[]) => string | Error) => {
      const calls: string[][] = []
      exec.async.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string) => void) => {
        calls.push([cmd, ...(args ?? [])])
        const r = answer(cmd, args)
        void Promise.resolve().then(() => (r instanceof Error ? cb(r, '') : cb(null, r)))
        return { unref: vi.fn(), kill: vi.fn(), stdout: { unref: vi.fn() }, stderr: { unref: vi.fn() }, stdin: { end: vi.fn() } }
      })
      return calls
    }
    /** inspect answers in turn; the host-side curl always fails (the gateway listens on loopback in the container). */
    const docker = (...inspect: string[]) => {
      let i = 0
      return answerWith((cmd) => {
        if (cmd === 'curl') return new Error('curl: (52) Empty reply from server')
        return inspect[Math.min(i++, inspect.length - 1)]
      })
    }
    /** Run the wait to its end on the fake clock. */
    const settle = async <T,>(p: Promise<T>): Promise<T> => {
      let out: { v: T } | undefined
      void p.then((v) => { out = { v } })
      while (!out) await vi.advanceTimersByTimeAsync(500)
      return out.v
    }

    it('healthy once Docker says so, though the published port answers nothing', async () => {
      const calls = docker('true|running|0|t|starting', 'true|running|0|t|healthy')
      expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 30000))).toBe('healthy')
      expect(calls.some((c) => c[0] === 'curl')).toBe(false)
      // Nothing in the wait blocks the event loop.
      expect(exec.fn).not.toHaveBeenCalled()
    })

    it('unhealthy at once when Docker says unhealthy', async () => {
      docker('true|running|0|t|unhealthy')
      expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 30000))).toBe('unhealthy')
    })

    it('starting when the boot outlasts the wait', async () => {
      docker('true|running|0|t|starting')
      expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 30000))).toBe('starting')
      expect(Date.now()).toBeGreaterThanOrEqual(30000)
    })

    it('stopped when the container is missing or not running through the wait (never "starting")', async () => {
      for (const inspect of [null, 'false|exited|0|t|', 'false|exited|0|t|unhealthy']) {
        answerWith(() => (inspect === null ? new Error('No such object') : inspect))
        expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 10000))).toBe('stopped')
      }
    })

    it('a container that comes up within the wait is not reported stopped', async () => {
      docker('false|created|0|t|', 'true|running|0|t|starting', 'true|running|0|t|healthy')
      expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 30000))).toBe('healthy')
    })

    it('with no healthcheck, asks the published port as before', async () => {
      const calls = answerWith((cmd) => (cmd === 'curl' ? '{"status":"ok"}' : 'true|running|0|t|'))
      expect(await settle(new DockerService().waitAgentHealth('hermes-a', URL, 30000))).toBe('healthy')
      expect(calls.some((c) => c[0] === 'curl' && c.includes(URL))).toBe(true)
    })

    it('waits two seconds between polls on a timer', async () => {
      docker('true|running|0|t|starting')
      let result: string | undefined
      void new DockerService().waitAgentHealth('hermes-a', URL, 30000).then((r) => { result = r })
      await vi.advanceTimersByTimeAsync(5000)
      expect(exec.async).toHaveBeenCalledTimes(3)
      expect(result).toBeUndefined()
    })
  })
})

describe('HarnessService reports Docker health', () => {
  let tmp: string
  let storage: Storage
  let docker: DockerService
  let service: HarnessService
  let composeFile: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-health-'))
    vi.spyOn(os, 'homedir').mockReturnValue(tmp)
    storage = new Storage(tmp)
    docker = new DockerService()
    service = new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))
    composeFile = path.join(tmp, 'docker-compose.yml')
    fs.writeFileSync(composeFile, 'services: {}\n')
    storage.write('settings.json', { hermesDir: tmp, dataDir: tmp, theme: 'light', composeFiles: [composeFile] })
    storage.write('harnesses.json', [{ id: 'h_a', name: 'a', composeFile, serviceName: 'hermes-a' }])
    vi.spyOn(docker, 'isAvailable').mockReturnValue(true)
    vi.spyOn(docker, 'listComposeProjects').mockReturnValue([{ name: 'a', status: 'running', configFiles: [composeFile] }])
    vi.spyOn(docker, 'getAllContainerStats').mockReturnValue({})
    vi.spyOn(docker, 'listContainers').mockReturnValue([])
    vi.spyOn(docker, 'restart').mockResolvedValue()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const container = (health?: 'healthy' | 'starting' | 'unhealthy') =>
    vi.spyOn(docker, 'inspectContainers').mockReturnValue([{
      name: 'hermes-a', service: 'hermes-a', state: 'running', status: 'Up 5 minutes', ports: [], composeFile,
      ...(health ? { health } : {}),
    }])
  const state = (health: 'healthy' | 'starting' | 'unhealthy' | undefined, startedAt = new Date(Date.now() - 3_600_000).toISOString()) =>
    vi.spyOn(docker, 'inspectState').mockReturnValue({ running: true, status: 'running', restartCount: 0, startedAt, ...(health ? { health } : {}) })

  it('a running container whose healthcheck says unhealthy is listed unhealthy', () => {
    container('unhealthy')
    expect(service.list().find((h) => h.id === 'h_a')!.status).toBe('unhealthy')
  })

  it('starting is listed starting', () => {
    container('starting')
    expect(service.list().find((h) => h.id === 'h_a')!.status).toBe('starting')
  })

  it('healthy is listed running', () => {
    container('healthy')
    expect(service.list().find((h) => h.id === 'h_a')!.status).toBe('running')
  })

  it('no healthcheck: listed from container state, as before', () => {
    container(undefined)
    expect(service.list().find((h) => h.id === 'h_a')!.status).toBe('running')
  })

  it('"restart all running" still restarts an agent whose container runs but whose gateway does not answer', async () => {
    container('unhealthy')
    expect((await service.restartRunning({ force: true })).restarted).toEqual(['h_a'])
  })

  it('agentHealth: unhealthy, starting and healthy follow Docker health', () => {
    state('unhealthy')
    expect(service.agentHealth('h_a')).toMatchObject({ status: 'unhealthy', running: true })
    state('starting')
    expect(service.agentHealth('h_a')).toMatchObject({ status: 'starting', running: true })
    // Healthy means the gateway answered, even seconds after a start.
    state('healthy', new Date(Date.now() - 2000).toISOString())
    expect(service.agentHealth('h_a')).toMatchObject({ status: 'healthy', running: true })
  })

  it('agentHealth: a crash loop is unhealthy even while Docker still says starting', () => {
    vi.spyOn(docker, 'inspectState').mockReturnValue({ running: true, status: 'running', restartCount: 5, startedAt: new Date(Date.now() - 3_000).toISOString(), health: 'starting' })
    expect(service.agentHealth('h_a').status).toBe('unhealthy')
    vi.spyOn(docker, 'inspectState').mockReturnValue({ running: true, status: 'running', restartCount: 5, startedAt: new Date(Date.now() - 3_000).toISOString(), health: 'unhealthy' })
    expect(service.agentHealth('h_a').status).toBe('unhealthy')
  })

  it('agentHealth: Docker health decides over old restarts; restarts count only without a healthcheck', () => {
    vi.spyOn(docker, 'inspectState').mockReturnValue({ running: true, status: 'running', restartCount: 5, startedAt: new Date(Date.now() - 3_600_000).toISOString(), health: 'healthy' })
    expect(service.agentHealth('h_a').status).toBe('healthy')
    vi.spyOn(docker, 'inspectState').mockReturnValue({ running: true, status: 'running', restartCount: 5, startedAt: new Date(Date.now() - 3_600_000).toISOString() })
    expect(service.agentHealth('h_a').status).toBe('unhealthy')
  })

  it('a restart in flight ends once the container runs, even while its gateway is still starting', () => {
    container('starting')
    markRestarting('h_a', 'rebuild')
    expect(service.list().find((h) => h.id === 'h_a')!.status).toBe('starting')
    expect(isRestarting('h_a')).toBe(false)
  })

  it('agentHealth with no healthcheck: the old rules (young = starting, else healthy)', () => {
    state(undefined, new Date(Date.now() - 2000).toISOString())
    expect(service.agentHealth('h_a').status).toBe('starting')
    state(undefined)
    expect(service.agentHealth('h_a').status).toBe('healthy')
  })

  it('createOverlay keeps the port it is given (the deploy has already published it)', async () => {
    const o = await service.createOverlay({ name: 'deployed', port: 8642 })
    expect(o.apiPort).toBe(8642)
    expect(o.channel).toBe(':8642')
  })
})

describe('containerUp', () => {
  it('is true for every status of a running container and false otherwise', () => {
    expect(['running', 'starting', 'unhealthy'].map((s) => containerUp(s as never))).toEqual([true, true, true])
    expect(['idle', 'stopped', 'error', 'restarting'].map((s) => containerUp(s as never))).toEqual([false, false, false, false])
  })
})

describe('drift targets', () => {
  it('count a starting or unhealthy agent as running (its container runs)', () => {
    // A folder of this test's own that is never created: nothing at the top of the disk.
    const root = path.join(os.tmpdir(), `agent-health-drift-${process.pid}`)
    const base = { name: 'a', serviceName: 'hermes-a', composeFile: path.join(root, 'compose', 'a', 'docker-compose.yml') }
    const targets = driftTargets({
      harnesses: (['running', 'starting', 'unhealthy', 'stopped'] as const).map((status, i) => ({ ...base, id: `h_${i}`, status })) as never,
      composeBaseDir: path.join(root, 'no-compose-dir'),
    })
    expect(targets.map((t) => t.running)).toEqual([true, true, true, false])
  })
})
