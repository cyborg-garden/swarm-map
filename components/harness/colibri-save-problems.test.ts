// @vitest-environment node
/**
 * Every line the check of a save can give for an agent on Colibri has a
 * sentence of the page's own.
 *
 * The lines are not copied here by hand. They are got from the check itself:
 * a whole record that is taken, then the same record with each of its
 * settings in turn set to something wrong, a setting that is not one added to
 * each of its parts, and the choices that are each fine alone and refused
 * together. Every line that comes back is read as the page reads it.
 */
import { describe, expect, it } from 'vitest'
import { checkRecordInput, draftColibriRecord } from '@/lib/services/door-record'
import { saveKeyOf, saveProblemOf, saveProblems, UNKNOWN_SAVE_PROBLEM, whereOf } from './colibri-save-problems'

const ENV = { SWARM_MAP_COLIBRI: '1' }
const BOT = 'did:plc:agentagentagentagentagen'
const ADMIN = 'did:plc:adminadminadminadminadmi'
const OTHER = 'did:plc:otherotherotherotherothe'
const FULL = {
  agentId: 'col-one', harness: 'pi',
  persona: { name: 'col-one', description: 'Answers questions.', document: 'You answer questions.' },
  memory: { notes: true },
  colibri: {
    space: 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/general', did: BOT, adminDids: [ADMIN], allowedDids: [OTHER], allowedRoleKeys: ['helper'], approverRoleKeys: ['steward'],
    botRoster: ['did:plc:robotrobotrobotrobotrobo'], mentionNames: ['col'], plcUrl: 'https://plc.example.com/', anyoneInChannel: false, mentionRequired: true, bots: 'mentions', botLoopLimit: 4, announce: true,
  },
  budget: { monthlyUsd: 5 },
  tools: {
    enabled: ['shell', 'file_read', 'file_write'], mode: { shell: 'ask', file_read: 'allow', file_write: 'ask' }, approvalSeconds: 60, keepScratch: true,
    commands: { allow: ['ls'], block: ['rm'] },
    web: { mode: 'allowlist', allow: ['en.wikipedia.org'], approval: 'ask', search: false, anyoneRooms: 'ask' },
  },
  model: { baseUrl: 'https://model.example.com/v1', id: 'provider/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}
const SECRETS = { modelKeyFile: '/keys/model' }
const record = draftColibriRecord('h_col_one', 'col-one', 'pi', new Date('2026-11-16T12:00:00Z'))
const check = (rules: unknown, secrets: unknown = SECRETS): string[] => checkRecordInput(record, { rules, secrets }, ENV).errors

const WRONG: unknown[] = [null, 5, -1, 1e9, 0.5, 'x', '', '@x', 'a b', true, [], {}, [5], ['x'], ['x', 'x'], [BOT], [ADMIN, ADMIN], 'did:plc:nope', 'http://plain.example.com/v1', 'https://someone@model.example.com/v1?x=1', 'x'.repeat(700), 'line\nbreak']
type Path = Array<string | number>
function paths(v: unknown, at: Path = []): Path[] {
  if (Array.isArray(v)) return [at, ...v.flatMap((x, i) => paths(x, [...at, i]))]
  if (v !== null && typeof v === 'object') return [at, ...Object.entries(v).flatMap(([k, x]) => paths(x, [...at, k]))]
  return [at]
}
function put(v: unknown, at: Path, value: unknown): unknown {
  if (at.length === 0) return value
  const [head, ...rest] = at
  if (Array.isArray(v)) return v.map((x, i) => (i === head ? put(x, rest, value) : x))
  return { ...(v as Record<string, unknown>), [head]: put((v as Record<string, unknown>)[head as string], rest, value) }
}
const drop = (v: unknown, at: Path): unknown => {
  const [head, ...rest] = at
  if (rest.length > 0) return { ...(v as Record<string, unknown>), [head]: drop((v as Record<string, unknown>)[head as string], rest) }
  const { [head as string]: _gone, ...kept } = v as Record<string, unknown>
  void _gone
  return kept
}

/** Every line the check gives over the whole corpus. */
function everyLine(): string[] {
  const lines = new Set<string>()
  const take = (rules: unknown, secrets?: unknown) => { for (const line of check(rules, secrets)) lines.add(line) }
  for (const at of paths(FULL)) {
    if (at.length === 0) continue
    for (const wrong of WRONG) take(put(FULL, at, wrong))
    // A setting that is not one, in each part.
    if (typeof at[at.length - 1] === 'string') { take(drop(FULL, at)); take(put(FULL, [...at.slice(0, -1), 'made_up-setting'], 1)) }
  }
  // Choices that are each fine alone and refused together.
  const c = FULL.colibri, t = FULL.tools
  take({ ...FULL, colibri: { ...c, bots: 'mentions', botRoster: [] } })
  take({ ...FULL, colibri: { ...c, adminDids: [BOT] } })
  take({ ...FULL, colibri: { ...c, adminDids: [c.botRoster[0]] } })
  take({ ...FULL, colibri: { ...c, anyoneInChannel: true } })
  take({ ...FULL, colibri: { ...c, anyoneInChannel: true }, tools: { ...t, enabled: [], mode: {}, keepScratch: false, web: { ...t.web, mode: 'public', approval: 'allow' } } })
  take({ ...FULL, tools: { ...t, mode: { ...t.mode, shell: 'ask', file_write: 'allow' } } })
  take({ ...FULL, tools: { ...t, mode: { shell: 'never', file_read: 'allow', file_write: 'never' }, keepScratch: true } })
  take({ ...FULL, tools: { ...t, mode: { ...t.mode, made_up: 'allow' } } })
  for (const harness of ['letta-code', 'opencode', 'made-up']) take({ ...FULL, harness })
  take({ ...FULL, discord: {} })
  take(drop(FULL, ['colibri']))
  take('not rules')
  for (const secrets of [null, {}, { modelKeyFile: 'relative/path' }, { modelKeyFile: 5 }, { modelKeyFile: '/keys/model', searchKeyFile: 'x' }, { modelKeyFile: '/keys/model', discordTokenFile: '/keys/token' }]) take(FULL, secrets)
  return [...lines]
}

describe('a refused save of an agent on Colibri, as the page says it', () => {
  const lines = everyLine()

  it('the whole record is taken, and the corpus gets a line for every part of it', () => {
    expect(check(FULL)).toEqual([])
    const roots = new Set(lines.map((l) => saveKeyOf(l)?.split(/[.[]/)[0]))
    for (const root of ['persona', 'memory', 'colibri', 'budget', 'tools', 'model', 'secrets', 'harness']) expect(roots.has(root), root).toBe(true)
    expect(lines.length).toBeGreaterThan(60)
  })

  it('every line the check can give names its setting in a way the page can read, underscores and all', () => {
    for (const line of lines) expect(saveKeyOf(line), line).toBeDefined()
    expect(saveKeyOf('tools.mode.file_write: with shell set to ask, writing files has to ask too')).toBe('tools.mode.file_write')
    expect(lines.some((l) => saveKeyOf(l) === 'tools.mode.file_write')).toBe(true)
    expect(lines.some((l) => saveKeyOf(l)?.includes('made_up-setting'))).toBe(true)
    // A sentence of the service's own names no setting.
    for (const sentence of ['The model key file is not set. Give the path of a file that holds the secret', 'Note: this is a sentence', 'made.up: not one of ours']) expect(saveKeyOf(sentence)).toBeUndefined()
  })

  it('every line has a field and a sentence of the page\'s own, and only a setting that is not one falls back to the general sentence', () => {
    const general: string[] = []
    for (const line of lines) {
      const key = saveKeyOf(line)!
      const problem = saveProblemOf(key)
      if (problem === UNKNOWN_SAVE_PROBLEM) { general.push(line); continue }
      expect(problem.field, line).not.toBe('')
      expect(problem.say, line).toMatch(/^[A-Z][^\n]{15,}\.$/)
    }
    // What is left for the general sentence: a setting the file does not have, the wrong surface, or no rules or secrets at all.
    for (const line of general) expect(line, line).toMatch(/not a setting|^colibri: |^discord[.:]|^config\.discord|^rules: |^secrets: |^config: /)
    // The ones a person can reach from the page each have their own.
    for (const key of ['colibri.bots', 'colibri.botRoster[0]', 'colibri.adminDids[0]', 'tools.web.approval', 'tools.keepScratch', 'tools.mode.file_write', 'tools.mode.shell', 'model.baseUrl', 'secrets.modelKeyFile', 'persona.name']) {
      expect(lines.some((l) => saveKeyOf(l) === key), key).toBe(true)
      expect(saveProblemOf(key), key).not.toBe(UNKNOWN_SAVE_PROBLEM)
    }
    expect(saveProblemOf('colibri.bots')).toMatchObject({ field: 'Other bots', area: 'Who else it hears', say: 'To hear the named bots, name at least one under Named bots. Or choose to ignore all of them.' })
    // The record read once more as the door will hold it: the parser refuses the same things first, so no line of the corpus begins so.
    expect(saveKeyOf('policy: shell tools set to allow are not built for Letta Code')).toBe('policy')
    expect(saveProblemOf('policy')).toMatchObject({ field: 'Tools', area: 'Tools' })
  })

  it('no sentence of the page\'s names a setting by its own name, or uses another word for the bot account, the channel or who can approve', () => {
    const said = new Set([UNKNOWN_SAVE_PROBLEM, ...lines.map((l) => saveProblemOf(saveKeyOf(l)!))])
    for (const { field, say } of said) {
      for (const text of [say, field]) {
        // Two hosts are given as examples of a site; nothing else on the page is a name with a full stop in it.
        expect(text.replace(/en\.wikipedia\.org|github\.com\/some-org/g, ''), text).not.toMatch(/\b[a-z]+\.[a-zA-Z_]+\b|adminDids|botRoster|allowedDids|anyoneInChannel|mentionRequired|keepScratch|file_write|plcUrl/)
        expect(text, text).not.toMatch(/\bDIDs?\b|did:|at:space|\b(the|its|this|that) space\b/)
      }
      expect(say, say).not.toMatch(/\b(admins?|rooms?|writers?|grants?|consent|oauth|launcher|announce[sd]?)\b/i)
    }
  })

  it('a line the page does not know is said by the one general sentence, which names nothing', () => {
    for (const key of ['colibri.somethingNew', 'config.made_up', 'rules', 'discord.guildId']) expect(saveProblemOf(key)).toBe(UNKNOWN_SAVE_PROBLEM)
    expect(UNKNOWN_SAVE_PROBLEM.say).toBe('Something in the settings was not taken, and this page cannot say what. Nothing was saved.')
    const { problems, sentences } = saveProblems(['model.baseUrl: must be https', 'colibri.somethingNew: no', 'The model key file is not set', 'colibri.did: must be an account id', 'model.baseUrl: must be a URL'])
    // The fields of the page first, each field once, and a sentence with no setting kept apart.
    expect(problems.map((p) => p.field)).toEqual(['Bot account', 'Model base URL', UNKNOWN_SAVE_PROBLEM.field])
    expect(sentences).toEqual(['The model key file is not set'])
    expect(problems.map(whereOf)).toEqual(['', ', under More in Model and budget', ''])
  })
})
