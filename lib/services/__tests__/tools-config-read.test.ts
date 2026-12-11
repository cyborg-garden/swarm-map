// @vitest-environment node
/**
 * What the tools service reads from one agent's config.yaml and skills
 * folder: the YAML forms a config can take, what the config turns off, and
 * what the read reports when it could not cover a key.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ToolsService, readAgentTools } from '../tools'
import { Storage } from '../storage'

let home: string

function agent(config: string | null, skills: string[] = []) {
  const dir = path.join(home, '.hermes-wren')
  fs.mkdirSync(dir, { recursive: true })
  if (config !== null) fs.writeFileSync(path.join(dir, 'config.yaml'), config)
  for (const skill of skills) {
    const marker = skill.endsWith('/') ? null : 'SKILL.md'
    fs.mkdirSync(path.join(dir, 'skills', skill), { recursive: true })
    if (marker) fs.writeFileSync(path.join(dir, 'skills', skill, marker), '# skill\n')
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-tools-read-'))
  vi.spyOn(os, 'homedir').mockReturnValue(home)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('toolsets', () => {
  it.each([
    ['items at column 0', 'toolsets:\n- web\n- files\n'],
    ['indented items', 'toolsets:\n  - web\n  - files\nmodel:\n  default: x\n'],
    ['an inline list', 'toolsets: [web, "files"]\n'],
    ['quotes and trailing comments', "toolsets:  # what it may use\n  - 'web'  # search\n\n  # the other one\n  - files\n"],
    ['CRLF line ends', 'toolsets:\r\n  - web\r\n  - files\r\n'],
  ])('reads %s', (_label, config) => {
    agent(config)
    expect(readAgentTools('wren')).toMatchObject({ names: ['toolset:web', 'toolset:files'], unreadKeys: [], configRead: true })
  })

  it('does not take a longer key for toolsets', () => {
    agent('toolsets_extra:\n  - nope\n')
    expect(readAgentTools('wren').names).toEqual([])
  })

  it.each([
    ['a list over several lines', 'toolsets: [web,\n  files]\n'],
    ['a mapping', 'toolsets:\n  web: true\n'],
  ])('reports %s as unread', (_label, config) => {
    agent(config)
    expect(readAgentTools('wren').unreadKeys).toEqual(['toolsets'])
  })

  it.each(['toolsets:\n', 'toolsets: []\n', 'toolsets: null\n'])('an empty %j is read, and empty', (config) => {
    agent(config)
    expect(readAgentTools('wren')).toMatchObject({ names: [], unreadKeys: [] })
  })
})

describe('platform_toolsets', () => {
  it.each([
    ['inline lists', 'platform_toolsets:\n  cli: [hermes-cli]\n  signal: [hermes-signal, hermes-cli]\n'],
    ['inline lists with comments', 'platform_toolsets:\n  cli: [hermes-cli]  # terminal\n  signal: ["hermes-signal"]\n'],
    ['block lists at the key indent', 'platform_toolsets:\n  cli:\n  - hermes-cli\n  signal:\n  - hermes-signal\ndisplay:\n  compact: false\n'],
    ['indented block lists', 'platform_toolsets:\n    cli:\n      - hermes-cli\n    signal:\n      - hermes-signal\n'],
  ])('reads %s', (_label, config) => {
    agent(config)
    expect(readAgentTools('wren')).toMatchObject({ names: ['toolset:hermes-cli', 'toolset:hermes-signal'], unreadKeys: [] })
  })

  it('reports an inline mapping as unread', () => {
    agent('platform_toolsets: {cli: [hermes-cli]}\n')
    expect(readAgentTools('wren')).toMatchObject({ names: [], unreadKeys: ['platform_toolsets'] })
  })

  it('stops at the next top-level key', () => {
    agent('platform_toolsets:\n  cli: [hermes-cli]\nplugins:\n  enabled:\n    - not-a-toolset\n')
    expect(readAgentTools('wren').names).toEqual(['toolset:hermes-cli'])
  })
})

describe('mcp_servers', () => {
  it('reads server names at any indentation, not their fields', () => {
    agent('mcp_servers:\n    files:\n        command: npx\n        env:\n            enabled: false\n    x:\n        url: http://localhost\n')
    expect(readAgentTools('wren')).toMatchObject({ names: ['mcp:files', 'mcp:x'], unreadKeys: [] })
  })

  it.each([
    ['a block field', 'mcp_servers:\n  files:\n    command: npx\n    enabled: false  # off for now\n  web:\n    url: http://localhost\n    enabled: true\n'],
    ['an inline mapping', 'mcp_servers:\n  files: {command: npx, enabled: false}\n  web: {url: "http://localhost"}\n'],
  ])('leaves out a server turned off in %s', (_label, config) => {
    agent(config)
    expect(readAgentTools('wren').names).toEqual(['mcp:web'])
  })

  it('an empty mapping is read, and empty', () => {
    agent('mcp_servers: {}\n')
    expect(readAgentTools('wren')).toMatchObject({ names: [], unreadKeys: [] })
  })
})

describe('skills', () => {
  it('lists folders that hold a SKILL.md, inside category folders too, and not the category', () => {
    agent('', ['handoff', 'research/arxiv', 'research/papers/deep', 'empty/'])
    expect(readAgentTools('wren').names).toEqual(['skill:arxiv', 'skill:deep', 'skill:handoff'])
  })

  it('leaves out skills the config turns off', () => {
    agent('skills:\n  creation_nudge_interval: 15\n  disabled:\n    - arxiv\n    - not-installed\n', ['handoff', 'research/arxiv'])
    expect(readAgentTools('wren')).toMatchObject({ names: ['skill:handoff'], unreadKeys: [] })
  })

  it('reports a disabled list it cannot read', () => {
    agent('skills:\n  disabled: [a, [b]]\n', ['handoff'])
    expect(readAgentTools('wren')).toMatchObject({ names: ['skill:handoff'], unreadKeys: ['skills.disabled'] })
  })
})

describe('agent.disabled_toolsets', () => {
  it('is reported, and a toolset it names is left out', () => {
    agent('toolsets:\n  - web\n  - terminal\nagent:\n  max_turns: 30\n  disabled_toolsets:\n    - terminal\n    - file\n')
    expect(readAgentTools('wren')).toMatchObject({ names: ['toolset:web'], disabledToolsets: ['terminal', 'file'], unreadKeys: [] })
  })

  it('a top-level disabled_toolsets turns nothing off', () => {
    agent('toolsets:\n  - web\ndisabled_toolsets:\n  - web\n')
    expect(readAgentTools('wren')).toMatchObject({ names: ['toolset:web'], disabledToolsets: [] })
  })
})

describe('an agent with no config.yaml', () => {
  it('says the config was not read, and still lists its skills', () => {
    agent(null, ['handoff'])
    expect(readAgentTools('wren')).toMatchObject({ names: ['skill:handoff'], configRead: false, unreadKeys: [] })
  })
})

describe('ToolsService.readAgent', () => {
  it('returns tool rows with stored overrides, and what the read could not cover', () => {
    agent('toolsets: {web: true}\nmcp_servers:\n  files:\n    command: npx\nagent:\n  disabled_toolsets: [terminal]\n')
    const data = fs.mkdtempSync(path.join(home, 'data-'))
    const storage = new Storage(data)
    const service = new ToolsService(storage)
    const [row] = service.readAgent('wren').tools
    storage.write('tools.json', [{ id: row.id, risk: 3, reviewed: false }])

    expect(service.readAgent('wren')).toEqual({
      tools: [{ ...row, name: 'mcp:files', source: 'mcp', risk: 3, reviewed: false }],
      configRead: true,
      unreadKeys: ['toolsets'],
      disabledToolsets: ['terminal'],
    })
    expect(service.discoverForHarness('wren')).toEqual([row.id])
    expect(service.list(['wren'])).toEqual(service.readAgent('wren').tools)
  })
})
