// @vitest-environment node
//
// priv.approver-roles in the launcher's configs: `discord.approverRoleIds` and
// `colibri.approverRoleKeys` name roles whose holders may answer a request to run a tool.
// Left out, a config is written, hashed and told exactly as before.
import { describe, expect, it } from 'vitest'
import { decide } from '../../../core/decide.ts'
import { validatePolicy } from '../../../core/policy/validate.ts'
import { colibriAnswerersOf, parseConfig, policyFor } from '../config.ts'
import { roomGuard } from '../surfaces.ts'

const GUILD = '700000000000000001'
const ROLE = '900000000000000001'
const discord = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentId: 'pi-lab',
  discord: { guildId: GUILD, channelId: '710000000000000001', adminUserIds: ['800000000000000001'], ...extra },
  budget: { monthlyUsd: 5 },
  tools: { enabled: ['shell'] },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
})
const ORG = 'did:plc:orgoorgoorgoorgoorgoorgo'
const AGENT = 'did:plc:agentagentagentagentagen'
const ADMIN = 'did:plc:adminadminadminadminadmi'
const MOD = 'did:plc:membermembermembermember'
const SPACE = `at:space/${ORG}/social.colibri.beta.channel.text/general`
const colibri = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentId: 'pi-lab',
  colibri: { space: SPACE, did: AGENT, adminDids: [ADMIN], ...extra },
  budget: { monthlyUsd: 5 },
  tools: { enabled: ['shell'] },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
})
const onColibri = { colibri: true } as const

describe('approver roles in a Discord config', () => {
  it('left out, the record has none, and its hash is what it was', () => {
    const before = policyFor(parseConfig(discord()).config!)
    expect(before.surfaces.discord!.approverRoles).toEqual([])
    expect(policyFor(parseConfig(discord({ approverRoleIds: [] })).config!).hash).toBe(before.hash)
    expect('approverRoleIds' in (parseConfig(discord()).config as { discord: object }).discord).toBe(false)
  })

  it('named, the record carries them, and a holder by the live roles may answer', () => {
    const policy = policyFor(parseConfig(discord({ approverRoleIds: [ROLE] })).config!)
    expect(policy.surfaces.discord!.approverRoles).toEqual([ROLE])
    expect(validatePolicy(policy)).toEqual([])
    const answer = (id: string, rolesOf: Record<string, string[]>) => decide(policy, {
      kind: 'approval', surface: 'discord', room: { id: '710000000000000001', kind: 'channel' }, approver: { id, display: id, isBot: false, isSelf: false, roles: [] },
    }, { rolesOf }).verdict
    expect(answer('800000000000000009', { '800000000000000009': [ROLE] })).toBe('allow')
    expect(answer('800000000000000009', { '800000000000000009': ['900000000000000002'] })).toBe('deny')
    expect(answer('800000000000000009', {})).toBe('deny')
  })

  it('refuses a list that is not of role ids, a role named twice, and the server\'s @everyone role', () => {
    expect(parseConfig(discord({ approverRoleIds: 'x' })).errors).toContain('discord.approverRoleIds: must be a list')
    expect(parseConfig(discord({ approverRoleIds: ['moderator'] })).errors.join('\n')).toMatch(/discord\.approverRoleIds\[0\]/)
    expect(parseConfig(discord({ approverRoleIds: [ROLE, ROLE] })).errors.join('\n')).toMatch(/discord\.approverRoleIds: each/)
    // On Discord the @everyone role has the server's own id: naming it would let anyone in the server say yes.
    expect(parseConfig(discord({ approverRoleIds: [GUILD] })).errors).toContain("discord.approverRoleIds[0]: that is the server's @everyone role, which every member holds. Name a role only some people hold")
  })
})

describe('approver roles in a Colibri config', () => {
  it('left out, the record has none, the config is written as before, and the answerers are the admins', () => {
    const c = parseConfig(colibri(), onColibri).config!
    expect('approverRoleKeys' in (c as { colibri: object }).colibri).toBe(false)
    const policy = policyFor(c)
    expect(policy.surfaces.colibri!.approverRoles).toEqual([])
    expect(colibriAnswerersOf(policy)).toEqual([{ kind: 'user', id: ADMIN }])
    expect(policyFor(parseConfig(colibri({ approverRoleKeys: [] }), onColibri).config!).hash).toBe(policy.hash)
  })

  it('named, the record carries them, and the connector is told role holders may answer too', () => {
    const c = parseConfig(colibri({ approverRoleKeys: ['moderator'] }), onColibri).config!
    expect((c as { colibri: { approverRoleKeys: string[] } }).colibri.approverRoleKeys).toEqual(['moderator'])
    const policy = policyFor(c)
    expect(policy.surfaces.colibri!.approverRoles).toEqual(['moderator'])
    expect(validatePolicy(policy)).toEqual([])
    expect(colibriAnswerersOf(policy)).toEqual([{ kind: 'user', id: ADMIN }, { kind: 'role', id: 'moderator' }])
    const answer = (id: string, rolesOf: Record<string, string[]>) => decide(policy, {
      kind: 'approval', surface: 'colibri', room: { id: SPACE, kind: 'channel' }, approver: { id, display: id, isBot: false, isSelf: false, roles: ['moderator'] },
    }, { rolesOf }).verdict
    expect(answer(MOD, { [MOD]: ['moderator'] })).toBe('allow')
    // Roles not known (member records unread or stale): the connector gives none, and the answer does not count.
    expect(answer(MOD, {})).toBe('deny')
  })

  it('refuses a list that is not of role keys, and a key named twice', () => {
    expect(parseConfig(colibri({ approverRoleKeys: 'moderator' }), onColibri).errors).toContain('colibri.approverRoleKeys: must be a list')
    expect(parseConfig(colibri({ approverRoleKeys: ['two words'] }), onColibri).errors.join('\n')).toMatch(/colibri\.approverRoleKeys\[0\]/)
    expect(parseConfig(colibri({ approverRoleKeys: ['moderator', 'moderator'] }), onColibri).errors.join('\n')).toMatch(/colibri\.approverRoleKeys: each/)
  })
})

describe('the start guard counts admins by name, not role holders', () => {
  const listed = { listed: true }
  const members = (ms: { did: string; answers?: boolean }[], mayAnswer: number) =>
    ({ ...listed, unheard: { count: ms.length, mayAnswer, members: ms.map((m) => ({ did: m.did, why: 'not-listed' as const })) } })

  it('an admin who can be heard is not hidden by unheard role holders', () => {
    // Two role holders cannot be heard; the one admin can. That is not "no admin can be heard".
    const g = roomGuard(members([{ did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' }, { did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' }], 2), { asks: true, admins: 1, adminIds: [ADMIN], waitedMs: 0 })
    expect(g.refuse).toBeUndefined()
  })

  it('with every admin unheard and asks on, the start is still refused', () => {
    const g = roomGuard(members([{ did: ADMIN }], 1), { asks: true, admins: 1, adminIds: [ADMIN], waitedMs: 0 })
    expect(g.code).toBe('no-approver-heard')
  })
})
