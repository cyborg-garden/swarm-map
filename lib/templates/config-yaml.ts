/**
 * Opinionated config.yaml template for new Hermes agents.
 * Shared across all agent creation paths (overlay + full deploy).
 */

import {
  MODEL_CATALOG,
  OPENROUTER_DEFAULT_FALLBACKS,
  OPENROUTER_DEFAULT_IGNORED_PROVIDERS,
  DEFAULT_COMPRESSION_MODEL,
  LOCAL_FALLBACK,
  yamlPlainScalarError,
} from '../model-catalog'
import { isSurfacePlatform } from '../config-yaml-helpers'
import { chatUpdateYamlLines, DEFAULT_CHAT_UPDATE_LEVEL } from '../chat-update-levels'

/** Comment line directly above the generated `auxiliary:` block. The base
 *  package adds its vision entry into a block carrying this marker. */
export const TEMPLATE_AUXILIARY_MARKER = '# --- Auxiliary models ---'

export interface McpServerConfig {
  command?: string
  url?: string
  args?: string[]
  env?: Record<string, string>
}

export function generateDefaultConfig(params: {
  provider: string
  primaryModel: string
  fallbackModel?: string
  browserEnabled?: boolean
  mcpServers?: Record<string, McpServerConfig>
  enabledPlugins?: string[]
  /** Chat surfaces chosen at deploy time — emitted as `platforms.<p>.enabled: true`
   *  so the gateway actually starts them (it skips platforms without that flag). */
  enabledPlatforms?: string[]
  /** web.search_backend. Base package: 'brave-free' when a Brave key is
   *  assigned, the no-key fallback ('ddgs') otherwise. Defaults to brave-free. */
  searchBackend?: string
  /** The host runs Ollama, so a local model can be the last fallback row. */
  hostOllama?: boolean
  /** Clock used to read the deploying host's timezone. Tests inject one. */
  now?: Date
}): string {
  // Hermes containers run in UTC and read session_reset.at_hour as a UTC hour,
  // so a literal 4 resets agents mid-afternoon on a UTC+12 host. Write the UTC hour of
  // 4am on the deploying host instead (offsets that are not whole hours round
  // down, so the reset lands just before 4am rather than after). The offset is
  // read once at deploy, so in daylight-saving zones the reset drifts by an
  // hour for half the year (3am or 5am); that is acceptable for a nightly reset.
  const offsetMinutes = (params.now ?? new Date()).getTimezoneOffset()
  const resetHourUtc = (((Math.floor((4 * 60 + offsetMinutes) / 60)) % 24) + 24) % 24
  const { provider, primaryModel, fallbackModel, browserEnabled, mcpServers, enabledPlugins, enabledPlatforms } = params
  const searchBackend = params.searchBackend ?? 'brave-free'
  if (!/^[a-z][a-z0-9-]*$/.test(searchBackend)) {
    throw new Error(`Invalid search backend: ${searchBackend}`)
  }

  const isLocal = provider === 'ollama' || provider === 'custom'
  const localBaseUrl = LOCAL_FALLBACK.base_url

  // auxiliary.compression is the key the runtime reads for the summary model
  // (the older compression.summary_model is migrated into it on first start).
  // It names a model THIS agent's provider serves — never a foreign provider.
  // Local providers ('ollama'/'custom') are declared as `custom` with a
  // base_url in the model block below, so the summary uses the same endpoint
  // and reuses the primary model (a catalog 'local' id might not be pulled).
  // Cloud providers use the provider's default compression model, else a
  // cheaper live 'fallback'/'local' catalog row, else fallbackModel, else primary.
  let compressionLines: string[]
  if (isLocal) {
    compressionLines = [
      '  compression:',
      '    provider: custom',
      `    model: ${primaryModel}`,
      `    base_url: "${localBaseUrl}"`,
    ]
  } else {
    // Retired rows are in the catalog for display only — never written into a new config.
    const catalogEntries = (MODEL_CATALOG[provider] ?? []).filter((e) => !e.retired)
    const summaryEntry =
      catalogEntries.find((e) => e.tier === 'fallback') ??
      catalogEntries.find((e) => e.tier === 'local')
    const summaryModelId = DEFAULT_COMPRESSION_MODEL[provider] ?? summaryEntry?.id ?? fallbackModel ?? primaryModel
    compressionLines = ['  compression:', `    provider: ${provider}`, `    model: ${summaryModelId}`]
  }

  // fallback_providers is the chain the runtime walks when the primary fails
  // (model.fallback is not read). Order: the caller's fallbackModel, then the
  // provider's default chain, then a local model when the host runs Ollama.
  // The primary and repeats are skipped.
  type FallbackRow = { provider: string; model: string; base_url?: string }
  const rowProvider = provider === 'ollama' ? 'custom' : provider
  const candidates: FallbackRow[] = []
  if (fallbackModel) {
    const bad = yamlPlainScalarError(fallbackModel, 'Fallback model')
    if (bad) throw new Error(bad)
    candidates.push(isLocal ? { provider: rowProvider, model: fallbackModel, base_url: localBaseUrl } : { provider, model: fallbackModel })
  }
  if (provider === 'openrouter') {
    for (const model of OPENROUTER_DEFAULT_FALLBACKS) candidates.push({ provider, model })
  }
  if (params.hostOllama) candidates.push({ ...LOCAL_FALLBACK })
  // ollama and custom both mean the local endpoint, so they compare equal.
  const rowKey = (p: string, m: string) => `${p === 'ollama' ? 'custom' : p}\u0000${m}`
  const seen = new Set<string>([rowKey(provider, primaryModel)])
  const fallbackRows: FallbackRow[] = []
  for (const row of candidates) {
    const key = rowKey(row.provider, row.model)
    if (seen.has(key)) continue
    seen.add(key)
    fallbackRows.push(row)
  }
  let fallbackBlock = ''
  if (fallbackRows.length > 0) {
    fallbackBlock = '\nfallback_providers:\n'
    for (const row of fallbackRows) {
      fallbackBlock += `  - provider: ${row.provider}\n    model: ${row.model}\n`
      if (row.base_url) fallbackBlock += `    base_url: ${row.base_url}\n`
    }
  }

  // OpenRouter only: route around upstreams that bill more for models other
  // upstreams also serve. Read by the gateway at start.
  const providerRoutingBlock = provider === 'openrouter'
    ? '\n# --- OpenRouter provider routing ---\nprovider_routing:\n  ignore:\n' +
      OPENROUTER_DEFAULT_IGNORED_PROVIDERS.map((p) => `    - ${p}\n`).join('')
    : ''

  let mcpBlock = ''
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    mcpBlock = '\n# --- MCP Servers (auto-configured by Swarm Map) ---\nmcp_servers:\n'
    for (const [name, server] of Object.entries(mcpServers)) {
      mcpBlock += `  ${name}:\n`
      if (server.command) mcpBlock += `    command: ${server.command}\n`
      if (server.url) mcpBlock += `    url: ${server.url}\n`
      if (server.args && server.args.length > 0) {
        mcpBlock += `    args:\n`
        for (const arg of server.args) {
          mcpBlock += `      - "${arg}"\n`
        }
      }
      if (server.env && Object.keys(server.env).length > 0) {
        mcpBlock += `    env:\n`
        for (const [key, value] of Object.entries(server.env)) {
          mcpBlock += `      ${key}: "${value}"\n`
        }
      }
    }
  }

  // Only known surface slugs are ever spliced into the file (same posture as
  // assertNoNewline in env-helpers) — reject anything else loudly.
  let platformsBlock = ''
  if (enabledPlatforms && enabledPlatforms.length > 0) {
    platformsBlock = '\n# --- Platforms (chat surfaces the gateway starts) ---\nplatforms:\n'
    for (const p of enabledPlatforms) {
      if (!isSurfacePlatform(p)) {
        throw new Error(`Unknown platform: ${p}`)
      }
      platformsBlock += `  ${p}:\n    enabled: true\n`
    }
  }

  let pluginsBlock = ''
  if (enabledPlugins && enabledPlugins.length > 0) {
    pluginsBlock = '\n# --- Plugins (standalone plugins enabled by Swarm Map) ---\nplugins:\n  enabled:\n'
    for (const name of enabledPlugins) {
      pluginsBlock += `    - ${name}\n`
    }
  }

  return `# Hermes Agent — generated by Swarm Map
# Full reference: https://github.com/NousResearch/hermes-agent/blob/main/cli-config.yaml.example

model:
  provider: ${provider === 'ollama' ? 'custom' : provider}
  default: ${primaryModel}
${isLocal ? `  base_url: "${localBaseUrl}"\n` : ''}${fallbackBlock}${providerRoutingBlock}
# --- Context compression (prevents OOM on long conversations) ---
# threshold is the share of the context window that triggers compression.
# The runtime raises it to 0.75 for models with under 512K context, so 0.20
# applies to large-context models. Keep it at 0.20 or above.
compression:
  enabled: true
  threshold: 0.20
  target_ratio: 0.20
  protect_last_n: 20

${TEMPLATE_AUXILIARY_MARKER}
auxiliary:
${compressionLines.join('\n')}

# --- Persistent memory (carries knowledge across sessions) ---
memory:
  memory_enabled: true
  user_profile_enabled: true
  memory_char_limit: 5000
  user_char_limit: 2000
  nudge_interval: 10
  flush_min_turns: 6

# --- Session reset (messaging platforms — prevents runaway token costs) ---
session_reset:
  mode: both
  idle_minutes: 1440
  at_hour: ${resetHourUtc}  # UTC hour of 4am on the host that deployed this agent

# Shared group session by default (one session per group, sender-name prefixed).
# DMs stay isolated regardless. Set to true for per-person sessions inside a group.
group_sessions_per_user: false

# --- Agent behavior ---
agent:
  max_turns: 90
  verbose: false
  reasoning_effort: "medium"

# --- Voice transcription (pre-installed in Docker) ---
stt:
  enabled: true
  local:
    model: "base"

# --- Text-to-Speech (Edge TTS — free, no API key) ---
tts:
  enabled: true
  default_provider: "edge"
  edge:
    voice: "en-US-AriaNeural"

# --- Web tools ---
# Both keys are set explicitly. Leaving search_backend unset makes the runtime
# auto-detect from whichever API key happens to be present, so the provider an
# agent actually searches with becomes a side effect of .env ordering rather
# than a decision - and it changes silently when a key is added. Names must
# match the runtime's provider registry exactly: brave-free, NOT brave.
web:
  search_backend: ${searchBackend}
  extract_backend: firecrawl

# --- Terminal access ---
terminal:
  backend: "local"
  cwd: "."
  timeout: 180
${browserEnabled ? `
# --- Browser ---
browser:
  inactivity_timeout: 120
  command_timeout: 30
  camofox:
    managed_persistence: false
` : ''}

# --- Skills ---
skills:
  creation_nudge_interval: 15

# --- Display ---
# Chat updates: quiet = only questions, approvals and final answers in chat.
# Change per agent in Swarm Map (Settings → Chat updates).
display:
  compact: false
${chatUpdateYamlLines(DEFAULT_CHAT_UPDATE_LEVEL).join('\n')}
  streaming: true

# --- Platform toolsets (explicit defaults) ---
platform_toolsets:
  cli: [hermes-cli]
  telegram: [hermes-telegram]
  discord: [hermes-discord]
  signal: [hermes-signal]
  slack: [hermes-slack]
  mattermost: [hermes-mattermost]
${platformsBlock}${pluginsBlock}${mcpBlock}`
}
