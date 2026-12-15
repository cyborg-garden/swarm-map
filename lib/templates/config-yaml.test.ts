import { describe, it, expect } from 'vitest'
import { generateDefaultConfig } from './config-yaml'
import {
  MODEL_CATALOG,
  OPENROUTER_DEFAULT_FALLBACKS,
  OPENROUTER_DEFAULT_IGNORED_PROVIDERS,
  DEFAULT_COMPRESSION_MODEL,
  LOCAL_FALLBACK,
} from '../model-catalog'
import hermesKeys from './__fixtures__/hermes-config-keys.json'

/**
 * Key paths of a generated config.yaml, from its indentation (the template is
 * line-spliced, so there is no YAML library here either). A list item adds
 * `[]` to its parent: `fallback_providers[].model`, `provider_routing.ignore[]`.
 */
function keyPaths(yaml: string): Set<string> {
  const paths = new Set<string>()
  // A '[]' frame stands for a list item and joins its parent without a dot.
  const stack: { indent: number; key: string }[] = []
  const join = () => stack.reduce((acc, f) => (f.key === '[]' || !acc ? acc + f.key : `${acc}.${f.key}`), '')
  for (const raw of yaml.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    let indent = raw.search(/\S/)
    let line = raw.trim()
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()
    if (line.startsWith('- ')) {
      stack.push({ indent, key: '[]' })
      line = line.slice(2)
      indent += 2
    }
    const m = line.match(/^([\w-]+):(.*)$/)
    if (!m) {
      paths.add(join())
      continue
    }
    stack.push({ indent, key: m[1] })
    paths.add(join())
  }
  return paths
}

/** The fallback_providers rows of a generated config, in order. */
function fallbackRows(yaml: string): { provider: string; model: string; base_url?: string }[] {
  const block = yaml.split(/^fallback_providers:\n/m)[1]?.split(/\n(?=\S)/)[0] ?? ''
  return block.split(/^  - /m).filter((r) => r.trim()).map((r) => {
    const get = (k: string) => r.match(new RegExp(`(?:^|\\n)\\s*${k}: (.*)`))?.[1]?.trim()
    const row: { provider: string; model: string; base_url?: string } = { provider: get('provider')!, model: get('model')! }
    const base = get('base_url')
    if (base) row.base_url = base
    return row
  })
}

describe('generateDefaultConfig', () => {
  const baseParams = { provider: 'anthropic', primaryModel: 'claude-sonnet-4-5' }

  it('interpolates provider and primaryModel', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('provider: anthropic')
    expect(result).toContain('default: claude-sonnet-4-5')
  })

  it('writes fallbackModel as a fallback_providers row, never as model.fallback', () => {
    const result = generateDefaultConfig({ ...baseParams, fallbackModel: 'claude-haiku-3' })
    expect(fallbackRows(result)).toEqual([{ provider: 'anthropic', model: 'claude-haiku-3' }])
    expect(result).not.toMatch(/^\s*#?\s*fallback:/m)
  })

  it('omits fallback_providers when there is nothing to fall back to', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).not.toMatch(/^fallback_providers:/m)
    expect(result).not.toMatch(/^\s*#?\s*fallback:/m)
  })

  it('rejects a fallbackModel that would inject YAML', () => {
    expect(() => generateDefaultConfig({ ...baseParams, fallbackModel: 'x\nagent:' })).toThrow(/Fallback model/)
  })

  it('contains compression section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('compression:')
    expect(result).toContain('enabled: true')
    expect(result).toMatch(/^  threshold: 0\.20$/m)
    expect(result).toContain('target_ratio: 0.20')
    expect(result).toContain('protect_last_n: 20')
    expect(result).not.toContain('summary_model')
  })

  it('never writes a compression threshold below 0.20', () => {
    for (const provider of ['anthropic', 'openrouter', 'ollama', 'zai']) {
      const t = Number(generateDefaultConfig({ provider, primaryModel: 'm' }).match(/^  threshold: ([\d.]+)$/m)?.[1])
      expect(t, provider).toBeGreaterThanOrEqual(0.2)
    }
  })

  it('contains memory section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('memory:')
    expect(result).toContain('memory_enabled: true')
    expect(result).toContain('user_profile_enabled: true')
    expect(result).toContain('memory_char_limit: 5000')
    expect(result).toContain('user_char_limit: 2000')
    expect(result).toContain('nudge_interval: 10')
  })

  it('contains session_reset section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('session_reset:')
    expect(result).toContain('mode: both')
    expect(result).toContain('idle_minutes: 1440')
    expect(result).toMatch(/at_hour: \d+/)
  })

  it('writes at_hour as the UTC hour of 4am on the deploying host', () => {
    // Hermes containers run in UTC and read at_hour as a UTC hour, so a
    // literal 4 resets mid-afternoon on a UTC+12 host. Convert 4am local to UTC.
    const at = (offsetMinutes: number) => {
      const fakeNow = { getTimezoneOffset: () => offsetMinutes } as Date
      return generateDefaultConfig({ ...baseParams, now: fakeNow }).match(/at_hour: (\d+)/)?.[1]
    }
    expect(at(-780)).toBe('15') // UTC+13: 4am local = 15:00 UTC
    expect(at(-720)).toBe('16') // UTC+12
    expect(at(0)).toBe('4')     // UTC host
    expect(at(300)).toBe('9')   // US Eastern, UTC-5
    expect(at(-330)).toBe('22') // India, UTC+5:30 rounds to the hour
  })

  it('defaults group_sessions_per_user to false (shared group session)', () => {
    // Override layer: Swarm Map ships a shared group session by default
    // (one session per group, sender-name prefixed). DMs stay isolated.
    // Upstream's runtime default is true; we flip it here, not in the runtime.
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('group_sessions_per_user: false')
    expect(result).not.toContain('group_sessions_per_user: true')
  })

  it('contains agent section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('agent:')
    expect(result).toMatch(/^  max_turns: 90$/m)
    expect(result).toContain('reasoning_effort: "medium"')
  })

  it('contains stt section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('stt:')
    expect(result).toContain('model: "base"')
  })

  it('contains tts section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('tts:')
    expect(result).toContain('default_provider: "edge"')
    expect(result).toContain('voice: "en-US-AriaNeural"')
  })

  it('contains terminal section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('terminal:')
    expect(result).toContain('backend: "local"')
    expect(result).toContain('timeout: 180')
  })

  it('contains skills section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('skills:')
    expect(result).toContain('creation_nudge_interval: 15')
  })

  it('contains display section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('display:')
    expect(result).toContain('compact: false')
    expect(result).toContain('tool_progress: "off"')
    expect(result).toContain('interim_assistant_messages: false')
    expect(result).toContain('streaming: true')
  })

  it('contains platform_toolsets section', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).toContain('platform_toolsets:')
    expect(result).toContain('cli: [hermes-cli]')
    expect(result).toContain('telegram: [hermes-telegram]')
    expect(result).toContain('signal: [hermes-signal]')
  })

  it('adds base_url for ollama provider', () => {
    const result = generateDefaultConfig({ provider: 'ollama', primaryModel: 'llama3' })
    expect(result).toContain('provider: custom')
    expect(result).toContain('base_url: "http://host.docker.internal:11434/v1"')
  })

  it('adds base_url for custom provider', () => {
    const result = generateDefaultConfig({ provider: 'custom', primaryModel: 'my-model' })
    expect(result).toContain('provider: custom')
    expect(result).toContain('base_url: "http://host.docker.internal:11434/v1"')
  })

  it('does not add base_url for non-ollama providers', () => {
    const result = generateDefaultConfig(baseParams)
    expect(result).not.toContain('base_url:')
  })

  it('passes the zai provider through unchanged with no base_url (plugin bakes its endpoint)', () => {
    const result = generateDefaultConfig({ provider: 'zai', primaryModel: 'glm-5.2' })
    expect(result).toContain('provider: zai')
    expect(result).toContain('default: glm-5.2')
    // The runtime zai plugin owns base_url (https://api.z.ai/...); must NOT be
    // rewritten to custom or given a localhost ollama URL.
    expect(result).not.toContain('provider: custom')
    expect(result).not.toContain('base_url:')
  })

  // --- MCP Servers ---

  it('generates config without mcp_servers when none provided', () => {
    const config = generateDefaultConfig(baseParams)
    expect(config).not.toContain('mcp_servers:')
  })

  it('generates github mcp_servers section when github is enabled', () => {
    const config = generateDefaultConfig({
      ...baseParams,
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' },
        },
      },
    })
    expect(config).toContain('mcp_servers:')
    expect(config).toContain('  github:')
    expect(config).toContain('    command: npx')
    expect(config).toContain('      - "-y"')
    expect(config).toContain('      - "@modelcontextprotocol/server-github"')
    expect(config).toContain('    env:')
    expect(config).toContain('      GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_PERSONAL_ACCESS_TOKEN}"')
  })

  it('generates google mcp_servers section when google is enabled', () => {
    const config = generateDefaultConfig({
      ...baseParams,
      mcpServers: {
        google: {
          command: 'node',
          args: ['/opt/google-multiplayer-mcp/dist/index.js', '--config', '/opt/google/config.yaml'],
        },
      },
    })
    expect(config).toContain('mcp_servers:')
    expect(config).toContain('  google:')
    expect(config).toContain('    command: node')
    expect(config).toContain('      - "/opt/google-multiplayer-mcp/dist/index.js"')
    expect(config).not.toContain('/opt/google-mcp/')
  })

  it('generates both mcp_servers when both enabled', () => {
    const config = generateDefaultConfig({
      ...baseParams,
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' },
        },
        google: {
          command: 'node',
          args: ['/opt/google-multiplayer-mcp/dist/index.js', '--config', '/opt/google/config.yaml'],
        },
      },
    })
    expect(config).toContain('  github:')
    expect(config).toContain('  google:')
    expect(config).toContain('      - "/opt/google-multiplayer-mcp/dist/index.js"')
    expect(config).not.toContain('/opt/google-mcp/')
  })

  it('does not include env key when server has no env vars', () => {
    const config = generateDefaultConfig({
      ...baseParams,
      mcpServers: {
        google: {
          command: 'node',
          args: ['/opt/google-multiplayer-mcp/dist/index.js', '--config', '/opt/google/config.yaml'],
        },
      },
    })
    const googleSection = config.split('google:')[1]?.split('\n\n')[0] ?? ''
    expect(googleSection).not.toContain('env:')
    expect(config).not.toContain('/opt/google-mcp/')
  })

  it('generates url-based mcp server config', () => {
    const config = generateDefaultConfig({
      ...baseParams,
      mcpServers: {
        notion: {
          url: 'https://mcp.notion.com/mcp',
        },
      },
    })
    expect(config).toContain('mcp_servers:')
    expect(config).toContain('  notion:')
    expect(config).toContain('    url: https://mcp.notion.com/mcp')
    expect(config).not.toContain('    command:')
  })

  /** The auxiliary.compression block of a generated config. */
  const auxCompression = (yaml: string) => {
    const aux = yaml.split(/^auxiliary:\n/m)[1]?.split(/\n(?=\S)/)[0] ?? ''
    const block = aux.split(/^  compression:\n/m)[1]?.split(/\n(?=  \S)/)[0] ?? ''
    const get = (k: string) => block.match(new RegExp(`^    ${k}: (.*)$`, 'm'))?.[1]
    return { provider: get('provider'), model: get('model'), base_url: get('base_url') }
  }

  it('writes an anthropic compression model under auxiliary.compression — never a foreign provider', () => {
    const result = generateDefaultConfig({ provider: 'anthropic', primaryModel: 'claude-sonnet-4-6' })
    expect(result).not.toContain('gemini')
    const c = auxCompression(result)
    expect(c.provider).toBe('anthropic')
    // A bare catalog id: the provider is its own key, so no `provider/` prefix.
    expect(c.model).toBe('claude-haiku-4-5-20251001')
  })

  it('writes the provider default compression model for OpenRouter', () => {
    const c = auxCompression(generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3' }))
    expect(c).toEqual({ provider: 'openrouter', model: DEFAULT_COMPRESSION_MODEL.openrouter, base_url: undefined })
  })

  it('never picks a retired catalog row as the compression model, whatever the catalog order', () => {
    const summary = (provider: string) => auxCompression(generateDefaultConfig({ provider, primaryModel: 'some-primary' })).model
    // As shipped: no provider's new-agent config names a retired id.
    for (const [provider, rows] of Object.entries(MODEL_CATALOG)) {
      for (const row of rows.filter((r) => r.retired)) {
        expect(summary(provider), `${provider}/${row.id}`).not.toBe(row.id)
      }
    }
    // And not by luck of ordering: with the retired rows listed first, the
    // live fallback row is still the one chosen.
    const original = MODEL_CATALOG.anthropic
    MODEL_CATALOG.anthropic = [...original.filter((r) => r.retired), ...original.filter((r) => !r.retired)]
    try {
      expect(MODEL_CATALOG.anthropic[0].retired).toBe(true)
      expect(summary('anthropic')).toBe('claude-haiku-4-5-20251001')
    } finally {
      MODEL_CATALOG.anthropic = original
    }
  })

  it('writes a local compression model on the same custom endpoint as the primary', () => {
    // ollama is declared as provider `custom` (with base_url) in the model
    // block, so the summary uses the same custom endpoint and the primary model.
    const result = generateDefaultConfig({ provider: 'ollama', primaryModel: 'llama3.1:8b' })
    expect(auxCompression(result)).toEqual({
      provider: 'custom',
      model: 'llama3.1:8b',
      base_url: '"http://host.docker.internal:11434/v1"',
    })
  })

  it('produces valid YAML structure (no syntax errors)', () => {
    const result = generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3', hostOllama: true, enabledPlugins: ['a'] })
    // Basic structural checks: no tabs, proper indentation, all colons have values or nested blocks
    expect(result).not.toMatch(/\t/)
    // Every non-comment, non-blank line should be key: value or key: (block)
    const lines = result.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'))
    for (const line of lines) {
      // Each line is a key: value, a block key, or a list item
      expect(line).toMatch(/^(\s*[\w_]+:\s*.*|\s+- \S.*|$)/)
    }
  })
})

describe('generateDefaultConfig plugins.enabled', () => {
  it('emits a plugins.enabled block listing enabled plugins', () => {
    const out = generateDefaultConfig({ provider: 'anthropic', primaryModel: 'claude-sonnet-4-5', enabledPlugins: ['swarm_map_policy', 'captcha_cascade'] })
    expect(out).toContain('plugins:')
    expect(out).toContain('enabled:')
    expect(out).toMatch(/-\s+swarm_map_policy/)
    expect(out).toMatch(/-\s+captcha_cascade/)
  })
  it('omits the plugins block when no plugins are enabled', () => {
    const out = generateDefaultConfig({ provider: 'anthropic', primaryModel: 'claude-sonnet-4-5' })
    expect(out).not.toMatch(/^plugins:/m)
  })
})

describe('generateDefaultConfig platforms enablement', () => {
  const baseParams = { provider: 'anthropic', primaryModel: 'claude-sonnet-4-5' }

  it('emits platforms.<p>.enabled: true for each surface chosen at deploy time', () => {
    const out = generateDefaultConfig({ ...baseParams, enabledPlatforms: ['discord', 'telegram'] })
    expect(out).toMatch(/^platforms:$/m)
    expect(out).toContain('  discord:\n    enabled: true')
    expect(out).toContain('  telegram:\n    enabled: true')
  })

  it('omits the platforms block when no surfaces are chosen', () => {
    const out = generateDefaultConfig(baseParams)
    expect(out).not.toMatch(/^platforms:/m)
    // platform_toolsets stays regardless — it is a different key.
    expect(out).toContain('platform_toolsets:')
  })

  it('rejects unknown platform slugs (never spliced into the file)', () => {
    expect(() => generateDefaultConfig({ ...baseParams, enabledPlatforms: ['irc'] })).toThrow(/Unknown platform/)
    expect(() => generateDefaultConfig({ ...baseParams, enabledPlatforms: ['discord:\n  privileged'] })).toThrow(/Unknown platform/)
  })
})

describe('generateDefaultConfig never renders the Discord thread gate', () => {
  // platforms.discord.extra.thread_require_mention outranks .env in the adapter
  // and the top-level `discord:` block is the fallback .env already beats. The
  // policy lives in .env (DISCORD_THREAD_REQUIRE_MENTION), so the generator
  // must never write the key into config.yaml at any level.
  it('omits thread_require_mention even with Discord enabled', () => {
    const yaml = generateDefaultConfig({
      provider: 'anthropic',
      primaryModel: 'claude-opus-4-6',
      enabledPlatforms: ['discord', 'signal'],
    })
    expect(yaml).toContain('discord')
    expect(yaml).not.toContain('thread_require_mention')
  })
})

describe('generateDefaultConfig web.search_backend (base package research)', () => {
  const baseParams = { provider: 'anthropic', primaryModel: 'claude-sonnet-4-6' }
  it('defaults to brave-free', () => {
    expect(generateDefaultConfig(baseParams)).toMatch(/^  search_backend: brave-free$/m)
  })
  it('writes the no-key fallback when asked (never silently drops to firecrawl search)', () => {
    const out = generateDefaultConfig({ ...baseParams, searchBackend: 'ddgs' })
    expect(out).toMatch(/^  search_backend: ddgs$/m)
    expect(out).toMatch(/^  extract_backend: firecrawl$/m)
  })
  it('rejects a backend that would inject YAML', () => {
    expect(() => generateDefaultConfig({ ...baseParams, searchBackend: 'x\nplugins:' })).toThrow(/Invalid search backend/)
  })
  it('always writes plugins.enabled as a block list, never inline', () => {
    const out = generateDefaultConfig({ ...baseParams, enabledPlugins: ['a'] })
    expect(out).not.toMatch(/enabled:\s*\[/)
  })
})

describe('generateDefaultConfig fallback_providers (base package 1.2.0)', () => {
  it('writes the default OpenRouter chain behind the chosen primary', () => {
    const out = generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3' })
    expect(out).toContain('default: z-ai/glm-5.3')
    expect(fallbackRows(out)).toEqual(OPENROUTER_DEFAULT_FALLBACKS.map((model) => ({ provider: 'openrouter', model })))
  })

  it('skips the primary when it is in the default chain', () => {
    for (const primary of OPENROUTER_DEFAULT_FALLBACKS) {
      const rows = fallbackRows(generateDefaultConfig({ provider: 'openrouter', primaryModel: primary }))
      expect(rows.map((r) => r.model), primary).not.toContain(primary)
      expect(rows).toHaveLength(OPENROUTER_DEFAULT_FALLBACKS.length - 1)
    }
  })

  it('puts the caller fallbackModel first and does not repeat it', () => {
    const rows = fallbackRows(generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3', fallbackModel: 'deepseek/deepseek-v4.1-flash' }))
    expect(rows.map((r) => r.model)).toEqual(['deepseek/deepseek-v4.1-flash', 'moonshotai/kimi-k3.1-pro', 'deepseek/deepseek-v4-pro-0813'])
  })

  it('adds the local row only when the host runs Ollama', () => {
    const without = fallbackRows(generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3' }))
    expect(without.some((r) => r.provider === 'ollama')).toBe(false)
    const withOllama = fallbackRows(generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3', hostOllama: true }))
    expect(withOllama[withOllama.length - 1]).toEqual({ ...LOCAL_FALLBACK })
    expect(withOllama).toHaveLength(OPENROUTER_DEFAULT_FALLBACKS.length + 1)
  })

  it('does not repeat a local primary as the local fallback row', () => {
    const rows = fallbackRows(generateDefaultConfig({ provider: 'ollama', primaryModel: LOCAL_FALLBACK.model, hostOllama: true }))
    expect(rows).toEqual([])
  })

  it('writes no default chain for other providers', () => {
    expect(generateDefaultConfig({ provider: 'anthropic', primaryModel: 'claude-sonnet-4-6' })).not.toMatch(/^fallback_providers:/m)
  })

  it('names only live catalog rows in the default chain and compression models', () => {
    const live = (provider: string, id: string) => (MODEL_CATALOG[provider] ?? []).some((r) => r.id === id && !r.retired && !r.deprecates)
    for (const id of OPENROUTER_DEFAULT_FALLBACKS) expect(live('openrouter', id), id).toBe(true)
    for (const [provider, id] of Object.entries(DEFAULT_COMPRESSION_MODEL)) expect(live(provider, id), id).toBe(true)
  })
})

describe('generateDefaultConfig provider_routing (base package 1.2.0)', () => {
  it('ignores the default upstreams for OpenRouter agents', () => {
    const out = generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3' })
    const block = out.split(/^provider_routing:\n/m)[1]?.split(/\n(?=\S)/)[0] ?? ''
    expect(block).toBe(`  ignore:\n${OPENROUTER_DEFAULT_IGNORED_PROVIDERS.map((p) => `    - ${p}`).join('\n')}\n`)
    expect([...OPENROUTER_DEFAULT_IGNORED_PROVIDERS]).toEqual(['moonshotai', 'inference-net'])
  })

  it('writes no provider_routing for other providers', () => {
    for (const provider of ['anthropic', 'ollama', 'zai', 'openai']) {
      expect(generateDefaultConfig({ provider, primaryModel: 'm' }), provider).not.toMatch(/^provider_routing:/m)
    }
  })
})

describe('generateDefaultConfig writes only keys the runtime reads (base package 1.2.0)', () => {
  // The fixture lists, for each key, where hermes-agent reads it. A key added
  // to the template's managed set without a fixture entry fails here.
  const managed = [
    'compression.threshold',
    'compression.target_ratio',
    'compression.protect_last_n',
    'auxiliary.compression.provider',
    'auxiliary.compression.model',
    'auxiliary.compression.base_url',
    'fallback_providers[].provider',
    'fallback_providers[].model',
    'fallback_providers[].base_url',
    'provider_routing.ignore[]',
    'agent.max_turns',
  ]
  const configs = [
    generateDefaultConfig({ provider: 'openrouter', primaryModel: 'z-ai/glm-5.3', hostOllama: true }),
    generateDefaultConfig({ provider: 'ollama', primaryModel: 'qwen3:8b' }),
  ]
  const written = new Set(configs.flatMap((c) => [...keyPaths(c)]))

  it('writes every managed key', () => {
    for (const k of managed) expect(written.has(k), k).toBe(true)
  })

  it('every managed key is one the runtime reads', () => {
    const read = hermesKeys.read as Record<string, string>
    for (const k of managed) expect(Object.hasOwn(read, k), k).toBe(true)
  })

  it('never writes a key the runtime does not read', () => {
    for (const k of Object.keys(hermesKeys.notRead)) expect(written.has(k), k).toBe(false)
  })
})
