// @vitest-environment node
//
// A config for an agent in one Colibri channel: what the launcher reads, what it refuses, and the
// policy record it becomes, and what a start asks of this machine before it does anything. Nothing
// here opens a socket: the tripwire is armed and must record nothing. A start that goes through is
// in colibri-start.test.ts.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { armTripwire, tripwireAttempts } from '../../../../conformance/guards/tripwire.ts'
import { decide } from '../../../core/decide.ts'
import { validatePolicy } from '../../../core/policy/validate.ts'
import { botsLine, channelIdsOf, chatOf, colibriAnswerersOf, parseConfig, policyFor, statusOf, systemPromptFor, type ColibriLabConfig, type LabConfig } from '../config.ts'
import { consentClientId } from '../../../door/connectors/colibri-consent.ts'
import { DPOP_FILE_ENV, GRANT_FILE_ENV, surfaceStatusLines } from '../colibri.ts'
import { start } from '../launch.ts'
import { startProblem, surfaceFor } from '../surfaces.ts'

armTripwire()
afterEach(() => { expect(tripwireAttempts()).toEqual([]) })

const ORG = 'did:plc:orgoorgoorgoorgoorgoorgo'
const AGENT = 'did:plc:agentagentagentagentagen'
const ADMIN = 'did:plc:adminadminadminadminadmi'
const MEMBER = 'did:plc:membermembermembermember'
const OTHER_BOT = 'did:web:bots.example.com'
const SPACE = `at:space/${ORG}/social.colibri.beta.channel.text/general`

const good = (colibri: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentId: 'pi-lab',
  colibri: { space: SPACE, did: AGENT, adminDids: [ADMIN], ...colibri },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
  ...extra,
})
const parse = (colibri: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): ColibriLabConfig => {
  const { config, errors } = parseConfig(good(colibri, extra), { colibri: true })
  if (!config) throw new Error(errors.join('; '))
  if (!('colibri' in config)) throw new Error('read as a config for another surface')
  return config
}
/** The same agent on Discord, for what must not change there. */
const onDiscord = (): LabConfig => {
  const { colibri: _none, ...rest } = good()
  void _none
  return parseConfig({ ...rest, discord: { guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] } }).config!
}
const errorsOf = (colibri: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string[] => parseConfig(good(colibri, extra), { colibri: true }).errors

describe('reading a Colibri config', () => {
  it('[U:colibri-config] a filled-in block is accepted, with the closed settings as defaults', () => {
    const config = parse()
    expect(config.colibri).toEqual({
      space: SPACE, did: AGENT, adminDids: [ADMIN], allowedDids: [], allowedRoleKeys: [], botRoster: [], mentionNames: [],
      anyoneInChannel: false, mentionRequired: true, bots: 'none', botLoopLimit: 4, announce: true,
    })
    expect('discord' in config).toBe(false)
  })

  it('[U:colibri-config] the persona name of an agent on Colibri is plain, since a first start posts it in the room: names in any script, and no address, markup, mention, or character that ends a line', () => {
    const named = (name: string): string[] => errorsOf({}, { persona: { name } })
    const refused = ["persona.name: for an agent on Colibri, letters, digits, spaces, - ' and a full stop that no letter or digit follows, starting with a letter or a digit. A mark sits on a letter, at most 3 in a row, and none that encloses it. The name is posted in the room at a first start"]
    const taken = [
      'Pi', 'Pi the helper', "Ember's 2nd-helper", 'Ωmega', 'pi-lab', 'Dr. Bot', 'Pi Jr.', 'O\u2019Brien',
      // Letters with their marks, composed or not: te reo Māori, Hindi, Thai, Tamil, Arabic with its vowels.
      'Ma\u0304ui', 'M\u0101ui', '\u0939\u093f\u0902\u0926\u0940', '\u0e19\u0e49\u0e33\u0e43\u0e08', '\u0ba4\u0bae\u0bbf\u0bb4\u0bcd', '\u0645\u064f\u062d\u064e\u0645\u0651\u064e\u062f',
    ]
    for (const name of taken) expect([name, named(name)]).toEqual([name, []])
    const no = [
      'https://example.com', 'www.example.com', 'pi.example.com', 'Pi.io', 'v1.2', '<b>Pi</b>', '[Pi](x)', '{Pi}', '(Pi)', '**Pi**', '_Pi_', '`Pi`', '~Pi~', 'Pi|Po', '@did:plc:someone', 'Pi @here', '#Pi', 'Pi: here', 'Pi/Po', 'Pi\\Po',
      'Pi\u2028here', 'Pi\u2029here', 'Pi\u0085here', 'Pi\u200bhere', 'Pi\u00a0here', 'Pi\u202ehere', '-Pi', '.Pi', '\u0301Pi', 'Pi!',
    ]
    for (const name of no) expect([name, named(name)]).toEqual([name, refused])
    expect(named('P'.repeat(41))).toEqual(['persona.name: one line, 1 to 40 characters'])
    // The 40 are counted on the composed form, which is what is kept and posted.
    expect(named('a\u0304'.repeat(40))).toEqual([])
    expect(named('a\u0304'.repeat(41))).toEqual(['persona.name: one line, 1 to 40 characters'])
    // A letter carries three marks at most, and a full stop carries none: either could be drawn over its neighbours.
    // Counted on the composed form: marks that compose with their letter are part of it.
    expect(named('Px\u0336\u0336\u0336')).toEqual([])
    expect(named('Px\u0336\u0336\u0336\u0336')).toEqual(refused)
    expect(named('Pi.\u0301')).toEqual(refused)
    expect(named('Pi 2.0')).toEqual(refused)
    // A mark sits on a letter: one after a space, a digit or a hyphen is refused, and so is one that encloses its letter.
    for (const name of ['Pi \u0301x', 'Pi2\u0301', 'Pi-\u0301x', 'a\u20dd', 'Pi\u0488']) expect([name, named(name)]).toEqual([name, refused])
    // What is kept, and so what is posted, is the composed form.
    expect(parse({}, { persona: { name: 'Ma\u0304ui' } }).persona.name).toBe('M\u0101ui')
    // A Discord agent's name is held to one line, and kept as it was written.
    const discord = parseConfig({ agentId: 'pi-lab', persona: { name: 'Pi (the helper)! Ma\u0304ui' }, discord: { guildId: '100000000000000002', channelId: '100000000000000003', adminUserIds: ['100000000000000004'] }, budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 } })
    expect([discord.errors, discord.config?.persona.name]).toEqual([[], 'Pi (the helper)! Ma\u0304ui'])
  })

  it('[U:colibri-config] every setting is kept as written', () => {
    const block = {
      space: SPACE, did: AGENT, adminDids: [ADMIN], allowedDids: [MEMBER], allowedRoleKeys: ['moderator'], botRoster: [OTHER_BOT], mentionNames: ['pi', 'Pi the helper'],
      plcUrl: 'https://plc.example.com', anyoneInChannel: false, mentionRequired: false, bots: 'mentions', botLoopLimit: 2, announce: false,
    }
    expect(parse(block).colibri).toEqual(block)
    expect(parse({ did: 'did:web:pi.example.com%3A8443' }).colibri.did).toBe('did:web:pi.example.com%3A8443')
  })

  it('[U:colibri-config] the example file is accepted as it stands, and holds no token or key', () => {
    const text = readFileSync(path.join(import.meta.dirname, '..', 'config.colibri.example.json'), 'utf8')
    const { config, errors } = parseConfig(JSON.parse(text), { colibri: true })
    expect(errors).toEqual([])
    expect(config && 'colibri' in config).toBe(true)
    expect(text).not.toMatch(/"(token|key|secret|password|grant)"/i)
    // Every account in it is a made-up one, and every host is example.com.
    for (const did of text.match(/did:[a-z]+:[A-Za-z0-9.]+/g) ?? []) expect(did).toMatch(/^did:plc:(orgo|agent|admin)/)
    for (const host of text.match(/https:\/\/[^/"]+/g) ?? []) expect(host).toMatch(/example\.com$/)
  })

  it.each([
    ['space', 'general', /colibri\.space: must be the channel's space, at:space\/<community account>\/<type>\/<key>/],
    ['space', `at:space/someone/social.colibri.channel/general`, /colibri\.space/],
    ['space', `${SPACE}/more`, /colibri\.space/],
    ['space', undefined, /colibri\.space/],
    ['did', 'pi.example.com', /colibri\.did: must be an account id \(a DID, such as did:plc: and 24 letters and digits, or did:web: and a host\)/],
    ['did', 'did:plc:short', /colibri\.did/],
    ['did', 'did:plc:AGENTAGENTAGENTAGENTAGEN', /colibri\.did/],
    ['did', 'did:key:z6Mkexample', /colibri\.did/],
    ['did', 'did:plc:agentagentagentagentagent', /colibri\.did/],
    ['did', 'did:plc:agentagentagentagent0189', /colibri\.did/],
    ['did', 'did:web:..', /colibri\.did/],
    ['did', 'did:web:.example.com', /colibri\.did/],
    ['did', 'did:web:example..com', /colibri\.did/],
    ['did', 'did:web:-bad.example.com', /colibri\.did/],
    ['did', 'did:web:Bots.Example.com', /colibri\.did/],
    ['did', 'did:web:bots.example.com:8443', /colibri\.did/],
    // A space that is not a channel: the community's member records, or a type of some other kind.
    ['space', `at:space/${ORG}/social.colibri.beta.community.members/self`, /colibri\.space: must be the channel's space/],
    ['space', `at:space/${ORG}/social.colibri.beta.channel/general`, /colibri\.space/],
    ['space', `at:space/${ORG}/com.example.room/general`, /colibri\.space/],
    ['adminDids', [ADMIN, ADMIN], /colibri\.adminDids: each account at most once/],
    ['allowedDids', [MEMBER, MEMBER], /colibri\.allowedDids: each account at most once/],
    ['botRoster', [OTHER_BOT, OTHER_BOT], /colibri\.botRoster: each account at most once/],
    ['botRoster', [ADMIN], /colibri\.adminDids\[0\]: an account on botRoster is a bot, and a bot cannot answer a request\. Take it off one of the two lists/],
    ['bots', 'mentions', /colibri\.bots: 'mentions' hears the bots on botRoster and no other, and botRoster is empty\. Name the bots, or set bots to 'none'/],
    ['adminDids', [], /colibri\.adminDids: name at least one admin/],
    ['adminDids', ADMIN, /colibri\.adminDids: must be a list/],
    ['adminDids', ['@admin'], /colibri\.adminDids\[0\]: must be an account id/],
    ['adminDids', [AGENT], /colibri\.adminDids\[0\]: the agent's own account cannot be its admin/],
    ['allowedDids', ['alice.example.com'], /colibri\.allowedDids\[0\]: must be an account id/],
    ['allowedRoleKeys', ['two words'], /colibri\.allowedRoleKeys\[0\]: must be a role's key/],
    ['allowedRoleKeys', 'moderator', /colibri\.allowedRoleKeys: must be a list/],
    ['botRoster', ['a-bot'], /colibri\.botRoster\[0\]: must be an account id/],
    ['mentionNames', ['two\nlines'], /colibri\.mentionNames\[0\]: one line, 1 to 64 characters, with no @ in front/],
    ['mentionNames', ['@pi'], /colibri\.mentionNames\[0\]/],
    ['mentionNames', Array.from({ length: 11 }, (_x, i) => `pi${i}`), /colibri\.mentionNames: a list of up to 10 names/],
    ['plcUrl', 'http://plc.example.com', /colibri\.plcUrl: must be an https URL, with no password, query or path in it/],
    ['plcUrl', 'https://user:pw@plc.example.com', /colibri\.plcUrl/],
    ['plcUrl', 'https://plc.example.com/?x=1', /colibri\.plcUrl/],
    ['anyoneInChannel', 'yes', /colibri\.anyoneInChannel: must be true or false/],
    ['mentionRequired', 1, /colibri\.mentionRequired: must be true or false/],
    ['bots', 'all', /colibri\.bots: must be 'none' or 'mentions'/],
    ['botLoopLimit', 21, /colibri\.botLoopLimit: a whole number from 0 to 20/],
    ['announce', 'no', /colibri\.announce: must be true or false/],
    // One room only, and no secret: neither is a setting of this block.
    ['channelIds', [SPACE], /colibri\.channelIds: not a setting this file has/],
    ['perChannel', {}, /colibri\.perChannel: not a setting this file has/],
    ['spaces', [SPACE], /colibri\.spaces: not a setting this file has/],
    ['grant', 'x', /colibri\.grant: not a setting this file has/],
    ['readAllMessages', true, /colibri\.readAllMessages: not a setting this file has/],
  ])('[U:colibri-config] colibri.%s = %j is refused, and the operator is told which setting', (key, value, why) => {
    const { config, errors } = parseConfig(good({ [key]: value }), { colibri: true })
    expect(config).toBeUndefined()
    expect(errors.join('\n')).toMatch(why)
  })

  it('[U:colibri-config] a config names one surface: both blocks are refused, and neither is a config with no Discord block', () => {
    const both = parseConfig({ ...good(), discord: { guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] } }, { colibri: true })
    expect(both.config).toBeUndefined()
    expect(both.errors).toEqual(['config: name one of discord and colibri, not both'])
    const { colibri: _none, ...neither } = good()
    void _none
    expect(parseConfig(neither, { colibri: true }).errors).toContain('discord: must be an object')
  })

  it('[U:colibri-config] a colibri block is read only where it is asked for: without that, it is a setting the file does not have', () => {
    const { config, errors } = parseConfig(good())
    expect(config).toBeUndefined()
    expect(errors).toEqual(expect.arrayContaining(['config.colibri: not a setting this file has', 'discord: must be an object']))
  })

  it('[U:colibri-config] the rules about tools hold as they do on Discord', () => {
    expect(errorsOf({ anyoneInChannel: true }, { tools: { enabled: ['shell'], mode: {}, approvalSeconds: 120 } }))
      .toEqual(['tools.enabled: an agent that hears anyone in the channel gets no tools. Switch the tools off, or name who it hears'])
    expect(errorsOf({ anyoneInChannel: true }, { tools: { enabled: [], mode: {}, approvalSeconds: 120, web: { mode: 'public', allow: [] } } }).join('\n'))
      .toMatch(/an agent that hears anyone reads the public web only with an admin's yes/)
    expect(errorsOf({}, { tools: { enabled: ['shell', 'file_write'], mode: { shell: 'ask', file_write: 'allow' }, approvalSeconds: 120 } }).join('\n')).toMatch(/tools\.mode\.file_write/)
    expect(errorsOf({}, { harness: 'letta-code', tools: { enabled: ['shell'], mode: {}, approvalSeconds: 120 } }).join('\n')).toMatch(/the launcher gives Letta Code no tools/)
    expect(parse({}, { tools: { enabled: ['shell'], mode: {}, approvalSeconds: 120 } }).tools?.enabled).toEqual(['shell'])
  })
})

describe('what a Colibri config becomes', () => {
  const full = (): ColibriLabConfig => parse(
    { allowedDids: [MEMBER], allowedRoleKeys: ['moderator'], botRoster: [OTHER_BOT], mentionNames: ['pi'], bots: 'mentions', botLoopLimit: 2 },
    { tools: { enabled: ['shell'], mode: {}, approvalSeconds: 120 } },
  )

  it('[U:colibri-config] chatOf reads the block under the names every surface shares', () => {
    expect(chatOf(full())).toEqual({
      room: SPACE, admins: [ADMIN], allowedUsers: [MEMBER], allowedRoles: ['moderator'], anyone: false, mentionRequired: true,
      bots: 'mentions', allowedBots: [OTHER_BOT], botLoopLimit: 2, statusReactions: false, typing: false,
    })
    expect(channelIdsOf(full())).toEqual([SPACE])
    expect(statusOf(full())).toEqual({ reactions: false, typing: false })
    // Only the bots the door knows are heard: an account that only calls itself a bot is not one of them.
    expect(botsLine(full())).toBe(`other bots: only ${OTHER_BOT}, when they write the mention, up to 2 each in a row. Every other bot is ignored`)
    // A roster with bots off marks who is a bot, and none of them is heard.
    const off = parse({ botRoster: [OTHER_BOT] })
    expect(chatOf(off).allowedBots).toEqual([])
    expect(botsLine(off)).toBe('other bots: all ignored')
    expect(policyFor(off).surfaces.colibri!.bots).toMatchObject({ mode: 'none', ids: [] })
    for (const c of [full(), off, parse({ botRoster: [OTHER_BOT], bots: 'mentions', mentionRequired: false })]) expect(botsLine(c)).not.toMatch(/ANY|webhook/)
  })

  it('[U:colibri-config] the policy has a colibri surface, shaped as the Discord one is, and no other surface', () => {
    const policy = policyFor(full())
    expect(Object.keys(policy.surfaces)).toEqual(['colibri'])
    expect(policy.surfaces.colibri).toEqual({
      enabled: true, account: 'lab',
      users: [{ kind: 'user', id: ADMIN }, { kind: 'user', id: MEMBER }, { kind: 'role', id: 'moderator' }],
      anyoneInAllowedRoom: false,
      rooms: [{ match: { room: SPACE }, mode: 'mention' }],
      dm: { mode: 'closed', users: [] },
      bots: { mode: 'mentions', inlineMentionOnly: true, roles: [], ids: [OTHER_BOT], maxAlternatingTurns: 2 },
      invites: { mode: 'closed' },
      threadsRequireMention: true, observeUnmentioned: false,
      admins: [{ kind: 'user', id: ADMIN }], approverRoles: [],
    })
    expect(policy.posture).toBe('team')
    expect(policy.tools).toMatchObject({ allow: [], ask: ['shell'] })
    expect(validatePolicy(policy)).toEqual([])
    expect(policyFor(parse({ anyoneInChannel: true, mentionRequired: false })).surfaces.colibri).toMatchObject({ anyoneInAllowedRoom: true, rooms: [{ match: { room: SPACE }, mode: 'free' }], threadsRequireMention: false })
    expect(policyFor(parse({ anyoneInChannel: true })).posture).toBe('public')
  })

  it('[U:colibri-config] only a named admin may answer a request: not a member, not a role holder, not the agent', () => {
    const policy = policyFor(full())
    const answer = (id: string, extra: Record<string, unknown> = {}) => decide(policy, {
      kind: 'approval', surface: 'colibri', room: { id: SPACE, kind: 'channel' }, approver: { id, isBot: false, isSelf: false, roles: ['moderator'], ...extra },
    } as never, {}).verdict
    expect(answer(ADMIN)).toBe('allow')
    expect(answer(MEMBER)).toBe('deny')
    expect(answer(ADMIN, { isSelf: true })).toBe('deny')
    expect(answer(ADMIN, { isBot: true })).toBe('deny')
  })

  it('[U:colibri-config] the connector\'s answerers are the admin accounts of the colibri surface, then its approver roles', () => {
    expect(colibriAnswerersOf(policyFor(full()))).toEqual([{ kind: 'user', id: ADMIN }])
    const two = parse({ adminDids: [ADMIN, MEMBER], allowedRoleKeys: ['moderator'] })
    expect(colibriAnswerersOf(policyFor(two))).toEqual([{ kind: 'user', id: ADMIN }, { kind: 'user', id: MEMBER }])
    // A role among the admins of a record made some other way answers nothing in decide(), so it is not handed on.
    const policy = policyFor(full())
    const roleAdmin = { ...policy, surfaces: { colibri: { ...policy.surfaces.colibri!, admins: [...policy.surfaces.colibri!.admins, { kind: 'role' as const, id: 'moderator' }] } } }
    expect(colibriAnswerersOf(roleAdmin)).toEqual([{ kind: 'user', id: ADMIN }])
    // An approver role does answer (priv.approver-roles), so it is.
    const withRole = { ...policy, surfaces: { colibri: { ...policy.surfaces.colibri!, approverRoles: ['moderator'] } } }
    expect(colibriAnswerersOf(withRole)).toEqual([{ kind: 'user', id: ADMIN }, { kind: 'role', id: 'moderator' }])
    // A policy with no colibri surface names nobody.
    const discord = onDiscord()
    expect(colibriAnswerersOf(policyFor(discord))).toEqual([])
  })

  it('[U:colibri-config] the agent is told it is in one Colibri channel, and nothing about Discord', () => {
    const told = systemPromptFor(full())
    expect(told).toMatch(/^You are pi-lab, a chat assistant in one Colibri channel\./)
    expect(told).not.toMatch(/Discord/)
    expect(told).toContain('You are only sent messages that mention you or reply to you.')
  })
})

describe('starting an agent on Colibri, before anything is started', () => {
  const options = (stateDir: string, env: Record<string, string>) => ({ config: parse() as LabConfig, secrets: { discordToken: '', modelKey: 'unused-model-key' }, stateDir, env, log: () => {} })
  // A made-up key of the right shape, in a file that names no client: a grant for the room with no action named.
  const FAKE_JWK = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43), d: 'd'.repeat(43) })
  const POINTER = 'the stored Colibri grant was given for something other than this config asks for: another room, more in the room than the agent does (to read it, and to make and remove its own messages and reactions), or more of the members space than its member records. It is not used. Run consent --replace to end it and get a new one'
  let dir = ''
  const files = (): Record<string, string> => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-'))
    const env = { [GRANT_FILE_ENV]: path.join(dir, 'grant'), [DPOP_FILE_ENV]: path.join(dir, 'dpop.jwk') }
    writeFileSync(env[GRANT_FILE_ENV], 'GRANT-FAKE-OLD-0001\n', { mode: 0o600 })
    writeFileSync(env[DPOP_FILE_ENV], `${FAKE_JWK}\n`, { mode: 0o600 })
    return env
  }
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

  it('[U:colibri-start] a Discord config asks nothing of the grant files', () => {
    expect(startProblem(onDiscord(), {})).toBeUndefined()
  })

  it('[U:colibri-start] with no grant yet, it says which file is missing and to run consent', () => {
    expect(startProblem(parse(), {})).toBe(`${GRANT_FILE_ENV} is not set. Point it at the file to keep the secret in`)
    const env = files()
    rmSync(env[GRANT_FILE_ENV])
    expect(startProblem(parse(), env)).toBe(`${GRANT_FILE_ENV} points at a file that is not there. Run consent to get the grant and its key`)
  })

  it('[U:colibri-start] a grant given under the name of another scope is refused, and the line points to consent --replace', async () => {
    const env = files()
    expect(startProblem(parse(), env)).toBe(POINTER)
    expect(() => surfaceFor(options(path.join(dir, 'state'), env))).toThrow(POINTER)
    // The same key file, naming the client this config makes, is one a start signs in with.
    writeFileSync(env[DPOP_FILE_ENV], `${JSON.stringify({ ...JSON.parse(FAKE_JWK), client_id: consentClientId(SPACE) })}\n`, { mode: 0o600 })
    expect(startProblem(parse(), env)).toBeUndefined()
    // No lock was taken, and nothing else was written beside the two files.
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
  })

  it('[U:colibri-start] a start is refused for it before a folder is made or Docker is asked anything', async () => {
    const env = files()
    const stateDir = path.join(dir, 'state')
    const said: string[] = []
    await expect(start({ ...options(stateDir, env), log: (l) => said.push(l) })).rejects.toThrow(POINTER)
    expect(existsSync(stateDir)).toBe(false)
    expect(said).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
  })
})

describe('the command, given a Colibri config', () => {
  const cli = path.resolve(import.meta.dirname, '..', 'cli.ts')
  const example = path.resolve(import.meta.dirname, '..', 'config.colibri.example.json')
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-cli-'))
  // No Docker is reachable from these runs: the name of its socket leads nowhere, so no cell can be started by them.
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: path.dirname(process.execPath), DOCKER_HOST: `unix://${path.join(tmp, 'no-docker.sock')}`, HOME: tmp, NODE_NO_WARNINGS: '1' } as unknown as NodeJS.ProcessEnv, timeout: 30_000 })
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  it('[U:colibri-start] dry-run checks it as it checks a Discord config: the grant and key files in place of the bot token, then Docker', () => {
    const r = run('dry-run', '--config', example)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('agent pi-lab: one Colibri channel, answers only when mentioned')
    expect(r.stdout).toContain('secrets (the files are checked, not opened to Colibri or the model)')
    expect(r.stdout).toContain(`FAIL  ${GRANT_FILE_ENV} is not set`)
    expect(r.stdout).toContain(`FAIL  ${DPOP_FILE_ENV} is not set`)
    expect(r.stdout).not.toContain('SMLAB_DISCORD_TOKEN_FILE')
    expect(r.stdout).toContain('Nothing was connected: no sign-in was made on Colibri, the room was not read, and no model was called.')
    expect(r.stdout).not.toMatch(/Discord/)
    expect(r.stderr.trim()).toBe('RESULT: not ready. The cell is not shown to be sealed.')
  })

  it('[U:colibri-start] start says which file is missing before a state folder is made', () => {
    const r = run('start', '--config', example)
    expect(r.status).toBe(1)
    expect(r.stderr.trim()).toBe(`start: ${GRANT_FILE_ENV} is not set. Point it at the file to keep the secret in code=secret-files`)
    expect(r.stdout).toBe('')
    expect(readdirSync(tmp)).toEqual([])
  })

  it('[U:colibri-start] a start refused before a state folder is made still says so in a state folder that is already there, in place of what was there', () => {
    const state = path.join(tmp, 'state-there')
    mkdirSync(state, { mode: 0o700 })
    writeFileSync(path.join(state, 'surface-status.json'), JSON.stringify({ surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'closed', listed: true, resync: 0, dropped: {}, refused: 'not-listed' }))
    const r = run('start', '--config', example, '--state', state)
    expect(r.status).toBe(1)
    expect(JSON.parse(readFileSync(path.join(state, 'surface-status.json'), 'utf8'))).toMatchObject({ state: 'idle', refused: 'secret-files' })
    rmSync(state, { recursive: true, force: true })
  })

  it('[U:colibri-start] status prints what the connector last wrote down about the room', () => {
    expect(surfaceStatusLines(undefined)).toEqual(['colibri: nothing is recorded yet about the room'])
    const lines = surfaceStatusLines({
      surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'live', listed: false, resync: 1, grantStored: false,
      dropped: { byFloor: 2, byCap: 1, reactions: 1, replies: 1, early: 0, unjudged: 3 },
      unheard: { count: 3, mayAnswer: 1, notListed: 2, noKey: 1, unreachable: 0, partial: true, stale: true },
    })
    expect(lines).toEqual([
      'colibri: live, as of 2026-01-01T00:00:00.000Z',
      'room: does NOT list the agent as a writer, so no request it posts can be answered',
      'members: 3 members cannot be heard (2 not listed as a writer, 1 with no key to vouch for their repo); 1 of them may answer a request, and cannot',
      'members: roles are withheld until the member records are read whole; the counts are as last read to their end',
      'members: the member records could not be read for a while; the counts are as they were then',
      "left out: 3 records (2 older than a new writer's first listing or beyond its newest few, 1 beyond what is held); answers not counted: 1 reaction(s), 1 reply, 0 dated before the request, 3 that could not be judged",
      "reading whole: 1 writer's repo, because its log stopped adding up",
      'grant: the newest grant could NOT be written to its file. Once this run stops, a new consent is needed',
    ])
    expect(surfaceStatusLines({ surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'live', listed: true, resync: 0, dropped: { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }, unheard: { count: 2, mayAnswer: 2, notListed: 0, noKey: 1, unreachable: 1 }, failedPosts: 2 }).slice(2)).toEqual([
      'members: 2 members cannot be heard (0 not listed as a writer, 1 with no key to vouch for their repo, 1 that could not be looked up, which may pass); 2 of them may answer a request, and cannot',
      "left out: 0 records (0 older than a new writer's first listing or beyond its newest few, 0 beyond what is held); answers not counted: 0 reaction(s), 0 replies, 0 dated before the request, 0 that could not be judged",
      "posts: 2 posts or reactions of the agent's could not be made; the log says why",
    ])
    expect(surfaceStatusLines({ surface: 'colibri', at: '2026-01-01T00:00:00.000Z', state: 'stopped', why: 'the room refused this account', listed: true, resync: 0, dropped: { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }, unheard: { count: 0, mayAnswer: 0, notListed: 0, noKey: 0, unreachable: 0 } }).slice(0, 3)).toEqual([
      'colibri: stopped (the room refused this account), as of 2026-01-01T00:00:00.000Z',
      'room: lists the agent as a writer',
      'members: every member of the room can be heard',
    ])
  })
})
