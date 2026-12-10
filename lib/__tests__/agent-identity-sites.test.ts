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
import { dataDirForRow, dataDirKeyForRow } from '@/lib/agent-identity'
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

describe('the row-keyed folder is one rule', () => {
  // Services and routes look a row's folder up as
  // guessDataDir(...dataDirKeyForRow(row)); the module states it as dataDirForRow.
  it.each([
    ...TABLE.flatMap(({ name, service }) => [{ name }, { name, serviceName: service }]),
    { name: 'my_agent', serviceName: 'hermes-my_agent' },
    { name: 'my_agent' },
    { name: 'a.b', serviceName: 'hermes-a.b' },
    { name: 'Scout', serviceName: 'hermes-Scout' },
    { name: 'scout', serviceName: 'agent' },
    { name: 'scout', serviceName: 'scout' },
    { name: 'scout', serviceName: '' },
    { name: 'personal', serviceName: 'agent' },
  ])('$name / $serviceName', (row) => {
    expect(guessDataDir(...dataDirKeyForRow(row))).toBe(dataDirForRow(row, HOME))
    expect(harnessDataDir(row)).toBe(dataDirForRow(row, HOME))
    expect(tuningDataDir(row)).toBe(dataDirForRow(row, HOME))
  })
})

describe('identity is derived in one module', () => {
  // An inline copy of a conversion, as one line of source can show it. Each
  // rule names the files that may hold its form, and why.
  const TEMPLATES = [
    // Compose YAML, generated notes and error messages that spell the service out.
    'lib/services/agent-deploy-templates.ts',
    'lib/services/harness-compose.ts',
    'lib/services/shared-vpn.ts',
    'app/api/setup/deploy/route.ts',
  ]
  const RULES: Array<{ what: string; re: RegExp; allowed?: string[] }> = [
    { what: 'an id built from the h_ prefix', re: /['"`]h_(['"`]|\$\{)/ },
    { what: 'a pattern that strips the h_ prefix', re: /\/\^h_/ },
    { what: 'a name rebuilt by turning _ into -', re: /replace(All)?\(\/_\/g?,\s*['"`]-['"`]\)/ },
    { what: 'a pattern that strips the hermes- prefix', re: /\/\^hermes-/ },
    { what: 'a service or container built from the hermes- prefix', re: /(?<!\.)\bhermes-\$\{|['"`]hermes-['"`]\s*\+/, allowed: TEMPLATES },
    // `~/.hermes-${name}/` is text shown to the operator, not a path.
    { what: 'an agent folder joined by hand', re: /(?<!~\/)\.hermes-(\$\{|['"`]\s*\+)/ },
    // Comparing a directory entry against the name is a listing, not a join.
    { what: 'the personal folder joined by hand', re: /^(?!.*[!=]==).*['"`]\.hermes['"`]/ },
  ]
  // Files that may hold any of them, and why.
  const ALLOWED = new Set([
    'lib/agent-identity.ts', // the module
    'lib/door-agent-name.ts', // loaded by a page, so it imports nothing
    'scripts/backfill-extra-mounts.mjs', // runs without a build
    'scripts/token-broker/rollout.mjs', // runs without a build
  ])
  const root = path.resolve(__dirname, '../..')

  function sources(dir: string): string[] {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`
      if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(rel)
      return /\.(ts|tsx|mjs)$/.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name) ? [rel] : []
    })
  }

  // A line that only looks like a conversion (a slug, an image tag, a message)
  // carries this marker and a reason, and the guard leaves it alone.
  const EXEMPT = 'identity-guard: ok'

  function hitsIn(file: string, text: string): string[] {
    const hits: string[] = []
    text.split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      if (line.includes(EXEMPT)) return
      for (const rule of RULES) {
        if (rule.allowed?.includes(file)) continue
        if (rule.re.test(line)) hits.push(`${file}:${i + 1}: ${rule.what}: ${line.trim()}`)
      }
    })
    return hits
  }

  it('no source file under app/, lib/ or scripts/ carries an inline copy', () => {
    const files = [...sources('app'), ...sources('lib'), ...sources('scripts'), 'instrumentation.ts']
    // The walk reaches every kind of file it is meant to.
    for (const ext of ['.ts', '.tsx', '.mjs']) expect(files.some((f) => f.endsWith(ext)), ext).toBe(true)
    const hits = files
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) => hitsIn(file, fs.readFileSync(path.join(root, file), 'utf8')))
    expect(hits, `use lib/agent-identity.ts, or end the line with "// ${EXEMPT} <reason>" if it is not an agent identity`).toEqual([])
  })

  it('a marked line is left alone', () => {
    expect(hitsIn('lib/services/example.ts', "const slug = key.replace(/_/g, '-')")).not.toEqual([])
    expect(hitsIn('lib/services/example.ts', `const slug = key.replace(/_/g, '-') // ${EXEMPT} css class`)).toEqual([])
  })

  it('the guard sees each inline form', () => {
    for (const line of [
      "const id = 'h_' + name.replace(/-/g, '_')",
      'const id = `h_${name}`',
      "const id = ['h_', name].join('')",
      "const name = id.replace(/^h_/, '').replace(/_/g, '-')",
      "const name = id.slice(2).replace(/_/g, '-')",
      "const name = id.slice('h_'.length)",
      "if (ref.startsWith('h_')) return ref",
      "const name = container.replace(/^hermes-/, '')",
      'const service = `hermes-${name}`',
      "const container = 'hermes-' + name",
      'throw new Error(`no hermes-${name} service`)',
      "path.join(home, '.hermes-' + name)",
      'path.join(os.homedir(), `.hermes-${name}`)',
      "path.join(os.homedir(), '.hermes')",
      "    '.hermes',",
      "  const dir = path.join(home, '.hermes')",
    ]) {
      expect(hitsIn('lib/services/example.ts', line), line).not.toEqual([])
    }
  })

  it('the guard passes what is not a conversion', () => {
    for (const line of [
      "import { idFromName } from '@/lib/agent-identity'",
      "matches: (containerName) => containerName.startsWith('hermes-'),",
      "if (entry.name !== '.hermes' && !entry.name.startsWith('.hermes-')) continue",
      '<span className="font-mono">{`~/.hermes-${slug}/`}</span>',
      "return `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`",
      "const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))",
      '// const id = `h_${name}`',
    ]) {
      expect(hitsIn('lib/services/example.ts', line), line).toEqual([])
    }
  })

  it('a template file may spell the service out, and nothing else', () => {
    expect(hitsIn('lib/services/harness-compose.ts', '    container_name: hermes-${agentName}')).toEqual([])
    expect(hitsIn('lib/services/harness-compose.ts', 'const id = `h_${agentName}`')).not.toEqual([])
    expect(hitsIn('lib/services/harness-compose.ts', 'path.join(home, `.hermes-${agentName}`)')).not.toEqual([])
  })
})
