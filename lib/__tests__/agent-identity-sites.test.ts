// @vitest-environment node
/**
 * The places that hand out an agent's id, name, service, container or folder,
 * each pinned to the same literal table. A site that drifts from the others
 * fails here by name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'
import { guessDataDir, agentDataDirForName, hermesAdapter, readAgentActivity } from '@/lib/services/harness'
import { harnessIdForName } from '@/lib/services/drift'
import { agentDataDir as surfaceAdminsDataDir } from '@/lib/services/surface-admins'
import { harnessDataDir } from '@/lib/services/model-update-scheduler'
import { tuningDataDir } from '@/lib/services/tuning-writer'
import { sweepTargetFor } from '@/lib/services/integrity'
import { doorAgentName } from '@/lib/door-agent-name'
import { harnessIdForAgent } from '@/scripts/backfill-extra-mounts.mjs'

const HOME = '/home/agent-identity-sites'
let realHome: string | undefined

beforeAll(() => {
  realHome = process.env.HOME
  process.env.HOME = HOME
})
afterAll(() => {
  process.env.HOME = realHome
})

const TABLE: Array<{ name: string; id: string; service: string; dir: string }> = [
  { name: 'personal', id: 'h_personal', service: 'hermes-personal', dir: `${HOME}/.hermes` },
  { name: 'scout', id: 'h_scout', service: 'hermes-scout', dir: `${HOME}/.hermes-scout` },
  { name: 'scout-alpha', id: 'h_scout_alpha', service: 'hermes-scout-alpha', dir: `${HOME}/.hermes-scout-alpha` },
  { name: 'research-bot-2', id: 'h_research_bot_2', service: 'hermes-research-bot-2', dir: `${HOME}/.hermes-research-bot-2` },
  { name: 'x1', id: 'h_x1', service: 'hermes-x1', dir: `${HOME}/.hermes-x1` },
  { name: '2fast', id: 'h_2fast', service: 'hermes-2fast', dir: `${HOME}/.hermes-2fast` },
  { name: 'personal-2', id: 'h_personal_2', service: 'hermes-personal-2', dir: `${HOME}/.hermes-personal-2` },
  { name: 'a-b-c-d', id: 'h_a_b_c_d', service: 'hermes-a-b-c-d', dir: `${HOME}/.hermes-a-b-c-d` },
]

describe('identity sites agree on names that work', () => {
  it.each(TABLE)('$name', ({ name, id, service, dir }) => {
    // name → id
    expect(harnessIdForName(name)).toBe(id)
    expect(harnessIdForAgent(name)).toBe(id)
    expect(doorAgentName(name)).toEqual(name.length >= 2 ? { name, id } : { error: expect.any(String) })

    // service and container
    expect(hermesAdapter.serviceName(name)).toBe(service)
    expect(sweepTargetFor(id, name).containerName).toBe(service)

    // folder, by name
    expect(agentDataDirForName(name)).toBe(dir)
    expect(sweepTargetFor(id, name).dataDir).toBe(dir)
    // folder, by id
    expect(surfaceAdminsDataDir(id)).toBe(dir)
    // folder, by service and container
    expect(guessDataDir(service, service)).toBe(dir)
    expect(hermesAdapter.dataDir(service, service)).toBe(dir)
    // folder, by row: with the service recorded, and without
    // (a personal row with no service recorded is keyed by its name alone,
    // and the row-keyed lookup has no personal case of its own)
    const unstarted = name === 'personal' ? `${HOME}/.hermes-personal` : dir
    expect(harnessDataDir({ name, serviceName: service })).toBe(dir)
    expect(tuningDataDir({ name, serviceName: service })).toBe(dir)
    expect(harnessDataDir({ name })).toBe(unstarted)
    expect(tuningDataDir({ name })).toBe(unstarted)
  })

  it('reads no activity from a folder that is not there', () => {
    // readAgentActivity resolves the folder by row; with no log it reports idle.
    expect(readAgentActivity({ name: 'scout', runtime: 'hermes', serviceName: 'hermes-scout' })).toEqual({ busy: false, lastActivityAt: null })
  })
})

describe('identity sites on names that do not survive the trip', () => {
  it('an id-keyed site names the hyphen folder for an underscore name', () => {
    expect(surfaceAdminsDataDir('h_my_agent')).toBe(`${HOME}/.hermes-my-agent`)
  })

  it('a row-keyed site names the folder the service mounts', () => {
    const row = { name: 'my_agent', serviceName: 'hermes-my_agent' }
    expect(harnessDataDir(row)).toBe(`${HOME}/.hermes-my_agent`)
    expect(tuningDataDir(row)).toBe(`${HOME}/.hermes-my_agent`)
    expect(agentDataDirForName('my_agent')).toBe(`${HOME}/.hermes-my_agent`)
  })

  it('an id-keyed site refuses an id that could leave the home directory', () => {
    expect(() => surfaceAdminsDataDir('h_a.b')).toThrow('Invalid harness id')
    expect(() => surfaceAdminsDataDir('x/../.hermes-other')).toThrow('Invalid harness id')
  })

  it('name to id keeps underscores, dots and capitals', () => {
    for (const [name, id] of [['my_agent', 'h_my_agent'], ['a.b', 'h_a.b'], ['Scout-Alpha', 'h_Scout_Alpha']]) {
      expect(harnessIdForName(name)).toBe(id)
      expect(harnessIdForAgent(name)).toBe(id)
    }
  })
})

describe('identity is derived in one module', () => {
  // An inline copy of a conversion: building an id, rebuilding a name, or
  // joining an agent folder by hand.
  const INLINE = [
    /['"`]h_['"`]\s*\+/,
    /`h_\$\{/,
    /replace\(\/\^h_\//,
    /startsWith\(['"`]h_['"`]\)/,
    /replace\(\/\^hermes-\//,
    /['"`]\.hermes-['"`]\s*\+/,
    /`\.hermes-\$\{/,
    /homedir\(\),\s*['"`]\.hermes['"`]\)/,
  ]
  // Files that may hold one, and why.
  const ALLOWED = new Set([
    'lib/agent-identity.ts', // the module
    'lib/door-agent-name.ts', // loaded by a page, so it imports nothing
  ])
  const root = path.resolve(__dirname, '../..')

  function sources(dir: string): string[] {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`
      if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(rel)
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [rel] : []
    })
  }

  it('no server file under app/ or lib/ carries an inline copy', () => {
    const hits: string[] = []
    for (const file of [...sources('app'), ...sources('lib'), 'instrumentation.ts']) {
      if (ALLOWED.has(file)) continue
      fs.readFileSync(path.join(root, file), 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
        if (INLINE.some((re) => re.test(line))) hits.push(`${file}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(hits).toEqual([])
  })

  it('the guard sees each inline form', () => {
    for (const line of [
      "const id = 'h_' + name.replace(/-/g, '_')",
      'const id = `h_${name}`',
      "const name = id.replace(/^h_/, '').replace(/_/g, '-')",
      "if (ref.startsWith('h_')) return ref",
      "const name = container.replace(/^hermes-/, '')",
      "path.join(home, '.hermes-' + name)",
      'path.join(os.homedir(), `.hermes-${name}`)',
      "path.join(os.homedir(), '.hermes')",
    ]) {
      expect(INLINE.some((re) => re.test(line)), line).toBe(true)
    }
    expect(INLINE.some((re) => re.test("import { idFromName } from '@/lib/agent-identity'"))).toBe(false)
  })
})
