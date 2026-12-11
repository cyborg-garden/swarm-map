import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { Tool } from '@/lib/types'
import type { Storage } from './storage'
import { defaultHarnessNames } from './default-harness-names'
import { agentDataDir } from '@/lib/agent-identity'
import { readBlockList } from '@/lib/yaml-block-list'

const TOOLS_FILE = 'tools.json'

// Tool overrides stored by user (risk level, reviewed flag)
type ToolOverride = Pick<Tool, 'id' | 'risk' | 'reviewed'>
// A stored row as read back: a hand-edited row may leave out risk or reviewed.
type ToolOverrideRow = Pick<Tool, 'id'> & Partial<ToolOverride>

// The readers below are line readers for the few keys this file cares about,
// in the same posture as lib/yaml-block-list.ts: no YAML parser, top keys
// anchored at column 0. Each one reports `unread` when its key is present in a
// form it does not understand, so a caller can say the list may be incomplete.

interface KeyRead {
  names: string[]
  /** the key is there, written in a form these readers do not understand */
  unread: boolean
}

const stripComment = (s: string): string => s.replace(/(^|\s)#.*$/, '').trim()

function unquote(v: string): string {
  const t = v.trim()
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1)
  }
  return t
}

const isBlank = (line: string): boolean => line.trim() === '' || /^\s*#/.test(line)

/** `[a, "b"]` → ['a', 'b']; null when the text is not a flat one-line list. */
function flowItems(raw: string): string[] | null {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return null
  const inner = raw.slice(1, -1).trim()
  if (inner === '') return []
  if (/[[\]{}]/.test(inner)) return null
  return inner.split(',').map(unquote).filter((s) => s !== '')
}

/**
 * The first column-0 `<key>:` in the file: what follows the colon on its own
 * line, and the lines that belong to it. A column-0 `- item` belongs to the
 * key (YAML allows list items at the key's own indentation).
 */
function topBlock(yaml: string, key: string): { rest: string; body: string[] } | null {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n')
  const top = lines.findIndex((l) => l.startsWith(`${key}:`) && /^(\s|$)/.test(l.slice(key.length + 1)))
  if (top < 0) return null
  const body: string[] = []
  for (let i = top + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!isBlank(l) && (/^[^\s-]/.test(l) || /^---\s*$/.test(l))) break
    body.push(l)
  }
  return { rest: stripComment(lines[top].slice(key.length + 1)), body }
}

const ITEM = /^\s*-\s+(.*)$/
const EMPTY_VALUES = new Set(['', '{}', '[]', '~', 'null'])

// Read toolsets: as a block list (`- web`, at any indentation) or `[a, b]`.
function parseToolsets(yaml: string): KeyRead {
  const block = topBlock(yaml, 'toolsets')
  if (!block) return { names: [], unread: false }
  if (block.rest) {
    const flow = flowItems(block.rest)
    return flow ? { names: flow, unread: false } : { names: [], unread: !EMPTY_VALUES.has(block.rest) }
  }
  const names: string[] = []
  let unread = false
  for (const line of block.body) {
    if (isBlank(line)) continue
    const m = line.match(ITEM)
    const name = m ? unquote(stripComment(m[1])) : ''
    if (name) names.push(name)
    else unread = true
  }
  return { names, unread }
}

// Read the platform_toolsets: block. Each platform maps to a list of toolset
// names, written inline or as a block list:
//   platform_toolsets:
//     cli: [hermes-cli]
//     signal:
//     - hermes-signal
// Returns the flattened, de-duplicated toolset names across platforms.
function parsePlatformToolsets(yaml: string): KeyRead {
  const block = topBlock(yaml, 'platform_toolsets')
  if (!block) return { names: [], unread: false }
  if (block.rest) return { names: [], unread: !EMPTY_VALUES.has(block.rest) }
  const names: string[] = []
  let unread = false
  const add = (name: string) => {
    if (name && !names.includes(name)) names.push(name)
  }
  for (const line of block.body) {
    if (isBlank(line)) continue
    const item = line.match(ITEM)
    if (item) {
      add(unquote(stripComment(item[1])))
      continue
    }
    const key = line.match(/^\s+["']?[\w.-]+["']?:\s*(.*)$/)
    if (!key) {
      unread = true
      continue
    }
    const rest = stripComment(key[1])
    if (EMPTY_VALUES.has(rest)) continue
    const flow = flowItems(rest)
    if (flow) flow.forEach(add)
    else unread = true
  }
  return { names, unread }
}

// Read the mcp_servers: block: the names of its servers, leaving out a server
// whose own `enabled:` is false.
function parseMcpServers(yaml: string): KeyRead {
  const block = topBlock(yaml, 'mcp_servers')
  if (!block) return { names: [], unread: false }
  if (block.rest) return { names: [], unread: !EMPTY_VALUES.has(block.rest) }
  const OFF = /^(false|no|off)$/i
  const servers: { name: string; enabled: boolean }[] = []
  let unread = false
  let serverIndent = -1
  let fieldIndent = -1
  for (const line of block.body) {
    if (isBlank(line)) continue
    const indent = line.length - line.trimStart().length
    if (serverIndent < 0) serverIndent = indent
    if (indent === serverIndent) {
      fieldIndent = -1
      const m = line.match(/^\s*["']?([\w][\w.@/-]*)["']?:\s*(.*)$/)
      if (!m) {
        unread = true
        continue
      }
      const inline = stripComment(m[2]).match(/^\{.*\benabled:\s*["']?(\w+)/)
      servers.push({ name: m[1], enabled: !(inline && OFF.test(inline[1])) })
      continue
    }
    if (indent < serverIndent || servers.length === 0) {
      unread = true
      continue
    }
    if (fieldIndent < 0) fieldIndent = indent
    const field = indent === fieldIndent ? line.match(/^\s*enabled:\s*(.*)$/) : null
    if (field && OFF.test(unquote(stripComment(field[1])))) servers[servers.length - 1].enabled = false
  }
  return { names: servers.filter((s) => s.enabled).map((s) => s.name), unread }
}

// How far below skills/ a skill folder can sit: skills/<category>/<group>/<skill>.
const SKILL_DEPTH = 3

// List the skills installed for an agent. A skill is a folder that holds a
// SKILL.md, directly under skills/ or inside category folders; a category
// folder is not itself a skill.
function listSkills(dataDir: string): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      let isDir = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(full).isDirectory()
        } catch {
          isDir = false
        }
      }
      if (!isDir) continue
      if (fs.existsSync(path.join(full, 'SKILL.md'))) {
        if (!found.includes(entry.name)) found.push(entry.name)
      } else if (depth < SKILL_DEPTH) {
        walk(full, depth + 1)
      }
    }
  }
  walk(path.join(dataDir, 'skills'), 1)
  return found.sort()
}

/** What one agent's config.yaml and skills folder say about its tools. */
export interface AgentToolsRead {
  /** `mcp:<server>`, `toolset:<name>` and `skill:<name>`, minus what the config turns off */
  names: string[]
  /** false when the agent has no readable config.yaml */
  configRead: boolean
  /** keys of config.yaml that are present in a form the readers do not understand */
  unreadKeys: string[]
  /** `agent.disabled_toolsets` as the config lists it */
  disabledToolsets: string[]
}

export function readAgentTools(harnessName: string): AgentToolsRead {
  const dataDir = agentDataDir(harnessName)

  let yaml = ''
  let configRead = true
  try {
    yaml = fs.readFileSync(path.join(dataDir, 'config.yaml'), 'utf-8')
  } catch {
    configRead = false
  }

  const mcp = parseMcpServers(yaml)
  const toolsets = parseToolsets(yaml)
  // The default block of a generated config.yaml: without it a plain agent
  // lists no tools.
  const platformToolsets = parsePlatformToolsets(yaml)

  const unreadKeys: string[] = []
  if (mcp.unread) unreadKeys.push('mcp_servers')
  if (toolsets.unread) unreadKeys.push('toolsets')
  if (platformToolsets.unread) unreadKeys.push('platform_toolsets')

  // What the config turns off. A list these keys hold in a form that cannot
  // be read is reported, because entries it names would be listed as on.
  const disabledList = (top: string, child: string): string[] => {
    const list = readBlockList(yaml, top, child)
    if (list !== null) return list
    const childLine = new RegExp(`^\\s+${child}:(.*)$`)
    const held = topBlock(yaml, top)?.body.some((l) => {
      const m = l.match(childLine)
      return m !== null && !EMPTY_VALUES.has(stripComment(m[1]))
    })
    if (held) unreadKeys.push(`${top}.${child}`)
    return []
  }
  const disabledToolsets = disabledList('agent', 'disabled_toolsets')
  const disabledSkills = new Set(disabledList('skills', 'disabled'))
  const off = new Set(disabledToolsets)

  const names: string[] = []
  const add = (name: string) => {
    if (!names.includes(name)) names.push(name)
  }
  for (const name of mcp.names) add(`mcp:${name}`)
  for (const name of [...toolsets.names, ...platformToolsets.names]) {
    if (!off.has(name)) add(`toolset:${name}`)
  }
  for (const skill of listSkills(dataDir)) {
    if (!disabledSkills.has(skill)) add(`skill:${skill}`)
  }

  return { names, configRead, unreadKeys, disabledToolsets }
}

// Stable ID from a tool name
function toolId(name: string): string {
  return 't_' + crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)
}

// Default risk level — MCP tools slightly higher
function defaultRisk(source: Tool['source']): Tool['risk'] {
  return source === 'mcp' ? 2 : 1
}

// Build the tool registry from what each agent's config and skills folder give it
function discoverTools(reads: Array<[string, AgentToolsRead]>): Map<string, { tool: Tool; harnesses: string[] }> {
  const registry = new Map<string, { tool: Tool; harnesses: string[] }>()

  for (const [name, read] of reads) {
    for (const rawName of read.names) {
      const id = toolId(rawName)
      const existing = registry.get(id)
      if (existing) {
        if (!existing.harnesses.includes(name)) {
          existing.harnesses.push(name)
        }
      } else {
        const source = rawName.startsWith('mcp:') ? 'mcp' : 'builtin'
        const tool: Tool = {
          id,
          name: rawName,
          source,
          risk: defaultRisk(source),
          reviewed: true,
          description: `Discovered from agent: ${name}`,
        }
        registry.set(id, { tool, harnesses: [name] })
      }
    }
  }

  return registry
}

export class ToolsService {
  constructor(private storage: Storage) {}

  // Load user overrides for specific tool IDs
  private loadOverrides(): Map<string, ToolOverrideRow> {
    const stored = this.storage.read<ToolOverride[]>(TOOLS_FILE, [])
    const map = new Map<string, ToolOverrideRow>()
    // Pick the known fields: a tools.json row may carry keys this version
    // has no use for (such as `allowedTiers`), and those are not part of a Tool.
    // A field the row leaves out stays out, so the discovered value stands.
    for (const { id, risk, reviewed } of stored as Partial<ToolOverride>[]) {
      if (typeof id !== 'string') continue
      map.set(id, {
        id,
        ...(risk !== undefined ? { risk } : {}),
        ...(reviewed !== undefined ? { reviewed } : {}),
      })
    }
    return map
  }

  discover(harnessNames: string[]): Tool[] {
    return this.withOverrides(harnessNames.map((name) => [name, readAgentTools(name)]))
  }

  private withOverrides(reads: Array<[string, AgentToolsRead]>): Tool[] {
    const registry = discoverTools(reads)
    const overrides = this.loadOverrides()

    const tools: Tool[] = []
    for (const [id, { tool }] of registry) {
      const override = overrides.get(id)
      tools.push(override ? { ...tool, ...override } : tool)
    }

    return tools.sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * One agent's tools as its config.yaml and skills folder give them, with
   * what the read could not cover: no config file, keys in a form the readers
   * do not understand, and the toolsets the config turns off.
   */
  readAgent(harnessName: string): Omit<AgentToolsRead, 'names'> & { tools: Tool[] } {
    const read = readAgentTools(harnessName)
    return {
      tools: this.withOverrides([[harnessName, read]]),
      configRead: read.configRead,
      unreadKeys: read.unreadKeys,
      disabledToolsets: read.disabledToolsets,
    }
  }

  /**
   * Discover tool IDs for a single harness by scanning its config.yaml and skills dir.
   * Returns an array of tool IDs (e.g. ['t_abc12345', ...]).
   */
  discoverForHarness(harnessName: string): string[] {
    return Array.from(discoverTools([[harnessName, readAgentTools(harnessName)]]).keys())
  }

  list(harnessNames?: string[]): Tool[] {
    const names = harnessNames ?? this.defaultHarnessNames()
    return this.discover(names)
  }

  update(id: string, partial: Partial<Tool>): Tool | undefined {
    const overrides = this.storage.read<ToolOverride[]>(TOOLS_FILE, [])
    const index = overrides.findIndex((t) => t.id === id)
    const safePartial: ToolOverride = {
      id,
      risk: (partial.risk as Tool['risk']) ?? 1,
      reviewed: partial.reviewed ?? false,
    }
    if (index !== -1) {
      overrides[index] = { ...overrides[index], ...safePartial }
    } else {
      overrides.push(safePartial)
    }
    this.storage.write(TOOLS_FILE, overrides)

    // Return merged tool
    const allTools = this.list()
    return allTools.find((t) => t.id === id)
  }

  private defaultHarnessNames(): string[] {
    return defaultHarnessNames()
  }
}
