/**
 * The rules record for one door agent, and what is rendered from it.
 *
 * Swarm Map owns the record: who the agent hears, its one channel, whether a
 * mention is needed, which bots are named, the loop limit, the budget, the
 * persona and the model. The rules are the launcher's own config type
 * (lib/lab/pi-discord/config.ts), checked by the launcher's own parser and
 * policy validator, so there is one set of rules and one place that decides
 * whether they are sound.
 *
 * The launcher's config file and the start script are RENDERED from the
 * record on every save and every start. Nothing patches them.
 *
 * The record names the two secret files by path. It never holds what is in
 * them, and nothing in this file reads them into a value that is returned.
 *
 * A record is on one surface, Discord or Colibri, from the day it is made.
 * A Colibri record (door-colibri.ts) holds a `colibri` block in place of the
 * `discord` one and names no bot token: the agent signs in with a grant and
 * its key, in two files whose place Swarm Map fixes and the record does not
 * hold. Colibri records are read as rules only where the switch is on.
 */
import path from 'path'
import { parseConfig, type ColibriLabConfig, type DiscordLabConfig } from '@/lib/lab/pi-discord/config'
import { DPOP_FILE_ENV, GRANT_FILE_ENV } from '@/lib/lab/pi-discord/colibri'
import { isLauncherHarness, LAUNCHER_HARNESSES } from '@/lib/lab/pi-discord/harnesses'
import { secretFilePlaceProblem, MODEL_KEY_FILE_ENV, SEARCH_KEY_FILE_ENV, TOKEN_FILE_ENV } from '@/lib/lab/pi-discord/secrets'
import { defaultPersona } from '@/lib/lab/pi-discord/persona'
import { COLIBRI_OFF, colibriEnabled, colibriSecretPlaceProblems, colibriSignedIn, SIGN_IN_FIRST, type ColibriSecretFiles } from './door-colibri'
import type { DoorRuntime } from './runtime-adapter'

/**
 * The rules as the launcher is handed them: under the record's own name, and
 * with the record's own harness. Neither is taken from an edit. A Pi agent's
 * rules name no harness, which is how the launcher reads Pi.
 */
function launcherRules(record: Pick<DoorRulesRecord, 'name' | 'runtime'>, rules: object): Record<string, unknown> {
  const { harness: _dropped, ...rest } = rules as Record<string, unknown>
  void _dropped
  return { ...rest, agentId: record.name, ...(record.runtime === 'pi' ? {} : { harness: record.runtime }) }
}

export interface DoorSecretPaths {
  /** Path of the file that holds the bot token. Empty until it is set. */
  discordTokenFile: string
  /** Path of the file that holds the model key. Empty until it is set. */
  modelKeyFile: string
  /** Path of the file that holds the web search key. Needed only when the rules switch search on. */
  searchKeyFile?: string
}

export interface DoorRulesRecord {
  schema: 1
  /** The fleet id, `h_<name>`. */
  id: string
  /** The agent's name, which is also the launcher's agent id. */
  name: string
  runtime: DoorRuntime
  /** Goes up by one on every save. A save must name the version it edited. */
  version: number
  updatedAt: string
  rules: DiscordLabConfig
  secrets: DoorSecretPaths
}

/** What a Colibri record keeps of secrets: the model key's path, and the search key's. The grant and its key are not named in it. */
export type ColibriSecretPaths = Omit<DoorSecretPaths, 'discordTokenFile'>

/** A door agent in one Colibri channel. As a Discord record, with a `colibri` block for its rules and no bot token. */
export type ColibriDoorRecord = Omit<DoorRulesRecord, 'rules' | 'secrets'> & { rules: ColibriLabConfig; secrets: ColibriSecretPaths }

/** A record as it is on disk: on Discord, or on Colibri. */
export type StoredDoorRecord = DoorRulesRecord | ColibriDoorRecord

export type DoorSurface = 'discord' | 'colibri'

/** Whether a record is a Colibri one: its rules hold a `colibri` block. */
export function isColibriRecord(record: StoredDoorRecord): record is ColibriDoorRecord {
  return 'colibri' in record.rules
}

/** The secret files a record of this surface names, in the order they are checked. */
const secretKeysOf = (onColibri: boolean): Array<keyof DoorSecretPaths> =>
  (Object.keys(SECRET_LABELS) as Array<keyof DoorSecretPaths>).filter((key) => !(onColibri && key === 'discordTokenFile'))

const SECRET_LABELS: Record<keyof DoorSecretPaths, string> = {
  discordTokenFile: 'bot token file',
  modelKeyFile: 'model key file',
  searchKeyFile: 'search key file',
}
const SECRET_ENV: Record<keyof DoorSecretPaths, string> = {
  discordTokenFile: TOKEN_FILE_ENV,
  modelKeyFile: MODEL_KEY_FILE_ENV,
  searchKeyFile: SEARCH_KEY_FILE_ENV,
}

/** The folder that holds everything Swarm Map keeps for one door agent. */
export function doorAgentDir(dataDir: string, id: string): string {
  return path.join(dataDir, 'door-agents', id)
}

export function doorAgentPaths(dataDir: string, id: string) {
  const dir = doorAgentDir(dataDir, id)
  return {
    dir,
    record: path.join(dir, 'record.json'),
    config: path.join(dir, 'config.json'),
    candidateConfig: path.join(dir, 'config.next.json'),
    startScript: path.join(dir, 'start.sh'),
    dryRun: path.join(dir, 'dry-run.json'),
    /** Which process Swarm Map itself started last, by pid. Written by Swarm Map, beside the door's own state and not in it. */
    startedByPage: path.join(dir, 'started-by-page.json'),
    log: path.join(dir, 'door.log'),
    stateDir: path.join(dir, 'state'),
    /** The door's notes for each room (lib/door/memory.ts). The launcher's `memoryDir` of the state folder. */
    memory: path.join(dir, 'state', 'memory'),
    /** A kept scratch folder, as a tar the cell made. The launcher's KEPT_SCRATCH_FILE. Never unpacked on this machine. */
    keptScratch: path.join(dir, 'state', 'scratch.tar'),
    /** The tool rules the kept folder was kept under (the launcher's KEPT_SCRATCH_RULES_FILE). */
    keptScratchRules: path.join(dir, 'state', 'scratch.json'),
  }
}

/**
 * A new record: named, closed, and not startable until the ids, the budget
 * and the model are filled in. Every switch starts at its closed setting.
 * It starts with the default persona and with notes on: the notes are the
 * door's, kept per room, and an agent can only change them through the door.
 */
export function draftRecord(id: string, name: string, runtime: DoorRuntime, now: Date = new Date(), description = ''): DoorRulesRecord {
  return {
    schema: 1, id, name, runtime, version: 1, updatedAt: now.toISOString(),
    rules: {
      agentId: name,
      ...(runtime === 'pi' ? {} : { harness: runtime }),
      persona: { name, description, document: defaultPersona(name) },
      memory: { notes: true },
      discord: {
        guildId: '', channelId: '', adminUserIds: [], allowedUserIds: [], allowedRoleIds: [],
        anyoneInChannel: false, mentionRequired: true, bots: 'none', allowedBotIds: [], botLoopLimit: 4, readAllMessages: false,
      },
      budget: { monthlyUsd: 5 },
      model: { baseUrl: '', id: '', usdPerMTokIn: 0, usdPerMTokOut: 0 },
    },
    secrets: { discordTokenFile: '', modelKeyFile: '' },
  }
}

/**
 * A new record for an agent on Colibri: as `draftRecord`, with an empty
 * `colibri` block, every switch at its closed setting, and no bot token to
 * name. It cannot be started until the room, the agent's account, an admin,
 * the budget and the model are filled in, and someone has signed in as the bot.
 */
export function draftColibriRecord(id: string, name: string, runtime: DoorRuntime, now: Date = new Date(), description = ''): ColibriDoorRecord {
  return {
    schema: 1, id, name, runtime, version: 1, updatedAt: now.toISOString(),
    rules: {
      agentId: name,
      ...(runtime === 'pi' ? {} : { harness: runtime }),
      persona: { name, description, document: defaultPersona(name) },
      memory: { notes: true },
      colibri: {
        space: '', did: '', adminDids: [], allowedDids: [], allowedRoleKeys: [], botRoster: [], mentionNames: [],
        anyoneInChannel: false, mentionRequired: true, bots: 'none', botLoopLimit: 4, announce: true,
      },
      budget: { monthlyUsd: 5 },
      model: { baseUrl: '', id: '', usdPerMTokIn: 0, usdPerMTokOut: 0 },
    },
    secrets: { modelKeyFile: '' },
  }
}

/**
 * Why the record's rules cannot be started, in the launcher's words. Empty when they can. A Colibri
 * record is read as the launcher's own command reads it, switch or no switch: whether it may be
 * started here is the switch's to say (`surfaceProblem`), and a stop reads the same rules.
 */
export function rulesProblems(record: StoredDoorRecord): string[] {
  const rules = launcherRules(record, record.rules)
  return isColibriRecord(record) ? parseConfig(rules, { colibri: true }).errors : parseConfig(rules).errors
}

/** Why a record cannot be started or edited here whatever its rules say: it is on Colibri and the switch is off. */
export function surfaceProblem(record: StoredDoorRecord, env: Record<string, string | undefined> = process.env): string | undefined {
  return isColibriRecord(record) && !colibriEnabled(env) ? COLIBRI_OFF : undefined
}

/**
 * Check an edit before anything is stored. Returns the rules and the secret
 * paths as they would be stored, or every reason the edit is refused.
 *
 * With the switch off, a `colibri` block is refused as any setting the
 * launcher's config does not have. With it on, the rules are read with the
 * launcher's `colibri` switch, and the surface stays the one the record was
 * made on. A Discord record is read the same way either way.
 */
export function checkRecordInput(record: DoorRulesRecord, input: { rules: unknown; secrets: unknown }, env?: Record<string, string | undefined>): { rules?: DiscordLabConfig; secrets?: DoorSecretPaths; errors: string[] }
export function checkRecordInput(record: ColibriDoorRecord, input: { rules: unknown; secrets: unknown }, env?: Record<string, string | undefined>): { rules?: ColibriLabConfig; secrets?: ColibriSecretPaths; errors: string[] }
export function checkRecordInput(record: StoredDoorRecord, input: { rules: unknown; secrets: unknown }, env?: Record<string, string | undefined>): { rules?: DiscordLabConfig | ColibriLabConfig; secrets?: DoorSecretPaths | ColibriSecretPaths; errors: string[] }
export function checkRecordInput(
  record: StoredDoorRecord,
  input: { rules: unknown; secrets: unknown },
  env: Record<string, string | undefined> = process.env,
): { rules?: DiscordLabConfig | ColibriLabConfig; secrets?: DoorSecretPaths | ColibriSecretPaths; errors: string[] } {
  const onColibri = isColibriRecord(record)
  // Only where the switch is on, and only for rules that name Colibri: every other edit is read as it always was.
  const readColibri = (rulesIn: Record<string, unknown>): boolean => colibriEnabled(env) && (onColibri || rulesIn.colibri !== undefined)
  /** The launcher's reading of the rules, held to the surface the record was made on. */
  const read = (rulesIn: Record<string, unknown>): { config?: DiscordLabConfig | ColibriLabConfig; errors: string[] } => {
    if (!readColibri(rulesIn)) return parseConfig(launcherRules(record, rulesIn))
    const parsed = parseConfig(launcherRules(record, rulesIn), { colibri: true })
    if (parsed.config && 'colibri' in parsed.config !== onColibri) {
      return { errors: [onColibri ? 'colibri: this agent is on Colibri, and its rules need a colibri block. The surface is fixed when the agent is made' : 'colibri: this agent is on Discord. The surface is fixed when the agent is made'] }
    }
    return parsed
  }
  const errors: string[] = []
  const asObject = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

  const rulesIn = asObject(input.rules)
  // The agent id is fixed when the record is made: it names the state folder. So is the harness: it names the cell.
  // A harness the launcher does not have is refused as any other setting it does not have would be.
  const parsed = rulesIn
    ? rulesIn.harness !== undefined && !isLauncherHarness(rulesIn.harness)
      ? { errors: [`harness: must be one of ${LAUNCHER_HARNESSES.join(', ')}`] }
      : read(rulesIn)
    : { errors: ['rules: must be an object'] }
  errors.push(...parsed.errors)

  const secretsIn = asObject(input.secrets)
  // A Colibri record names no bot token, and no path to the grant or its key: Swarm Map fixes where those two are.
  const secretKeys = secretKeysOf(onColibri)
  const secrets: Partial<DoorSecretPaths> = onColibri ? { modelKeyFile: '' } : { discordTokenFile: '', modelKeyFile: '' }
  if (!secretsIn) {
    errors.push(onColibri ? 'secrets: must be an object with the path of the model key file' : 'secrets: must be an object with the two file paths')
  } else {
    for (const key of Object.keys(secretsIn)) {
      if (!secretKeys.includes(key as keyof DoorSecretPaths)) errors.push(`secrets.${key}: not a setting. Only the paths of the secret files are kept, never a secret`)
    }
    for (const key of secretKeys) {
      const value = secretsIn[key] ?? ''
      // A path is written into a shell script and shown on a page: one line of ordinary text, from the root.
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || value.length > 1024 || (value !== '' && !path.isAbsolute(value))) {
        errors.push(`secrets.${key}: the ${SECRET_LABELS[key]} must be given as a full path on one line`)
      } else {
        if (key !== 'searchKeyFile' || value !== '') secrets[key] = value
      }
    }
  }

  if (errors.length > 0) return { errors }
  return { rules: (parsed as { config?: DiscordLabConfig | ColibriLabConfig }).config, secrets: secrets as DoorSecretPaths | ColibriSecretPaths, errors: [] }
}

/**
 * Why the two secret files cannot be used, by the launcher's own check of
 * where they are: not there, readable by others, a link, or inside the repo.
 * Says where, never what. Empty when both are in place. The files are not
 * opened here: what they hold is checked by the launcher's dry run, in the
 * launcher's process.
 *
 * A Colibri record has no bot token. In its place come the grant and its key,
 * in the folder Swarm Map keeps for them (`colibri`): with none stored yet,
 * one line says to sign in as the bot first; a folder or a file the launcher
 * would refuse is said in the launcher's own words, as they are.
 */
export function secretProblems(record: StoredDoorRecord, repoRoot: string, colibri?: ColibriSecretFiles): string[] {
  const problems: string[] = []
  const onColibri = isColibriRecord(record)
  if (onColibri) {
    if (!colibri) throw new Error('a Colibri record is checked with the place of its sign-in files')
    const misplaced = colibriSecretPlaceProblems(colibri, repoRoot)
    // A file that is there is looked at as the launcher looks at a secret it reads. Neither is opened.
    if (misplaced.length > 0) problems.push(...misplaced)
    else if (!colibriSignedIn(colibri)) problems.push(SIGN_IN_FIRST)
  }
  const secretPaths: Partial<DoorSecretPaths> = record.secrets
  for (const key of secretKeysOf(onColibri)) {
    // The search key is needed only when search is on. Then it has to be in place like the other two.
    if (key === 'searchKeyFile' && record.rules.tools?.web?.search !== true) continue
    const name = SECRET_ENV[key]
    const problem = secretFilePlaceProblem(name, { [name]: secretPaths[key] || undefined }, repoRoot)
    if (problem) problems.push(problem.replace(name, `The ${SECRET_LABELS[key]}`).replace('Point it at', 'Give the path of'))
  }
  return problems
}

/** The launcher's config file, as text. Holds ids and limits, and no path to a secret. */
export function renderConfig(record: StoredDoorRecord): string {
  return JSON.stringify({
    $generated: 'Written by Swarm Map from the rules record. Do not edit: it is written again on every save and every start.',
    ...launcherRules(record, record.rules),
  }, null, 2) + '\n'
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * The script a supervisor runs to start the door. It names the two secret
 * files and the state folder, then becomes the launcher. Paths only. For an
 * agent on Colibri the grant file and its key file are named where the bot
 * token's file would be (`colibri`).
 */
export function renderStartScript(
  record: StoredDoorRecord,
  o: { node: string; cli: string; configPath: string; stateDir: string; colibri?: ColibriSecretFiles },
): string {
  if (isColibriRecord(record) && !o.colibri) throw new Error('a Colibri record is rendered with the place of its sign-in files')
  return [
    '#!/bin/sh',
    '# Written by Swarm Map from the rules record. Do not edit: it is written again on every save and every start.',
    ...(isColibriRecord(record)
      ? [`export ${GRANT_FILE_ENV}=${shellQuote(o.colibri!.grantFile)}`, `export ${DPOP_FILE_ENV}=${shellQuote(o.colibri!.dpopFile)}`]
      : [`export ${TOKEN_FILE_ENV}=${shellQuote(record.secrets.discordTokenFile)}`]),
    `export ${MODEL_KEY_FILE_ENV}=${shellQuote(record.secrets.modelKeyFile)}`,
    ...(record.secrets.searchKeyFile ? [`export ${SEARCH_KEY_FILE_ENV}=${shellQuote(record.secrets.searchKeyFile)}`] : []),
    `export SMLAB_STATE_DIR=${shellQuote(o.stateDir)}`,
    `exec ${shellQuote(o.node)} ${shellQuote(o.cli)} start --config ${shellQuote(o.configPath)}`,
    '',
  ].join('\n')
}

/**
 * One command that puts the door under pm2. A door that exits with an error
 * is restarted. A stop asked for through Swarm Map ends with exit code 0 and
 * stays stopped, and so does a door killed by a signal: pm2 counts that as 0.
 */
export function supervisorCommand(record: StoredDoorRecord, o: { startScript: string; logPath: string }): string {
  return [
    'pm2 start', shellQuote(o.startScript), '--name', shellQuote(`door-${record.name}`), '--interpreter sh',
    '--stop-exit-codes 0', '--output', shellQuote(o.logPath), '--error', shellQuote(o.logPath),
  ].join(' ')
}
