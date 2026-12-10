// @vitest-environment node
/**
 * A door agent on Colibri, as the dashboard's services hold, check, render
 * and start it, behind SWARM_MAP_COLIBRI.
 *
 * Everything here is fake. The data folder is a scratch folder, the launcher
 * is a stub that records what it was asked, and the grant, the key and the
 * model key are made-up lines in files this test writes. No Docker, no chat
 * platform, no model, no server, no sign-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DPOP_FILE_ENV, GRANT_FILE_ENV, REVOKE_FAILURES, START_REFUSALS, START_WARNINGS, surfaceStatusFile } from '@/lib/lab/pi-discord/colibri'
import { CONSENT_FAILURES } from '@/lib/door/connectors/colibri-consent'
import { roomFolder } from '@/lib/door/memory'
import { parseConfig, policyFor } from '@/lib/lab/pi-discord/config'
import { AuditService } from '../audit'
import { DoorAgentService, DoorError } from '../door-agents'
import {
  CLEARED_NOT_ENDED, COLIBRI_GUIDANCE, COLIBRI_PAGE_GUIDANCE, COLIBRI_STOP_SAYS_MORE, colibriPageGuidance, colibriPageLines, CONSENT_BAD_ADDRESS, CONSENT_GUIDANCE, LAUNCHER_REFUSED, REVOKE_GUIDANCE, SIGN_IN_FIRST_HERE, SIGN_IN_PLACE_PROBLEM, COLIBRI_NOT_OFFERED, COLIBRI_OFF, COLIBRI_SWITCH, colibriCodesIn, colibriEnabled, colibriRoomView, colibriSecretFiles,
  prepareColibriSecrets, SIGN_IN_FIRST,
} from '../door-colibri'
import type { DoorLauncher } from '../door-launcher'
import {
  checkRecordInput, doorAgentPaths, draftColibriRecord, draftRecord, isColibriRecord, renderConfig, renderStartScript, rulesProblems, secretProblems, surfaceProblem,
  type ColibriDoorRecord, type DoorRulesRecord,
} from '../door-record'
import { Storage } from '../storage'

const BASE = {
  agentId: 'pi-one',
  persona: { name: 'Pi', description: 'Answers questions.' },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}
const DISCORD_RULES = {
  ...BASE,
  discord: {
    guildId: '100000000000000000', channelId: '100000000000000001', adminUserIds: ['100000000000000002'],
    allowedUserIds: [], allowedRoleIds: [], anyoneInChannel: false, mentionRequired: true,
    bots: 'none', allowedBotIds: [], botLoopLimit: 4, readAllMessages: false,
  },
}
// Made-up accounts, as in the launcher's own example config.
const COLIBRI = { space: 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general', did: 'did:plc:agentagentagentagentagen', adminDids: ['did:plc:adminadminadminadminadmi'] }
const COLIBRI_RULES = { ...BASE, colibri: COLIBRI }

const FAKE_GRANT = 'FAKE-GRANT-not-a-real-one-0001'
const FAKE_KEY_D = 'FAKE-KEY-PRIVATE-PART-not-real-0002'
const FAKE_MODEL_KEY = 'FAKE-MODEL-KEY-VALUE-0003'
const READY = { code: 0, output: 'containment\n  pass  S0   sealed\n\nRESULT: ready to start. Who can be heard in the room is checked at the start, once it has been read.\n' }
const NOW = new Date('2026-11-16T12:00:00Z')

let tmp: string
let calls: string[]
let dryRunEnvs: Record<string, string>[]
let dryRunResult: { code: number | null; output: string }
let livePids: Set<number>
/** Whether the stub's stop says it went cleanly. */
let stopOk = true

function stubLauncher(): DoorLauncher {
  return {
    command: () => ({ node: '/fake/node', cli: '/fake/repo/lib/lab/pi-discord/cli.ts' }),
    nodeProblem: () => undefined,
    async dryRun(o) {
      calls.push(`dryRun ${path.basename(o.configPath)}`)
      dryRunEnvs.push(o.env)
      return dryRunResult
    },
    async start(o) {
      calls.push(`start ${path.basename(o.startScript)}`)
      const config = JSON.parse(fs.readFileSync(path.join(path.dirname(o.startScript), 'config.json'), 'utf8'))
      const { $generated: _note, ...rules } = config
      void _note
      fs.mkdirSync(o.stateDir, { recursive: true })
      fs.writeFileSync(path.join(o.stateDir, 'run.json'), JSON.stringify({ pid: 4242, project: 'smlab-fake0000', agentId: rules.agentId, policyHash: policyFor(parseConfig(rules, { colibri: true }).config!).hash, startedAt: NOW.toISOString() }))
      livePids.add(4242)
    },
    async stop(o) {
      calls.push('stop')
      livePids.clear()
      fs.rmSync(path.join(o.stateDir, 'run.json'), { force: true })
      return { ok: stopOk, output: 'stopped' }
    },
    alive: (pid) => livePids.has(pid),
  }
}

/** A service on a data folder of its own under the scratch folder. `repo` is the folder no secret may be inside. */
function world(name = 'data', repo = 'repo') {
  const dataDir = path.join(tmp, name)
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(path.join(tmp, repo), { recursive: true })
  const storage = new Storage(dataDir)
  const svc = new DoorAgentService({
    storage, audit: new AuditService(storage), dataDir, launcher: stubLauncher(), repoRoot: path.join(tmp, repo), now: () => NOW,
    nameTaken: (n) => storage.read<Array<{ name?: string }>>('harnesses.json', []).some((h) => h.name === n),
  })
  const paths = (id = 'h_pi_one') => doorAgentPaths(dataDir, id)
  const files = (id = 'h_pi_one') => colibriSecretFiles(dataDir, id)
  /** As the launcher's `consent` leaves them: one line each, for this user only. */
  const signIn = (id = 'h_pi_one'): void => {
    fs.writeFileSync(files(id).grantFile, `${FAKE_GRANT}\n`, { mode: 0o600 })
    fs.writeFileSync(files(id).dpopFile, `${JSON.stringify({ kty: 'EC', crv: 'P-256', d: FAKE_KEY_D })}\n`, { mode: 0o600 })
  }
  return { dataDir, storage, svc, paths, files, signIn }
}

const modelKeyFile = (): string => path.join(tmp, 'keys', 'key')
const on = (): void => { vi.stubEnv(COLIBRI_SWITCH, '1') }
const refusal = async (work: () => unknown): Promise<DoorError> => {
  try { await work() } catch (err) { if (err instanceof DoorError) return err; throw err }
  throw new Error('expected a refusal')
}
/** A Colibri agent, made and filled in. */
const filledColibri = async (w: ReturnType<typeof world>) => {
  w.svc.create('pi-one', 'pi', '', {}, 'colibri')
  return w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 1 })
}
/** A whole Colibri record put on disk by hand, as one made while the switch was on would be. */
const colibriOnDisk = (w: ReturnType<typeof world>): ColibriDoorRecord => {
  const record: ColibriDoorRecord = { ...draftColibriRecord('h_pi_one', 'pi-one', 'pi', NOW), rules: parseConfig(COLIBRI_RULES, { colibri: true }).config as ColibriDoorRecord['rules'], secrets: { modelKeyFile: modelKeyFile() } }
  fs.mkdirSync(w.paths().dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(w.paths().record, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
  w.storage.write('harnesses.json', [{ id: 'h_pi_one', name: 'pi-one', runtime: 'pi' }])
  return record
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-colibri-')))
  fs.mkdirSync(path.join(tmp, 'keys'))
  fs.writeFileSync(modelKeyFile(), `${FAKE_MODEL_KEY}\n`, { mode: 0o600 })
  calls = []; dryRunEnvs = []
  dryRunResult = READY
  livePids = new Set()
  vi.stubEnv(COLIBRI_SWITCH, '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('the Colibri switch', () => {
  it('is off unless SWARM_MAP_COLIBRI is exactly 1', () => {
    expect(colibriEnabled({})).toBe(false)
    for (const value of ['', '0', 'true', 'yes', 'on', ' 1', '1 ', '01']) expect([value, colibriEnabled({ [COLIBRI_SWITCH]: value })]).toEqual([value, false])
    expect(colibriEnabled({ [COLIBRI_SWITCH]: '1' })).toBe(true)
  })
})

describe('with the switch off', () => {
  it('a Colibri agent is not made: the refusal says so plainly, and nothing is written', async () => {
    const w = world()
    const err = await refusal(() => w.svc.create('pi-one', 'pi', '', {}, 'colibri'))
    expect([err.status, err.message]).toEqual([400, COLIBRI_NOT_OFFERED])
    expect(fs.existsSync(w.paths().dir)).toBe(false)
    expect(w.storage.read('harnesses.json', [])).toEqual([])
  })

  it('Colibri rules are refused on a Discord record exactly as a setting the launcher\'s config does not have', () => {
    const draft = draftRecord('h_pi_one', 'pi-one', 'pi')
    for (const rules of [COLIBRI_RULES, { ...DISCORD_RULES, colibri: COLIBRI }]) {
      const checked = checkRecordInput(draft, { rules, secrets: { discordTokenFile: '', modelKeyFile: '' } }, {})
      expect(checked.rules).toBeUndefined()
      expect(checked.errors).toContain('config.colibri: not a setting this file has')
    }
  })

  it('a Colibri record on disk does not crash the fleet list: it is there, stopped, and says why it cannot be started', async () => {
    const w = world()
    colibriOnDisk(w)
    const [row] = w.svc.list()
    expect(row).toMatchObject({ id: 'h_pi_one', name: 'pi-one', runtime: 'pi', status: 'stopped', platform: 'colibri', health: { errors: 0, errorMsg: COLIBRI_OFF } })
    expect(w.svc.row('h_pi_one')).toEqual(row)
    expect(w.svc.status('h_pi_one').state).toBe('stopped')
    // Not startable, and not editable.
    const started = await refusal(() => w.svc.start('h_pi_one'))
    expect([started.status, started.message]).toEqual([409, `Not started. ${COLIBRI_OFF}`])
    const saved = await refusal(() => w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 1 }))
    expect([saved.status, saved.message]).toEqual([409, `Not saved. ${COLIBRI_OFF}`])
    expect(calls).toEqual([])
    // Neither view is given: not the Discord one, and not the Colibri one with its sign-in command.
    for (const view of [() => w.svc.view('h_pi_one'), () => w.svc.colibriView('h_pi_one')]) expect((await refusal(view)).status).toBe(409)
    const viewed = await refusal(() => w.svc.colibriView('h_pi_one'))
    expect(viewed.message).toBe(COLIBRI_OFF)
    expect(JSON.stringify([viewed.message, viewed.details ?? []])).not.toContain('consent')
    // It can still be stopped and removed.
    await w.svc.stop('h_pi_one')
    expect(await w.svc.remove('h_pi_one')).toEqual({ removed: true })
    expect(w.svc.list()).toEqual([])
  })

  it('what is kept of a switched-off Colibri agent can be read, and none of it is changed: usage, logs, receipts and notes answer, a save or a wipe is refused', async () => {
    const w = world()
    colibriOnDisk(w)
    const ROOM = 'room-one'
    const notes = path.join(w.paths().memory, roomFolder(ROOM))
    fs.mkdirSync(notes, { recursive: true })
    fs.writeFileSync(path.join(notes, 'room.json'), JSON.stringify({ key: ROOM }))
    fs.writeFileSync(path.join(notes, 'room.md'), 'a kept note\n')
    // Read-only, and the same as for any door agent.
    expect(w.svc.usage('h_pi_one')).toMatchObject({ budgetMonthlyUsd: 5 })
    expect(w.svc.logs('h_pi_one', 10)).toBe('')
    expect(w.svc.receipts('h_pi_one', 10)).toEqual([])
    const memory = w.svc.memory('h_pi_one')
    expect(memory.rooms.length).toBe(1)
    expect(w.svc.memoryMarkdown('h_pi_one').text).toContain('a kept note')
    // Anything that would change what is kept is refused, with the one sentence.
    const room = memory.rooms[0].key
    const changes: Array<[string, () => unknown]> = [
      ['a save of notes', () => w.svc.saveMemory('h_pi_one', { room, files: { room: 'other' } })],
      ['a wipe of one room', () => w.svc.wipeMemory('h_pi_one', room)],
      ['a wipe of every room', () => w.svc.wipeMemory('h_pi_one')],
      ['a wipe of the scratch folder', () => w.svc.wipeScratch('h_pi_one')],
      ['the wipe button, by room', () => w.svc.wipe('h_pi_one', { room, all: null })],
      ['the wipe button, for all notes', () => w.svc.wipe('h_pi_one', { room: null, all: 'notes' })],
      ['the wipe button, for scratch', () => w.svc.wipe('h_pi_one', { room: null, all: 'scratch' })],
    ]
    for (const [what, change] of changes) {
      const err = await refusal(change)
      expect([what, err.status, err.message]).toEqual([what, 409, `Not changed. ${COLIBRI_OFF}`])
    }
    expect(fs.readFileSync(path.join(notes, 'room.md'), 'utf8')).toBe('a kept note\n')
    // With the switch on, the same save goes through.
    on()
    expect(w.svc.saveMemory('h_pi_one', { room, files: { room: 'other' } }).rooms.length).toBe(1)
    expect(w.svc.colibriView('h_pi_one').colibri.signIn.stored).toBe(false)
  })

  it('a record that names both surfaces, or a colibri block that is no block, is no record: listed as stopped, and nothing is read out of it', () => {
    const w = world()
    const record = colibriOnDisk(w)
    for (const rules of [{ ...record.rules, discord: DISCORD_RULES.discord }, { ...record.rules, colibri: 'at:space/x' }]) {
      fs.writeFileSync(w.paths().record, JSON.stringify({ ...record, rules }))
      expect(w.svc.list()).toEqual([expect.objectContaining({ id: 'h_pi_one', status: 'stopped', platform: 'discord', channel: '', health: { errors: 0 } })])
    }
  })
})

describe('a Discord agent, with the switch off and with it on', () => {
  /** Everything the services write and answer for one Discord agent, made, filled in, started and stopped. */
  const discordRun = async () => {
    const w = world('run')
    const token = path.join(tmp, 'keys', 'token')
    fs.writeFileSync(token, 'FAKE-TOKEN-VALUE-1\n', { mode: 0o600 })
    const secrets = { discordTokenFile: token, modelKeyFile: modelKeyFile() }
    const created = w.svc.create('pi-one', 'pi', 'Answers questions.')
    const saved = await w.svc.saveRules('h_pi_one', { rules: DISCORD_RULES, secrets, version: 1 })
    const started = await w.svc.start('h_pi_one')
    const out = {
      created: JSON.stringify(created), saved: JSON.stringify(saved), started: JSON.stringify(started),
      record: fs.readFileSync(w.paths().record, 'utf8'), config: fs.readFileSync(w.paths().config, 'utf8'), script: fs.readFileSync(w.paths().startScript, 'utf8'),
      list: JSON.stringify(w.svc.list()), view: JSON.stringify(w.svc.view('h_pi_one')), status: JSON.stringify(w.svc.status('h_pi_one')),
      env: JSON.stringify(dryRunEnvs), calls: JSON.stringify(calls),
      files: fs.readdirSync(w.paths().dir).sort().join(','),
      refused: JSON.stringify(checkRecordInput(created, { rules: { ...DISCORD_RULES, budget: { monthlyUsd: 0 } }, secrets })),
      draft: JSON.stringify(draftRecord('h_pi_one', 'pi-one', 'pi', NOW, 'x')),
    }
    await w.svc.stop('h_pi_one')
    fs.rmSync(w.dataDir, { recursive: true, force: true })
    calls = []; dryRunEnvs = []
    return out
  }

  it('is byte for byte the same: the record, the rendered config and start script, the dry run\'s variables, the fleet row and the view', async () => {
    const off = await discordRun()
    on()
    const withSwitch = await discordRun()
    expect(withSwitch).toEqual(off)
    // And it is the Discord shape: a bot token file, and no sign-in folder.
    expect(off.env).toContain('SMLAB_DISCORD_TOKEN_FILE')
    expect(off.env).not.toContain('COLIBRI')
    expect(off.files).toBe('config.json,door.log,dry-run.json,record.json,start.sh,started-by-page.json,state'.split(',').filter((f) => off.files.split(',').includes(f)).join(','))
    expect(off.files).not.toContain('secrets')
  })

  it('has the start script it always had', () => {
    on()
    const record: DoorRulesRecord = { ...draftRecord('h_pi_one', 'pi-one', 'pi', NOW), secrets: { discordTokenFile: '/keys/token', modelKeyFile: '/keys/model-key' } }
    expect(renderStartScript(record, { node: '/usr/bin/node', cli: '/repo/lib/lab/pi-discord/cli.ts', configPath: '/data/a/config.json', stateDir: '/data/a/state' })).toBe([
      '#!/bin/sh',
      '# Written by Swarm Map from the rules record. Do not edit: it is written again on every save and every start.',
      "export SMLAB_DISCORD_TOKEN_FILE='/keys/token'",
      "export SMLAB_MODEL_KEY_FILE='/keys/model-key'",
      "export SMLAB_STATE_DIR='/data/a/state'",
      "exec '/usr/bin/node' '/repo/lib/lab/pi-discord/cli.ts' start --config '/data/a/config.json'",
      '',
    ].join('\n'))
  })

  it('keeps its surface: with the switch on, Colibri rules on a Discord record are refused, alone or beside the discord block', () => {
    on()
    const draft = draftRecord('h_pi_one', 'pi-one', 'pi')
    const secrets = { discordTokenFile: '', modelKeyFile: '' }
    expect(checkRecordInput(draft, { rules: COLIBRI_RULES, secrets }).errors).toEqual(['colibri: this agent is on Discord. The surface is fixed when the agent is made'])
    expect(checkRecordInput(draft, { rules: { ...DISCORD_RULES, colibri: COLIBRI }, secrets }).errors).toEqual(['config: name one of discord and colibri, not both'])
    expect(checkRecordInput(draft, { rules: DISCORD_RULES, secrets }).rules).toEqual(parseConfig(DISCORD_RULES).config)
  })
})

describe('with the switch on, making a Colibri agent', () => {
  beforeEach(on)

  it('stores a draft with a colibri block and no bot token, reserves the name, and notes the surface', () => {
    const w = world()
    const record = w.svc.create('Pi One', 'pi', 'Answers questions.', { who: 'tester' }, 'colibri')
    expect(record).toEqual(draftColibriRecord('h_pi_one', 'pi-one', 'pi', NOW, 'Answers questions.'))
    expect(isColibriRecord(record)).toBe(true)
    expect(Object.keys(record.rules)).not.toContain('discord')
    expect(record.secrets).toEqual({ modelKeyFile: '' })
    expect(record.rules.colibri).toEqual({ space: '', did: '', adminDids: [], allowedDids: [], allowedRoleKeys: [], botRoster: [], mentionNames: [], anyoneInChannel: false, mentionRequired: true, bots: 'none', botLoopLimit: 4, announce: true })
    expect(JSON.parse(fs.readFileSync(w.paths().record, 'utf8'))).toEqual(record)
    expect(w.storage.read('harnesses.json', [])).toEqual([{ id: 'h_pi_one', name: 'pi-one', runtime: 'pi' }])
    expect(fs.readFileSync(path.join(w.dataDir, 'audit.jsonl'), 'utf8')).toContain('"surface":"colibri"')
    // A draft cannot be started: the launcher says what is missing.
    expect(rulesProblems(record).join('\n')).toMatch(/colibri\.space/)
    expect(surfaceProblem(record)).toBeUndefined()
  })

  it('still makes a Discord agent unless Colibri is asked for, and refuses a surface it has no door for', async () => {
    const w = world()
    expect(w.svc.create('pi-one')).toEqual(draftRecord('h_pi_one', 'pi-one', 'pi', NOW))
    const err = await refusal(() => w.svc.create('pi-two', 'pi', '', {}, 'matrix'))
    expect([err.status, err.message]).toEqual([400, 'Swarm Map has no door for "matrix". Only: discord, colibri'])
    expect(fs.existsSync(w.paths('h_pi_two').dir)).toBe(false)
  })
})

describe('with the switch on, a Colibri record', () => {
  beforeEach(on)

  it('round-trips: what is saved is the launcher\'s own reading of the rules, stored, read back and rendered as a config the launcher takes', async () => {
    const w = world()
    const saved = await filledColibri(w)
    const read = parseConfig(COLIBRI_RULES, { colibri: true }).config
    expect(saved.applied).toBe('stored')
    expect(saved.record).toMatchObject({ id: 'h_pi_one', name: 'pi-one', version: 2, secrets: { modelKeyFile: modelKeyFile() } })
    expect(saved.record.rules).toEqual(read)
    expect(JSON.parse(fs.readFileSync(w.paths().record, 'utf8'))).toEqual(saved.record)
    // The rendered config is one the launcher's own command reads, to the same rules.
    const { $generated: _note, ...config } = JSON.parse(fs.readFileSync(w.paths().config, 'utf8'))
    void _note
    expect(parseConfig(config, { colibri: true })).toEqual({ config: read, errors: [] })
    expect(renderConfig(saved.record)).toBe(fs.readFileSync(w.paths().config, 'utf8'))
    // Saved again as it was read back, it is the same record one version on.
    const again = await w.svc.saveRules('h_pi_one', { rules: saved.record.rules, secrets: saved.record.secrets, version: 2 })
    expect(again.record).toEqual({ ...saved.record, version: 3 })
    expect(rulesProblems(again.record)).toEqual([])
    // The fleet row names the room.
    expect(w.svc.list()).toEqual([expect.objectContaining({ id: 'h_pi_one', status: 'stopped', platform: 'colibri', channel: COLIBRI.space, health: { errors: 0 }, models: ['provider/model-a'] })])
  })

  it('keeps its surface: Discord rules are refused, and so is a config that names both', async () => {
    const w = world()
    await filledColibri(w)
    const before = fs.readFileSync(w.paths().record, 'utf8')
    const discord = await refusal(() => w.svc.saveRules('h_pi_one', { rules: DISCORD_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 2 }))
    expect([discord.status, discord.details]).toEqual([422, ['colibri: this agent is on Colibri, and its rules need a colibri block. The surface is fixed when the agent is made']])
    const both = await refusal(() => w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, discord: DISCORD_RULES.discord }, secrets: { modelKeyFile: modelKeyFile() }, version: 2 }))
    expect(both.details).toEqual(['config: name one of discord and colibri, not both'])
    expect(fs.readFileSync(w.paths().record, 'utf8')).toBe(before)
  })

  it('lists every problem the launcher finds in the block', async () => {
    const w = world()
    w.svc.create('pi-one', 'pi', '', {}, 'colibri')
    const err = await refusal(() => w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, colibri: { ...COLIBRI, did: 'someone', adminDids: [] } }, secrets: { modelKeyFile: modelKeyFile() }, version: 1 }))
    expect(err.status).toBe(422)
    expect(err.details?.join('\n')).toMatch(/colibri\.did/)
    expect(err.details?.join('\n')).toMatch(/colibri\.adminDids: name at least one admin/)
  })

  it('is read by its own view and not by the Discord one, and a Discord agent the other way round', async () => {
    const w = world()
    await filledColibri(w)
    w.svc.create('pi-two')
    expect((await refusal(() => w.svc.view('h_pi_one'))).status).toBe(409)
    expect((await refusal(() => w.svc.colibriView('h_pi_two'))).status).toBe(409)
    const view = w.svc.colibriView('h_pi_one')
    expect(view.record.rules.colibri.space).toBe(COLIBRI.space)
    expect(view.colibri).toEqual({
      signIn: {
        stored: false, grantFile: w.files().grantFile, dpopFile: w.files().dpopFile,
        command: `${GRANT_FILE_ENV}='${w.files().grantFile}' ${DPOP_FILE_ENV}='${w.files().dpopFile}' '/fake/node' '/fake/repo/lib/lab/pi-discord/cli.ts' consent --config '${w.paths().config}'`,
      },
      room: null,
    })
    expect(view.problems).toEqual({ rules: [], secrets: [SIGN_IN_FIRST] })
    expect(view.systemPrompt).toContain('one Colibri channel')
    w.signIn()
    expect(w.svc.colibriView('h_pi_one')).toMatchObject({ colibri: { signIn: { stored: true } }, problems: { rules: [], secrets: [] } })
  })
})

describe('the sign-in files of a Colibri agent', () => {
  beforeEach(on)

  it('are in a folder Swarm Map fixes, beside the record, for this user only', () => {
    const w = world()
    w.svc.create('pi-one', 'pi', '', {}, 'colibri')
    expect(w.files()).toEqual({
      dir: path.join(w.dataDir, 'door-agents', 'h_pi_one', 'secrets'),
      grantFile: path.join(w.dataDir, 'door-agents', 'h_pi_one', 'secrets', 'grant'),
      dpopFile: path.join(w.dataDir, 'door-agents', 'h_pi_one', 'secrets', 'dpop.jwk'),
    })
    expect(fs.lstatSync(w.files().dir).isDirectory()).toBe(true)
    expect(fs.statSync(w.files().dir).mode & 0o777).toBe(0o700)
    // Nothing is in it until someone signs in as the bot.
    expect(fs.readdirSync(w.files().dir)).toEqual([])
  })

  it('are named plainly however the data folder is written: no ., .. or doubled / reaches the launcher', () => {
    const w = world()
    const plain = w.files()
    for (const written of [`${w.dataDir}/`, `${w.dataDir}//`, `${w.dataDir}/./`, `${path.dirname(w.dataDir)}/./data`, `${w.dataDir}/../data`, path.relative(process.cwd(), w.dataDir)]) {
      const files = colibriSecretFiles(written, 'h_pi_one')
      expect([written, files]).toEqual([written, plain])
      for (const file of [files.grantFile, files.dpopFile]) expect([path.isAbsolute(file), path.normalize(file)]).toEqual([true, file])
    }
  })

  it('are never taken from a request: a path to the grant, the key or a bot token is not a setting of the record', async () => {
    const w = world()
    w.svc.create('pi-one', 'pi', '', {}, 'colibri')
    for (const key of ['grantFile', 'dpopFile', 'colibriGrantFile', 'discordTokenFile']) {
      const err = await refusal(() => w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile(), [key]: path.join(tmp, 'keys', 'elsewhere') }, version: 1 }))
      expect([key, err.details]).toEqual([key, [`secrets.${key}: not a setting. Only the paths of the secret files are kept, never a secret`]])
    }
    const saved = await w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 1 })
    expect(Object.keys(saved.record.secrets)).toEqual(['modelKeyFile'])
    expect(fs.readFileSync(w.paths().startScript, 'utf8')).toContain(`export ${GRANT_FILE_ENV}='${w.files().grantFile}'`)
  })

  it('a folder that others could write to is tightened, and one that is a link is refused in the launcher\'s own words', () => {
    const w = world()
    w.svc.create('pi-one', 'pi', '', {}, 'colibri')
    fs.chmodSync(w.files().dir, 0o777)
    expect(prepareColibriSecrets(w.files(), path.join(tmp, 'repo'))).toEqual([])
    expect(fs.statSync(w.files().dir).mode & 0o777).toBe(0o700)
    // A link where the folder should be: the next write would land wherever it points.
    fs.rmdirSync(w.files().dir)
    fs.mkdirSync(path.join(tmp, 'elsewhere'), { mode: 0o700 })
    fs.symlinkSync(path.join(tmp, 'elsewhere'), w.files().dir)
    const said = [`${GRANT_FILE_ENV} points into a folder that is a link or not a folder. Point it into the folder itself`, `${DPOP_FILE_ENV} points into a folder that is a link or not a folder. Point it into the folder itself`]
    expect(prepareColibriSecrets(w.files(), path.join(tmp, 'repo'))).toEqual(said)
    expect(secretProblems(draftColibriRecord('h_pi_one', 'pi-one', 'pi'), path.join(tmp, 'repo'), w.files()).slice(0, 2)).toEqual(said)
  })

  it('a data folder inside the repo is refused when the agent is made, in the launcher\'s own words, and nothing is kept', async () => {
    // The data folder is inside the folder no secret may be in.
    const w = world('repo/data', 'repo')
    const err = await refusal(() => w.svc.create('pi-one', 'pi', '', {}, 'colibri'))
    expect(err.status).toBe(422)
    expect(err.details).toEqual([`${GRANT_FILE_ENV} points inside the repo. Keep the secret outside it`, `${DPOP_FILE_ENV} points inside the repo. Keep the secret outside it`])
    expect(fs.existsSync(w.paths().dir)).toBe(false)
    expect(w.storage.read('harnesses.json', [])).toEqual([])
    // A Discord agent is made there as it always was.
    expect(w.svc.create('pi-one')).toMatchObject({ id: 'h_pi_one' })
  })

  it('a grant file others can read stops a start before anything is run, in the launcher\'s own words', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    fs.chmodSync(w.files().grantFile, 0o644)
    const err = await refusal(() => w.svc.start('h_pi_one'))
    expect([err.status, err.message, err.details]).toEqual([422, 'Not started. The secret files are not in place', [`${GRANT_FILE_ENV} points at a file others can read. Run: chmod 600 on it`]])
    expect(calls).toEqual([])
  })

  it('an agent whose grant is still stored is not removed: the refusal says to sign the bot out first, and names no file', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    const err = await refusal(() => w.svc.remove('h_pi_one'))
    expect(err.status).toBe(409)
    expect(err.message).toContain('Sign the bot out first, then remove the agent')
    expect([err.details, err.message.includes(w.dataDir)]).toEqual([undefined, false])
    expect(fs.existsSync(w.files().grantFile)).toBe(true)
    // As `revoke` leaves it: the grant file gone, the key file left.
    fs.rmSync(w.files().grantFile)
    expect(await w.svc.remove('h_pi_one')).toEqual({ removed: true })
    expect(fs.existsSync(w.paths().dir)).toBe(false)
  })
})

describe('rendering and starting a Colibri agent', () => {
  beforeEach(on)

  it('the start script names the grant file and its key file where the bot token\'s file would be', () => {
    const record: ColibriDoorRecord = { ...draftColibriRecord('h_pi_one', 'pi-one', 'pi', NOW), secrets: { modelKeyFile: '/keys/model-key', searchKeyFile: '/keys/search-key' } }
    const colibri = { dir: '/data/door-agents/h_pi_one/secrets', grantFile: "/data/door-agents/h_pi_one/secrets/it's grant", dpopFile: '/data/door-agents/h_pi_one/secrets/dpop.jwk' }
    expect(renderStartScript(record, { node: '/usr/bin/node', cli: '/repo/lib/lab/pi-discord/cli.ts', configPath: '/data/a/config.json', stateDir: '/data/a/state', colibri })).toBe([
      '#!/bin/sh',
      '# Written by Swarm Map from the rules record. Do not edit: it is written again on every save and every start.',
      `export SMLAB_COLIBRI_GRANT_FILE='/data/door-agents/h_pi_one/secrets/it'\\''s grant'`,
      "export SMLAB_COLIBRI_DPOP_FILE='/data/door-agents/h_pi_one/secrets/dpop.jwk'",
      "export SMLAB_MODEL_KEY_FILE='/keys/model-key'",
      "export SMLAB_SEARCH_KEY_FILE='/keys/search-key'",
      "export SMLAB_STATE_DIR='/data/a/state'",
      "exec '/usr/bin/node' '/repo/lib/lab/pi-discord/cli.ts' start --config '/data/a/config.json'",
      '',
    ].join('\n'))
    // Without the place of the two files there is nothing to render.
    expect(() => renderStartScript(record, { node: '/n', cli: '/c', configPath: '/cfg', stateDir: '/s' })).toThrow(/sign-in files/)
  })

  it('with nobody signed in as the bot yet, a start is refused before anything is run, and says to sign in first', async () => {
    const w = world()
    await filledColibri(w)
    const err = await refusal(() => w.svc.start('h_pi_one'))
    expect([err.status, err.message, err.details]).toEqual([422, 'Not started. Sign in as the bot first', [SIGN_IN_FIRST]])
    expect(calls).toEqual([])
    expect(w.svc.status('h_pi_one').state).toBe('stopped')
    // With the grant there and its key gone, the same.
    w.signIn()
    fs.rmSync(w.files().dpopFile)
    expect((await refusal(() => w.svc.start('h_pi_one'))).message).toBe('Not started. Sign in as the bot first')
    expect(calls).toEqual([])
  })

  it('signed in, it dry-runs and starts through the launcher as any door agent does, handed the two paths and no bot token', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    expect(await w.svc.start('h_pi_one')).toEqual({ by: 'page' })
    expect(calls).toEqual(['dryRun config.json', 'start start.sh'])
    expect(dryRunEnvs).toEqual([{ [GRANT_FILE_ENV]: w.files().grantFile, [DPOP_FILE_ENV]: w.files().dpopFile, SMLAB_MODEL_KEY_FILE: modelKeyFile(), SMLAB_STATE_DIR: w.paths().stateDir }])
    expect(fs.statSync(w.paths().startScript).mode & 0o777).toBe(0o700)
    expect(w.svc.status('h_pi_one')).toMatchObject({ state: 'running', pid: 4242, cellSealed: true, rulesInForce: true, startedBy: 'page' })
    expect(w.svc.list()[0]).toMatchObject({ status: 'running', platform: 'colibri' })
    expect((await refusal(() => w.svc.start('h_pi_one'))).status).toBe(409)
    await w.svc.stop('h_pi_one')
    expect(calls).toEqual(['dryRun config.json', 'start start.sh', 'stop'])
    expect(w.svc.status('h_pi_one').state).toBe('stopped')
  })

  it('a rule change on a running agent is dry-run on the new rules, then applied by a stop and a start', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    await w.svc.start('h_pi_one')
    calls = []
    const saved = await w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, colibri: { ...COLIBRI, botLoopLimit: 2 } }, secrets: { modelKeyFile: modelKeyFile() }, version: 2 })
    expect(saved.applied).toBe('restarted')
    expect(calls).toEqual(['dryRun config.next.json', 'stop', 'start start.sh'])
    expect(w.svc.status('h_pi_one')).toMatchObject({ state: 'running', rulesInForce: true })
  })

  it('a dry run that ends with the launcher\'s word for what is wrong is refused with what to do about it, after the launcher\'s lines', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    const fail = '  FAIL  the stored Colibri grant was given for something other than this config asks for. It is not used. Run consent --replace to end it and get a new one code=old-client'
    dryRunResult = { code: 3, output: `secrets\n${fail}\n\nRESULT: the cell is sealed, but the secret files are not in place yet.\n` }
    const err = await refusal(() => w.svc.start('h_pi_one'))
    expect(err.status).toBe(422)
    expect(err.details).toEqual([fail.trim(), 'RESULT: the cell is sealed, but the secret files are not in place yet.', COLIBRI_GUIDANCE['old-client']])
    expect(calls).toEqual(['dryRun config.json'])
    // A Discord agent's refusal holds the launcher's lines and nothing more, whatever a line ends with.
    w.svc.create('pi-two')
    const token = path.join(tmp, 'keys', 'token')
    fs.writeFileSync(token, 'FAKE-TOKEN-VALUE-1\n', { mode: 0o600 })
    await w.svc.saveRules('h_pi_two', { rules: { ...DISCORD_RULES, agentId: 'pi-two' }, secrets: { discordTokenFile: token, modelKeyFile: modelKeyFile() }, version: 1 })
    expect((await refusal(() => w.svc.start('h_pi_two'))).details).toEqual([fail.trim(), 'RESULT: the cell is sealed, but the secret files are not in place yet.'])
  })
})

describe('the rendered files, handed to the launcher\'s own command', () => {
  beforeEach(on)

  it('the start script runs the real command on the rendered config, which reads it and names the grant file by the path Swarm Map fixed', async () => {
    const w = world()
    const { record } = await filledColibri(w)
    // The same two files the service renders, with the Node and the command of this checkout in the stub's place.
    const cli = path.resolve(__dirname, '..', '..', 'lab', 'pi-discord', 'cli.ts')
    const script = path.join(w.paths().dir, 'start.real.sh')
    fs.writeFileSync(script, renderStartScript(record, { node: process.execPath, cli, configPath: w.paths().config, stateDir: w.paths().stateDir, colibri: w.files() }), { mode: 0o700 })
    // Nobody has signed in, so the command stops at its first look, before a folder, Docker or a server: with its word.
    const r = spawnSync('/bin/sh', [script], { encoding: 'utf8', timeout: 60_000, env: { ...({ PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1' } as Record<string, string>) } as NodeJS.ProcessEnv })
    expect([r.status, r.stdout]).toEqual([1, ''])
    expect(r.stderr.trim()).toBe(`start: ${GRANT_FILE_ENV} points at a file that is not there. Run consent to get the grant and its key code=no-grant`)
    expect(colibriCodesIn(r.stderr.trim().split('\n'))).toEqual(['no-grant'])
    expect(fs.existsSync(w.paths().stateDir)).toBe(false)
  })
})

describe('what the door wrote about the room, in the view of a Colibri agent', () => {
  beforeEach(on)
  const DROPPED = { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }
  const writeStatus = (w: ReturnType<typeof world>, status: Record<string, unknown>): void => {
    fs.mkdirSync(w.paths().stateDir, { recursive: true })
    fs.writeFileSync(surfaceStatusFile(w.paths().stateDir), JSON.stringify(status))
  }

  it('is the state, why, whether the room lists the agent, whether the start announced it, and who cannot be heard, as counts', async () => {
    const w = world()
    await filledColibri(w)
    expect(w.svc.colibriView('h_pi_one').colibri.room).toBeNull()
    writeStatus(w, {
      surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'live', listed: true, announced: true, dropped: DROPPED, resync: 0, failedPosts: 2,
      unheard: { count: 3, mayAnswer: 1, notListed: 2, noKey: 1, unreachable: 0, partial: true }, warned: ['warn-approvers-unheard', 'warn-roles-withheld'],
    })
    expect(w.svc.colibriView('h_pi_one').colibri.room).toEqual({
      at: '2026-11-16T12:00:05.000Z', state: 'live', listed: true, announced: true, failedPosts: 2, grantStored: true, waitingForAgent: false,
      unheard: { count: 3, mayAnswer: 1, notListed: 2, noKey: 1, unreachable: 0, partial: true, stale: false },
      refused: null,
      warned: [
        { code: 'warn-approvers-unheard', guidance: COLIBRI_GUIDANCE['warn-approvers-unheard'] },
        { code: 'warn-roles-withheld', guidance: COLIBRI_GUIDANCE['warn-roles-withheld'] },
      ],
    })
  })

  it('a refused start is shown by its word and what to do next, never by the launcher\'s sentence', async () => {
    const w = world()
    await filledColibri(w)
    writeStatus(w, { surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'closed', listed: true, dropped: DROPPED, resync: 0, unheard: { count: 1, mayAnswer: 1, notListed: 0, noKey: 0, unreachable: 1 }, refused: 'no-approver-heard' })
    const room = w.svc.colibriView('h_pi_one').colibri.room
    expect(room).toMatchObject({ state: 'closed', refused: { code: 'no-approver-heard', guidance: 'No admin can be heard. Ask an admin to post once in the channel, then start again.' }, warned: [], unheard: { unreachable: 1 } })
  })

  it('names no account: one in a reason is taken out, and nothing but the fields a page is given is handed on', async () => {
    const w = world()
    await filledColibri(w)
    writeStatus(w, {
      surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'stopped', why: 'the room refused did:plc:someonesomeonesomeoneso a credential\nand more', listed: 'yes', dropped: DROPPED, resync: 0,
      unheard: { count: '3', mayAnswer: -1, notListed: 1.9, members: [{ did: 'did:plc:someonesomeonesomeoneso', why: 'not-listed' }] }, refused: 'a word of its own', warned: ['warn-not-listed', 'did:plc:someonesomeonesomeoneso'],
      grant: FAKE_GRANT, members: ['did:plc:someonesomeonesomeoneso'],
    })
    const room = colibriRoomView(w.paths().stateDir)
    expect(room).toEqual({
      at: '2026-11-16T12:00:05.000Z', state: 'stopped', why: 'the room refused [an account] a credential and more', listed: false, announced: false, failedPosts: 0, grantStored: true, waitingForAgent: false,
      unheard: { count: 0, mayAnswer: 0, notListed: 1, noKey: 0, unreachable: 0, partial: false, stale: false },
      refused: { code: 'failed', guidance: COLIBRI_GUIDANCE.failed },
      warned: [{ code: 'warn-not-listed', guidance: COLIBRI_GUIDANCE['warn-not-listed'] }],
    })
    expect(JSON.stringify(room)).not.toMatch(/did:|FAKE/)
  })

  it('says so while the door waits for the agent\'s cell to join, by the launcher\'s word and no other', async () => {
    const w = world()
    await filledColibri(w)
    const waiting = { surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'live', listed: true, dropped: DROPPED, resync: 0 }
    writeStatus(w, { ...waiting, waiting: 'waiting-for-agent' })
    expect(colibriRoomView(w.paths().stateDir)?.waitingForAgent).toBe(true)
    for (const other of [undefined, true, 'waiting', 'did:plc:someonesomeonesomeoneso']) {
      writeStatus(w, { ...waiting, ...(other === undefined ? {} : { waiting: other }) })
      expect(colibriRoomView(w.paths().stateDir)?.waitingForAgent, String(other)).toBe(false)
    }
  })

  it('a page is given the same words with sentences that name what a page has: a button to sign in, and the log under More', async () => {
    const w = world()
    await filledColibri(w)
    // A terminal is told of the consent command. A page has a button, and is told of that.
    expect(COLIBRI_GUIDANCE['no-grant']).toMatch(/consent command/)
    expect(colibriPageGuidance('no-grant')).toBe('Sign in as the bot first: use "Sign in as the bot" on this page, then start again.')
    expect(colibriPageLines(['FAIL  no grant is stored code=no-grant', 'RESULT: not ready'], { ready: false })).toEqual([`no-grant: ${colibriPageGuidance('no-grant')}`, LAUNCHER_REFUSED])
    for (const word of [...START_REFUSALS, ...START_WARNINGS]) {
      const sentence = colibriPageGuidance(word)
      expect(sentence, word).toMatch(/^[A-Z][^\n]{20,}\.$/)
      expect(sentence, word).not.toMatch(/consent command|--replace|--local|Logs tab|did:|SMLAB_|\/Users\/|code=/)
    }
    writeStatus(w, { surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'closed', listed: true, dropped: DROPPED, resync: 0, refused: 'old-client', warned: ['warn-not-listed'] })
    // The view a terminal reads keeps the sentence it had; the page's has the page's.
    expect(w.svc.colibriView('h_pi_one').colibri.room?.refused).toEqual({ code: 'old-client', guidance: COLIBRI_GUIDANCE['old-client'] })
    expect(w.svc.colibriPage('h_pi_one').colibri.room).toMatchObject({ refused: { code: 'old-client', guidance: colibriPageGuidance('old-client') }, warned: [{ code: 'warn-not-listed', guidance: colibriPageGuidance('warn-not-listed') }] })
  })

  it('the bot account is not saved as one of the people who can approve: the save is refused under the name of that setting, and nothing is stored', async () => {
    const w = world()
    const first = await filledColibri(w)
    const refused = await refusal(() => w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, colibri: { ...COLIBRI, adminDids: [COLIBRI.did] } }, secrets: { modelKeyFile: modelKeyFile() }, version: first.record.version }))
    expect(refused.status).toBe(422)
    expect(refused.details?.some((line) => line.startsWith('colibri.adminDids[0]: '))).toBe(true)
    expect(w.svc.colibriView('h_pi_one').record.rules.colibri.adminDids).toEqual(COLIBRI.adminDids)
  })

  it('a stop that did not go cleanly points an agent on Colibri at its log under More, and an agent on Discord where it always points', async () => {
    const w = world()
    await filledColibri(w)
    w.signIn()
    await w.svc.start('h_pi_one')
    stopOk = false
    try {
      const colibri = await refusal(() => w.svc.stop('h_pi_one'))
      expect([colibri.status, colibri.message]).toEqual([500, 'The door could not be stopped cleanly. The log, under More, says more'])
    } finally { stopOk = true }

    const d = world('discord')
    const token = path.join(tmp, 'keys', 'token')
    fs.writeFileSync(token, 'FAKE-TOKEN-VALUE-1\n', { mode: 0o600 })
    d.svc.create('pi-one', 'pi', '')
    await d.svc.saveRules('h_pi_one', { rules: DISCORD_RULES, secrets: { discordTokenFile: token, modelKeyFile: modelKeyFile() }, version: 1 })
    await d.svc.start('h_pi_one')
    stopOk = false
    try {
      const discord = await refusal(() => d.svc.stop('h_pi_one'))
      expect([discord.status, discord.message]).toEqual([500, "The door could not be stopped cleanly. The Logs tab and the launcher's `stop` command say more"])
    } finally { stopOk = true }
  })

  it('every word a route can return has a sentence of the page\'s own: each start refusal and warning, each failed sign-in, each failed sign-out', () => {
    expect(Object.keys(COLIBRI_PAGE_GUIDANCE).sort()).toEqual([...START_REFUSALS, ...START_WARNINGS].sort())
    expect(Object.keys(CONSENT_GUIDANCE).sort()).toEqual([...CONSENT_FAILURES].sort())
    expect(Object.keys(REVOKE_GUIDANCE).sort()).toEqual([...REVOKE_FAILURES].sort())
    for (const table of [COLIBRI_PAGE_GUIDANCE, CONSENT_GUIDANCE, REVOKE_GUIDANCE]) {
      for (const [word, sentence] of Object.entries(table)) expect(sentence, word).toMatch(/^[A-Z][^\n]{20,}\.$/)
      expect(new Set(Object.values(table)).size).toBe(Object.keys(table).length)
    }
  })

  it('no sentence a page is given uses another word for the bot account, the channel, who can approve or the one line at the first start', () => {
    const sentences = [
      ...Object.values(COLIBRI_PAGE_GUIDANCE), ...Object.values(CONSENT_GUIDANCE), ...Object.values(REVOKE_GUIDANCE),
      CONSENT_BAD_ADDRESS, LAUNCHER_REFUSED, SIGN_IN_FIRST_HERE, SIGN_IN_PLACE_PROBLEM, CLEARED_NOT_ENDED, COLIBRI_STOP_SAYS_MORE,
    ]
    for (const sentence of sentences) {
      // "space" is banned as the name of the channel only; as an ordinary word (a space in a name) it is let through.
      expect(sentence, sentence).not.toMatch(/\b(admins?|rooms?|writers?|grants?|consent|oauth|launcher|announce[sd]?)\b|at:space|\b(the|its|this|that) space\b/i)
      // "did" is a plain word; the name of an account id, and an account id itself, are not.
      expect(sentence, sentence).not.toMatch(/\bDIDs?\b|did:/)
      expect(sentence, sentence).not.toMatch(/consent command|--replace|--local|Logs tab|SMLAB_|\/Users\/|code=/)
    }
    // What a terminal is told keeps the launcher's own words.
    expect(COLIBRI_GUIDANCE['no-approver-heard']).toBe('No admin can be heard. Ask an admin to post once in the channel, then start again.')
    expect(COLIBRI_PAGE_GUIDANCE['no-approver-heard']).toBe('None of the people who can approve can be heard yet. Ask one of them to post once in the channel, then start again.')
    // The one line is on unless it was switched off. Only where it is off is the operator told to switch it on.
    for (const word of ['no-first-line', 'warn-no-first-line'] as const) expect(COLIBRI_PAGE_GUIDANCE[word]).toContain('"Say one line at the first start" is off')
    expect(COLIBRI_PAGE_GUIDANCE['no-first-line']).toContain('Turn it on under More')
    for (const word of ['not-listed', 'warn-not-listed'] as const) {
      expect(COLIBRI_PAGE_GUIDANCE[word]).not.toMatch(/Say one line|has not posted/)
      expect(COLIBRI_PAGE_GUIDANCE[word]).toContain('Check that the bot account is allowed to post there')
    }
    expect(CONSENT_GUIDANCE['wrong-account']).toBe('You approved as a different account. Sign in again and approve as the bot account, not as yourself.')
  })

  it('a file that is not a status file is nothing on record', async () => {
    const w = world()
    await filledColibri(w)
    for (const status of [{ surface: 'discord', at: 'x', state: 'live', dropped: DROPPED }, { surface: 'colibri', at: '2026-11-16T12:00:05.000Z', state: 'dancing', dropped: DROPPED }, 'not json at all']) {
      writeStatus(w, status as Record<string, unknown>)
      expect(colibriRoomView(w.paths().stateDir)).toBeNull()
    }
  })
})

describe('what to do next, for each word the launcher can give', () => {
  const words = [...START_REFUSALS, ...START_WARNINGS]

  it.each(words)('%s has one short plain sentence', (word) => {
    const sentence = COLIBRI_GUIDANCE[word]
    expect(typeof sentence).toBe('string')
    expect(sentence).toMatch(/^[A-Z][^\n]{20,}\.$/)
    expect(sentence.length).toBeLessThanOrEqual(200)
    // It says what to do, and carries no account, path or variable of its own.
    expect(sentence).not.toMatch(/did:|SMLAB_|\/Users\/|code=/)
  })

  it('every word the launcher can give has a sentence, no sentence is for a word it cannot give, and no two words share one', () => {
    expect(Object.keys(COLIBRI_GUIDANCE).sort()).toEqual([...words].sort())
    expect(new Set(Object.values(COLIBRI_GUIDANCE)).size).toBe(words.length)
  })

  it('a word is read from the end of a line, and one that is not the launcher\'s is no word', () => {
    expect(colibriCodesIn([
      'FAIL  something about the grant code=old-client',
      'colibri: WARNING: some admins cannot be heard code=warn-approvers-unheard',
      'FAIL  again code=old-client',
      'FAIL  a line that says code=locked in the middle and ends otherwise',
      // What a room or a server put in a line is not the word: only the launcher's own, at the very end, is.
      'colibri: the room said "no code=locked" and the start went on code=not-listed',
      'colibri: the room said "it ended code=locked" then more',
      'colibri: the room said code=locked code=made-up',
      'FAIL  code=made-up',
      'FAIL  code=constructor',
      'RESULT: not ready.',
    ])).toEqual(['old-client', 'warn-approvers-unheard', 'not-listed'])
    expect(colibriCodesIn(['x code=locked y code=scope'])).toEqual(['scope'])
    expect(colibriCodesIn(['x code=locked y code=nothing-known'])).toEqual([])
  })
})

describe('no secret in anything the services keep, render or answer for a Colibri agent', () => {
  beforeEach(on)

  it('the grant, its key and the model key are in their own files and nowhere else: no record, rendered file, view, fleet row, refusal, log or variable holds one', async () => {
    const w = world()
    const answered: unknown[] = []
    answered.push(w.svc.create('pi-one', 'pi', 'Answers questions.', { who: 'tester' }, 'colibri'))
    answered.push(await w.svc.saveRules('h_pi_one', { rules: COLIBRI_RULES, secrets: { modelKeyFile: modelKeyFile() }, version: 1 }, { who: 'tester' }))
    answered.push(await refusal(() => w.svc.start('h_pi_one')).then((e) => [e.message, e.details]))
    w.signIn()
    answered.push(await w.svc.start('h_pi_one', { who: 'tester' }))
    fs.mkdirSync(w.paths().stateDir, { recursive: true })
    fs.writeFileSync(surfaceStatusFile(w.paths().stateDir), JSON.stringify({ surface: 'colibri', at: NOW.toISOString(), state: 'live', listed: true, dropped: {}, resync: 0, warned: ['warn-not-listed'] }))
    answered.push(w.svc.colibriView('h_pi_one'), w.svc.list(), w.svc.row('h_pi_one'), w.svc.status('h_pi_one'), w.svc.usage('h_pi_one'), w.svc.logs('h_pi_one', 50), w.svc.receipts('h_pi_one', 10), w.svc.memory('h_pi_one'))
    dryRunResult = { code: 3, output: '  FAIL  not ready code=old-client\nRESULT: the cell is sealed, but the secret files are not in place yet.\n' }
    answered.push(await refusal(() => w.svc.saveRules('h_pi_one', { rules: { ...COLIBRI_RULES, colibri: { ...COLIBRI, botLoopLimit: 3 } }, secrets: { modelKeyFile: modelKeyFile() }, version: 2 })).then((e) => [e.message, e.details]))
    answered.push(await refusal(() => w.svc.remove('h_pi_one')).then((e) => [e.message, e.details]))
    await w.svc.stop('h_pi_one', { who: 'tester' })

    // Every file under the data folder, but the two secret files themselves.
    const kept: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(at)
        else if (at !== w.files().grantFile && at !== w.files().dpopFile) kept.push(`${at}\n${fs.readFileSync(at, 'utf8')}`)
      }
    }
    walk(w.dataDir)
    expect(kept.some((f) => f.includes('record.json')) && kept.some((f) => f.includes('start.sh')) && kept.some((f) => f.includes('config.json')) && kept.some((f) => f.includes('dry-run.json')) && kept.some((f) => f.includes('audit'))).toBe(true)
    const everything = [JSON.stringify(answered), JSON.stringify(dryRunEnvs), JSON.stringify(calls), ...kept].join('\n')
    for (const secret of [FAKE_GRANT, FAKE_KEY_D, FAKE_MODEL_KEY]) expect(everything.includes(secret)).toBe(false)
    // The check can see one: the two files do hold them.
    expect(fs.readFileSync(w.files().grantFile, 'utf8')).toContain(FAKE_GRANT)
    expect(fs.readFileSync(w.files().dpopFile, 'utf8')).toContain(FAKE_KEY_D)
    // What is handed on are the paths.
    expect(everything).toContain(w.files().grantFile)
  })
})
