// @vitest-environment node
//
// The seams between the launcher and the chat surface an agent is on. What a Discord config
// becomes is pinned here by hash: the policy record and the text the agent is told. The
// hashes were taken from the launcher as it was before it had these seams.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../../conformance/guards/tripwire.ts'
import { assertFakeDiscord, fakeDiscordToken, startFakeDiscord, type FakeDiscord } from '../../../door/testing/fake-discord.ts'
import { botsLine, chatOf, parseConfig, policyFor, statusLine, systemPromptFor, type LabConfig } from '../config.ts'
import { discordRefusal, surfaceFor } from '../surfaces.ts'

armTripwire()

const HERE = import.meta.dirname
const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const parse = (raw: unknown): LabConfig => {
  const { config, errors } = parseConfig(raw)
  if (!config) throw new Error(errors.join('; '))
  return config
}

/** The example file, with its three ids filled in. */
const example = (): Record<string, unknown> => {
  const raw = JSON.parse(readFileSync(path.join(HERE, '..', 'config.example.json'), 'utf8')) as { discord: Record<string, unknown>; model: Record<string, unknown> }
  return { ...raw, discord: { ...raw.discord, guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] }, model: { ...raw.model, id: 'lab/model' } }
}
/** The record of an agent made on the dashboard. */
const fixture = (): unknown => (JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'before-persona-memory.record.json'), 'utf8')) as { rules: unknown }).rules
/** A config that uses every setting of the block that reaches the policy. */
const wide = (): Record<string, unknown> => ({
  agentId: 'wide-one',
  persona: { name: 'Wide', description: 'Answers in three channels.' },
  memory: { notes: true },
  discord: {
    guildId: '700000000000000001', channelIds: ['710000000000000001', '710000000000000002', '710000000000000003'],
    perChannel: { '710000000000000002': { anyoneInChannel: true, tools: 'web-only' }, '710000000000000003': { tools: 'none' } },
    adminUserIds: ['800000000000000001', '800000000000000002'], allowedUserIds: ['800000000000000003'], allowedRoleIds: ['900000000000000001'],
    mentionRequired: false, readAllMessages: true, allowedBotIds: ['800000000000000009'], botLoopLimit: 2, statusReactions: false,
  },
  budget: { monthlyUsd: 12 },
  tools: { enabled: ['file_read', 'shell'], mode: { shell: 'ask' }, approvalSeconds: 90, web: { allow: ['en.wikipedia.org'], approval: 'ask', search: true } },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
})
const hearsAnyone = (): Record<string, unknown> => ({ ...example(), discord: { ...(example().discord as object), anyoneInChannel: true, bots: 'mentions' } })

describe('a Discord config is what it was before the launcher had surface seams', () => {
  it.each([
    ['the example file, filled in', example, '1fea5852f5580923afa5ba3fb55340104af56f3f9a35b11a43a18e031a841bb4', '5d788de3c8ca12f4ba7425d0d922ed74084a0392ae64195ceec5e07c748cd9d9'],
    ['a record made on the dashboard', fixture, '98e9f28f4b82231662edd4c20169b4a07ab462bc06a414a35f8f7706ad092c0b', 'e759e88362e0830a3b0452e8c6d3b0e3c081e536131e942d4e6720d6f068f8b3'],
    ['a config with every setting', wide, 'dab41ac3f87de7127122cfd184d3f62a5ae729d794ac4a0c3fe534d67e2a96fb', 'd6497ab2f78981f7f0116b4095d6ed0edf6ac8aec86d32aa357d8be12f013a40'],
    ['an agent that hears anyone', hearsAnyone, '6e00d0a3a42fc57f8483174219debe3175694ddeb2fa26ffea8fbd7b777b8789', 'bf84afe601b9a9a1129d0161db54089cdc4523e4c051af3ba30d1e4ff602a17b'],
  ])('[U:surface-seams] %s: the same policy and the same words, byte for byte', (_name, raw, policy, told) => {
    const config = parse(raw())
    expect(sha(JSON.stringify(policyFor(config)))).toBe(policy)
    expect(sha([systemPromptFor(config), botsLine(config), statusLine(config)].join('\n'))).toBe(told)
  })
})

describe('what any chat surface shares, read from a Discord config', () => {
  it('[U:surface-seams] chatOf gives the room, who is heard, who is an admin and how bots are heard', () => {
    expect(chatOf(parse(wide()))).toEqual({
      room: '710000000000000001', admins: ['800000000000000001', '800000000000000002'], allowedUsers: ['800000000000000003'], allowedRoles: ['900000000000000001'],
      anyone: false, mentionRequired: false, bots: 'none', allowedBots: ['800000000000000009'], botLoopLimit: 2, statusReactions: false, typing: undefined,
    })
    expect(chatOf(parse(hearsAnyone()))).toMatchObject({ anyone: true, mentionRequired: true, bots: 'mentions', allowedBots: [], botLoopLimit: 4 })
  })
})

describe('the connector a start hands the door', () => {
  let fake: FakeDiscord | undefined
  afterEach(async () => {
    await fake?.close()
    fake = undefined
    expect(tripwireAttempts()).toEqual([])
  })

  it('[U:surface-seams] a Discord config gets the Discord connector, its token and discord named live', async () => {
    fake = await startFakeDiscord({})
    assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
    const said: string[] = []
    const { connector, creds, live } = surfaceFor({
      config: parse(example()), secrets: { discordToken: fake.token, modelKey: 'unused' }, log: () => {},
      discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl }, onFatal: (why) => said.push(why),
    })
    expect(connector.id).toBe('discord')
    expect(creds).toEqual({ discord: { token: fake.token } })
    expect(live).toEqual(['discord'])
    // A bot Discord refuses for good: the operator is told why in the launcher's words, not as a bare number.
    await expect(connector.connect({ token: fakeDiscordToken('deadbeef') })).rejects.toThrow(/close code 4004/)
    await connector.close()
    expect(said).toEqual(['Discord refused the bot (code 4004)'])
  })

  it('[U:surface-seams] the words for a close that is final are the ones the command line always printed', () => {
    expect(discordRefusal(4004)).toBe('Discord refused the bot (code 4004)')
    expect(discordRefusal(4014)).toBe('Discord refused the bot (code 4014: it asked for the Message Content intent, which is not switched on for this bot in the Developer Portal)')
  })
})
