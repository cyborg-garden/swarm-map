/**
 * What is particular to a door agent on Colibri, a chat on AT Protocol Spaces
 * (docs/lab/colibri.md), as far as the dashboard's services go.
 *
 * The switch. A Colibri record is made, saved and started only where
 * SWARM_MAP_COLIBRI is `1`. Anything else is off, and off is the default: a
 * Colibri record that is already on disk is then kept as it is. It is listed,
 * its status is read, and it can be stopped and removed. What it left is
 * read as any door agent's is: usage, logs, receipts, and its notes, on the
 * page and as a download. Everything else is refused: a start, a save of
 * rules, either view (so no sign-in command is given), and a save or a wipe
 * of notes or of the scratch folder.
 *
 * The sign-in files. An agent on Colibri signs in with a grant and the key
 * the grant is bound to. The launcher's `consent` writes both, and replaces
 * the grant at every sign-in. Swarm Map decides where they are: a folder of
 * its own beside the record. The paths are never taken from a request and
 * never stored in the record, and nothing here opens either file.
 *
 * The words. The launcher says why a start was refused, or what it warned
 * of, as one word (START_REFUSALS, START_WARNINGS). The table here has one
 * short sentence for each, saying what to do next. No sentence of the
 * launcher's is ever matched.
 */
import fs from 'fs'
import path from 'path'
import {
  DPOP_FILE_ENV, GRANT_FILE_ENV, readSurfaceStatus, START_REFUSALS, START_WARNINGS, type StartRefusal, type StartWarning,
} from '@/lib/lab/pi-discord/colibri'
import { secretFileWriteProblem } from '@/lib/lab/pi-discord/secrets'

/** The variable that switches Colibri records on. */
export const COLIBRI_SWITCH = 'SWARM_MAP_COLIBRI'

/** Whether Colibri records can be made, saved and started here. Only `1` is on. */
export function colibriEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[COLIBRI_SWITCH] === '1'
}

/** What is said of a Colibri record while the switch is off. */
export const COLIBRI_OFF = `This agent is on Colibri, which is switched off in this Swarm Map. It is kept as it is and cannot be started or edited. Set ${COLIBRI_SWITCH}=1 where Swarm Map runs to switch it on`

/** What is said when a Colibri agent is asked for while the switch is off. */
export const COLIBRI_NOT_OFFERED = `Swarm Map does not make agents on Colibri here. Set ${COLIBRI_SWITCH}=1 where Swarm Map runs to switch it on`

// ---- The sign-in files ----

export interface ColibriSecretFiles {
  /** The folder that holds the two files: this user's own, mode 700. */
  dir: string
  /** The grant. Written by the launcher's `consent`, and again at every sign-in. */
  grantFile: string
  /** The key the grant is bound to. Written by `consent`. */
  dpopFile: string
}

/**
 * Where the grant and its key are kept for one agent. Built from the data
 * folder as a full, plain path: no `.`, `..` or doubled `/`, which the
 * launcher refuses, since such a path can name another folder than the one
 * that is looked at.
 */
export function colibriSecretFiles(dataDir: string, id: string): ColibriSecretFiles {
  const dir = path.join(path.resolve(dataDir), 'door-agents', id, 'secrets')
  return { dir, grantFile: path.join(dir, 'grant'), dpopFile: path.join(dir, 'dpop.jwk') }
}

/** The two variables the launcher reads the paths from. */
export function colibriSecretEnv(files: ColibriSecretFiles): Record<string, string> {
  return { [GRANT_FILE_ENV]: files.grantFile, [DPOP_FILE_ENV]: files.dpopFile }
}

const there = (file: string): boolean => { try { fs.lstatSync(file); return true } catch { return false } }

/** Whether a grant and its key are stored. The files are looked at, never opened. */
export function colibriSignedIn(files: ColibriSecretFiles): boolean {
  return there(files.grantFile) && there(files.dpopFile)
}

/**
 * Make the folder for the two files, for this user only, and say why it
 * cannot be used: the launcher's own lines, as they are. A folder that is
 * already there is tightened to mode 700 when it is a folder of this user's;
 * a link, or someone else's folder, is left alone and refused by the launcher.
 * Empty when the launcher would write there.
 */
export function prepareColibriSecrets(files: ColibriSecretFiles, repoRoot: string): string[] {
  try {
    fs.mkdirSync(files.dir, { mode: 0o700 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return [`The folder for the sign-in files could not be made (${(err as NodeJS.ErrnoException).code ?? 'error'}): ${files.dir}`]
  }
  try {
    const stat = fs.lstatSync(files.dir)
    const mine = typeof process.getuid !== 'function' || stat.uid === process.getuid()
    if (stat.isDirectory() && mine && (stat.mode & 0o777) !== 0o700) fs.chmodSync(files.dir, 0o700)
  } catch { /* said by the launcher's check below */ }
  return colibriSecretPlaceProblems(files, repoRoot)
}

/** Why the launcher would not write the two files where they are, in its own words. Nothing is made or changed. */
export function colibriSecretPlaceProblems(files: ColibriSecretFiles, repoRoot: string): string[] {
  const env = colibriSecretEnv(files)
  const problems = [GRANT_FILE_ENV, DPOP_FILE_ENV].map((name) => secretFileWriteProblem(name, env, repoRoot)).filter((p): p is string => p !== undefined)
  return [...new Set(problems)]
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * One of the launcher's two grant commands, with the two paths: `consent` signs in as the bot and
 * stores the grant and its key, `revoke` ends the grant at the account's server. Paths only.
 */
export function colibriGrantCommand(command: 'consent' | 'revoke', files: ColibriSecretFiles, o: { node: string; cli: string; configPath: string }): string {
  return [
    `${GRANT_FILE_ENV}=${shellQuote(files.grantFile)}`, `${DPOP_FILE_ENV}=${shellQuote(files.dpopFile)}`,
    shellQuote(o.node), shellQuote(o.cli), command, '--config', shellQuote(o.configPath),
  ].join(' ')
}

/** What a start says when no grant is stored. */
export const SIGN_IN_FIRST = 'Sign in as the bot first: no sign-in is stored for this agent. Run the consent command on this page, signed in as the bot account, then start again'

// ---- The words ----

export type ColibriStartCode = StartRefusal | StartWarning

/**
 * What to do next, for each word the launcher can give. One short sentence
 * each. A new word in the launcher does not compile until it has one here.
 */
export const COLIBRI_GUIDANCE: Record<ColibriStartCode, string> = {
  'no-grant': 'Sign in as the bot first: run the consent command on this page, then start again.',
  'secret-files': 'The folder that holds the sign-in files is not safe to use. The Logs tab names what is wrong; fix that, then start again.',
  'key-unreadable': 'The key file is damaged. Remove this app from the bot account\'s own settings, run the launcher\'s revoke --local, then sign in as the bot again.',
  'old-client': 'The stored sign-in was given for another room, or by an older version. Run the consent command with --replace to sign in as the bot again.',
  'locked': 'Another process is using this bot\'s sign-in. Stop that door first, then start again.',
  'sign-in-refused': 'The bot account\'s server refused the stored sign-in. Run the consent command with --replace to sign in as the bot again.',
  'scope': 'The stored sign-in allows more or less than the agent needs. Run the consent command with --replace to sign in as the bot again.',
  'sign-in-failed': 'The bot account\'s server could not be reached. Check the network, then start again.',
  'stopped-early': 'The start was cut short before the room was read. The Logs tab says why; then start again.',
  'not-listed': 'The room does not list the bot as a writer yet. Check that the bot account may post in the channel, leave "announce" on, and start again.',
  'no-approver-heard': 'No admin can be heard. Ask an admin to post once in the channel, then start again.',
  'members-unread': 'The member list could not be read in time. Start again; if it says the same, run the consent command with --replace.',
  'failed': 'The start failed for a reason Swarm Map has no advice for. The Logs tab has the line that says why.',
  'warn-not-listed': 'The room does not list the bot as a writer. It runs, but nothing it asks there can be answered until it has posted once.',
  'warn-no-approver-heard': 'No admin can be heard right now. Ask an admin to post once in the channel before switching on a tool that asks.',
  'warn-members-unread': 'The member list could not be read in time, so who can be heard is not known. Look again in a minute.',
  'warn-approvers-unheard': 'Some admins cannot be heard. Ask each of them to post once in the channel.',
  'warn-roles-withheld': 'Roles are on hold until the member list has been read whole. Nothing to do: it clears by itself.',
  'warn-members-stale': 'The member list is out of date. It is read again by itself; if this stays, restart the agent.',
}

const KNOWN_CODES: readonly string[] = [...START_REFUSALS, ...START_WARNINGS]

/** The words at the end of the launcher's lines (`code=<word>`), in order, each once. A word that is not the launcher's is left out. */
export function colibriCodesIn(lines: string[]): ColibriStartCode[] {
  const found: ColibriStartCode[] = []
  for (const line of lines) {
    const at = line.lastIndexOf(' code=')
    const word = at < 0 ? '' : line.slice(at + ' code='.length).trim()
    if (KNOWN_CODES.includes(word) && !found.includes(word as ColibriStartCode)) found.push(word as ColibriStartCode)
  }
  return found
}

// ---- What the door wrote about the room ----

export interface ColibriCoded<C extends ColibriStartCode = ColibriStartCode> {
  code: C
  /** What to do next, from COLIBRI_GUIDANCE. */
  guidance: string
}

/**
 * What a running door last wrote down about its room, as a page is given it:
 * a state, counts and reasons. It names no account.
 */
export interface ColibriRoomView {
  /** When the door wrote it. */
  at: string
  state: 'idle' | 'live' | 'closed' | 'stopped' | 'revoked'
  /** Why the connector stopped, where it did. */
  why?: string
  /** Whether the room lists the agent as a writer. While it does not, nothing it asks there can be answered. */
  listed: boolean
  /** Whether this start posted its one line as the agent. */
  announced: boolean
  /** Who cannot be heard, as counts. Null while the member records have not been read to their end. */
  unheard: { count: number; mayAnswer: number; notListed: number; noKey: number; unreachable: number; partial: boolean; stale: boolean } | null
  /** How many of the agent's posts and reactions the room did not take. */
  failedPosts: number
  /** False when the newest grant could not be written to its file. */
  grantStored: boolean
  /** Why the start was refused, with what to do next. Null when it was not. */
  refused: ColibriCoded<StartRefusal> | null
  /** What the start warned of and went on. */
  warned: ColibriCoded<StartWarning>[]
}

const STATES: readonly ColibriRoomView['state'][] = ['idle', 'live', 'closed', 'stopped', 'revoked']
const ACCOUNT = /did:[a-z]+:[A-Za-z0-9._:%-]+/g
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)

/**
 * The room as the door last wrote it down, read with the launcher's own
 * reader, or null when nothing is on record. Only the fields named here are
 * handed on, each as what it should be, and an account in a reason is taken out.
 */
export function colibriRoomView(stateDir: string): ColibriRoomView | null {
  const s = readSurfaceStatus(stateDir)
  if (!s || !STATES.includes(s.state)) return null
  const u = s.unheard !== null && typeof s.unheard === 'object' ? s.unheard : undefined
  return {
    at: s.at,
    state: s.state,
    ...(typeof s.why === 'string' && s.why !== '' ? { why: s.why.replace(ACCOUNT, '[an account]').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 400) } : {}),
    listed: s.listed === true,
    announced: s.announced === true,
    unheard: u ? {
      count: count(u.count), mayAnswer: count(u.mayAnswer), notListed: count(u.notListed), noKey: count(u.noKey), unreachable: count(u.unreachable),
      partial: u.partial === true, stale: u.stale === true,
    } : null,
    failedPosts: count(s.failedPosts),
    grantStored: s.grantStored !== false,
    refused: s.refused ? { code: s.refused, guidance: COLIBRI_GUIDANCE[s.refused] } : null,
    warned: (s.warned ?? []).map((code) => ({ code, guidance: COLIBRI_GUIDANCE[code] })),
  }
}
