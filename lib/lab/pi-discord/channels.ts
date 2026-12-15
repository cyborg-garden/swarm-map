// The channels one agent is in: its own, and up to nine more beside it, each with what is
// different there. Plain data and functions, with no import that touches a disk or the network,
// so the dashboard's pages can use them as the launcher does.
import type { ColibriLabConfig, DiscordLabConfig } from './config.ts'

/** The part of a config that says which surface the agent is on, and its settings there. */
export type SurfaceBlock = Pick<DiscordLabConfig, 'discord'> | Pick<ColibriLabConfig, 'colibri'>

export type ChannelTools = 'inherit' | 'web-only' | 'none'
export const CHANNEL_TOOLS: readonly ChannelTools[] = ['inherit', 'web-only', 'none']
export interface ChannelRules { anyoneInChannel: boolean; tools: ChannelTools }
export const CHANNEL_DEFAULTS: ChannelRules = { anyoneInChannel: false, tools: 'inherit' }
/** How many channels one agent may be in. */
export const MAX_CHANNELS = 10

// An account on Colibri: a did:plc of 24 lower-case base32 characters, or a did:web of a lower-case host (with %3A before a port).
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
export const COLIBRI_ACCOUNT = new RegExp(`^did:(?:plc:[a-z2-7]{24}|web:${HOST_LABEL}(?:\\.${HOST_LABEL})*(?:%3A\\d{1,5})?)$`)
// A channel's space: its type is a kind of channel (`social.colibri.beta.channel.text`). The community's
// member records sit in a space too (`...community.members/self`), and that is not a room.
export const COLIBRI_SPACE = /^at:space\/(did:[^/\s]+)\/social\.colibri\.beta\.channel\.[a-z][a-z0-9]*\/[^/\s]+$/
/** Whether `space` is a channel's space whose community is an account: what the parser takes as `colibri.space`. */
export function isColibriChannel(space: string): boolean {
  const community = COLIBRI_SPACE.exec(space)?.[1]
  return community !== undefined && COLIBRI_ACCOUNT.test(community)
}

/**
 * What every chat surface has a setting for, under one set of names: the agent's own room, who is
 * an admin, who is heard, and how other bots are heard. The policy, the text the agent is told and
 * the dry run read these, so none of them asks which surface the config is for.
 */
export interface ChatRules {
  /** The agent's own room. */
  room: string
  admins: string[]
  allowedUsers: string[]
  allowedRoles: string[]
  /** Hear anyone who can post in the room. */
  anyone: boolean
  mentionRequired: boolean
  bots: 'none' | 'mentions'
  /** The only bots that are heard, when any is named. On Colibri, the bot roster while bots are heard, and none while they are not. */
  allowedBots: string[]
  botLoopLimit: number
  /** Left out, on. Off on Colibri. */
  statusReactions?: boolean
  /** Left out, on. Off on Colibri. */
  typing?: boolean
}
export function chatOf(c: SurfaceBlock): ChatRules {
  if ('colibri' in c) {
    const k = c.colibri
    return {
      room: k.space, admins: k.adminDids, allowedUsers: k.allowedDids, allowedRoles: k.allowedRoleKeys,
      anyone: k.anyoneInChannel, mentionRequired: k.mentionRequired, bots: k.bots, allowedBots: k.bots === 'mentions' ? k.botRoster : [], botLoopLimit: k.botLoopLimit,
      statusReactions: false, typing: false,
    }
  }
  const d = c.discord
  return {
    room: d.channelId, admins: d.adminUserIds, allowedUsers: d.allowedUserIds, allowedRoles: d.allowedRoleIds,
    anyone: d.anyoneInChannel, mentionRequired: d.mentionRequired, bots: d.bots, allowedBots: d.allowedBotIds, botLoopLimit: d.botLoopLimit,
    statusReactions: d.statusReactions, typing: d.typing,
  }
}

/** The roles whose holders may answer a request to run a tool (priv.approver-roles): Discord role ids, or Colibri role keys. */
export function approverRolesOf(c: SurfaceBlock): string[] {
  return [...(('colibri' in c ? c.colibri.approverRoleKeys : c.discord.approverRoleIds) ?? [])]
}

/** Every channel the agent is in, its own first. On Colibri there is the one. */
export function channelIdsOf(c: SurfaceBlock): string[] {
  if ('colibri' in c) return [c.colibri.space]
  const d = c.discord
  return d.channelIds !== undefined && d.channelIds.length > 0 ? [...d.channelIds] : [chatOf(c).room]
}
/**
 * A channel's own entry: for the agent's own channel its own settings, for another its entry in
 * `perChannel`, or the defaults. An agent that hears anyone hears anyone in every channel, whatever
 * an entry says: that is `discord.anyoneInChannel`, read beside this.
 */
export function channelRulesOf(c: SurfaceBlock, channelId: string): ChannelRules {
  const chat = chatOf(c)
  if (channelId === chat.room) return { anyoneInChannel: chat.anyone, tools: 'inherit' }
  return { ...CHANNEL_DEFAULTS, ...('colibri' in c ? {} : c.discord.perChannel?.[channelId]) }
}
/**
 * The discord settings with the channel list replaced: one channel is written as `channelId`
 * alone, as it always was; more add `channelIds` and the entries of `perChannel` that differ.
 * For the dashboard's form, so that what it sends is what the parser keeps.
 */
export function withChannels<D extends DiscordLabConfig['discord']>(d: D, own: string, others: Array<{ id: string } & Partial<ChannelRules>>): D {
  const { channelIds: _ids, perChannel: _per, ...rest } = d
  void _ids; void _per
  if (others.length === 0) return { ...rest, channelId: own } as D
  const per: Record<string, ChannelRules> = {}
  for (const o of others) {
    const rules = { ...CHANNEL_DEFAULTS, ...(o.anyoneInChannel === undefined ? {} : { anyoneInChannel: o.anyoneInChannel }), ...(o.tools === undefined ? {} : { tools: o.tools }) }
    if (rules.anyoneInChannel !== CHANNEL_DEFAULTS.anyoneInChannel || rules.tools !== CHANNEL_DEFAULTS.tools) per[o.id] = rules
  }
  return { ...rest, channelId: own, channelIds: [own, ...others.map((o) => o.id)], ...(Object.keys(per).length > 0 ? { perChannel: per } : {}) } as D
}
