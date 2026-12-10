// @vitest-environment node
import { describe, it, expect } from 'vitest'
import path from 'path'
import {
  agentDataDir,
  agentDataDirForId,
  composeServiceName,
  containerName,
  dataDirForRow,
  dataDirForService,
  dataDirKeyForRow,
  idFromName,
  idFromNewName,
  idFromRef,
  nameForRow,
  nameFromContainerName,
  nameFromId,
  nameFromRef,
  newAgentDataDir,
  personalDataDir,
} from '@/lib/agent-identity'

const HOME = '/home/u'

// The inline expressions the module's functions stand for, kept here word for
// word as a second witness beside the literal table: each function must agree
// with its expression on every input, well-formed or not.
const inline = {
  idFromName: (name: string) => 'h_' + name.replace(/-/g, '_'),
  idFromNewName: (name: string) => 'h_' + name.replace(/-/g, '_').replace(/\s+/g, '_'),
  nameFromId: (id: string) => id.replace(/^h_/, '').replace(/_/g, '-'),
  service: (name: string) => `hermes-${name}`,
  nameFromContainer: (container: string) => container.replace(/^hermes-/, ''),
  dirForName: (name: string) => (name === 'personal' ? path.join(HOME, '.hermes') : path.join(HOME, `.hermes-${name}`)),
  dirForNewName: (name: string) => path.join(HOME, `.hermes-${name}`),
  dirForId: (id: string) => {
    const name = id.replace(/^h_/, '').replace(/_/g, '-')
    if (name === 'personal') return path.join(HOME, '.hermes')
    return path.join(HOME, `.hermes-${name}`)
  },
  dirForService: (serviceName: string, container: string) => {
    if (container === 'hermes-personal' || serviceName === 'hermes-personal') return path.join(HOME, '.hermes')
    if (!serviceName) return path.join(HOME, '.hermes-' + (container || 'unknown'))
    if (serviceName.startsWith('hermes-')) return path.join(HOME, '.' + serviceName)
    return path.join(HOME, '.hermes-' + serviceName)
  },
  dirForRow: (harness: { name: string; serviceName?: string }) => {
    const container = harness.serviceName
      ? harness.name === 'personal'
        ? 'hermes-personal'
        : `hermes-${harness.name}`
      : harness.name
    return inline.dirForService(harness.serviceName ?? harness.name, container)
  },
}

// Names that work: lowercase letters, digits and single hyphens, plus the
// built-in personal agent. Every column is what the fleet derives for them.
const WORKING: Array<{ name: string; id: string; service: string; dir: string }> = [
  { name: 'personal', id: 'h_personal', service: 'hermes-personal', dir: '/home/u/.hermes' },
  { name: 'scout', id: 'h_scout', service: 'hermes-scout', dir: '/home/u/.hermes-scout' },
  { name: 'scout-alpha', id: 'h_scout_alpha', service: 'hermes-scout-alpha', dir: '/home/u/.hermes-scout-alpha' },
  { name: 'research-bot-2', id: 'h_research_bot_2', service: 'hermes-research-bot-2', dir: '/home/u/.hermes-research-bot-2' },
  { name: 'a', id: 'h_a', service: 'hermes-a', dir: '/home/u/.hermes-a' },
  { name: 'x1', id: 'h_x1', service: 'hermes-x1', dir: '/home/u/.hermes-x1' },
  { name: '7', id: 'h_7', service: 'hermes-7', dir: '/home/u/.hermes-7' },
  { name: '2fast', id: 'h_2fast', service: 'hermes-2fast', dir: '/home/u/.hermes-2fast' },
  { name: 'h', id: 'h_h', service: 'hermes-h', dir: '/home/u/.hermes-h' },
  { name: 'hermes', id: 'h_hermes', service: 'hermes-hermes', dir: '/home/u/.hermes-hermes' },
  { name: 'personal-2', id: 'h_personal_2', service: 'hermes-personal-2', dir: '/home/u/.hermes-personal-2' },
  { name: 'my-personal', id: 'h_my_personal', service: 'hermes-my-personal', dir: '/home/u/.hermes-my-personal' },
  { name: 'unknown', id: 'h_unknown', service: 'hermes-unknown', dir: '/home/u/.hermes-unknown' },
  { name: 'a-b-c-d', id: 'h_a_b_c_d', service: 'hermes-a-b-c-d', dir: '/home/u/.hermes-a-b-c-d' },
  { name: 'swarm-bot', id: 'h_swarm_bot', service: 'hermes-swarm-bot', dir: '/home/u/.hermes-swarm-bot' },
]

// Names the fleet does not carry cleanly. Their outputs are pinned as they
// are, wrong folder included, so a change to any of them is a visible diff.
const BROKEN = ['my_agent', 'a.b', 'Scout', 'Scout-Alpha', 'a--b', '-lead', 'trail-', 'two words', 'tab\there', 'h_x', 'hermes-x', 'a/b', '..', '']

describe('agent identity: names that work', () => {
  it.each(WORKING)('$name', ({ name, id, service, dir }) => {
    expect(idFromName(name)).toBe(id)
    expect(idFromNewName(name)).toBe(id)
    expect(idFromRef(name)).toBe(id)
    expect(idFromRef(id)).toBe(id)

    expect(nameFromId(id)).toBe(name)
    expect(nameFromRef(id)).toBe(name)
    expect(nameForRow({ id })).toBe(name)
    expect(nameForRow({ id, name })).toBe(name)

    expect(composeServiceName(name)).toBe(service)
    expect(containerName(name)).toBe(service)
    expect(nameFromContainerName(service)).toBe(name)

    expect(agentDataDir(name, HOME)).toBe(dir)
    expect(agentDataDirForId(id, HOME)).toBe(dir)
    expect(dataDirForService(service, service, HOME)).toBe(dir)
    // A row with its service recorded, and one without (never started).
    expect(dataDirForRow({ name, serviceName: service }, HOME)).toBe(dir)
    // The row-keyed lookup has no personal case of its own: it finds ~/.hermes
    // through the recorded service, so a personal row without one misses it.
    expect(dataDirForRow({ name }, HOME)).toBe(name === 'personal' ? '/home/u/.hermes-personal' : dir)
  })

  it('scaffolds a new agent into ~/.hermes-<name>, personal included', () => {
    for (const { name, dir } of WORKING) {
      expect(newAgentDataDir(name, HOME)).toBe(name === 'personal' ? '/home/u/.hermes-personal' : dir)
    }
  })

  it('keys a row by its recorded service, else by its name', () => {
    expect(dataDirKeyForRow({ name: 'scout', serviceName: 'hermes-scout' })).toEqual(['hermes-scout', 'hermes-scout'])
    expect(dataDirKeyForRow({ name: 'scout' })).toEqual(['scout', 'scout'])
    expect(dataDirKeyForRow({ name: 'personal', serviceName: 'hermes-personal' })).toEqual(['hermes-personal', 'hermes-personal'])
    expect(dataDirKeyForRow({ name: 'personal' })).toEqual(['personal', 'personal'])
    // A service recorded under another name than the row's keeps the folder its service names.
    expect(dataDirKeyForRow({ name: 'scout', serviceName: 'agent' })).toEqual(['agent', 'hermes-scout'])
  })
})

describe('agent identity: every function equals the inline expression it stands for', () => {
  const names = [...WORKING.map((w) => w.name), ...BROKEN]

  it.each(names.map((n) => [n]))('%j', (name) => {
    const id = inline.idFromName(name)
    const service = inline.service(name)

    expect(idFromName(name)).toBe(inline.idFromName(name))
    expect(idFromNewName(name)).toBe(inline.idFromNewName(name))
    expect(idFromRef(name)).toBe(name.startsWith('h_') ? name : inline.idFromName(name))
    expect(nameFromId(id)).toBe(inline.nameFromId(id))
    expect(nameFromId(name)).toBe(inline.nameFromId(name))
    expect(nameFromRef(name)).toBe(name.startsWith('h_') ? inline.nameFromId(name) : name)
    expect(nameFromRef(id)).toBe(inline.nameFromId(id))
    expect(nameForRow({ id })).toBe(inline.nameFromId(id))
    expect(nameForRow({ id, name })).toBe(name)

    expect(composeServiceName(name)).toBe(service)
    expect(containerName(name)).toBe(service)
    expect(nameFromContainerName(service)).toBe(inline.nameFromContainer(service))
    expect(nameFromContainerName(name)).toBe(inline.nameFromContainer(name))

    expect(agentDataDir(name, HOME)).toBe(inline.dirForName(name))
    expect(newAgentDataDir(name, HOME)).toBe(inline.dirForNewName(name))
    expect(agentDataDirForId(id, HOME)).toBe(inline.dirForId(id))
    expect(agentDataDirForId(name, HOME)).toBe(inline.dirForId(name))
    for (const [s, c] of [[service, service], [name, service], [service, name], ['', service], ['', name], [name, name], [name, ''], ['', '']]) {
      expect(dataDirForService(s, c, HOME)).toBe(inline.dirForService(s, c))
    }
    for (const row of [{ name }, { name, serviceName: service }, { name, serviceName: name }, { name, serviceName: 'agent' }, { name, serviceName: '' }]) {
      expect(dataDirForRow(row, HOME)).toBe(inline.dirForRow(row))
    }
  })
})

describe('agent identity: names that do not survive the trip, pinned as they are', () => {
  it('rebuilds an underscore name with a hyphen, and so names another folder', () => {
    expect(idFromName('my_agent')).toBe('h_my_agent')
    expect(nameFromId('h_my_agent')).toBe('my-agent')
    expect(agentDataDirForId('h_my_agent', HOME)).toBe('/home/u/.hermes-my-agent')
    // The row's own name and service still reach the folder the container mounts.
    expect(nameForRow({ id: 'h_my_agent', name: 'my_agent' })).toBe('my_agent')
    expect(agentDataDir('my_agent', HOME)).toBe('/home/u/.hermes-my_agent')
    expect(dataDirForRow({ name: 'my_agent', serviceName: 'hermes-my_agent' }, HOME)).toBe('/home/u/.hermes-my_agent')
  })

  it('keeps dots and capitals in every derived value', () => {
    expect(idFromName('a.b')).toBe('h_a.b')
    expect(nameFromId('h_a.b')).toBe('a.b')
    expect(agentDataDir('a.b', HOME)).toBe('/home/u/.hermes-a.b')
    expect(idFromName('Scout-Alpha')).toBe('h_Scout_Alpha')
    expect(nameFromId('h_Scout_Alpha')).toBe('Scout-Alpha')
    expect(composeServiceName('Scout')).toBe('hermes-Scout')
    expect(agentDataDir('Scout', HOME)).toBe('/home/u/.hermes-Scout')
  })

  it('strips one leading h_ and one leading hermes-, and no more', () => {
    expect(nameFromId('h_h_x')).toBe('h-x')
    expect(nameFromId('scout-alpha')).toBe('scout-alpha')
    expect(nameFromContainerName('hermes-hermes-x')).toBe('hermes-x')
    expect(nameFromContainerName('gluetun-private')).toBe('gluetun-private')
  })

  it('the two name-to-id variants differ only on whitespace', () => {
    expect(idFromName('two words')).toBe('h_two words')
    expect(idFromNewName('two words')).toBe('h_two_words')
    expect(idFromNewName('two \t words')).toBe('h_two_words')
    for (const name of [...WORKING.map((w) => w.name), ...BROKEN.filter((n) => !/\s/.test(n))]) {
      expect(idFromNewName(name)).toBe(idFromName(name))
    }
  })

  it('the two name-to-folder variants differ only on personal', () => {
    expect(agentDataDir('personal', HOME)).toBe('/home/u/.hermes')
    expect(newAgentDataDir('personal', HOME)).toBe('/home/u/.hermes-personal')
    expect(personalDataDir(HOME)).toBe('/home/u/.hermes')
    for (const name of [...WORKING.map((w) => w.name), ...BROKEN].filter((n) => n !== 'personal')) {
      expect(newAgentDataDir(name, HOME)).toBe(agentDataDir(name, HOME))
    }
  })

  it('joins a folder the way path.join does, normalising it', () => {
    expect(agentDataDir('a/b', HOME)).toBe('/home/u/.hermes-a/b')
    expect(agentDataDir('x/../../etc', HOME)).toBe(path.join(HOME, '.hermes-x/../../etc'))
    expect(agentDataDir('x/../../etc', HOME)).toBe('/home/etc')
  })

  it('reads the home directory when none is given', () => {
    const before = process.env.HOME
    process.env.HOME = '/home/elsewhere'
    try {
      expect(agentDataDir('scout')).toBe('/home/elsewhere/.hermes-scout')
      expect(personalDataDir()).toBe('/home/elsewhere/.hermes')
      expect(dataDirForRow({ name: 'scout' })).toBe('/home/elsewhere/.hermes-scout')
    } finally {
      process.env.HOME = before
    }
  })
})
