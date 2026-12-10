// @vitest-environment node
/**
 * The rules record for a door agent, and what is rendered from it.
 *
 * The record is the only thing edited. The launcher's config and the start
 * script are written from it. The record names two secret files by path and
 * never holds what is in them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseConfig } from '@/lib/lab/pi-discord/config'
import { startProblem } from '@/lib/lab/pi-discord/surfaces'
import {
  checkRecordInput, draftRecord, renderConfig, renderStartScript, rulesProblems, secretProblems, supervisorCommand,
} from '../door-record'

const RULES = {
  agentId: 'pi-one',
  persona: { name: 'Pi', description: 'Answers questions.' },
  discord: {
    guildId: '100000000000000000', channelId: '100000000000000001', adminUserIds: ['100000000000000002'],
    allowedUserIds: [], allowedRoleIds: [], anyoneInChannel: false, mentionRequired: true,
    bots: 'none', allowedBotIds: ['100000000000000003'], botLoopLimit: 2, readAllMessages: false,
  },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'provider/model-a', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}

let tmp: string
beforeEach(() => {
  // The Colibri switch is off here whatever the shell that runs the tests has set, and is put back after.
  vi.stubEnv('SWARM_MAP_COLIBRI', '')
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'door-record-')))
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('a draft', () => {
  it('is named, typed and not yet startable', () => {
    const draft = draftRecord('h_pi_one', 'pi-one', 'pi')
    expect(draft).toMatchObject({ schema: 1, id: 'h_pi_one', name: 'pi-one', runtime: 'pi', version: 1 })
    expect(draft.rules.agentId).toBe('pi-one')
    expect(draft.secrets).toEqual({ discordTokenFile: '', modelKeyFile: '' })
    expect(rulesProblems(draft).length).toBeGreaterThan(0)
  })

  it('starts closed: mention needed, no other bots, nobody but admins', () => {
    const d = draftRecord('h_pi_one', 'pi-one', 'pi').rules.discord
    expect(d).toMatchObject({ mentionRequired: true, bots: 'none', anyoneInChannel: false, allowedUserIds: [], allowedBotIds: [], readAllMessages: false })
  })
})

describe('checking an edit', () => {
  const draft = () => draftRecord('h_pi_one', 'pi-one', 'pi')

  it('accepts rules the launcher accepts', () => {
    const { errors, rules } = checkRecordInput(draft(), { rules: RULES, secrets: { discordTokenFile: '', modelKeyFile: '' } })
    expect(errors).toEqual([])
    expect(rules).toEqual(parseConfig(RULES).config)
  })

  it('with the Colibri switch off, refuses rules for any surface but Discord: a colibri block is not a setting of a record, and nothing is returned to store', () => {
    const { discord: _none, ...rest } = RULES
    void _none
    const colibri = { space: 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general', did: 'did:plc:agentagentagentagentagen', adminDids: ['did:plc:adminadminadminadminadmi'] }
    // The launcher's own command reads this config. A record does not.
    expect(parseConfig({ ...rest, colibri }, { colibri: true }).errors).toEqual([])
    for (const rules of [{ ...rest, colibri }, { ...RULES, colibri }]) {
      const checked = checkRecordInput(draft(), { rules, secrets: { discordTokenFile: '', modelKeyFile: '' } }, {})
      expect(checked.rules).toBeUndefined()
      expect(checked.errors).toContain('config.colibri: not a setting this file has')
    }
  })

  it('with the Colibri switch off, refuses the Colibri config the launcher itself starts: the dashboard keeps no record of one', () => {
    const example = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'lab', 'pi-discord', 'config.colibri.example.json'), 'utf8')) as Record<string, unknown>
    // The launcher's own command reads the file as it stands, and a start has a branch for it.
    const read = parseConfig(example, { colibri: true })
    expect(read.errors).toEqual([])
    expect(startProblem(read.config!, {})).toMatch(/^SMLAB_COLIBRI_GRANT_FILE is not set/)
    // A record is read without that switch, whatever else the rules hold.
    const { agentId: _id, ...rules } = example
    void _id
    for (const given of [rules, { ...RULES, colibri: example.colibri }]) {
      const checked = checkRecordInput(draft(), { rules: given, secrets: { discordTokenFile: '', modelKeyFile: '' } }, {})
      expect(checked.rules).toBeUndefined()
      expect(checked.errors).toContain('config.colibri: not a setting this file has')
    }
  })

  it('lists every problem the launcher finds', () => {
    const bad = { ...RULES, discord: { ...RULES.discord, channelId: 'general', botLoopLimit: 99 }, budget: { monthlyUsd: 0 } }
    const { errors, rules } = checkRecordInput(draft(), { rules: bad, secrets: { discordTokenFile: '', modelKeyFile: '' } })
    expect(rules).toBeUndefined()
    expect(errors.join('\n')).toMatch(/discord\.channelId/)
    expect(errors.join('\n')).toMatch(/discord\.botLoopLimit/)
    expect(errors.join('\n')).toMatch(/budget\.monthlyUsd/)
  })

  it('refuses a setting the launcher does not have', () => {
    const { errors } = checkRecordInput(draft(), { rules: { ...RULES, tools: ['shell'] }, secrets: { discordTokenFile: '', modelKeyFile: '' } })
    expect(errors.join('\n')).toMatch(/tools/)
  })

  it('keeps the agent id the record was made with', () => {
    const { rules } = checkRecordInput(draft(), { rules: { ...RULES, agentId: 'someone-else' }, secrets: { discordTokenFile: '', modelKeyFile: '' } })
    expect(rules?.agentId).toBe('pi-one')
  })

  it.each([
    ['relative', 'secrets/token'],
    ['with a line break', '/tmp/a\nb'],
    ['not text', 7],
  ])('refuses a secret path that is %s', (_what, value) => {
    const { errors } = checkRecordInput(draft(), { rules: RULES, secrets: { discordTokenFile: value, modelKeyFile: '' } })
    expect(errors.join('\n')).toMatch(/bot token file/)
  })

  it('refuses anything in the secrets but the two paths', () => {
    const { errors } = checkRecordInput(draft(), { rules: RULES, secrets: { discordTokenFile: '', modelKeyFile: '', discordToken: 'x' } })
    expect(errors.join('\n')).toMatch(/discordToken/)
  })
})

describe('the secret files', () => {
  const withFiles = (mode: number) => {
    const token = path.join(tmp, 'token')
    const key = path.join(tmp, 'key')
    fs.writeFileSync(token, 'FAKE-TOKEN-VALUE-1\n', { mode })
    fs.writeFileSync(key, 'FAKE-KEY-VALUE-22\n', { mode })
    return { ...draftRecord('h_pi_one', 'pi-one', 'pi'), secrets: { discordTokenFile: token, modelKeyFile: key } }
  }

  const elsewhere = () => { const repo = path.join(tmp, 'repo-elsewhere'); fs.mkdirSync(repo, { recursive: true }); return repo }

  it('are fine when only the owner can read them and they sit outside the repo', () => {
    expect(secretProblems(withFiles(0o600), elsewhere())).toEqual([])
  })

  it('are refused when others can read them, without saying what they hold', () => {
    const problems = secretProblems(withFiles(0o644), elsewhere())
    expect(problems).toHaveLength(2)
    expect(problems.join('\n')).toMatch(/bot token file/)
    expect(problems.join('\n')).toMatch(/model key file/)
    expect(problems.join('\n')).not.toMatch(/FAKE-/)
  })

  it('are checked for where they are and who can read them, and are never opened', () => {
    // What a file holds is judged by the launcher's dry run, in its own process.
    // Here a file that could not be a secret (two lines) passes: nothing looked inside.
    const record = withFiles(0o600)
    fs.writeFileSync(record.secrets.discordTokenFile, 'line one\nline two\n')
    expect(secretProblems(record, elsewhere())).toEqual([])
  })

  it('are refused when one is a link', () => {
    const record = withFiles(0o600)
    const link = path.join(tmp, 'link')
    fs.symlinkSync(record.secrets.modelKeyFile, link)
    expect(secretProblems({ ...record, secrets: { ...record.secrets, modelKeyFile: link } }, elsewhere()).join('\n')).toMatch(/model key file points at a link/)
  })

  it('are refused inside the repo', () => {
    expect(secretProblems(withFiles(0o600), tmp).join('\n')).toMatch(/inside the repo/)
  })

  it('are reported when not set', () => {
    expect(secretProblems(draftRecord('h_pi_one', 'pi-one', 'pi'), tmp)).toHaveLength(2)
  })
})

describe('what is rendered', () => {
  const record = () => {
    const d = draftRecord('h_pi_one', 'pi-one', 'pi')
    const checked = checkRecordInput(d, { rules: RULES, secrets: { discordTokenFile: '/keys/it\'s token', modelKeyFile: '/keys/model-key' } })
    return { ...d, rules: checked.rules!, secrets: checked.secrets! }
  }

  it('is a config the launcher reads back as the same rules', () => {
    const text = renderConfig(record())
    const back = parseConfig(JSON.parse(text))
    expect(back.errors).toEqual([])
    expect(back.config).toEqual(record().rules)
    expect(text).toMatch(/Do not edit/)
  })

  it('holds no secret path and no secret in the config', () => {
    expect(renderConfig(record())).not.toMatch(/keys\//)
  })

  it('is a start script that names the files by path and runs the launcher', () => {
    const script = renderStartScript(record(), { node: '/usr/bin/node', cli: '/repo/lib/lab/pi-discord/cli.ts', configPath: '/data/a/config.json', stateDir: '/data/a/state' })
    expect(script).toMatch(/^#!\/bin\/sh\n/)
    expect(script).toContain(`export SMLAB_DISCORD_TOKEN_FILE='/keys/it'\\''s token'`)
    expect(script).toContain(`export SMLAB_MODEL_KEY_FILE='/keys/model-key'`)
    expect(script).toContain(`export SMLAB_STATE_DIR='/data/a/state'`)
    expect(script).toContain(`exec '/usr/bin/node' '/repo/lib/lab/pi-discord/cli.ts' start --config '/data/a/config.json'`)
  })

  it('gives a pm2 command that runs the script from the data folder and leaves a clean stop stopped', () => {
    const command = supervisorCommand(record(), { startScript: '/data/a/start.sh', logPath: '/data/a/door.log' })
    expect(command).toBe(`pm2 start '/data/a/start.sh' --name 'door-pi-one' --interpreter sh --stop-exit-codes 0 --output '/data/a/door.log' --error '/data/a/door.log'`)
  })
})

describe('the search key file', () => {
  const withSearch = (search: boolean, searchKeyFile?: string) => {
    const record = draftRecord('h_pi_one', 'pi-one', 'pi')
    const tools = { enabled: [], mode: {}, approvalSeconds: 120, web: { allow: ['en.wikipedia.org'], ...(search ? { search: true } : {}) } }
    const checked = checkRecordInput(record, { rules: { ...RULES, tools }, secrets: { discordTokenFile: '', modelKeyFile: '', ...(searchKeyFile === undefined ? {} : { searchKeyFile }) } })
    expect(checked.errors).toEqual([])
    return { ...record, rules: checked.rules!, secrets: checked.secrets! }
  }

  it('is a path kept with the other secret paths, never in the rules or the launcher config, and named in the start script only when given', () => {
    const file = path.join(tmp, 'search.key')
    const record = withSearch(true, file)
    expect(record.secrets.searchKeyFile).toBe(file)
    expect(renderConfig(record)).not.toContain(file)
    const script = renderStartScript(record, { node: '/n', cli: '/c', configPath: '/cfg', stateDir: '/s' })
    expect(script).toContain(`export SMLAB_SEARCH_KEY_FILE='${file}'`)
    expect(renderStartScript(withSearch(false), { node: '/n', cli: '/c', configPath: '/cfg', stateDir: '/s' })).not.toContain('SEARCH')
  })

  it('is needed only when search is on, and then must be in place like the other two', () => {
    expect(secretProblems(withSearch(false), tmp).join(' ')).not.toContain('search key file')
    expect(secretProblems(withSearch(true), tmp).join(' ')).toContain('search key file')
    expect(checkRecordInput(draftRecord('h_pi_one', 'pi-one', 'pi'), { rules: RULES, secrets: { discordTokenFile: '', modelKeyFile: '', searchKeyFile: 'relative/path' } }).errors.join(' ')).toContain('secrets.searchKeyFile')
  })
})
