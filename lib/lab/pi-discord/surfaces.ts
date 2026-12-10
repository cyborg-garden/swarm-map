// The chat surface a start puts the agent on: the connector the door is handed,
// the secret that connector signs in with, and the surface named live. One
// plain branch for each surface the launcher can start. A Colibri config is
// read and becomes a policy, and is refused here: no connector is made for it.
import type { SurfaceId } from '../../core/policy/types.ts'
import type { SurfaceConnector, SurfaceCreds } from '../../door/connector.ts'
import { createDiscordConnector } from '../../door/connectors/discord.ts'
import { approvalSecondsOf, channelIdsOf, type LabConfig } from './config.ts'
import type { StartOptions } from './launch.ts'

export interface StartSurface {
  connector: SurfaceConnector
  creds: Partial<Record<SurfaceId, SurfaceCreds>>
  /** The surfaces whose connector is a real one: named to the door on purpose. */
  live: SurfaceId[]
}

/** Why Discord closed the gateway for good, in words for whoever runs the agent. */
export function discordRefusal(code: number): string {
  return `Discord refused the bot (code ${code}${code === 4014 ? ': it asked for the Message Content intent, which is not switched on for this bot in the Developer Portal' : ''})`
}

/** Why a config that reads cannot be started, or undefined when it can. */
export function startProblem(config: LabConfig): string | undefined {
  return 'colibri' in config ? 'starting an agent on Colibri is not available yet' : undefined
}

/** The connector for the surface the config names, with its secret, not yet connected. */
export function surfaceFor(o: Pick<StartOptions, 'config' | 'secrets' | 'log' | 'discord' | 'onFatal'>): StartSurface {
  const { config } = o
  if ('colibri' in config) throw new Error(startProblem(config))
  const connector = createDiscordConnector({
    ...(o.discord ?? {}),
    // The connector posts in these channels and their threads, and refuses any other before a request is made.
    sendScope: channelIdsOf(config), guildId: config.discord.guildId,
    messageContent: config.discord.readAllMessages, log: o.log, onFatal: (code) => o.onFatal?.(discordRefusal(code)),
    // An admin may answer a request with a reaction. Only asked of Discord when a class of tool asks.
    reactions: approvalSecondsOf(config) !== undefined,
  })
  return { connector, creds: { discord: { token: o.secrets.discordToken } }, live: ['discord'] }
}
