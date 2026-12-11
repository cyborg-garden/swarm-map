// What an agent on Colibri keeps between runs, and the two commands that get
// and end its sign-in grant. A start (surfaces.ts) opens the stores made here.
//
// Two secrets, each in a file the environment points at, as for the Discord
// token (secrets.ts): the grant, and the private key the grant is bound to.
//   - The grant changes at every sign-in and is good for one. Its store writes
//     the new one in one step (a temp file beside it, then a rename), so a
//     crash leaves the old grant or the new one and never part of either. One
//     process at a time holds the store: a lock file beside the grant names
//     its pid, and a second process is refused. The lock is looked at again
//     each time the grant is read to be used.
//   - The key is written once, when consent is given, and never again. Its
//     file also names the client the grant was issued to, which is no secret:
//     a grant signs in, and is ended, under that name and no other.
// Two files that are no secret, in the run's state folder: the connector's
// cursor, so that nothing is delivered twice across a restart, and what the
// connector knows of the room, for `status` to print from another process.
//
// The folder that holds the two secret files must be this user's own and
// writable by nobody else. Every file made here is made new, under a name
// nobody can guess, and no link is followed to make it.
//
// No grant or key is put in a log line or an error.
import { randomBytes, type JsonWebKey } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'
import { ConsentFailed, consentClientId, consentFailureOf, endGrant, obtainConsent, unnamedScopeClientId, type ConsentFailure, type ConsentOptions } from '../../door/connectors/colibri-consent.ts'
import type { ColibriCursor, ColibriCursorStore, ColibriStatus } from '../../door/connectors/colibri.ts'
import { writeFileAtomic } from '../../services/atomic-file.ts'
import type { ColibriLabConfig } from './config.ts'
import { readSecretFile, secretFilePlaceProblem, secretFileProblem, secretFileWriteProblem, secretFolderProblem } from './secrets.ts'

/** The file that holds the grant. It is rewritten at every sign-in. */
export const GRANT_FILE_ENV = 'SMLAB_COLIBRI_GRANT_FILE'
/** The file that holds the private key the grant is bound to, as a JWK on one line. */
export const DPOP_FILE_ENV = 'SMLAB_COLIBRI_DPOP_FILE'

type Env = Record<string, string | undefined>
const oneLine = (secret: string): boolean => secret.length >= 8 && !/\s/.test(secret)

// ---- Files made new ----

/** Make a file that is not there yet, and follow no link to do it. Throws if anything is at that name. */
export function writeNew(file: string, text: string): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
}
/** A name beside `file` that nobody can guess, for a file that is moved into place once it is whole. */
const beside = (file: string): string => `${file}.${randomBytes(8).toString('hex')}.tmp`
/** What a file holds, following no link. Undefined when nothing is there; empty when it cannot be read. */
function readNoFollow(file: string): string | undefined {
  let fd: number
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW) } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : ''
  }
  try { return readFileSync(fd, 'utf8') } catch { return '' } finally { closeSync(fd) }
}

// ---- The lock ----

const heldHere = new Set<string>()
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/**
 * Make the lock file with its text already in it, in one step: the text goes to a file of its own
 * and that file is linked to the lock's name, so the lock is never there and empty. False when a
 * lock is already there.
 */
function place(lock: string, text: string): boolean {
  const tmp = beside(lock)
  writeNew(tmp, text)
  try { linkSync(tmp, lock); return true } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  } finally { unlinkSync(tmp) }
}

/**
 * Look at a lock that is there. Returns when it was left by a process that is gone, or when it is
 * gone itself. Throws when a live process holds it, and when it does not say who holds it: a lock
 * that cannot be read is taken to be held.
 */
function mustBeStale(lock: string): void {
  const text = readNoFollow(lock)
  if (text === undefined) return
  if (!/^[1-9]\d{0,9}\n?$/.test(text)) {
    throw new Error(`the lock beside the Colibri grant does not name a process, so it cannot be told whether one is using the grant. If no agent is running, remove ${lock} and run this again`)
  }
  const holder = Number(text)
  // This process's own pid on a lock it does not hold was left by an earlier process of the same number.
  if (holder !== process.pid && pidAlive(holder)) {
    throw new Error(`the Colibri grant is in use by another process (pid ${holder}). A grant is good for one sign-in, so two processes cannot share it. Stop that one first; if it is not an agent, remove ${lock}`)
  }
}

/**
 * Remove what a crash left of a lock being made: the temp file its text was written to. Only one
 * that names this process's own number, which nothing running uses once the lock is in hand, or a
 * process that is gone. One that a live process is making its lock from is left alone.
 */
function sweepLockTemps(lock: string): void {
  const dir = path.dirname(lock)
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.startsWith(`${path.basename(lock)}.`) || !name.endsWith('.tmp')) continue
    const text = readNoFollow(path.join(dir, name))
    if (text === undefined || !/^[1-9]\d{0,9}\n?$/.test(text)) continue
    const pid = Number(text)
    if (pid === process.pid || !pidAlive(pid)) { try { unlinkSync(path.join(dir, name)) } catch { /* gone */ } }
  }
}

export interface GrantLock {
  /** Throws unless the lock is still this process's. Called before the grant is spent. */
  confirm(): void
  release(): void
}

/**
 * Take the lock beside the grant file, or throw with a plain reason. The lock is a file that holds
 * this process's pid, made in one step and only where none is. One left by a process that is gone
 * is cleared by one process at a time, under a second lock of the same kind, after a second look.
 */
export function lockGrant(file: string): GrantLock {
  const lock = `${file}.lock`
  const mine = `${process.pid}\n`
  if (heldHere.has(lock)) throw new Error('the Colibri grant is already in use by this process')
  if (!place(lock, mine)) {
    mustBeStale(lock)
    const clearing = `${lock}.takeover`
    if (!place(clearing, mine)) throw new Error(`another process is clearing a lock left beside the Colibri grant. Run this again; if it says the same and no agent is running, remove ${clearing}`)
    try {
      // Looked at once more, with the right to clear it in hand: whoever took it meanwhile keeps it.
      mustBeStale(lock)
      rmSync(lock, { force: true })
      if (!place(lock, mine)) throw new Error('the Colibri grant was taken by another process that started at the same moment')
    } finally { try { rmSync(clearing, { force: true }) } catch { /* said by name to whoever runs this next */ } }
  }
  const confirm = (): void => {
    if (readNoFollow(lock) !== mine) throw new Error(`the lock beside the Colibri grant is no longer this process's: another process has taken the grant. This one does not use it`)
  }
  confirm()
  heldHere.add(lock)
  sweepLockTemps(lock)
  return {
    confirm,
    release() {
      heldHere.delete(lock)
      try { if (readNoFollow(lock) === mine) rmSync(lock, { force: true }) } catch { /* left behind: the next start sees a lock whose process is gone */ }
    },
  }
}

// ---- The grant ----

export interface GrantStore {
  /**
   * The grant in the file now, read to be used. Throws, without the value, if the file cannot be
   * used, or if the lock is no longer this process's: a grant is not spent by a process that may
   * not be the only one.
   */
  read(): string
  /** Put a new grant in place of the old one, in one step. The key file is not touched. */
  rotate(grant: string): void
  /** Let go of the lock. */
  close(): void
}

/**
 * Open the grant file for one process. Throws when another live process holds it. `hold` is told
 * of every grant this store reads or writes, before it is used, so that whoever keeps secrets out
 * of logs knows the newest one.
 */
export function openGrantStore(o: { env: Env; repoRoot: string; hold?: (secret: string) => void; log?: (line: string) => void }): GrantStore {
  const problem = secretFolderProblem(GRANT_FILE_ENV, o.env) ?? grantFileProblem(o.env, o.repoRoot)
  if (problem) throw new Error(problem)
  const file = o.env[GRANT_FILE_ENV] as string
  const lock = lockGrant(file)
  // A write that a crash cut short left its temp file behind, with a grant in it. With the lock in hand, none is in use.
  const left = readdirSync(path.dirname(file)).filter((name) => name.startsWith(`.${path.basename(file)}.`) && name.endsWith('.tmp'))
  for (const name of left) { try { unlinkSync(path.join(path.dirname(file), name)) } catch { /* gone */ } }
  if (left.length > 0) o.log?.(`colibri: removed ${left.length} unfinished write(s) of the grant file; the grant in the file is the one in use`)
  return {
    read() {
      lock.confirm()
      const grant = readSecretFile(GRANT_FILE_ENV, o.env, o.repoRoot)
      o.hold?.(grant)
      return grant
    },
    rotate(grant) {
      // Known as a secret before anything else happens to it.
      o.hold?.(grant)
      if (!oneLine(grant)) throw new Error('colibri: the new grant is not one secret on one line, and was not stored')
      const misplaced = secretFileWriteProblem(GRANT_FILE_ENV, o.env, o.repoRoot)
      if (misplaced) throw new Error(`colibri: the new grant was not stored: ${misplaced}`)
      writeFileAtomic(file, `${grant}\n`, { mode: 0o600 })
      o.log?.('colibri: the grant was replaced by the one the last sign-in brought')
    },
    close: () => lock.release(),
  }
}

/**
 * Why the grant file cannot be used, or undefined if it can. A file that is there and does not
 * hold one grant cannot be ended from here either, so the line says what clears it.
 */
export function grantFileProblem(env: Env, repoRoot: string): string | undefined {
  const problem = secretFileProblem(GRANT_FILE_ENV, env, repoRoot)
  return problem?.endsWith('does not hold one secret on one line')
    ? `${problem}, so the grant in it can be neither used nor ended from here. End it from the account's own settings (remove this app's access), then run revoke --local to remove the local files, and consent again`
    : problem
}

/** What the key file holds: the key, and the client the grant was issued to where the file names it. */
function readKeyFile(env: Env, repoRoot: string): { key: JsonWebKey; clientId?: string } {
  const text = readSecretFile(DPOP_FILE_ENV, env, repoRoot)
  let jwk: unknown
  try { jwk = JSON.parse(text) } catch { jwk = undefined }
  const k = jwk as (JsonWebKey & { client_id?: unknown }) | undefined
  if (!k || typeof k !== 'object' || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.d !== 'string') throw new Error(`${DPOP_FILE_ENV} points at a file that does not hold a P-256 key`)
  const { client_id: clientId, ...key } = k
  return { key, ...(typeof clientId === 'string' ? { clientId } : {}) }
}

/** The key the grant is bound to, from its file. Throws, without the value, if the file cannot be used. */
export function readDpopKey(env: Env, repoRoot: string): JsonWebKey {
  return readKeyFile(env, repoRoot).key
}

/**
 * The client the stored grant was issued to. The key file names it; one that names none holds a
 * grant for the room with no action named.
 */
export function storedClientId(env: Env, repoRoot: string, space: string): string {
  return readKeyFile(env, repoRoot).clientId ?? unnamedScopeClientId(space)
}

/**
 * Why the stored grant is not one a start signs in with, or undefined when it is: it was issued to
 * another client than this config makes, which a server refuses. The client's name follows from the
 * room and from what is asked for in it.
 */
export function storedGrantProblem(env: Env, repoRoot: string, space: string): string | undefined {
  if (storedClientId(env, repoRoot, space) === consentClientId(space)) return undefined
  return 'the stored Colibri grant was given for something other than this config asks for: another room, more in the room than the agent does (to read it, and to make and remove its own messages and reactions), or more of the members space than its member records. It is not used. Run consent --replace to end it and get a new one'
}

// ---- The cursor ----

export const cursorFile = (stateDir: string): string => path.join(stateDir, 'colibri-cursor.json')

/**
 * The connector's cursor, kept as JSON in the run's state folder. A file that is missing or cannot
 * be read is no cursor: the connector starts as on a first connect, and one line says so.
 */
export function createCursorStore(stateDir: string, log: (line: string) => void = () => {}): ColibriCursorStore {
  const file = cursorFile(stateDir)
  return {
    load() {
      let text: string
      try { text = readFileSync(file, 'utf8') } catch {
        log('colibri: no cursor is stored; starting as on a first connect')
        return undefined
      }
      try {
        const v = JSON.parse(text) as ColibriCursor | null
        if (v !== null && typeof v === 'object' && typeof v.space === 'string' && v.revs !== null && typeof v.revs === 'object' && Array.isArray(v.known) && Array.isArray(v.reactions)) return v
      } catch { /* not JSON */ }
      log('colibri: the stored cursor could not be read; starting as on a first connect')
      return undefined
    },
    save(cursor) {
      // Written beside the file and moved into place, so a crash never leaves half a cursor.
      const tmp = beside(file)
      writeNew(tmp, JSON.stringify(cursor) + '\n')
      try { renameSync(tmp, file) } catch (err) { rmSync(tmp, { force: true }); throw err }
    },
  }
}

// ---- What the connector knows, for `status` ----

export const surfaceStatusFile = (stateDir: string): string => path.join(stateDir, 'surface-status.json')

/**
 * Why a start on Colibri was refused, as one word that stays the same when the sentence beside it
 * is reworded. A program reads the word: from the status file (`refused`), or from the `code=` at
 * the end of the line the command prints. Every refusal of a Colibri start has one.
 */
export const START_REFUSALS = [
  /** The grant file or the key file is not there: nobody has signed in as the agent yet. */
  'no-grant',
  /** One of the two files, or the folder that holds them, is not a fit place for a secret. */
  'secret-files',
  /** The key file cannot be read as a key. */
  'key-unreadable',
  /** The stored grant was issued to another client than this config makes: another room, or an older name. */
  'old-client',
  /** Another process holds the grant, or a lock beside it cannot be read. */
  'locked',
  /** The account's server refused the sign-in: the grant is spent, ended, or another account's. */
  'sign-in-refused',
  /** The session the sign-in brought is not one the agent can run on: its scope is wider, narrower or unbound. */
  'scope',
  /** The sign-in or the first read of the room failed for another reason, as a server that does not answer. */
  'sign-in-failed',
  /** The connector stopped, or the start was stopped, before the room was judged. */
  'stopped-early',
  /** A tool waits for an admin, the room does not list the agent as a writer, and the start posted nothing for that: `colibri.announce` is false. */
  'no-first-line',
  /** A tool waits for an admin, and the room does not list the agent as a writer though the start tried: its one line was refused, or was posted and the room still does not list it. */
  'not-listed',
  /** A tool waits for an admin, and no admin can be heard. */
  'no-approver-heard',
  /** A tool waits for an admin, and the member records were not read to their end. */
  'members-unread',
  /** Anything else that ended the start once the surface was being made. */
  'failed',
] as const
export type StartRefusal = (typeof START_REFUSALS)[number]

/** What a start on Colibri warned of and went on, each as one word. The same findings as the refusals, where no tool waits for an admin, and three that never refuse. `warn-no-first-line` and `warn-not-listed` are told apart as the two refusals are. */
export const START_WARNINGS = ['warn-no-first-line', 'warn-not-listed', 'warn-no-approver-heard', 'warn-members-unread', 'warn-approvers-unheard', 'warn-roles-withheld', 'warn-members-stale'] as const
export type StartWarning = (typeof START_WARNINGS)[number]

/** A start on Colibri that was refused, with its word. The message is the sentence, as before. */
export class StartRefused extends Error {
  readonly code: StartRefusal
  constructor(code: StartRefusal, message: string) {
    super(message)
    this.name = 'StartRefused'
    this.code = code
  }
}

/** The word a refused start carries, where it carries one. */
export const refusalOf = (err: unknown): StartRefusal | undefined =>
  err instanceof StartRefused ? err.code : undefined

/** A line with its word at the end, as `code=<word>`: what a program reads from a log. */
export const withCode = (line: string, code: StartRefusal | StartWarning): string => `${line} code=${code}`

/**
 * What a running connector knows of its room, as `status` prints it: counts and reasons. It names
 * no account, as the rest of what `status` prints names none.
 */
export interface SurfaceStatus {
  surface: 'colibri'
  /** When this was written. */
  at: string
  state: ColibriStatus['state']
  why?: string
  /** Whether the room lists the agent as a writer. While it does not, no request it posts can be answered. */
  listed: boolean
  dropped: ColibriStatus['dropped']
  /** How many writers' repos are being read whole. */
  resync: number
  /** Absent while the member records have not been read to their end. The two reasons are counted over the members the connector names, fifty at most. */
  unheard?: { count: number; mayAnswer: number; notListed: number; noKey: number; unreachable: number; partial?: true; stale?: true }
  /** Present when this start posted its one line as the agent, because the room did not list it. */
  announced?: true
  /** How many posts and reactions of the agent's the room did not take, when any. */
  failedPosts?: number
  /** Present, and false, when the newest grant could not be written to its file. */
  grantStored?: false
  /** Present when the start this file is from was refused: why, as one word (START_REFUSALS). */
  refused?: StartRefusal
  /** What the start warned of and went on, each as one word (START_WARNINGS). Absent when it warned of nothing. */
  warned?: StartWarning[]
  /**
   * Present while the room was judged fit and the agent's cell has not joined the door yet: nothing the
   * room says is read until it has. Gone once the cell has joined, and in a start that failed.
   */
  waiting?: typeof WAITING_FOR_AGENT
}

/** The word the status file holds while a start waits for the agent's cell to join the door. */
export const WAITING_FOR_AGENT = 'waiting-for-agent'

const ACCOUNT = /did:[a-z]+:[A-Za-z0-9._:%-]+/g

/** A connector's status as the status file holds it: no account, no list of names. */
export function surfaceStatusOf(s: ColibriStatus): Omit<SurfaceStatus, 'at'> {
  return {
    surface: 'colibri', state: s.state, ...(s.why ? { why: s.why.replace(ACCOUNT, '[an account]') } : {}), listed: s.listed, dropped: { ...s.dropped }, resync: s.resync?.length ?? 0,
    ...(s.unheard ? { unheard: {
      count: s.unheard.count, mayAnswer: s.unheard.mayAnswer,
      notListed: s.unheard.members.filter((m) => m.why === 'not-listed').length, noKey: s.unheard.members.filter((m) => m.why === 'no-key').length, unreachable: s.unheard.members.filter((m) => m.why === 'unreachable').length,
      ...(s.unheard.partial ? { partial: true as const } : {}), ...(s.unheard.stale ? { stale: true as const } : {}),
    } } : {}),
  }
}

/** Write the status file now, beside the file and moved into place. False when it could not be written. */
export function writeSurfaceStatus(stateDir: string, known: Omit<SurfaceStatus, 'at'>, at: number = Date.now()): boolean {
  const file = surfaceStatusFile(stateDir)
  const tmp = beside(file)
  try {
    writeNew(tmp, JSON.stringify({ ...known, at: new Date(at).toISOString() } satisfies SurfaceStatus) + '\n')
    renameSync(tmp, file)
    return true
  } catch {
    rmSync(tmp, { force: true })
    return false
  }
}

/**
 * What the status file holds for a start that was refused before there was a connector to ask:
 * nothing is known of the room, and `refused` says why.
 */
export function refusedStatus(code: StartRefusal): Omit<SurfaceStatus, 'at'> {
  return { surface: 'colibri', state: 'idle', listed: false, dropped: { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }, resync: 0, refused: code }
}

/** Forget what an earlier start left in the status file. Nothing is made: a state folder that is not there stays so. */
export function clearSurfaceStatus(stateDir: string): void {
  try { rmSync(surfaceStatusFile(stateDir), { force: true }) } catch { /* nothing there to forget */ }
}

/**
 * Say in the status file that this start was refused, where the state folder is there to say it
 * in. What the surface already wrote of its own refusal is kept, with the connector's counts; a
 * file that holds no refusal has this one added to it; with no file, one is written.
 */
export function noteStartRefused(stateDir: string, code: StartRefusal): void {
  try { if (!lstatSync(stateDir).isDirectory()) return } catch { return }
  const now = readSurfaceStatus(stateDir)
  if (now?.refused) return
  if (!now) { writeSurfaceStatus(stateDir, refusedStatus(code)); return }
  const { at: _then, ...known } = now
  void _then
  writeSurfaceStatus(stateDir, { ...known, refused: code })
}

export interface StatusWriter {
  /** Look now, and write if what is known changed and a write is due. */
  look(): void
  /** Write what is known now if it changed, due or not. */
  flush(): void
  /** Write what is known now if it changed, due or not, and stop looking. */
  stop(): void
}

/**
 * Keep `surface-status.json` in the state folder in step with what `read` says. It is written,
 * beside the file and moved into place, when what is known changed: at once when the state or its
 * reason changed, and otherwise no sooner than `everyMs` (30 seconds) after the write before.
 * What is known is looked at every `lookMs` (one second). A write that fails is said once.
 */
export function startStatusWriter(o: { stateDir: string; read: () => Omit<SurfaceStatus, 'at'>; everyMs?: number; lookMs?: number; now?: () => number; log?: (line: string) => void }): StatusWriter {
  const now = o.now ?? Date.now
  const everyMs = o.everyMs ?? 30_000
  let written: string | undefined
  let head: string | undefined
  let writtenAt = 0
  let failed = false
  const write = (force: boolean): void => {
    const known = o.read()
    const text = JSON.stringify(known)
    if (text === written) return
    const headNow = JSON.stringify([known.state, known.why, known.listed, known.announced, known.refused, known.warned, known.waiting])
    if (!force && headNow === head && now() - writtenAt < everyMs) return
    if (!writeSurfaceStatus(o.stateDir, known, now())) {
      if (!failed) o.log?.('colibri: what the connector knows could not be written for `status`; the agent runs on')
      failed = true
      return
    }
    failed = false
    written = text
    head = headNow
    writtenAt = now()
  }
  const timer = setInterval(() => write(false), o.lookMs ?? 1_000)
  timer.unref?.()
  write(true)
  return { look: () => write(false), flush: () => write(true), stop() { clearInterval(timer); write(true) } }
}

/** The status file of a run, or undefined when there is none that reads as one. */
export function readSurfaceStatus(stateDir: string): SurfaceStatus | undefined {
  try {
    const v = JSON.parse(readFileSync(surfaceStatusFile(stateDir), 'utf8')) as SurfaceStatus | null
    if (v === null || typeof v !== 'object' || v.surface !== 'colibri' || typeof v.state !== 'string' || typeof v.at !== 'string' || v.dropped === null || typeof v.dropped !== 'object') return undefined
    // A word this code does not know is not handed on as one: a refusal it cannot name is `failed`, and such a warning is left out.
    const { refused, warned, waiting, ...rest } = v as SurfaceStatus & { refused?: unknown; warned?: unknown; waiting?: unknown }
    const warnings = Array.isArray(warned) ? START_WARNINGS.filter((w) => warned.includes(w)) : []
    return {
      ...rest,
      ...(waiting === WAITING_FOR_AGENT ? { waiting: WAITING_FOR_AGENT } : {}),
      ...(refused === undefined ? {} : { refused: START_REFUSALS.find((r) => r === refused) ?? 'failed' }),
      ...(warnings.length > 0 ? { warned: warnings } : {}),
    }
  } catch { return undefined }
}

const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`

/** The lines `status` prints for a Colibri run, from its status file. */
export function surfaceStatusLines(s: SurfaceStatus | undefined): string[] {
  if (!s) return ['colibri: nothing is recorded yet about the room']
  const d = s.dropped
  const lines = [
    `colibri: ${s.state}${s.why ? ` (${s.why})` : ''}, as of ${s.at}`,
    s.listed ? 'room: lists the agent as a writer' : 'room: does NOT list the agent as a writer, so no request it posts can be answered',
  ]
  if (!s.unheard) lines.push('members: who can be heard is not known: the member records have not been read to their end')
  else {
    const u = s.unheard
    lines.push(u.count === 0 ? 'members: every member of the room can be heard'
      : `members: ${many(u.count, 'member cannot', 'members cannot')} be heard (${u.notListed} not listed as a writer, ${u.noKey} with no key to vouch for their repo${u.unreachable > 0 ? `, ${u.unreachable} that could not be looked up, which may pass` : ''}); ${u.mayAnswer} of them may answer a request, and cannot`)
    if (u.partial) lines.push('members: roles are withheld until the member records are read whole; the counts are as last read to their end')
    if (u.stale) lines.push('members: the member records could not be read for a while; the counts are as they were then')
  }
  lines.push(`left out: ${many(d.byFloor + d.byCap, 'record', 'records')} (${d.byFloor} older than a new writer's first listing or beyond its newest few, ${d.byCap} beyond what is held); answers not counted: ${d.reactions} reaction(s), ${d.replies} repl${d.replies === 1 ? 'y' : 'ies'}, ${d.early} dated before the request, ${d.unjudged} that could not be judged`)
  if (s.resync > 0) lines.push(`reading whole: ${many(s.resync, 'writer\'s repo', 'writers\' repos')}, because its log stopped adding up`)
  if (s.announced) lines.push('announced: this start posted one line as the agent, because the room did not list it')
  if (s.failedPosts) lines.push(`posts: ${many(s.failedPosts, 'post or reaction', 'posts or reactions')} of the agent's could not be made; the log says why`)
  if (s.grantStored === false) lines.push('grant: the newest grant could NOT be written to its file. Once this run stops, a new consent is needed')
  if (s.waiting) lines.push(`agent: ${s.waiting}: the agent's cell has not joined the door yet, and nothing the room says is read until it has`)
  if (s.refused) lines.push(`start: refused (code=${s.refused}); the log has the line that says why`)
  if (s.warned) lines.push(`start: warned of ${many(s.warned.length, 'thing', 'things')} and went on (${s.warned.map((w) => `code=${w}`).join(', ')}); the log has a line for each`)
  return lines
}

// ---- The commands ----

export interface GrantCommand {
  /** The `colibri` block of the config: the room, the agent's account, and where DID documents are read. */
  colibri: Pick<ColibriLabConfig['colibri'], 'space' | 'did' | 'plcUrl'>
  env: Env
  repoRoot: string
  say(line: string): void
  /** Passed to the network code. The command line passes none; tests allow this machine. */
  net?: Pick<ConsentOptions, 'allowLoopbackHttp' | 'resolve' | 'timeoutMs' | 'waitMs'>
}

const exists = (file: string): boolean => { try { lstatSync(file); return true } catch { return false } }

/**
 * Why `revoke` ended or removed nothing, as one word that stays the same when the sentence beside
 * it is reworded. A program reads the word, never the sentence.
 */
export const REVOKE_FAILURES = [
  /** One of the two files, or the folder that holds them, is not a fit place for a secret. */
  'secret-files',
  /** No grant file is there: nothing is stored to end. */
  'no-grant',
  /** The grant file does not hold one grant on one line, so it can be neither used nor ended from here. */
  'grant-unreadable',
  /** The key the grant is bound to cannot be read, and a grant is ended with that key. */
  'key-unreadable',
  /** Another process holds the grant, or the lock beside it cannot be read. */
  'locked',
  /** The server could not be reached, or did not confirm that the grant is ended. The file is left. */
  'not-confirmed',
  /** `--local`: neither file is there. */
  'nothing-stored',
  /** Anything else. */
  'failed',
] as const
export type RevokeFailure = (typeof REVOKE_FAILURES)[number]

/** A `revoke` that ended or removed nothing, with its word. The message is the sentence, as before. */
export class RevokeFailed extends Error {
  readonly code: RevokeFailure
  constructor(code: RevokeFailure, message: string) {
    super(message)
    this.name = 'RevokeFailed'
    this.code = code
  }
}

/** The word a failed revoke carries. One that carries none is `failed`. */
export const revokeFailureOf = (err: unknown): RevokeFailure => (err instanceof RevokeFailed ? err.code : 'failed')

/**
 * Take the lock, or throw what `fail` makes of the refusal: `locked` where the lock is held or
 * cannot be read, `failed` where the file system refused. The sentence is the lock's own.
 */
function lockOrSay(grantFile: string, fail: (code: 'locked' | 'failed', message: string) => Error): GrantLock {
  try { return lockGrant(grantFile) } catch (err) {
    throw fail(typeof (err as NodeJS.ErrnoException).code === 'string' ? 'failed' : 'locked', (err as Error).message)
  }
}

/**
 * `consent`: get a grant for the config's one room and store it with its key. Throws with a plain
 * reason when nothing was stored. With a grant already stored it refuses, unless `replace`, which
 * ends the stored one at the server first.
 */
export async function consentCommand(o: GrantCommand & { paste?: ConsentOptions['paste']; replace?: boolean; signal?: AbortSignal; shown?: (url: string) => void }): Promise<void> {
  for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
    const problem = secretFileWriteProblem(name, o.env, o.repoRoot)
    if (problem) throw new ConsentFailed('secret-files', problem)
  }
  const grantFile = o.env[GRANT_FILE_ENV] as string
  const dpopFile = o.env[DPOP_FILE_ENV] as string
  if (grantFile === dpopFile) throw new ConsentFailed('secret-files', `${GRANT_FILE_ENV} and ${DPOP_FILE_ENV} name the same file. Each secret has its own`)
  const net = { plcUrl: o.colibri.plcUrl, env: o.env, ...o.net }
  const clientId = consentClientId(o.colibri.space)
  const lock = lockOrSay(grantFile, (code, message) => new ConsentFailed(code, message))
  try {
    if (exists(grantFile)) {
      if (!o.replace) throw new ConsentFailed('already-stored', `a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`)
      const unusable = grantFileProblem(o.env, o.repoRoot)
      if (unusable) throw new ConsentFailed('stored-unusable', `${unusable}. Nothing was changed`)
      const old = readSecretFile(GRANT_FILE_ENV, o.env, o.repoRoot)
      let oldKey: { key: JsonWebKey; clientId?: string }
      try { oldKey = readKeyFile(o.env, o.repoRoot) } catch (err) { throw new ConsentFailed('stored-unusable', `${noKey(err as Error)}. Nothing was changed`) }
      lock.confirm()
      // Ended under the name it was issued to, which is not always the one this config makes now.
      try { await endGrant({ ...net, did: o.colibri.did, clientId: oldKey.clientId ?? unnamedScopeClientId(o.colibri.space), grant: old, dpopKey: oldKey.key }) } catch (err) {
        throw new ConsentFailed('not-ended', `the stored grant could not be ended at the server (${(err as Error).message}). Nothing was changed`)
      }
      unlinkSync(grantFile)
      o.say('The stored grant is ended at the server, and its file is removed.')
    }
    const got = await obtainConsent({
      ...net, did: o.colibri.did, space: o.colibri.space, paste: o.paste, signal: o.signal,
      show: (url, how) => {
        o.shown?.(url)
        o.say('Open this address in a browser and sign in as the agent account. It asks for one room: to read it, to make and remove its own messages and reactions, and to read who holds which role.')
        o.say('')
        o.say(`  ${url}`)
        o.say('')
        o.say(o.paste
          ? `The browser is then sent to an address that starts ${how.redirectUri}, which does not load. Paste that whole address here.`
          : `Waiting for the browser to come back to ${how.redirectUri} on this machine.`)
      },
    })
    try {
      lock.confirm()
      if (!oneLine(got.grant)) throw new Error('the grant is not one secret on one line')
      // The key first: a key with no grant is of no use to anyone, a grant with no key cannot be ended.
      writeFileAtomic(dpopFile, `${JSON.stringify({ ...got.dpopKey, client_id: got.clientId })}\n`, { mode: 0o600 })
      writeFileAtomic(grantFile, `${got.grant}\n`, { mode: 0o600 })
    } catch (err) {
      const ended = await endGrant({ ...net, did: o.colibri.did, clientId, grant: got.grant, dpopKey: got.dpopKey })
        .then(() => 'It has been ended at the server', (e: Error) => `It could NOT be ended at the server (${e.message}); end it from the account's own settings`)
      throw new ConsentFailed('not-stored', `the grant could not be stored (${(err as Error).message}). ${ended}`)
    }
    o.say(`The grant is stored (${GRANT_FILE_ENV}), and the key it is bound to (${DPOP_FILE_ENV}). The agent signs in with them at its next start.`)
  } finally { lock.release() }
}

/** Why a grant cannot be ended at the server without its key, and what to do then. */
const noKey = (err: Error): string =>
  `the stored grant cannot be ended at the server from here: ${err.message}, and a request to end a grant is made with that key. End it from the account's own settings (remove this app's access), then run revoke --local to remove the local files`

/**
 * `revoke`: end the stored grant at the server, then remove its file. Throws, leaving the file,
 * when the server did not confirm, and when the key to ask with cannot be read. With `local`,
 * nothing is asked of the server: the grant file and the key file are removed, and it says that
 * the grant itself was not ended.
 */
export async function revokeCommand(o: GrantCommand & { local?: boolean }): Promise<void> {
  for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
    const problem = secretFolderProblem(name, o.env)
    if (problem) throw new RevokeFailed('secret-files', problem)
  }
  const grantFile = o.env[GRANT_FILE_ENV] as string
  const dpopFile = o.env[DPOP_FILE_ENV] as string
  if (o.local) {
    if (path.resolve(grantFile) === path.resolve(dpopFile)) throw new RevokeFailed('secret-files', `${GRANT_FILE_ENV} and ${DPOP_FILE_ENV} name the same file. Each secret has its own. Nothing was removed`)
    // Looked at before anything is removed, so that it removes both or says why it removed neither.
    for (const [name, file] of [[GRANT_FILE_ENV, grantFile], [DPOP_FILE_ENV, dpopFile]]) {
      let stat
      try { stat = lstatSync(file) } catch { continue }
      if (stat.isDirectory()) throw new RevokeFailed('secret-files', `${name} points at a folder, not a file. Nothing was removed`)
    }
    const lock = lockOrSay(grantFile, (code, message) => new RevokeFailed(code, message))
    try {
      const there = [grantFile, dpopFile].filter(exists)
      if (there.length === 0) throw new RevokeFailed('nothing-stored', 'neither the grant file nor the key file is there. Nothing was removed')
      for (const file of there) {
        try { unlinkSync(file) } catch (err) {
          throw new Error(`${file === grantFile ? 'the grant file' : 'the key file'} could not be removed (${(err as NodeJS.ErrnoException).code ?? 'error'}). Remove it by hand`)
        }
      }
      o.say(`Removed from this machine: ${there.length === 2 ? 'the grant file and the key file' : there[0] === grantFile ? 'the grant file' : 'the key file'}. The grant was NOT ended at the server: if it was not ended before, end it from the account's own settings (remove this app's access).`)
    } finally { lock.release() }
    return
  }
  const problem = grantFileProblem(o.env, o.repoRoot)
  // Not there, in an unfit place, or there and not holding one grant: told apart by looking, not by the sentence.
  if (problem) throw new RevokeFailed(!exists(grantFile) ? 'no-grant' : secretFilePlaceProblem(GRANT_FILE_ENV, o.env, o.repoRoot) ? 'secret-files' : 'grant-unreadable', problem)
  const lock = lockOrSay(grantFile, (code, message) => new RevokeFailed(code, message))
  try {
    const grant = readSecretFile(GRANT_FILE_ENV, o.env, o.repoRoot)
    let held: { key: JsonWebKey; clientId?: string }
    try { held = readKeyFile(o.env, o.repoRoot) } catch (err) { throw new RevokeFailed('key-unreadable', `${noKey(err as Error)}. The grant file is left in place`) }
    lock.confirm()
    try { await endGrant({ plcUrl: o.colibri.plcUrl, env: o.env, ...o.net, did: o.colibri.did, clientId: held.clientId ?? unnamedScopeClientId(o.colibri.space), grant, dpopKey: held.key }) } catch (err) {
      throw new RevokeFailed('not-confirmed', `the server did not confirm that the grant is ended (${(err as Error).message}). The grant file is left in place`)
    }
    unlinkSync(grantFile)
    o.say(`The grant is ended at the server, and its file is removed (${GRANT_FILE_ENV}). The key file is left; a new consent writes a new key.`)
  } finally { lock.release() }
}

// ---- The commands, for a program ----

/**
 * What `consent --json-lines` and `revoke --json-lines` print, one JSON object to a line. An event
 * holds a word, and for `url` the address of the consent page: the sign-in server's own page, the
 * client's name (which spells the room's scope) and the reference of the pushed request. No code,
 * state, verifier, grant or key is ever in one, and no sentence.
 */
export type GrantEvent =
  | { event: 'url'; url: string }
  | { event: 'stored' }
  | { event: 'revoked' }
  | { event: 'cleared' }
  | { event: 'failed'; code: ConsentFailure | RevokeFailure }

/**
 * `consent` for a program: the same command, said as events. `url` once the consent page can be
 * opened, then `stored`, or `failed` with its word. True when the grant was stored. `signal` stops
 * it while nothing has been issued; the listener is closed and the lock let go of as the command
 * ends. `said` is given the sentence of a failure, for a person who reads along.
 */
export async function consentEvents(o: Omit<GrantCommand, 'say'> & { replace?: boolean; signal?: AbortSignal; emit(event: GrantEvent): void; said?: (line: string) => void }): Promise<boolean> {
  try {
    await consentCommand({ ...o, say: () => {}, shown: (url) => o.emit({ event: 'url', url }) })
  } catch (err) {
    o.said?.((err as Error).message)
    o.emit({ event: 'failed', code: consentFailureOf(err) })
    return false
  }
  o.emit({ event: 'stored' })
  return true
}

/**
 * `consentEvents` as a command of its own process runs it. A SIGINT or SIGTERM stops it while
 * nothing has been issued: the listener is closed, the lock is let go of, no temp file is left, and
 * it ends with `failed` and the word `interrupted`. So does the end of its input where that is a
 * pipe, so that a program which runs this and then dies takes it along. Once an answer is in hand
 * it is seen through, and the last event says how that ended.
 */
export async function consentForProgram(o: Parameters<typeof consentEvents>[0]): Promise<boolean> {
  const stop = new AbortController()
  const halt = (): void => stop.abort()
  process.on('SIGINT', halt)
  process.on('SIGTERM', halt)
  let watched = false
  try {
    const input = fstatSync(0)
    if (input.isFIFO() || input.isSocket()) {
      watched = true
      process.stdin.on('end', halt)
      process.stdin.on('error', halt)
      process.stdin.resume()
    }
  } catch { /* no input to watch */ }
  try { return await consentEvents({ ...o, signal: stop.signal }) } finally {
    process.off('SIGINT', halt)
    process.off('SIGTERM', halt)
    if (watched) { process.stdin.off('end', halt); process.stdin.off('error', halt); process.stdin.pause() }
  }
}

/** `revoke` for a program: `revoked`, or `cleared` with `local`, or `failed` with its word. True unless it failed. */
export async function revokeEvents(o: Omit<GrantCommand, 'say'> & { local?: boolean; emit(event: GrantEvent): void; said?: (line: string) => void }): Promise<boolean> {
  try {
    await revokeCommand({ ...o, say: () => {} })
  } catch (err) {
    o.said?.((err as Error).message)
    o.emit({ event: 'failed', code: revokeFailureOf(err) })
    return false
  }
  o.emit({ event: o.local ? 'cleared' : 'revoked' })
  return true
}
