// @vitest-environment node
//
// The long Docker steps (image pull, `compose up` / `build`, stop, down,
// volume removal, the build-source git sync, the post-deploy health wait)
// must leave the Node event loop free, so other requests are answered while
// they run. These tests run the real DockerService and the real deploy route
// over a fake `docker` / `git` CLI in which every slow command takes SLOW_MS:
// through the blocking child_process calls it holds the event loop (a busy
// wait, as a real execFileSync does), through execFile it answers on a timer.
// A 10 ms ticker runs beside each step; the longest gap between two ticks is
// how long the event loop was held.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const SLOW_MS = 300
/** Well under SLOW_MS, well over a normal scheduling delay. */
const MAX_GAP_MS = 150

const fake = vi.hoisted(() => ({
  /** Every command the code ran, joined, with how it ran it. */
  calls: [] as string[],
  inspect: 'true|running|0|t|healthy',
}))

/** The commands that take minutes on a real engine. */
function isSlow(file: string, args: string[]): boolean {
  if (file === 'git') return true
  if (file !== 'docker') return false
  if (args[0] === 'pull' || args[0] === 'volume' || args[0] === 'run') return true
  return args[0] === 'compose' && ['up', 'build', 'stop', 'down'].some((v) => args.includes(v))
}

function answer(file: string, args: string[]): string {
  if (file === 'git') {
    const a = args.join(' ')
    if (a.includes('--is-inside-work-tree')) return 'true\n'
    if (a.includes('--abbrev-ref HEAD')) return 'main\n'
    if (a.includes('@{u}')) return 'origin/main\n'
    if (a.includes('rev-parse --short HEAD')) return 'abc1234\n'
    if (a.includes('rev-parse HEAD')) return 'a'.repeat(40) + '\n'
    return ''
  }
  if (args[0] === 'inspect') return fake.inspect
  return ''
}

vi.mock('child_process', async (orig) => {
  const real = await orig<typeof import('child_process')>()
  const busyWait = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* holds the event loop */ } }
  const execFileSync = vi.fn((file: string, args: string[] = []) => {
    fake.calls.push(`sync ${file} ${args.join(' ')}`)
    if (isSlow(file, args)) busyWait(SLOW_MS)
    return Buffer.from(answer(file, args))
  })
  const execSync = vi.fn((cmd: string) => {
    fake.calls.push(`sync-shell ${cmd}`)
    return Buffer.from('')
  })
  const execFile = vi.fn((file: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string, errOut: string) => void) => {
    fake.calls.push(`async ${file} ${args.join(' ')}`)
    setTimeout(() => cb(null, answer(file, args), ''), isSlow(file, args) ? SLOW_MS : 1)
    return { unref: () => {}, kill: () => true, stdout: null, stderr: null, stdin: { end: () => {} } }
  })
  const spawn = vi.fn(() => ({ unref: () => {}, on: () => {} }))
  const mod = { ...real, execFileSync, execSync, execFile, spawn }
  return { ...mod, default: mod }
})

/** Run `work` beside a 10 ms ticker; resolve with its result and the longest gap between ticks. */
async function measure<T>(work: () => Promise<T>): Promise<{ result: T; maxGap: number; ticks: number }> {
  let last = Date.now()
  let maxGap = 0
  let ticks = 0
  const ticker = setInterval(() => {
    const now = Date.now()
    maxGap = Math.max(maxGap, now - last)
    last = now
    ticks++
  }, 10)
  try {
    const result = await work()
    maxGap = Math.max(maxGap, Date.now() - last)
    return { result, maxGap, ticks }
  } finally {
    clearInterval(ticker)
  }
}

import { DockerService } from '../docker'

describe('long Docker steps leave the event loop free', () => {
  let docker: DockerService
  beforeEach(() => {
    fake.calls = []
    fake.inspect = 'true|running|0|t|healthy'
    docker = new DockerService()
  })

  it.each([
    ['pullImage', (d: DockerService) => d.pullImage('ghcr.io/x/agent:latest')],
    ['start', (d: DockerService) => d.start('/c.yml', 'hermes-a')],
    ['stop', (d: DockerService) => d.stop('/c.yml', 'hermes-a')],
    ['down', (d: DockerService) => d.down('/c.yml')],
    ['removeVolume', (d: DockerService) => d.removeVolume('hermes-state-a')],
    ['runOneShot', (d: DockerService) => d.runOneShot('img', [], 'true')],
    ['upNoRecreate', (d: DockerService) => d.upNoRecreate('/c.yml', 'swarm-vpn-private')],
    ['restart rebuild (build-source sync)', (d: DockerService) => d.restart('/c.yml', 'hermes-a', 'rebuild', undefined, '/src/hermes')],
    ['restart purge (build-source sync)', (d: DockerService) => d.restart('/c.yml', 'hermes-a', 'purge', undefined, '/src/hermes')],
  ])('%s', async (_name, step) => {
    const { maxGap } = await measure(() => step(docker) as Promise<unknown>)
    expect(maxGap).toBeLessThan(MAX_GAP_MS)
    expect(fake.calls.filter((c) => c.startsWith('sync') && /pull|compose|volume|run |git/.test(c))).toEqual([])
  })

  it('waitAgentHealth polls on a timer, and the event loop runs between polls', async () => {
    fake.inspect = 'true|running|0|t|starting'
    const { result, maxGap, ticks } = await measure(() => docker.waitAgentHealth('hermes-a', 'http://localhost:8642/health', 2500))
    expect(result).toBe('starting')
    expect(maxGap).toBeLessThan(MAX_GAP_MS)
    expect(ticks).toBeGreaterThan(100)
    expect(fake.calls.filter((c) => c.startsWith('sync'))).toEqual([])
  })
})

// The deploy route, end to end, over the same fake CLI: the image pull and
// `compose up` each take SLOW_MS, and a request that arrives meanwhile is
// answered at once.
const route = vi.hoisted(() => ({ tmpHome: '', tmpData: '', docker: null as unknown }))

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const homedir = () => route.tmpHome || actual.homedir()
  return { ...actual, homedir, default: { ...actual, homedir } }
})
vi.mock('@/lib/services/templates', () => ({ installBaselineTemplates: async () => [] }))
vi.mock('@/lib/services', () => ({
  services: {
    get docker() { return route.docker },
    config: { getSettings: () => ({ useLocalBuild: false, defaultImage: 'ghcr.io/x/agent:latest', dataDir: route.tmpData }) },
    keys: { getDecryptedValue: () => undefined, list: () => [], update: () => {}, setAssignment: () => {}, add: () => {} },
    harness: { createOverlay: async () => ({ id: 'h_probe' }), list: () => [], nameTaken: () => false },
  },
}))

import { POST as deploy } from '@/app/api/setup/deploy/route'

describe('POST /api/setup/deploy leaves the event loop free', () => {
  beforeEach(() => {
    fake.calls = []
    fake.inspect = 'true|running|0|t|healthy'
    route.tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-loop-home-'))
    route.tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-loop-data-'))
    route.docker = new DockerService()
    vi.spyOn(route.docker as DockerService, 'hostInfo').mockReturnValue(null)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(route.tmpHome, { recursive: true, force: true })
    fs.rmSync(route.tmpData, { recursive: true, force: true })
    route.tmpHome = ''
  })

  const request = (name: string) => new Request('http://localhost/api/setup/deploy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, provider: 'openrouter', primaryModel: 'openrouter/auto', llmKey: 'sk-test-not-a-real-key' }),
  })

  it('pulls and starts the agent without holding the event loop', async () => {
    const { result, maxGap } = await measure(() => deploy(request('probe')))
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ ok: true, health: 'healthy' })
    expect(maxGap).toBeLessThan(MAX_GAP_MS)
    // The pull and `compose up` ran, without blocking.
    expect(fake.calls.some((c) => c.startsWith('async docker pull '))).toBe(true)
    expect(fake.calls.some((c) => /^async docker compose -f \S+ up -d$/.test(c))).toBe(true)
    expect(fake.calls.filter((c) => c.startsWith('sync') && /pull|compose -f/.test(c))).toEqual([])
  })

  it('a second deploy of the same name while the first runs is refused, and the first completes', async () => {
    const first = deploy(request('twin'))
    // Let the first reach its pull.
    await new Promise((r) => setTimeout(r, 50))
    const second = await deploy(request('twin'))
    expect(second.status).toBe(409)
    expect((await second.json()).error).toMatch(/already being deployed/)
    expect((await first).status).toBe(200)
    // Once the first is over, the name is free again for the checks that follow.
    fs.rmSync(path.join(route.tmpHome, '.hermes-twin'), { recursive: true, force: true })
    expect((await deploy(request('twin'))).status).toBe(200)
  })
})
