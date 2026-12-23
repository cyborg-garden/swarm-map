import fs from 'fs'
import path from 'path'
import net from 'net'
import type { Settings, Surface, ModelAutoUpdateSettings } from '@/lib/types'
import type { Storage } from './storage'
import { assertNoNewline } from '@/lib/env-helpers'
import { defaultHarnessNames } from './default-harness-names'
import { isValidMaxTurns, MAX_MAX_TURNS, MIN_MAX_TURNS } from '@/lib/agent-turn-limits'
import { defaultDataDirSetting } from './data-dir'
import { agentDataDir, idFromName } from '@/lib/agent-identity'

/**
 * True when `value` is a bare IPv4 or IPv6 address (Node's net.isIP): the only
 * shape a compose `host_ip` is given for the agent API port. No brackets, no
 * hostname, no surrounding space, and no zone id: net.isIP accepts
 * `fe80::1%en0`, docker answers "invalid ip address" to it. The settings check below and the compose
 * generators (resolveApiBindHost) both go through this one function.
 */
export function isIpAddress(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('%') && net.isIP(value) !== 0
}

/**
 * Keys a settings.json or an API client may still carry that no setting reads.
 * A patch naming one is accepted and the key is dropped, so a client that
 * sends back a whole stored settings object is not refused. Reading stored
 * settings drops them too.
 */
const RETIRED_SETTINGS_KEYS: ReadonlySet<string> = new Set(['localApiEnabled', 'localApiPort'])

/**
 * Validate a settings patch against an explicit allowlist before it is merged
 * into stored settings (P3/F6). Rejects unknown keys, wrong types, out-of-range
 * ports, and newline-bearing strings (path/image/host values that flow into
 * filesystem scans and generated compose files). Returns a patch containing only
 * known, well-typed keys. Throws on any violation.
 */
export function validateSettingsPatch(input: unknown): Partial<Settings> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('settings patch must be a JSON object')
  }
  const out: Partial<Settings> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (RETIRED_SETTINGS_KEYS.has(key)) continue
    switch (key) {
      case 'hermesDir':
      case 'dataDir':
      case 'defaultImage':
      case 'vncBindHost':
      case 'controlBindHost':
        if (typeof value !== 'string') throw new Error(`${key} must be a string`)
        assertNoNewline(value, key)
        out[key] = value
        break
      case 'apiBindHost':
        // Stricter than the two above: the value goes into every generated
        // compose file as `host_ip`, and docker refuses anything that is not an
        // address ("[::1]", "localhost", "a: b") only at `up` — after a
        // regenerate has already replaced a working file. Empty means "use the
        // default" (loopback).
        if (typeof value !== 'string') throw new Error('apiBindHost must be a string')
        if (value !== '' && !isIpAddress(value)) {
          throw new Error('apiBindHost must be an IP address (for example 127.0.0.1 or ::1), or empty for the default')
        }
        out.apiBindHost = value
        break
      case 'theme':
        if (value !== 'light' && value !== 'dark') throw new Error('theme must be "light" or "dark"')
        out.theme = value
        break
      case 'composeFiles':
        if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
          throw new Error('composeFiles must be an array of strings')
        }
        ;(value as string[]).forEach((v, i) => assertNoNewline(v, `composeFiles[${i}]`))
        out.composeFiles = value as string[]
        break
      case 'onboarded':
      case 'useLocalBuild':
        if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`)
        out[key] = value
        break
      case 'useStateVolume':
        // Three states: true/false force the layout on/off, null goes back to
        // automatic (decided from the Docker engine, see state-volume.ts).
        // null is stored as an absent key: updateSettings spreads this patch
        // over the stored settings and JSON drops an undefined value.
        if (value !== null && typeof value !== 'boolean') throw new Error('useStateVolume must be true, false, or null for automatic')
        out.useStateVolume = value === null ? undefined : value
        break
      case 'defaultMaxTurns':
        if (value == null) {
          out.defaultMaxTurns = undefined
        } else if (isValidMaxTurns(value)) {
          out.defaultMaxTurns = value
        } else {
          throw new Error(`defaultMaxTurns must be an integer between ${MIN_MAX_TURNS} and ${MAX_MAX_TURNS}, or null for the default`)
        }
        break
      case 'modelAutoUpdate':
        out.modelAutoUpdate = validateModelAutoUpdate(value)
        break
      case 'discordThreadMentionOptOuts':
        // Harness slugs only (toHarnessSlug output): lowercase, digits, dashes.
        if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(v))) {
          throw new Error('discordThreadMentionOptOuts must be an array of harness names (lowercase slugs)')
        }
        out.discordThreadMentionOptOuts = value as string[]
        break
      case 'discordApproverRoles':
        // Discord role IDs (snowflakes) only — names can be renamed or
        // duplicated, and each value lands verbatim in config.yaml.
        // [] = nobody approves by role; null = swarm-map leaves the key alone.
        if (value === null) {
          out.discordApproverRoles = null
          break
        }
        if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && /^[0-9]{15,21}$/.test(v))) {
          throw new Error('discordApproverRoles must be an array of Discord role IDs, or null')
        }
        out.discordApproverRoles = [...new Set(value as string[])]
        break
      case 'discordAllowedBotRoles':
        // Role IDs a bot sender must hold (DISCORD_ALLOWED_BOT_ROLES, .env).
        // null = swarm-map leaves the var alone. [] is refused: an empty var
        // turns the adapter's gate OFF, so it must not be a fleet-wide default.
        if (value === null) {
          out.discordAllowedBotRoles = null
          break
        }
        // Same rule as isAllowedBotRoleList (discord-allowed-bot-roles.ts),
        // inlined to keep this module free of service imports; the writer
        // re-checks it, and a test pins the two together.
        const guildIds = (process.env.DISCORD_GUILD_IDS ?? '').split(',').map((s) => s.trim())
        if (
          !Array.isArray(value) ||
          value.length === 0 ||
          !value.every((v) => typeof v === 'string' && /^[0-9]{15,21}$/.test(v) && !guildIds.includes(v))
        ) {
          throw new Error(
            'discordAllowedBotRoles must be a non-empty array of Discord role IDs (not the @everyone/guild id), or null',
          )
        }
        out.discordAllowedBotRoles = [...new Set(value as string[])]
        break
      default:
        throw new Error(`unknown settings key: ${key}`)
    }
  }
  return out
}

export const DEFAULT_MODEL_AUTO_UPDATE: ModelAutoUpdateSettings = {
  enabled: false,
  mode: 'notify',
  intervalHours: 24,
  maxPriceMultiplier: 1.5,
}

/**
 * Validate a full modelAutoUpdate block. Every field is required and typed —
 * callers that accept a partial (PUT /api/settings/model-auto-update) merge it
 * over the current block first, then validate the result.
 */
/**
 * Upper bound for the scheduler interval (30 days). Node's timers take a
 * 32-bit ms delay; anything past ~596h overflows to 1ms and the daily tick
 * becomes a hot loop, so the scheduler also clamps (resolveIntervalMs).
 */
export const MAX_MODEL_UPDATE_INTERVAL_HOURS = 720

export function validateModelAutoUpdate(input: unknown): ModelAutoUpdateSettings {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('modelAutoUpdate must be a JSON object')
  }
  const v = input as Record<string, unknown>
  for (const key of Object.keys(v)) {
    if (!(key in DEFAULT_MODEL_AUTO_UPDATE)) throw new Error(`unknown modelAutoUpdate key: ${key}`)
  }
  if (typeof v.enabled !== 'boolean') throw new Error('modelAutoUpdate.enabled must be a boolean')
  if (v.mode !== 'notify' && v.mode !== 'apply') throw new Error('modelAutoUpdate.mode must be "notify" or "apply"')
  if (typeof v.intervalHours !== 'number' || !Number.isFinite(v.intervalHours) || v.intervalHours <= 0) {
    throw new Error('modelAutoUpdate.intervalHours must be a positive number')
  }
  if (v.intervalHours > MAX_MODEL_UPDATE_INTERVAL_HOURS) {
    throw new Error(`modelAutoUpdate.intervalHours must be at most ${MAX_MODEL_UPDATE_INTERVAL_HOURS}`)
  }
  if (typeof v.maxPriceMultiplier !== 'number' || !Number.isFinite(v.maxPriceMultiplier) || v.maxPriceMultiplier <= 0) {
    throw new Error('modelAutoUpdate.maxPriceMultiplier must be a positive number')
  }
  return {
    enabled: v.enabled,
    mode: v.mode,
    intervalHours: v.intervalHours,
    maxPriceMultiplier: v.maxPriceMultiplier,
  }
}

const SETTINGS_FILE = 'settings.json'

// dataDir is absent here: its default follows DATA_DIR, so defaultSettings()
// reads it when asked.
const DEFAULT_SETTINGS: Omit<Settings, 'dataDir'> = {
  hermesDir: '~/Documents/GitHub/hermes-agent-mt',
  theme: 'light',
  composeFiles: [],
  defaultImage: 'ghcr.io/cyborg-garden/hermes-agent-mt:latest',
  // Pull the published image by default — a fresh install has no local hermes
  // source checkout to build from. Local build is an opt-in dev toggle (Settings).
  useLocalBuild: false,
  // useStateVolume is deliberately absent: unset means "decide from the Docker
  // engine" (state-volume.ts). A default here would turn that into a forced
  // value on every install with no settings file.
  vncBindHost: '127.0.0.1',
  controlBindHost: '127.0.0.1',
  apiBindHost: '127.0.0.1',
}

/** What an install with no settings.json runs on. */
function defaultSettings(): Settings {
  return { ...DEFAULT_SETTINGS, dataDir: defaultDataDirSetting() }
}

// Parse a .env file, return key→value map (raw, unmasked — for internal use only)
function parseEnvFile(envPath: string): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const content = fs.readFileSync(envPath, 'utf-8')
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq === -1) continue
      const varName = line.slice(0, eq).trim()
      const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      if (varName && value && !value.startsWith('${')) {
        result[varName] = value
      }
    }
  } catch {
    // no .env or can't read
  }
  return result
}


export class ConfigService {
  constructor(private storage: Storage) {}

  /**
   * Stored settings without the retired keys, so a settings.json that carries
   * them loads, and the next save writes the file without them.
   */
  getSettings(): Settings {
    const stored = this.storage.read<Settings>(SETTINGS_FILE, defaultSettings())
    // A file holding anything but an object (a bare `null`) is returned as it
    // is: readers already tolerate it and a save replaces it with an object.
    if (!stored || typeof stored !== 'object') return stored
    if (!Object.keys(stored).some(key => RETIRED_SETTINGS_KEYS.has(key))) return stored
    return Object.fromEntries(
      Object.entries(stored).filter(([key]) => !RETIRED_SETTINGS_KEYS.has(key)),
    ) as unknown as Settings
  }

  updateSettings(partial: Partial<Settings>): Settings {
    const validated = validateSettingsPatch(partial)
    const current = this.getSettings()
    const updated = { ...current, ...validated }
    this.storage.write(SETTINGS_FILE, updated)
    return updated
  }

  /** The model-update policy with defaults filled in (never undefined). */
  getModelAutoUpdate(): ModelAutoUpdateSettings {
    return { ...DEFAULT_MODEL_AUTO_UPDATE, ...(this.getSettings().modelAutoUpdate ?? {}) }
  }

  /** Merge a partial policy over the current one, validate, persist. Throws on a bad patch. */
  updateModelAutoUpdate(partial: unknown): ModelAutoUpdateSettings {
    if (typeof partial !== 'object' || partial === null || Array.isArray(partial)) {
      throw new Error('modelAutoUpdate must be a JSON object')
    }
    const merged = validateModelAutoUpdate({ ...this.getModelAutoUpdate(), ...(partial as Record<string, unknown>) })
    return this.updateSettings({ modelAutoUpdate: merged }).modelAutoUpdate ?? merged
  }

  listSurfaces(harnessNames?: string[]): Surface[] {
    const names = harnessNames ?? defaultHarnessNames()

    // Per-harness surfaces — each harness owns its own surface instances.
    // No cross-harness leaking of phone numbers, tokens, or URLs.
    const surfaces: Surface[] = []
    const seenPlatforms = new Set<string>()

    for (const name of names) {
      const dataDir = agentDataDir(name)
      const envPath = path.join(dataDir, '.env')
      const env = parseEnvFile(envPath)
      const harnessId = idFromName(name)

      if (env['MATTERMOST_TOKEN'] || env['MATTERMOST_URL']) {
        seenPlatforms.add('mattermost')
        surfaces.push({
          id: `int_mm_${name}`,
          platform: 'mattermost',
          name: 'Mattermost',
          status: 'connected',
          config: { url: env['MATTERMOST_URL'] || '' },
          harnessIds: [harnessId],
        })
      }

      if (env['TELEGRAM_BOT_TOKEN']) {
        seenPlatforms.add('telegram')
        surfaces.push({
          id: `int_tg_${name}`,
          platform: 'telegram',
          name: 'Telegram',
          status: 'connected',
          config: {},
          harnessIds: [harnessId],
        })
      }

      if (env['SIGNAL_ACCOUNT'] && env['SIGNAL_HTTP_URL']) {
        seenPlatforms.add('signal')
        surfaces.push({
          id: `int_sg_${name}`,
          platform: 'signal',
          name: 'Signal',
          status: 'connected',
          config: { phone: env['SIGNAL_ACCOUNT'], url: env['SIGNAL_HTTP_URL'] },
          harnessIds: [harnessId],
        })
      }

      if (env['DISCORD_BOT_TOKEN']) {
        seenPlatforms.add('discord')
        surfaces.push({
          id: `int_dc_${name}`,
          platform: 'discord',
          name: 'Discord',
          status: 'connected',
          config: {},
          harnessIds: [harnessId],
        })
      }

      // Slack needs BOTH tokens (bot for API, app for the Socket Mode websocket).
      if (env['SLACK_BOT_TOKEN'] && env['SLACK_APP_TOKEN']) {
        seenPlatforms.add('slack')
        surfaces.push({
          id: `int_sl_${name}`,
          platform: 'slack',
          name: 'Slack',
          status: 'connected',
          config: {},
          harnessIds: [harnessId],
        })
      }
    }

    // Add available (not yet connected) platform stubs for platforms
    // that at least one harness uses, so the "Available" section shows them
    // for harnesses that haven't connected yet.
    if (seenPlatforms.has('mattermost')) {
      surfaces.push({ id: 'int_mm_available', platform: 'mattermost', name: 'Mattermost', status: 'available', config: {}, harnessIds: [] })
    } else {
      surfaces.push({ id: 'int_mm', platform: 'mattermost', name: 'Mattermost', status: 'planned', config: {}, harnessIds: [] })
    }

    if (seenPlatforms.has('telegram')) {
      surfaces.push({ id: 'int_tg_available', platform: 'telegram', name: 'Telegram', status: 'available', config: {}, harnessIds: [] })
    } else {
      surfaces.push({ id: 'int_tg', platform: 'telegram', name: 'Telegram', status: 'planned', config: {}, harnessIds: [] })
    }

    if (seenPlatforms.has('signal')) {
      surfaces.push({ id: 'int_sg_available', platform: 'signal', name: 'Signal', status: 'available', config: {}, harnessIds: [] })
    } else {
      surfaces.push({ id: 'int_sg', platform: 'signal', name: 'Signal', status: 'planned', config: {}, harnessIds: [] })
    }

    if (seenPlatforms.has('discord')) {
      surfaces.push({ id: 'int_dc_available', platform: 'discord', name: 'Discord', status: 'available', config: {}, harnessIds: [] })
    } else {
      surfaces.push({ id: 'int_dc', platform: 'discord', name: 'Discord', status: 'planned', config: {}, harnessIds: [] })
    }

    if (seenPlatforms.has('slack')) {
      surfaces.push({ id: 'int_sl_available', platform: 'slack', name: 'Slack', status: 'available', config: {}, harnessIds: [] })
    } else {
      surfaces.push({ id: 'int_sl', platform: 'slack', name: 'Slack', status: 'planned', config: {}, harnessIds: [] })
    }

    return surfaces
  }
}
