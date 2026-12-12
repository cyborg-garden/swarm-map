/**
 * Door agents as citizens of the fleet.
 *
 * A door agent is one harness in a sealed cell with a door beside it. This
 * service is its lifecycle adapter (DoorRuntimeAdapter): create, start, stop,
 * status, logs, receipts, usage, remove. It owns the rules record, renders
 * the launcher's files from it, and reads what the door wrote back.
 *
 * Where things are:
 *
 *   <data dir>/harnesses.json            one row, { id, name, runtime }. It
 *                                        reserves the name. Hermes code has no
 *                                        adapter for the tag and leaves the
 *                                        row alone.
 *   <data dir>/door-agents/<id>/         the record, the rendered config and
 *                                        start script, the last dry run, the
 *                                        door's log, and its state folder.
 *
 * The bot token and the model key are in two files named by the record. This
 * service checks that the files are in place and passes their paths on. It
 * never reads a secret into anything it returns, stores or logs.
 *
 * An agent on Colibri (door-colibri.ts) goes the same way: the same record
 * folder, the same rendered files, the same launcher run as a child. It has
 * no bot token. Its grant and the key the grant is bound to are in
 * <data dir>/door-agents/<id>/secrets/, a folder this service makes for this
 * user only and whose place no request and no record decides. Such a record
 * is made, saved and started only where SWARM_MAP_COLIBRI is 1.
 */
import fs from 'fs'
import path from 'path'
import { removeTree } from '@/lib/safe-remove'
import { createMemoryStore, MEMORY_FILES, MEMORY_HEADINGS, MEMORY_LIMITS, type MemoryFile, type MemoryStore, type RoomNotes } from '@/lib/door/memory'
import type { Receipt } from '@/lib/door/receipts'
import { createSanitizer } from '@/lib/door/sanitizer'
import { monthOf } from '@/lib/door/spend-ledger'
import { parseConfig, policyFor, reducedRoomsOf, systemPromptFor } from '@/lib/lab/pi-discord/config'
import { SEARCH_KEY_FILE_ENV } from '@/lib/lab/pi-discord/secrets'
import { harnessFacts, isLauncherHarness, LAUNCHER_HARNESSES } from '@/lib/lab/pi-discord/harnesses'
import { CONSENT_FAILURES, CONSENT_WAIT_MS, type ConsentFailure } from '@/lib/door/connectors/colibri-consent'
import { lookUpHandle, type HandleAnswer } from '@/lib/door/connectors/colibri-handle'
import { REVOKE_FAILURES, type RevokeFailure } from '@/lib/lab/pi-discord/colibri'
import { colibriHandle } from '@/lib/lab/pi-discord/colibri-typed'
import { doorAgentName, doorNameClash, doorNameTaken } from '@/lib/door-agent-name'
import type { Harness } from '@/lib/types'
import { SYSTEM_ACTOR, type ActorOpts, type AuditService } from './audit'
import type { DoorLauncher, GrantChild, LauncherGrantEvent, SupervisedApp } from './door-launcher'
import { tailLogFile } from './harness'
import {
  COLIBRI_GUIDANCE, COLIBRI_NOT_OFFERED, colibriCodesIn, colibriEnabled, colibriGrantCommand, colibriRoomView, colibriSecretEnv, colibriSecretFiles, colibriSignedIn,
  COLIBRI_STOP_SAYS_MORE, colibriPageLines, colibriPageRoom, colibriPageSecretProblems, colibriSecretPlaceProblems, CONSENT_BAD_ADDRESS, CONSENT_GUIDANCE, consentUrlProblem, LOOK_UP_GUIDANCE, lookUpAllowance, prepareColibriSecrets, REVOKE_GUIDANCE, SIGN_IN_FIRST,
  type ColibriConsentView, type ColibriRoomView, type ColibriSecretFiles, type ColibriSignOutView,
} from './door-colibri'
import {
  checkRecordInput, doorAgentPaths, draftColibriRecord, draftRecord, isColibriRecord, renderConfig, renderStartScript, rulesProblems, secretProblems,
  supervisorCommand, surfaceProblem, type ColibriDoorRecord, type DoorRulesRecord, type DoorSurface, type StoredDoorRecord,
} from './door-record'
import { isDoorRuntime, type DoorRuntime, type DoorRuntimeAdapter, type DoorStarted, type DoorStatus, type DoorUsage } from './runtime-adapter'
import type { Storage } from './storage'
import { idFromName, nameForRow } from '@/lib/agent-identity'

const HARNESSES_FILE = 'harnesses.json'
// One line of ordinary text, the launcher's own rule for what an agent says about itself.
const ONE_LINE = /^[^\u0000-\u001f\u007f]*$/
const READY_LINE = 'RESULT: ready to start.'

/** A refusal with the HTTP status a route should answer with. */
export class DoorError extends Error {
  constructor(readonly status: number, message: string, readonly details?: string[]) {
    super(message)
    this.name = 'DoorError'
  }
}

export interface DryRunRecord {
  at: string
  /** `node-unusable`: the dry run was not run, because the Node that would run it cannot be used. */
  result: 'ready' | 'secrets-missing' | 'not-ready' | 'node-unusable'
  /** The lines that say what failed, and the result line. */
  lines: string[]
}

export interface DoorAgentView<R extends StoredDoorRecord = DoorRulesRecord> {
  record: R
  status: DoorStatus
  usage: DoorUsage
  dryRun: DryRunRecord | null
  /** What still stands between this record and a start. */
  problems: { rules: string[]; secrets: string[] }
  supervisor: { command: string; startScript: string }
  /** Which harness is in the cell, the one version of it that is pinned, and what it cannot do here. */
  harness: { runtime: DoorRuntime; label: string; version: string; oneRoomOnly: boolean; limits: string[] }
  /** What the agent is told, persona and all, from the saved rules. Null while the rules cannot be started. */
  systemPrompt: string | null
}

/**
 * What a page is given for an agent on Colibri, beside what every door agent
 * has. Paths, counts and reasons: no grant, no key, and no account.
 */
export interface ColibriAgentView extends DoorAgentView<ColibriDoorRecord> {
  colibri: {
    /** Signing in as the bot: whether a grant and its key are stored, where, and the one command that stores them. */
    signIn: { stored: boolean; grantFile: string; dpopFile: string; command: string }
    /** What the door last wrote down about the room. Null when nothing is on record. */
    room: ColibriRoomView | null
  }
}

/** The Memory tab: the door's notes for each room, and a kept scratch folder. Nothing in it is secret-shaped: it is redacted on read. */
export interface DoorMemoryView {
  notes: boolean
  rooms: RoomNotes[]
  limits: { noteChars: number; fileBytes: number }
  /** A kept scratch folder: its size and when it was kept. Null when there is none. */
  scratch: { kept: boolean; bytes: number; savedAt: string } | null
  running: boolean
}

type Row = { id?: string; name?: string; runtime?: string | null }

/** How the waits of a sign-in as the bot are set. The defaults are the ones a real sign-in runs on; tests shorten them. */
export interface ConsentSettings {
  /** Tests only: hand on a consent page over plain http on 127.0.0.1 or localhost. Default false. */
  allowLoopbackUrl?: boolean
  /** How long the child has to give the address of the consent page. Default one minute. */
  startWaitMs?: number
  /** How long the child may run in all before it is ended. Default the launcher's own limit and a minute. */
  waitMs?: number
  /** How long a cancelled child has to stop by itself before it is ended. Default 45 seconds. */
  cancelWaitMs?: number
}

/** One sign-in as the bot, under way or ended, kept in memory by agent id. It holds words and the consent page's address: no secret. */
interface ConsentJob {
  state: 'starting' | Exclude<ColibriConsentView['state'], 'none'>
  url?: string
  code?: ConsentFailure | 'bad-address'
  startedAt: string
  endedAt?: string
  who: string
  /** The last word the child gave of how it ended. */
  said?: 'stored' | { failed: string }
  cancelled: boolean
  overran: boolean
  badAddress: boolean
  child?: GrantChild
  /** Settles when the child has ended and the state is final. */
  over: Promise<void>
}

/** How handles are looked up. The defaults are the real look-up and its allowance; tests name their own. */
export interface LookUpSettings {
  /** Find the account a handle stands for. Default: `lookUpHandle`, over the network. */
  handle?: (typed: string, o: { plcUrl?: string }) => Promise<HandleAnswer>
  /** How many look-ups one person may make at once. */
  atOnce?: number
  /** How soon one more is allowed. */
  everyMs?: number
  now?: () => number
}

const CONSENT_UNDER_WAY = 'A sign-in as the bot is under way for this agent. Finish it in the browser, or cancel it, then try again'

/**
 * Whether an agent already answers to `name`: a stored row, or a Hermes agent
 * that is listed from its running container and has no stored row. Without
 * the second, a door agent made under that name would take the Hermes agent's
 * id, and the Hermes agent would drop out of the fleet.
 */
export function agentNameTaken(
  hermes: { nameTaken(name: string): boolean; list(): Array<{ id: string; name: string }> },
  name: string,
): boolean {
  const id = idFromName(name)
  return hermes.nameTaken(name) || hermes.list().some((h) => h.id === id || h.name === name)
}

export class DoorAgentService implements DoorRuntimeAdapter {
  private storage: Storage
  private audit: AuditService
  private dataDir: string
  private launcher: DoorLauncher
  private repoRoot: string
  private now: () => Date
  private nameTaken: (name: string) => boolean
  // One change at a time per agent: a dry run takes a while.
  private busy = new Set<string>()
  // The sign-in as the bot of each agent on Colibri that had one since Swarm Map came up. One at a time per agent.
  private consents = new Map<string, ConsentJob>()
  private consentSettings: Required<ConsentSettings>
  private lookUpHandle: NonNullable<LookUpSettings['handle']>
  private lookUpAllowed: (who: string) => boolean

  constructor(o: {
    storage: Storage; audit: AuditService; dataDir: string; launcher: DoorLauncher
    repoRoot: string; nameTaken: (name: string) => boolean; now?: () => Date; consent?: ConsentSettings; lookUp?: LookUpSettings
  }) {
    this.lookUpHandle = o.lookUp?.handle ?? lookUpHandle
    this.lookUpAllowed = lookUpAllowance(o.lookUp)
    this.consentSettings = { allowLoopbackUrl: false, startWaitMs: 60_000, waitMs: CONSENT_WAIT_MS + 60_000, cancelWaitMs: 45_000, ...o.consent }
    this.storage = o.storage
    this.audit = o.audit
    this.dataDir = o.dataDir
    this.launcher = o.launcher
    this.repoRoot = o.repoRoot
    this.nameTaken = o.nameTaken
    this.now = o.now ?? (() => new Date())
  }

  // --- rows -----------------------------------------------------------------

  private rows(): Row[] {
    const rows = this.storage.read<Row[]>(HARNESSES_FILE, [])
    return Array.isArray(rows) ? rows.filter((r) => typeof r?.id === 'string' && isDoorRuntime(r.runtime)) : []
  }

  private doorRow(id: string): Row {
    const row = this.rows().find((r) => r.id === id)
    if (!row) throw new DoorError(404, 'No door agent has this id')
    return row
  }

  /** Delete one door agent's folder: only ever a folder inside `<data>/door-agents` (lib/safe-remove.ts). */
  private removeAgentDir(id: string): void {
    removeTree(path.resolve(doorAgentPaths(this.dataDir, id).dir), { within: path.resolve(this.dataDir, 'door-agents') })
  }

  private readRecord(id: string): StoredDoorRecord | undefined {
    try {
      const record = JSON.parse(fs.readFileSync(doorAgentPaths(this.dataDir, id).record, 'utf8')) as DoorRulesRecord
      // A record that is not whole is treated as missing: nothing is read out of half of one.
      const isObject = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v)
      const whole = record?.schema === 1 && record.id === id && typeof record.name === 'string' && typeof record.version === 'number'
        && isObject(record.secrets) && isObject(record.rules)
        && [record.rules.persona, record.rules.budget, record.rules.model].every(isObject)
        // One surface: a `discord` block or a `colibri` block, never both and never neither.
        && isObject(record.rules.discord) !== isObject((record.rules as { colibri?: unknown }).colibri)
        && ((record.rules as { colibri?: unknown }).colibri === undefined || record.rules.discord === undefined)
      return whole ? record : undefined
    } catch { return undefined }
  }

  /** The record of a door agent, on whichever surface it is. */
  private stored(id: string): StoredDoorRecord {
    this.doorRow(id)
    const record = this.readRecord(id)
    if (!record) throw new DoorError(404, 'This agent has no rules record. Remove it and create it again')
    return record
  }

  /** The record of a door agent on Discord. An agent on Colibri is refused: what asks here shows Discord rules. */
  private record(id: string): DoorRulesRecord {
    const record = this.stored(id)
    if (isColibriRecord(record)) throw new DoorError(409, 'This agent is on Colibri. Its rules are not Discord rules: they are read with colibriView')
    return record
  }

  /**
   * The record, for something that changes what is kept of the agent. An agent on Colibri is kept as
   * it is while the switch is off, so the change is refused.
   */
  private changeable(id: string): StoredDoorRecord {
    const record = this.stored(id)
    const off = surfaceProblem(record)
    if (off !== undefined) throw new DoorError(409, `Not changed. ${off}`)
    return record
  }

  /** Where the grant and its key of an agent on Colibri are kept. */
  private signInFiles(id: string): ColibriSecretFiles {
    return colibriSecretFiles(this.dataDir, id)
  }

  /** Every door agent, as a fleet row. */
  list(): Harness[] {
    return this.rows().map((row) => this.project(row))
  }

  /** One door agent as a fleet row, or undefined when `id` is not a door agent. */
  row(id: string): Harness | undefined {
    const row = this.rows().find((r) => r.id === id)
    return row ? this.project(row) : undefined
  }

  private project(row: Row): Harness {
    const id = row.id as string
    const record = this.readRecord(id)
    const name = record?.name ?? nameForRow({ id, name: row.name })
    const onColibri = record !== undefined && isColibriRecord(record)
    // A Colibri record while the switch is off is listed, with why it cannot be started.
    const unavailable = record === undefined ? undefined : surfaceProblem(record)
    // Its room is read from the rules only where the rules are read at all.
    const room = unavailable !== undefined ? '' : onColibri ? record.rules.colibri.space : record?.rules.discord.channelId
    return {
      id,
      name,
      runtime: row.runtime as DoorRuntime,
      status: this.statusOf(id, record).state,
      health: unavailable === undefined ? { errors: 0 } : { errors: 0, errorMsg: unavailable },
      persona: record?.rules.persona.description || record?.rules.persona.name || name,
      // Every door agent is closed to a listed set of people in one channel.
      platform: onColibri ? 'colibri' : 'discord',
      channel: typeof room === 'string' ? room : '',
      lastSeen: 0,
      models: record?.rules.model.id ? [record.rules.model.id] : [],
      // The door keeps a monthly ledger and no daily figure or call count.
      // Unknown is null, and a page shows it as a dash, never as $0.
      costToday: null,
      invocations: null,
      cpu: 0,
      mem: 0,
      tools: [],
    }
  }

  // --- create and remove ----------------------------------------------------

  /**
   * Make a draft door agent from a name. Nothing is started. It is on Discord unless `surface` says
   * Colibri, which is taken only where the switch is on.
   */
  create(rawName: unknown, runtime?: unknown, rawDescription?: unknown, opts?: ActorOpts, surface?: 'discord'): DoorRulesRecord
  create(rawName: unknown, runtime: unknown, rawDescription: unknown, opts: ActorOpts, surface: 'colibri'): ColibriDoorRecord
  create(rawName: unknown, runtime: unknown, rawDescription: unknown, opts: ActorOpts, surface: unknown): StoredDoorRecord
  create(rawName: unknown, runtime: unknown = 'pi', rawDescription: unknown = '', opts: ActorOpts = {}, surface: unknown = 'discord'): StoredDoorRecord {
    if (surface !== 'discord' && surface !== 'colibri') throw new DoorError(400, `Swarm Map has no door for "${String(surface)}". Only: discord${colibriEnabled() ? ', colibri' : ''}`)
    if (surface === 'colibri' && !colibriEnabled()) throw new DoorError(400, COLIBRI_NOT_OFFERED)
    const on: DoorSurface = surface
    // Only a harness the launcher has a cell for.
    if (!isDoorRuntime(runtime) || !isLauncherHarness(runtime)) {
      throw new DoorError(400, `Swarm Map cannot start a "${String(runtime)}" agent behind a door. Only: ${LAUNCHER_HARNESSES.join(', ')}`)
    }
    const named = doorAgentName(rawName)
    if ('error' in named) throw new DoorError(400, named.error)
    const { name, id } = named
    const description = typeof rawDescription === 'string' ? rawDescription.trim() : undefined
    if (description === undefined || description.length > 600 || !ONE_LINE.test(description)) {
      throw new DoorError(400, 'Description: one line, up to 600 characters')
    }
    const stored = this.storage.read<Row[]>(HARNESSES_FILE, [])
    if (this.nameTaken(name) || doorNameTaken(named, Array.isArray(stored) ? stored : [])) {
      throw new DoorError(409, doorNameClash(name))
    }
    if (on === 'colibri') return this.createOnColibri(draftColibriRecord(id, name, runtime, this.now(), description), stored, opts)
    const record = draftRecord(id, name, runtime, this.now(), description)
    this.writeRecord(record)
    this.storage.write(HARNESSES_FILE, [...stored, { id, name, runtime }])
    this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:create', target: name, meta: { runtime } })
    return record
  }

  /**
   * Store a draft for an agent on Colibri, and make the folder its grant and key are kept in. Where
   * the launcher would not write a secret there (a data folder inside the repo, say), nothing is
   * kept, and the launcher's own line says why.
   */
  private createOnColibri(record: ColibriDoorRecord, stored: Row[], opts: ActorOpts): ColibriDoorRecord {
    this.writeRecord(record)
    const misplaced = prepareColibriSecrets(this.signInFiles(record.id), this.repoRoot)
    if (misplaced.length > 0) {
      this.removeAgentDir(record.id)
      throw new DoorError(422, 'Not created. The sign-in files of an agent on Colibri cannot be kept where Swarm Map keeps its data', misplaced)
    }
    this.storage.write(HARNESSES_FILE, [...(Array.isArray(stored) ? stored : []), { id: record.id, name: record.name, runtime: record.runtime }])
    this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:create', target: record.name, meta: { runtime: record.runtime, surface: 'colibri' } })
    return record
  }

  /**
   * Stop the door, then forget the record, its folder and the fleet row. The secret files are not touched.
   * An agent on Colibri keeps its grant in that folder, and a grant that is only deleted is still good at
   * the account's server with nothing left here to end it. So while one is stored the agent is not removed:
   * the bot is signed out first (`revoke`). Nor while a sign-in is under way, whose child writes into that folder.
   */
  async remove(id: string, opts: ActorOpts = {}): Promise<{ removed: true }> {
    const row = this.doorRow(id)
    return this.exclusive(id, async () => {
      const record = this.readRecord(id)
      this.refuseDuringConsent(id)
      if (fs.existsSync(this.signInFiles(id).grantFile)) {
        throw new DoorError(409, 'Not removed. A sign-in as the bot is still stored for this agent, and removing it here would leave it good at the account\'s server with nothing to end it. Sign the bot out first, then remove the agent')
      }
      if (record && rulesProblems(record).length === 0) await this.stopDoor(record)
      this.removeAgentDir(id)
      // What is remembered of its last sign-in goes with it: an agent made again under this name has none.
      this.consents.delete(id)
      this.storage.write(HARNESSES_FILE, this.storage.read<Row[]>(HARNESSES_FILE, []).filter((r) => r?.id !== id))
      this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:remove', target: record?.name ?? row.name ?? id })
      return { removed: true as const }
    })
  }

  // --- status, usage, logs, receipts ----------------------------------------

  status(id: string): DoorStatus {
    this.doorRow(id)
    return this.statusOf(id, this.readRecord(id))
  }

  private statusOf(id: string, record: StoredDoorRecord | undefined): DoorStatus {
    const p = doorAgentPaths(this.dataDir, id)
    const dryRun = this.readDryRun(id)
    // A dry run that never ran says nothing about the cell.
    const seal = dryRun && dryRun.result !== 'node-unusable'
      ? { cellSealed: dryRun.result !== 'not-ready', sealCheckedAt: dryRun.at }
      : { cellSealed: null }
    let run: { pid?: unknown; startedAt?: unknown; policyHash?: unknown; reducedProject?: unknown } | undefined
    try { run = JSON.parse(fs.readFileSync(path.join(p.stateDir, 'run.json'), 'utf8')) } catch { /* no run on record */ }
    // The channels the rules on record send to a second cell. Rules that cannot be read send none.
    let fewer = 0
    try { fewer = record === undefined ? 0 : reducedRoomsOf(record.rules).length } catch { fewer = 0 }
    if (!run || typeof run.pid !== 'number' || !this.launcher.alive(run.pid)) {
      return { state: 'stopped', ...seal, rulesInForce: null, startedBy: null, ...(fewer > 0 ? { secondCell: { channels: fewer } } : {}) }
    }
    let rulesInForce = false
    try { rulesInForce = record !== undefined && policyFor(record.rules).hash === run.policyHash } catch { /* rules that cannot be a policy are not in force */ }
    return {
      state: 'running', pid: run.pid,
      ...(typeof run.startedAt === 'string' ? { startedAt: run.startedAt } : {}),
      ...seal, rulesInForce, startedBy: this.startedBy(id, run.pid),
      ...(typeof run.reducedProject === 'string' ? { secondCell: { channels: fewer } } : {}),
    }
  }

  /**
   * Who started the door that runs as `pid`. A supervisor is asked first: one
   * that restarts a door the page started keeps the same start script, and is
   * then the one that starts it again.
   */
  private startedBy(id: string, pid: number): NonNullable<DoorStatus['startedBy']> {
    if (this.launcher.supervisor?.(pid)) return 'supervisor'
    try {
      const started = JSON.parse(fs.readFileSync(doorAgentPaths(this.dataDir, id).startedByPage, 'utf8')) as { pid?: unknown }
      if (started?.pid === pid) return 'page'
    } catch { /* this page started nothing that is on record */ }
    return 'elsewhere'
  }

  usage(id: string): DoorUsage {
    const record = this.stored(id)
    const month = monthOf(this.now())
    return {
      month,
      spentThisMonthUsd: this.spent(id, month),
      budgetMonthlyUsd: rulesProblems(record).length === 0 ? record.rules.budget.monthlyUsd : null,
      costToday: null,
      invocations: null,
    }
  }

  /** The month's figure from the door's ledger. Null when there is no ledger, or it cannot be trusted. */
  private spent(id: string, month: string): number | null {
    try {
      const ledger = JSON.parse(fs.readFileSync(path.join(doorAgentPaths(this.dataDir, id).stateDir, 'spend.json'), 'utf8')) as { schema?: unknown; months?: unknown }
      const months = ledger?.months
      if (ledger?.schema !== 1 || months === null || typeof months !== 'object' || Array.isArray(months)) return null
      const values = Object.values(months as Record<string, unknown>)
      if (!values.every((usd) => typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) return null
      return (months as Record<string, number>)[month] ?? 0
    } catch { return null }
  }

  logs(id: string, lines: number): string {
    this.doorRow(id)
    // Read from the end: a log that has grown for months is not loaded whole.
    return tailLogFile(doorAgentPaths(this.dataDir, id).log, lines)
  }

  /**
   * The door's decisions, newest first, read from the end of the file. A line
   * that is not a receipt is skipped, and only a receipt's own fields are
   * handed on, each as text or a number: a page draws them as they are.
   */
  receipts(id: string, last: number): Receipt[] {
    this.doorRow(id)
    const lines = tailLogFile(path.join(doorAgentPaths(this.dataDir, id).stateDir, 'receipts.jsonl'), 0).split('\n')
    const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
    const out: Receipt[] = []
    for (let i = lines.length - 1; i >= 0 && out.length < last; i--) {
      if (lines[i].trim() === '') continue
      let r: Record<string, unknown>
      try { r = JSON.parse(lines[i]) } catch { continue /* a half-written last line */ }
      const e = r?.event as Record<string, unknown> | null | undefined
      const [ts, verdict, rule, why, kind] = [text(r?.ts), text(r?.verdict), text(r?.rule), text(r?.why), text(e?.kind)]
      if (ts === undefined || verdict === undefined || rule === undefined || why === undefined || kind === undefined || !e) continue
      const event: Record<string, unknown> = { kind }
      for (const key of ['surface', 'room', 'sender', 'messageId', 'turnId']) if (text(e[key]) !== undefined) event[key] = e[key]
      if (typeof e.bytes === 'number') event.bytes = e.bytes
      out.push({
        ts, agentId: text(r.agentId) ?? '', policyHash: text(r.policyHash) ?? '', event, verdict, rule, why,
        ...(text(r.note) !== undefined ? { note: r.note } : {}),
      } as Receipt)
    }
    return out
  }

  /** Everything the agent page shows. Holds the two secret paths, and nothing the files hold. */
  view(id: string): DoorAgentView {
    return this.viewOf(this.record(id))
  }

  private viewOf<R extends StoredDoorRecord>(record: R): DoorAgentView<R> {
    const id = record.id
    const p = doorAgentPaths(this.dataDir, id)
    return {
      record,
      status: this.statusOf(id, record),
      usage: this.usage(id),
      dryRun: this.readDryRun(id),
      problems: { rules: rulesProblems(record), secrets: secretProblems(record, this.repoRoot, isColibriRecord(record) ? this.signInFiles(id) : undefined) },
      supervisor: { command: supervisorCommand(record, { startScript: p.startScript, logPath: p.log }), startScript: p.startScript },
      harness: this.harnessOf(record),
      systemPrompt: this.promptOf(record),
    }
  }

  /**
   * Everything a page shows for an agent on Colibri: what `view` holds for any door agent, and beside
   * it whether someone has signed in as the bot, the command that does, and what the door last wrote
   * down about the room. With the switch off it is refused, as `view` is: the rules are not edited
   * here then, and the sign-in command is not given. An agent on Discord is refused: `view` is for those.
   */
  colibriView(id: string): ColibriAgentView {
    const record = this.stored(id)
    if (!isColibriRecord(record)) throw new DoorError(409, 'This agent is on Discord. It is read with view')
    const off = surfaceProblem(record)
    if (off !== undefined) throw new DoorError(409, off)
    const files = this.signInFiles(id)
    return {
      ...this.viewOf(record),
      colibri: {
        signIn: { stored: colibriSignedIn(files), grantFile: files.grantFile, dpopFile: files.dpopFile, command: this.grantCommand('consent', id) },
        room: colibriRoomView(doorAgentPaths(this.dataDir, id).stateDir),
      },
    }
  }

  /**
   * `colibriView` as a page is given it, with how a sign-in stands. A page signs the bot in and out
   * through the service, so it is given no sign-in command, no path to the grant or its key, and no
   * text of the launcher's: a line of a dry run is its word and what to do next, or one fixed sentence.
   * The supervisor command is given as on a Discord page, and names the start script and the log.
   */
  colibriPage(id: string): Omit<ColibriAgentView, 'colibri' | 'supervisor'> & {
    supervisor: { command: string }
    colibri: { signIn: { stored: boolean }; consent: ColibriConsentView; room: ColibriRoomView | null }
  } {
    const view = this.colibriView(id)
    const place = colibriSecretPlaceProblems(this.signInFiles(id), this.repoRoot)
    return {
      ...view,
      dryRun: view.dryRun ? { ...view.dryRun, lines: colibriPageLines(view.dryRun.lines, { ready: view.dryRun.result === 'ready' }) } : null,
      problems: { rules: view.problems.rules, secrets: colibriPageSecretProblems(view.problems.secrets, place) },
      supervisor: { command: view.supervisor.command },
      colibri: { signIn: { stored: view.colibri.signIn.stored }, consent: this.consentViewOf(id), room: colibriPageRoom(view.colibri.room) },
    }
  }

  /** The launcher's `consent` or `revoke` for an agent on Colibri, on the rendered config and the two files. */
  private grantCommand(command: 'consent' | 'revoke', id: string): string {
    return colibriGrantCommand(command, this.signInFiles(id), { ...this.launcher.command(), configPath: doorAgentPaths(this.dataDir, id).config })
  }

  // --- signing in as the bot, and signing it out (Colibri) ----------------------

  /** The record of an agent on Colibri, where the switch is on. Refused as `colibriView` is. */
  private colibriRecord(id: string): ColibriDoorRecord {
    const record = this.stored(id)
    if (!isColibriRecord(record)) throw new DoorError(409, 'This agent is on Discord. Its bot signs in with a token file, not here')
    const off = surfaceProblem(record)
    if (off !== undefined) throw new DoorError(409, off)
    return record
  }

  private consentUnderWay(id: string): boolean {
    const state = this.consents.get(id)?.state
    return state === 'starting' || state === 'waiting'
  }

  /** While a sign-in is under way its child holds the grant's lock and writes into the agent's folder. */
  private refuseDuringConsent(id: string): void {
    if (this.consentUnderWay(id)) throw new DoorError(409, CONSENT_UNDER_WAY)
  }

  private consentViewOf(id: string): ColibriConsentView {
    const signedIn = colibriSignedIn(this.signInFiles(id))
    const job = this.consents.get(id)
    if (!job) return { state: 'none', signedIn }
    return {
      // A child that has not said anything yet is waited for like one that has.
      state: job.state === 'starting' ? 'waiting' : job.state,
      ...(job.state === 'waiting' && job.url !== undefined ? { url: job.url } : {}),
      ...(job.code !== undefined ? { code: job.code, guidance: job.code === 'bad-address' ? CONSENT_BAD_ADDRESS : CONSENT_GUIDANCE[job.code] } : {}),
      startedAt: job.startedAt,
      ...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {}),
      signedIn,
    }
  }

  /**
   * The account a handle stands for, for the page of an agent on Colibri: the account id and the
   * handle, or a refusal in one sentence. The handle is looked up from here, never by the page, and
   * is taken only if the account names it back; `did:plc` documents are read at the directory this
   * agent's record names. Nothing is saved and nothing is changed. What is typed is checked before
   * anything is asked, and each person may look up only so many in a row. A person is counted by
   * `actorId`, the id of the signed-in account (or the one id the shared operator token has), and
   * never by the name the account shows, which two accounts can share and one can change.
   */
  async colibriLookUp(id: string, typed: unknown, opts: { actorId?: string } = {}): Promise<{ account: string; handle: string }> {
    const record = this.colibriRecord(id)
    if (typeof typed !== 'string' || colibriHandle(typed) === undefined) throw new DoorError(422, LOOK_UP_GUIDANCE['not-a-handle'])
    // A call with no account behind it shares one allowance.
    if (!this.lookUpAllowed(opts.actorId ?? 'unknown')) throw new DoorError(429, LOOK_UP_GUIDANCE['too-many'])
    let found: HandleAnswer
    try { found = await this.lookUpHandle(typed, { plcUrl: record.rules.colibri.plcUrl }) } catch { found = { ok: false, why: 'not-read' } }
    if (!found.ok) throw new DoorError(422, LOOK_UP_GUIDANCE[found.why])
    return { account: found.did, handle: found.handle }
  }

  /** How the sign-in as the bot of an agent on Colibri stands: under way, or how the last one ended. */
  consentState(id: string): ColibriConsentView {
    this.colibriRecord(id)
    return this.consentViewOf(id)
  }

  /**
   * Start a sign-in as the bot: run the launcher's `consent` as a child, and answer once it has
   * given the address of the consent page, or has failed. The child is not detached. It opens the
   * listener on 127.0.0.1, takes the browser's answer, and writes the grant and its key itself:
   * what comes back here is the address and, later, one word. One sign-in at a time per agent, none
   * while its door runs, and none over a sign-in that is stored.
   */
  async consentStart(id: string, opts: ActorOpts = {}): Promise<ColibriConsentView> {
    const record = this.colibriRecord(id)
    return this.exclusive(id, async () => {
      if (this.consentUnderWay(id)) throw new DoorError(409, 'Not started. A sign-in as the bot is already under way for this agent. Finish it in the browser, or cancel it')
      const problems = rulesProblems(record)
      if (problems.length > 0) throw new DoorError(422, 'Not started. Fill in the rules first', problems)
      if (this.statusOf(id, record).state === 'running') throw new DoorError(409, 'Not started. Stop the agent first: its door is running on the sign-in that is stored')
      const files = this.signInFiles(id)
      if (fs.existsSync(files.grantFile)) throw new DoorError(409, 'Not started. A sign-in as the bot is already stored for this agent. Sign the bot out first, then sign in again')
      const misplaced = prepareColibriSecrets(files, this.repoRoot)
      if (misplaced.length > 0) throw new DoorError(422, 'Not started. The sign-in files cannot be kept where Swarm Map keeps its data', misplaced)
      const consent = this.launcher.consent?.bind(this.launcher)
      if (!consent) throw new DoorError(500, 'Not started. This version of Swarm Map cannot sign in as the bot')
      const noNode = this.launcher.nodeProblem()
      if (noNode) throw new DoorError(422, 'Not started. Node cannot be used to run the sign-in', [noNode])
      const p = this.render(record)

      const who = opts.who ?? SYSTEM_ACTOR
      let known: () => void = () => {}
      const firstWord = new Promise<void>((resolve) => { known = resolve })
      let done: () => void = () => {}
      const job: ConsentJob = {
        state: 'starting', startedAt: this.now().toISOString(), who, cancelled: false, overran: false, badAddress: false,
        over: new Promise<void>((resolve) => { done = resolve }),
      }
      this.consents.set(id, job)
      const onEvent = (event: LauncherGrantEvent): void => {
        if (event.event === 'url') {
          // One address, the first, and only while none is known.
          if (job.state !== 'starting' || job.badAddress) return
          if (consentUrlProblem(event.url, { allowLoopback: this.consentSettings.allowLoopbackUrl }) !== undefined) {
            job.badAddress = true
            job.child?.kill('SIGTERM')
            return
          }
          job.url = event.url
          job.state = 'waiting'
          this.audit.append({ who, what: 'door:sign-in', target: record.name, meta: { outcome: 'waiting' } })
          known()
        } else if (event.event === 'stored') job.said = 'stored'
        // The first word of how it ended stands: a grant that was stored stays stored whatever is said after.
        else if (event.event === 'failed' && job.said === undefined) job.said = { failed: event.code }
      }
      let child: GrantChild
      try { child = consent({ configPath: p.config, env: colibriSecretEnv(files), onEvent }) } catch {
        // No child was started, so there is no sign-in to wait for or to cancel.
        this.consents.delete(id)
        throw new DoorError(500, 'Not started. The sign-in could not be run')
      }
      job.child = child
      // An address that was refused before the child was in hand.
      if (job.badAddress) child.kill('SIGTERM')
      const limit = setTimeout(() => { job.overran = true; child.kill('SIGKILL') }, this.consentSettings.waitMs)
      limit.unref?.()
      void child.ended.then(() => {
        clearTimeout(limit)
        this.consentEnded(job, record.name)
        known()
        done()
      })
      // A child that says nothing for too long is ended: there is no address to wait at.
      const slow = setTimeout(() => { if (job.state === 'starting') child.kill('SIGKILL') }, this.consentSettings.startWaitMs)
      try { await firstWord } finally { clearTimeout(slow) }
      return this.consentViewOf(id)
    })
  }

  /** Say how a sign-in ended, from the last word its child gave and from what was done to the child here. */
  private consentEnded(job: ConsentJob, name: string): void {
    const word = (code: string): ConsentFailure => CONSENT_FAILURES.find((w) => w === code) ?? 'failed'
    if (job.said === 'stored') job.state = 'stored'
    else if (job.badAddress) { job.state = 'failed'; job.code = 'bad-address' }
    else if (job.cancelled) job.state = 'cancelled'
    else if (job.overran) { job.state = 'timed-out'; job.code = 'timed-out' }
    else {
      job.code = job.said ? word(job.said.failed) : 'failed'
      job.state = job.code === 'timed-out' ? 'timed-out' : 'failed'
    }
    // The address is of no use once the sign-in has ended, and is not kept.
    delete job.url
    delete job.child
    job.endedAt = this.now().toISOString()
    // The actor the job was handed: whoever started the sign-in, or whoever cancelled it.
    const { who } = job
    this.audit.append({ who, what: 'door:sign-in', target: name, meta: { outcome: job.state, ...(job.code !== undefined ? { code: job.code } : {}) } })
  }

  /**
   * Cancel a sign-in that is under way: the child is told to stop, and this waits until it has
   * ended, so its listener is closed and the lock beside the grant is gone when this answers. A
   * child that does not stop by itself is ended. With no sign-in under way nothing is changed.
   */
  async consentCancel(id: string, opts: ActorOpts = {}): Promise<ColibriConsentView> {
    this.colibriRecord(id)
    const job = this.consents.get(id)
    if (job && this.consentUnderWay(id) && job.child) {
      const child = job.child
      job.cancelled = true
      job.who = opts.who ?? SYSTEM_ACTOR
      child.kill('SIGTERM')
      const hard = setTimeout(() => child.kill('SIGKILL'), this.consentSettings.cancelWaitMs)
      try { await job.over } finally { clearTimeout(hard) }
    }
    return this.consentViewOf(id)
  }

  /**
   * Sign the bot out: run the launcher's `revoke`, which ends the stored grant at the account's
   * server and then removes its file. Refused while the door runs, since the door is using it.
   * Where the stored files are damaged the grant cannot be ended from here, and the answer says
   * that clearing them on this machine is the next step. That is `revokeLocal`, and never done here.
   */
  revoke(id: string, opts: ActorOpts = {}): Promise<ColibriSignOutView> {
    return this.signOut(id, false, opts)
  }

  /**
   * Remove the grant file and the key file from this machine (the launcher's `revoke --local`).
   * Nothing is asked of the server: a grant that was not ended before is still good there, and is
   * ended from the bot account's own settings.
   */
  revokeLocal(id: string, opts: ActorOpts = {}): Promise<ColibriSignOutView> {
    return this.signOut(id, true, opts)
  }

  private async signOut(id: string, local: boolean, opts: ActorOpts): Promise<ColibriSignOutView> {
    const record = this.colibriRecord(id)
    return this.exclusive(id, async () => {
      this.refuseDuringConsent(id)
      if (this.statusOf(id, record).state === 'running') throw new DoorError(409, 'Not signed out. Stop the agent first: its door is running on this sign-in')
      const problems = rulesProblems(record)
      if (problems.length > 0) throw new DoorError(422, 'Not signed out. Fill in the rules first', problems)
      const revoke = this.launcher.revoke?.bind(this.launcher)
      if (!revoke) throw new DoorError(500, 'Not signed out. This version of Swarm Map cannot sign the bot out')
      const noNode = this.launcher.nodeProblem()
      if (noNode) throw new DoorError(422, 'Not signed out. Node cannot be used to run the sign-out', [noNode])
      const p = this.render(record)
      const files = this.signInFiles(id)
      const { events } = await revoke({ configPath: p.config, env: colibriSecretEnv(files), local })
      const last = events[events.length - 1]
      const signedIn = colibriSignedIn(files)
      let view: ColibriSignOutView
      if (last?.event === (local ? 'cleared' : 'revoked')) view = { outcome: local ? 'cleared' : 'revoked', signedIn }
      else {
        const code: RevokeFailure = last?.event === 'failed' ? (REVOKE_FAILURES.find((w) => w === last.code) ?? 'failed') : 'failed'
        view = { outcome: 'failed', code, guidance: REVOKE_GUIDANCE[code], localClearing: !local && (code === 'grant-unreadable' || code === 'key-unreadable'), signedIn }
      }
      this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:sign-out', target: record.name, meta: { outcome: view.outcome, ...(view.outcome === 'failed' ? { code: view.code } : {}) } })
      return view
    })
  }

  private promptOf(record: StoredDoorRecord): string | null {
    if (rulesProblems(record).length > 0) return null
    const rules = { ...record.rules, agentId: record.name }
    const { config } = isColibriRecord(record) ? parseConfig(rules, { colibri: true }) : parseConfig(rules)
    return config ? systemPromptFor(config) : null
  }

  // --- memory -----------------------------------------------------------------

  /**
   * The door's notes, read with the redactor: something secret-shaped that reached a file is never
   * shown. The page never sees a secret file either: the redactor here knows the patterns, not the keys.
   */
  private notesStore(id: string): MemoryStore {
    return createMemoryStore({ dir: doorAgentPaths(this.dataDir, id).memory, sanitizer: createSanitizer() })
  }

  memory(id: string): DoorMemoryView {
    const record = this.stored(id)
    const p = doorAgentPaths(this.dataDir, id)
    let scratch: DoorMemoryView['scratch'] = null
    try {
      const st = fs.statSync(p.keptScratch)
      scratch = { kept: record.rules.tools?.keepScratch === true, bytes: st.size, savedAt: st.mtime.toISOString() }
    } catch { /* nothing kept */ }
    return {
      notes: record.rules.memory?.notes === true,
      rooms: this.notesStore(id).rooms(),
      limits: { noteChars: MEMORY_LIMITS.noteChars, fileBytes: MEMORY_LIMITS.fileBytes },
      scratch,
      running: this.statusOf(id, record).state === 'running',
    }
  }

  /** Replace one room's notes with what was written on the page. Checked as the door checks a note: size, and no secret. */
  saveMemory(id: string, input: { room: unknown; files: unknown }, opts: ActorOpts = {}): DoorMemoryView {
    const record = this.changeable(id)
    const store = this.notesStore(id)
    const known = store.rooms().map((r) => r.key)
    if (typeof input.room !== 'string' || !known.includes(input.room)) throw new DoorError(404, 'No notes are kept for that room')
    const files = input.files
    if (files === null || typeof files !== 'object' || Array.isArray(files)) throw new DoorError(422, 'Not saved. The notes were refused', ['files: must be an object'])
    const problems = store.replace(input.room, files as Partial<Record<MemoryFile, string>>)
    if (problems.length > 0) throw new DoorError(422, 'Not saved. The notes were refused', problems)
    this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:memory-edit', target: record.name })
    return this.memory(id)
  }

  /** Remove one room's notes, or all of them. A running door reads its notes for every turn, so this counts at once. */
  wipeMemory(id: string, room?: unknown, opts: ActorOpts = {}): DoorMemoryView {
    const record = this.changeable(id)
    const store = this.notesStore(id)
    if (room !== undefined) {
      if (typeof room !== 'string' || !store.rooms().some((r) => r.key === room)) throw new DoorError(404, 'No notes are kept for that room')
      store.wipe(room)
    } else {
      store.wipe()
    }
    this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:memory-wipe', target: record.name, meta: { scope: room === undefined ? 'all' : 'room' } })
    return this.memory(id)
  }

  /**
   * Remove a kept scratch folder. Only while the agent is stopped: a running agent's folder is kept
   * again when it stops, so a wipe then would not be a wipe.
   */
  wipeScratch(id: string, opts: ActorOpts = {}): DoorMemoryView {
    const record = this.changeable(id)
    if (this.statusOf(id, record).state === 'running') throw new DoorError(409, 'Stop the agent first. Its scratch folder is kept again when it stops, so wiping it now would not empty it')
    fs.rmSync(doorAgentPaths(this.dataDir, id).keptScratch, { force: true })
    fs.rmSync(doorAgentPaths(this.dataDir, id).keptScratchRules, { force: true })
    this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:scratch-wipe', target: record.name })
    return this.memory(id)
  }

  /** What the Memory tab's wipe buttons ask for: one room's notes, every room's, or the kept scratch folder. */
  wipe(id: string, what: { room: string | null; all: string | null }, opts: ActorOpts = {}): DoorMemoryView {
    if (what.room !== null) return this.wipeMemory(id, what.room, opts)
    if (what.all === 'notes') return this.wipeMemory(id, undefined, opts)
    if (what.all === 'scratch') return this.wipeScratch(id, opts)
    this.changeable(id)
    throw new DoorError(400, 'Say what to wipe: ?room=<key>, ?all=notes or ?all=scratch')
  }

  /** Every room's notes as one Markdown file, redacted, for the Download button. */
  memoryMarkdown(id: string): { name: string; text: string } {
    const record = this.stored(id)
    const rooms = this.notesStore(id).rooms()
    const lines = [`# Notes kept by the door for ${record.name}`, '', `Downloaded ${this.now().toISOString()}. Secret-shaped text is redacted.`]
    for (const room of rooms) {
      lines.push('', `## Room ${room.key}`)
      for (const f of MEMORY_FILES) {
        lines.push('', `### ${MEMORY_HEADINGS[f]}`, '', room.files[f].trim() || '(none)')
      }
      lines.push('', '### Who asked to be remembered, and when', '', room.consent.map((c) => `- [${c.id}] ${c.display}: ${c.askedAt}`).join('\n') || '(nobody)')
    }
    if (rooms.length === 0) lines.push('', 'No notes are kept.')
    return { name: `${record.name}-notes.md`, text: lines.join('\n') + '\n' }
  }

  private harnessOf(record: StoredDoorRecord): DoorAgentView['harness'] {
    const { label, version, oneRoomOnly, limits } = harnessFacts(record.runtime)
    return { runtime: record.runtime, label, version, oneRoomOnly, limits }
  }

  // --- start, stop, save ------------------------------------------------------

  /**
   * Dry-run the record's rules, and start the door only if the dry run ends ready. When a supervisor
   * has an app for this agent, running or stopped, it is asked to start it: a door the page started
   * beside it would be a second door, and one the supervisor does not watch.
   */
  async start(id: string, opts: ActorOpts = {}): Promise<DoorStarted> {
    const record = this.stored(id)
    return this.exclusive(id, async () => {
      // An agent on Colibri is started only where the switch is on.
      const off = surfaceProblem(record)
      if (off !== undefined) throw new DoorError(409, `Not started. ${off}`)
      this.refuseDuringConsent(id)
      const problems = rulesProblems(record)
      if (problems.length > 0) throw new DoorError(422, 'Not started. Fill in the rules first', problems)
      if (this.statusOf(id, record).state === 'running') throw new DoorError(409, 'This agent is already running')
      // The launcher checks the two files again, and what they hold. This is the cheap refusal, before a dry run.
      // The folder for the grant and its key is made here if it is gone, so that the consent command has where to write.
      if (isColibriRecord(record)) prepareColibriSecrets(this.signInFiles(id), this.repoRoot)
      const misplaced = this.secretProblemsOf(record)
      // Nobody has signed in as the bot yet: said on its own, before anything is run.
      if (misplaced.includes(SIGN_IN_FIRST)) throw new DoorError(422, 'Not started. Sign in as the bot first', misplaced)
      if (misplaced.length > 0) throw new DoorError(422, 'Not started. The secret files are not in place', misplaced)
      const p = this.render(record)
      const app = this.supervisedApp(record, undefined, 'Not started')
      await this.dryRunOrRefuse(record, p.config, 'Not started')
      const started = await this.bringUp(record, app)
      this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:start', target: record.name, meta: { by: started.by } })
      return started
    })
  }

  async stop(id: string, opts: ActorOpts = {}): Promise<void> {
    const record = this.stored(id)
    return this.exclusive(id, async () => {
      // A draft has never been started: its rules are not ones the launcher will read.
      if (rulesProblems(record).length > 0) return
      await this.stopDoor(record)
      this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:stop', target: record.name })
    })
  }

  /**
   * Save an edit of the rules and apply it. On a stopped door the record is
   * stored and the files are rendered. On a running door the new rules are
   * dry-run first: only if that ends ready is anything stored, and then the
   * door is stopped and started on the new rules. A door that cannot be
   * stopped keeps its old rules, so nothing is stored: the record never says
   * something else than the door that is running.
   */
  async saveRules(id: string, input: { rules: unknown; secrets: unknown; version: unknown }, opts: ActorOpts = {}): Promise<{ record: StoredDoorRecord; applied: 'stored' } | ({ record: StoredDoorRecord; applied: 'restarted' } & DoorStarted)> {
    const current = this.stored(id)
    return this.exclusive(id, async () => {
      const off = surfaceProblem(current)
      if (off !== undefined) throw new DoorError(409, `Not saved. ${off}`)
      const checked = checkRecordInput(current, input)
      if (checked.errors.length > 0) throw new DoorError(422, 'Not saved. The rules were refused', checked.errors)
      if (input.version !== current.version) {
        throw new DoorError(409, 'Not saved. The rules were changed somewhere else since this page loaded. Reload and try again')
      }
      // The child of a sign-in has read the config and holds the grant's lock: the rules stay as they are until it has ended.
      if (this.consentUnderWay(id)) throw new DoorError(409, 'Not saved. A sign-in as the bot is under way for this agent. Finish it in the browser, or cancel it, then save again')
      // A grant is for one account in one room, and it is used and ended at the server that the account
      // directory names for that account. One that is stored would be left behind by a change of any of
      // the three, good at the old server. Nothing else in the rules decides where a grant goes.
      if (isColibriRecord(current) && fs.existsSync(this.signInFiles(id).grantFile)) {
        const [was, next] = [current.rules.colibri, (checked.rules as ColibriDoorRecord['rules']).colibri]
        if (was.did !== next.did || was.space !== next.space || was.plcUrl !== next.plcUrl) {
          throw new DoorError(409, 'Not saved. The stored sign-in was given by the bot account for the channel on record, and would not fit the new one. Sign the bot out first, then save again')
        }
      }
      // The check held the rules to the record's own surface, so what is stored is a record of the same kind.
      const next = { ...current, rules: checked.rules!, secrets: checked.secrets!, version: current.version + 1, updatedAt: this.now().toISOString() } as StoredDoorRecord
      const status = this.statusOf(id, current)
      const running = status.state === 'running'
      const p = doorAgentPaths(this.dataDir, id)
      let app: SupervisedApp | null = null
      if (running) {
        const misplaced = this.secretProblemsOf(next)
        if (misplaced.length > 0) throw new DoorError(422, 'Not saved. The door keeps running on the rules it had. The secret files are not in place', misplaced)
        // Who brings the door back is settled before anything is stopped. A door under a supervisor is
        // started again by it; one that cannot be asked is not stopped at all.
        app = this.supervisedApp(current, status.pid, 'Not saved. The door keeps running on the rules it had')
        fs.writeFileSync(p.candidateConfig, renderConfig(next), { mode: 0o600 })
        try { await this.dryRunOrRefuse(next, p.candidateConfig, 'Not saved. The door keeps running on the rules it had') } finally { fs.rmSync(p.candidateConfig, { force: true }) }
        try { await this.stopDoor(current) } catch {
          // The stop may have ended the door all the same. Then it is started again on the rules it had,
          // which are still the ones on record and on disk, so a failed save never leaves it down.
          const back = this.statusOf(id, current).state === 'running' ? 'It is still running on the rules it had' : await this.bringUp(current, app).then(
            () => 'It was started again on the rules it had',
            (err) => `It stopped, and could not be started again: ${err instanceof Error ? err.message : 'unknown error'}`,
          )
          throw new DoorError(500, `Not saved. The door could not be stopped cleanly, so the rules on record are unchanged. ${back}. ${isColibriRecord(current) ? COLIBRI_STOP_SAYS_MORE : "The Logs tab and the launcher's `stop` command say more"}`)
        }
      }
      this.writeRecord(next)
      this.render(next)
      if (isColibriRecord(next)) prepareColibriSecrets(this.signInFiles(id), this.repoRoot)
      this.audit.append({ who: opts.who ?? SYSTEM_ACTOR, what: 'door:rules', target: next.name, meta: { version: next.version, policy: policyFor(next.rules).hash.slice(0, 12) } })
      if (!running) return { record: next, applied: 'stored' as const }
      let started: DoorStarted
      try {
        started = await this.bringUp(next, app)
      } catch (err) {
        const again = app ? ` Run \`pm2 restart ${app.name}\` to try again.` : ''
        throw new DoorError(500, `The rules were saved, but the door did not come back up: ${err instanceof Error ? err.message : 'unknown error'}.${again}`)
      }
      return { record: next, applied: 'restarted' as const, ...started }
    })
  }

  // --- the pieces -------------------------------------------------------------

  private async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new DoorError(409, 'Another change to this agent is still running. Try again when it has finished')
    this.busy.add(id)
    try { return await work() } finally { this.busy.delete(id) }
  }

  /** Why the record's secret files cannot be used, with the place of its sign-in files where it is on Colibri. */
  private secretProblemsOf(record: StoredDoorRecord): string[] {
    return secretProblems(record, this.repoRoot, isColibriRecord(record) ? this.signInFiles(record.id) : undefined)
  }

  private writeRecord(record: StoredDoorRecord): void {
    const p = doorAgentPaths(this.dataDir, record.id)
    fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(p.dir, 0o700)
    this.writeFile(p.record, JSON.stringify(record, null, 2) + '\n', 0o600)
  }

  private writeFile(file: string, content: string, mode: number): void {
    fs.writeFileSync(file, content, { mode })
    fs.chmodSync(file, mode)
  }

  /** Write the launcher's config and the start script from the record, over whatever is there. */
  private render(record: StoredDoorRecord): ReturnType<typeof doorAgentPaths> {
    const p = doorAgentPaths(this.dataDir, record.id)
    this.writeFile(p.config, renderConfig(record), 0o600)
    this.writeFile(p.startScript, renderStartScript(record, {
      ...this.launcher.command(), configPath: p.config, stateDir: p.stateDir,
      ...(isColibriRecord(record) ? { colibri: this.signInFiles(record.id) } : {}),
    }), 0o700)
    return p
  }

  private readDryRun(id: string): DryRunRecord | null {
    try {
      const d = JSON.parse(fs.readFileSync(doorAgentPaths(this.dataDir, id).dryRun, 'utf8')) as DryRunRecord
      return typeof d?.at === 'string' && ['ready', 'secrets-missing', 'not-ready', 'node-unusable'].includes(d.result) && Array.isArray(d.lines) ? d : null
    } catch { return null }
  }

  /** Run the dry run on a config, keep its result, and refuse unless it ended ready. */
  private async dryRunOrRefuse(record: StoredDoorRecord, configPath: string, refusedAs: string): Promise<void> {
    const p = doorAgentPaths(this.dataDir, record.id)
    // The start script names a Node by path. If that Node is gone or too old the door would
    // only crash, so say so here, where the page shows it, before anything is run or stopped.
    const noNode = this.launcher.nodeProblem()
    if (noNode) {
      this.writeFile(p.dryRun, JSON.stringify({ at: this.now().toISOString(), result: 'node-unusable', lines: [`FAIL  ${noNode}`] } satisfies DryRunRecord, null, 2) + '\n', 0o600)
      throw new DoorError(422, `${refusedAs}. Node cannot be used to run the door`, [noNode])
    }
    const { code, output } = await this.launcher.dryRun({
      configPath,
      env: {
        // An agent on Colibri has no bot token: the grant file and its key file are named in its place.
        ...(isColibriRecord(record) ? colibriSecretEnv(this.signInFiles(record.id)) : { SMLAB_DISCORD_TOKEN_FILE: record.secrets.discordTokenFile }),
        SMLAB_MODEL_KEY_FILE: record.secrets.modelKeyFile, SMLAB_STATE_DIR: p.stateDir,
        // As the start script hands it over: with search on, the dry run checks the search key's file too.
        ...(record.secrets.searchKeyFile ? { [SEARCH_KEY_FILE_ENV]: record.secrets.searchKeyFile } : {}),
      },
    })
    const lines = output.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('FAIL') || l.startsWith('RESULT:') || l.startsWith('config: refused'))
    // Exit code 3 is the launcher's "sealed, but the secret files are not in place".
    const result: DryRunRecord['result'] = code === 0 && output.includes(READY_LINE) ? 'ready' : code === 3 ? 'secrets-missing' : 'not-ready'
    this.writeFile(p.dryRun, JSON.stringify({ at: this.now().toISOString(), result, lines } satisfies DryRunRecord, null, 2) + '\n', 0o600)
    if (result !== 'ready') {
      // A line of a Colibri dry run can end with the launcher's word for what is wrong. What to do about it is said after the lines.
      const advice = isColibriRecord(record) ? colibriCodesIn(lines).map((code) => COLIBRI_GUIDANCE[code]) : []
      throw new DoorError(422, `${refusedAs}. The dry run did not end "ready to start"`, lines.length > 0 ? [...lines, ...advice] : ['The dry run did not finish'])
    }
  }

  /**
   * The supervisor app that runs this agent's door, or null. A supervisor that is there but cannot be
   * asked refuses the change, as does a door whose parent is pm2 when pm2 lists no app for it: restarting
   * either around the supervisor could leave two doors, or one that nothing watches.
   */
  private supervisedApp(record: StoredDoorRecord, pid: number | undefined, refusedAs: string): SupervisedApp | null {
    const startScript = doorAgentPaths(this.dataDir, record.id).startScript
    const found = this.launcher.supervisedBy?.({ startScript, pid }) ?? null
    if (found !== null && 'unknown' in found) throw new DoorError(409, `${refusedAs}. ${found.unknown}`)
    if (found === null && pid !== undefined && this.launcher.supervisor?.(pid)) {
      throw new DoorError(409, `${refusedAs}. The door runs under pm2, but pm2 lists no app for it, so it cannot be restarted through pm2. Stop it with pm2, then use Start here`)
    }
    return found
  }

  /** Start the door: through its supervisor app when it has one, else as this page's own background process. */
  private async bringUp(record: StoredDoorRecord, app: SupervisedApp | null): Promise<DoorStarted> {
    if (!app) {
      await this.startDoor(record)
      return { by: 'page' }
    }
    const p = doorAgentPaths(this.dataDir, record.id)
    fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o700 })
    // The page did not start this one.
    fs.rmSync(p.startedByPage, { force: true })
    if (!this.launcher.restartSupervised) throw new Error('this launcher cannot ask a supervisor to restart a door')
    await this.launcher.restartSupervised(app, { stateDir: p.stateDir })
    return { by: 'supervisor', supervisor: app.name }
  }

  private async startDoor(record: StoredDoorRecord): Promise<void> {
    const p = doorAgentPaths(this.dataDir, record.id)
    fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o700 })
    fs.rmSync(p.startedByPage, { force: true })
    await this.launcher.start({ startScript: p.startScript, logPath: p.log, stateDir: p.stateDir })
    // Which process this page started, so the page can tell it from one a supervisor started later.
    try {
      const run = JSON.parse(fs.readFileSync(path.join(p.stateDir, 'run.json'), 'utf8')) as { pid?: unknown }
      if (typeof run.pid === 'number') this.writeFile(p.startedByPage, JSON.stringify({ pid: run.pid, at: this.now().toISOString() }) + '\n', 0o600)
    } catch { /* no run on record: the status says stopped */ }
  }

  private async stopDoor(record: StoredDoorRecord): Promise<void> {
    const p = doorAgentPaths(this.dataDir, record.id)
    if (!fs.existsSync(p.config)) this.render(record)
    const { ok } = await this.launcher.stop({ configPath: p.config, stateDir: p.stateDir })
    if (!ok) throw new DoorError(500, `The door could not be stopped cleanly. ${isColibriRecord(record) ? COLIBRI_STOP_SAYS_MORE : "The Logs tab and the launcher's `stop` command say more"}`)
    // Nothing this page started is running any more.
    fs.rmSync(p.startedByPage, { force: true })
  }
}
