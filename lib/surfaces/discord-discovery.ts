import { isIgnoredDiscoveredGroup, type DiscoveredGroup } from './discovered-groups'
import { SURFACES } from './registry'

const API = 'https://discord.com/api/v10'
const FETCH_TIMEOUT_MS = 5_000
const SCAN_DEADLINE_MS = 15_000
const GUILD_PAGE_SIZE = 200
const VIEW_CHANNEL = BigInt(1 << 10)
const ADMINISTRATOR = BigInt(1 << 3)
const CATEGORY = 4
const SELECTABLE_CHANNEL_TYPES = new Set([0, CATEGORY, 5, 15, 16])

type Named = { id: string; name: string }
type Guild = Named & { owner?: boolean }
type Role = Named & { position: number; permissions: string; tags?: { bot_id?: string } }
type Overwrite = { id: string; type: number; allow: string; deny: string }
type Channel = Named & {
  type: number
  position: number
  parent_id?: string | null
  permission_overwrites?: Overwrite[]
}

export type DiscordDiscovery = {
  channels: DiscoveredGroup[]
  roles: Named[]
}

export class DiscordDiscoveryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function snowflake(id: string): string {
  if (typeof id !== 'string' || !SURFACES.discord.identity.nativePattern.test(id)) {
    throw new Error('Invalid Discord ID')
  }
  return id
}

function permissionBits(value: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Invalid Discord permission bits')
  return BigInt(value)
}

function basePermissions(guild: Guild, roles: Role[], memberRoles: Set<string>): bigint {
  const everyone = roles.find(role => role.id === guild.id)
  if (!everyone) throw new Error('Missing guild base role')
  return roles.reduce(
    (permissions, role) => memberRoles.has(role.id) ? permissions | permissionBits(role.permissions) : permissions,
    permissionBits(everyone.permissions),
  )
}

function canView(channel: Channel, guild: Guild, bot: string, memberRoles: Set<string>, base: bigint): boolean {
  if (guild.owner || (base & ADMINISTRATOR) !== BigInt(0)) return true
  // The channel carries its effective overwrites, including those synced from its
  // category. Applying category overwrites again would wrongly hide unsynced channels.
  let everyone: Overwrite | undefined
  let member: Overwrite | undefined
  let roleAllow = BigInt(0)
  let roleDeny = BigInt(0)
  for (const overwrite of channel.permission_overwrites ?? []) {
    if (overwrite.type === 0 && overwrite.id === guild.id) everyone = overwrite
    else if (overwrite.type === 1 && overwrite.id === bot) member = overwrite
    else if (overwrite.type === 0 && memberRoles.has(overwrite.id)) {
      roleAllow |= permissionBits(overwrite.allow)
      roleDeny |= permissionBits(overwrite.deny)
    }
  }
  const apply = (permissions: bigint, overwrite?: Overwrite) => overwrite
    ? (permissions & ~permissionBits(overwrite.deny)) | permissionBits(overwrite.allow)
    : permissions
  const withRoles = (apply(base, everyone) & ~roleDeny) | roleAllow
  return (apply(withRoles, member) & VIEW_CHANNEL) !== BigInt(0)
}

export async function discoverDiscord(token: string, ignoredGroups: string[], signal: AbortSignal): Promise<DiscordDiscovery> {
  const deadline = AbortSignal.timeout(SCAN_DEADLINE_MS)
  const cancel = new AbortController()
  const scan = AbortSignal.any([signal, deadline, cancel.signal])

  async function get<T>(resource: string): Promise<T> {
    const requestSignal = AbortSignal.any([scan, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    requestSignal.throwIfAborted()
    const response = await fetch(API + resource, {
      headers: { Authorization: `Bot ${token}` },
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal,
    })
    if (response.status === 429) throw new DiscordDiscoveryError(429, 'Discord is rate limiting discovery. Try again shortly.')
    if (!response.ok) throw new DiscordDiscoveryError(502, 'Discord could not provide discovery results. Check the bot connection.')
    return await response.json() as T
  }

  try {
    const [me, firstPage] = await Promise.all([
      get<{ id: string }>('/users/@me'),
      get<Guild[]>('/users/@me/guilds'),
    ])
    const bot = snowflake(me.id)
    const guilds = [...firstPage]
    let page = firstPage
    // Bots can be in more guilds than the first page. The same scan deadline
    // covers pagination and all per-guild reads.
    let after = BigInt(0)
    while (page.length === GUILD_PAGE_SIZE) {
      const cursor = page.reduce((max, guild) => {
        const id = BigInt(snowflake(guild.id))
        return id > max ? id : max
      }, after)
      if (cursor === after) throw new Error('Discord guild cursor did not advance')
      after = cursor
      page = await get<Guild[]>(`/users/@me/guilds?after=${cursor}`)
      guilds.push(...page)
    }

    const ignored = new Set(ignoredGroups)
    const result: DiscordDiscovery = { channels: [], roles: [] }
    for (const guild of guilds.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
      const prefix = `/guilds/${snowflake(guild.id)}`
      const [channels, roles, member] = await Promise.all([
        get<Channel[]>(`${prefix}/channels`),
        get<Role[]>(`${prefix}/roles`),
        get<{ roles: string[] }>(`${prefix}/members/${bot}`),
      ])
      const memberRoles = new Set(member.roles.map(snowflake))
      const base = basePermissions(guild, roles, memberRoles)
      for (const channel of channels.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))) {
        if (!SELECTABLE_CHANNEL_TYPES.has(channel.type) || !canView(channel, guild, bot, memberRoles, base)) continue
        const category = channel.type === CATEGORY
        const item: DiscoveredGroup = {
          id: snowflake(channel.id),
          name: `${guild.name} / ${category ? '[Category] ' : '#'}${channel.name}`,
          ...(channel.parent_id ? { parentId: snowflake(channel.parent_id) } : {}),
          ...(category ? {} : { channelName: channel.name }),
        }
        result.channels.push({ ...item, ignored: isIgnoredDiscoveredGroup(item, ignored) })
      }
      for (const role of roles.sort((a, b) => b.position - a.position || a.name.localeCompare(b.name))) {
        if (role.id !== guild.id && !role.tags?.bot_id) {
          result.roles.push({ id: snowflake(role.id), name: `${guild.name} / @${role.name}` })
        }
      }
    }
    scan.throwIfAborted()
    return result
  } catch (error) {
    if (error instanceof DiscordDiscoveryError) throw error
    if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new DiscordDiscoveryError(504, 'Discord discovery timed out. Try again.')
    }
    throw new DiscordDiscoveryError(502, 'Discord could not provide discovery results. Check the bot connection.')
  } finally {
    // If one request is rate-limited or fails, cancel siblings still in flight.
    cancel.abort()
  }
}
