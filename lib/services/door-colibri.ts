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
 *
 * Signing in and out. The dashboard runs the launcher's `consent` and
 * `revoke` as a child (door-launcher.ts) and reads the words the child
 * prints. The child listens for the browser's answer, trades it, and writes
 * the two files. The grant, its key, the code and the answer never pass
 * through Swarm Map. The tables here have one sentence for each word either
 * command can fail with.
 */
import fs from 'fs'
import path from 'path'
import type { ConsentFailure } from '@/lib/door/connectors/colibri-consent'
import type { HandleRefusal } from '@/lib/door/connectors/colibri-handle'
import {
  DPOP_FILE_ENV, GRANT_FILE_ENV, readSurfaceStatus, START_REFUSALS, START_WARNINGS, type RevokeFailure, type StartRefusal, type StartWarning,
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
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return [`The folder for the sign-in files could not be made (${(err as NodeJS.ErrnoException).code ?? 'error'}): the "secrets" folder beside the agent's record, in Swarm Map's data folder`]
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

/** The same, for a page that can start the sign-in itself: it is given no command. */
export const SIGN_IN_FIRST_HERE = 'Sign in as the bot first: no sign-in is stored for this agent. Start a sign-in here, signed in as the bot account, then start again'

/** Where more is said about a stop that did not go cleanly, as the page of an agent on Colibri says it: its log is under More, and it has no terminal. */
export const COLIBRI_STOP_SAYS_MORE = 'The log, under More, says more'

/** What a page is given for any line of the launcher's that ends with none of its words. */
export const LAUNCHER_REFUSED = 'The start was refused. The log, under More, says why'

/** What a page is given where the folder for the sign-in files is not as it should be, in place of the launcher's sentence. */
export const SIGN_IN_PLACE_PROBLEM = 'The folder Swarm Map keeps for the sign-in files is not as it should be: it must be one only this user can open. A dry run in a terminal on this machine says where it is'

/**
 * The launcher's lines, as a page is given them. No text of the launcher's is passed on: a line may
 * name a path, in any spelling, or repeat what a server said. A line that ends with one of the
 * launcher's words is given as that word and what to do next. All the others together are one fixed
 * sentence, and nothing at all where the dry run found nothing wrong.
 */
export function colibriPageLines(lines: string[], o: { ready: boolean }): string[] {
  const coded = colibriCodesIn(lines).map((code) => `${code}: ${colibriPageGuidance(code)}`)
  const others = lines.some((line) => colibriCodesIn([line]).length === 0)
  return [...coded, ...(others && !o.ready ? [LAUNCHER_REFUSED] : [])]
}

/**
 * Swarm Map's own sentences about the secret files, as a page is given them. `place` holds the ones
 * about the folder for the sign-in files, in the launcher's words: each is given as one sentence of the page's own. The one
 * that says to sign in first says to do it here. The rest name only files the operator named.
 */
export function colibriPageSecretProblems(problems: string[], place: string[]): string[] {
  return [...new Set(problems.map((line) => (line === SIGN_IN_FIRST ? SIGN_IN_FIRST_HERE : place.includes(line) ? SIGN_IN_PLACE_PROBLEM : line)))]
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
  'no-first-line': 'The room does not list the bot as a writer yet, and the one line a start posts for that is switched off. Set "announce" to true for one start, then start again.',
  'not-listed': 'The room does not list the bot as a writer yet. Check that the bot account may post in the channel, leave "announce" on, and start again.',
  'no-approver-heard': 'No admin can be heard. Ask an admin to post once in the channel, then start again.',
  'members-unread': 'The member list could not be read in time. Start again; if it says the same, run the consent command with --replace.',
  'failed': 'The start failed for a reason Swarm Map has no advice for. The Logs tab has the line that says why.',
  'warn-no-first-line': 'The room does not list the bot as a writer, and the one line a start posts for that is switched off. It runs, but nothing it asks there can be answered until it has posted once.',
  'warn-not-listed': 'The room does not list the bot as a writer. It runs, but nothing it asks there can be answered until it has posted once.',
  'warn-no-approver-heard': 'No admin can be heard right now. Ask an admin to post once in the channel before switching on a tool that asks.',
  'warn-members-unread': 'The member list could not be read in time, so who can be heard is not known. Look again in a minute.',
  'warn-approvers-unheard': 'Some admins cannot be heard. Ask each of them to post once in the channel.',
  'warn-roles-withheld': 'Roles are on hold until the member list has been read whole. Nothing to do: it clears by itself.',
  'warn-members-stale': 'The member list is out of date. It is read again by itself; if this stays, restart the agent.',
}

/**
 * The same, as the page of an agent on Colibri says it, in the page's own words for things: the bot
 * account, the channel, who can approve, and its "Say one line at the first start". There the bot is
 * signed in and out with a button, and the log is under More. One sentence for every word, so a new
 * word in the launcher does not compile until the page has one.
 */
export const COLIBRI_PAGE_GUIDANCE: Record<ColibriStartCode, string> = {
  'no-grant': 'Sign in as the bot first: use "Sign in as the bot" on this page, then start again.',
  'secret-files': 'The folder that holds the sign-in files is not safe to use. The log, under More, names what is wrong; fix that, then start again.',
  'key-unreadable': 'The key file is damaged. Remove this app from the bot account\'s own settings, sign the bot out under More, then sign in as the bot again.',
  'old-client': 'The stored sign-in was given for another channel, or by an older version. Sign the bot out under More, then sign in as the bot again.',
  'locked': 'Something else is using this bot\'s sign-in. Stop the other agent that uses it, then start again.',
  'sign-in-refused': 'The bot account\'s server refused the stored sign-in. Sign the bot out under More, then sign in as the bot again.',
  'scope': 'The stored sign-in allows more or less than the agent needs. Sign the bot out under More, then sign in as the bot again.',
  'sign-in-failed': 'The bot account\'s server could not be reached. Check the network, then start again.',
  'stopped-early': 'The start was cut short before the channel was read. The log, under More, says why; then start again.',
  'no-first-line': 'The channel has no post from the bot yet, and "Say one line at the first start" is off. Turn it on under More, then start again.',
  'not-listed': 'The bot could not post in the channel, or the channel does not show its post yet. Check that the bot account is allowed to post there, then start again.',
  'no-approver-heard': 'None of the people who can approve can be heard yet. Ask one of them to post once in the channel, then start again.',
  'members-unread': 'The list of people in the channel could not be read in time. Start again; if it says the same, sign the bot out under More and sign in as the bot again.',
  'failed': 'The start failed for a reason Swarm Map has no advice for. The log, under More, has the line that says why.',
  'warn-no-first-line': 'The channel has no post from the bot yet, and "Say one line at the first start" is off. It runs, but nothing it asks there can be answered until it has posted once.',
  'warn-not-listed': 'The bot could not post in the channel, or the channel does not show its post yet. It runs, but nothing it asks there can be answered. Check that the bot account is allowed to post there.',
  'warn-no-approver-heard': 'None of the people who can approve can be heard right now. Ask one of them to post once in the channel before switching on a tool that asks.',
  'warn-members-unread': 'The list of people in the channel could not be read in time, so who can be heard is not known. Look again in a minute.',
  'warn-approvers-unheard': 'Some of the people who can approve cannot be heard. Ask each of them to post once in the channel.',
  'warn-roles-withheld': 'Roles are on hold until the list of people in the channel has been read whole. Nothing to do: it clears by itself.',
  'warn-members-stale': 'The list of people in the channel is out of date. It is read again by itself; if this stays, restart the agent.',
}

/** What to do next, as a Swarm Map page says it. */
export function colibriPageGuidance(code: ColibriStartCode): string {
  return COLIBRI_PAGE_GUIDANCE[code]
}

/** The room as a page is given it: the same words, each with the sentence a page says. */
export function colibriPageRoom(room: ColibriRoomView | null): ColibriRoomView | null {
  if (!room) return null
  return {
    ...room,
    refused: room.refused ? { code: room.refused.code, guidance: colibriPageGuidance(room.refused.code) } : null,
    warned: room.warned.map(({ code }) => ({ code, guidance: colibriPageGuidance(code) })),
  }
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
  /** True while the door waits for the agent's cell to join it: nothing the room says is read until it has. */
  waitingForAgent: boolean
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
    waitingForAgent: s.waiting !== undefined,
    refused: s.refused ? { code: s.refused, guidance: COLIBRI_GUIDANCE[s.refused] } : null,
    warned: (s.warned ?? []).map((code) => ({ code, guidance: COLIBRI_GUIDANCE[code] })),
  }
}

// ---- Signing in as the bot, and signing it out ----

/**
 * What to do next, for each word the launcher's `consent` can fail with, as the
 * page of an agent on Colibri says it: only a page is given these. One
 * short sentence each, with no path and no command in it. A new word in the
 * launcher does not compile until it has one here.
 */
export const CONSENT_GUIDANCE: Record<ConsentFailure, string> = {
  'secret-files': 'The folder that holds the sign-in files is not safe to use. Check that this agent\'s folder in Swarm Map\'s data folder is yours alone, then sign in again.',
  'locked': 'Another process is using this bot\'s sign-in. Stop the agent, or wait for the other sign-in to end, then sign in again.',
  'already-stored': 'A sign-in is already stored for this bot. Sign the bot out first, then sign in again.',
  'stored-unusable': 'The stored sign-in cannot be read, so it cannot be replaced. Remove this app from the bot account\'s own settings, clear the sign-in files here, then sign in again.',
  'not-ended': 'The bot account\'s server did not confirm that the old sign-in is ended, so nothing was changed. Check the network, then try again.',
  'server-not-found': 'The bot account\'s server could not be found. Check the bot account on this page and the network, then sign in again.',
  'server-refused': 'The bot account\'s server did not take the sign-in request. Sign in again; if it says the same, that server cannot be used with Swarm Map yet.',
  'listener': 'Swarm Map could not open a port on this machine to take the browser\'s answer. Check that local ports are not blocked, then sign in again.',
  'timed-out': 'Nobody finished the sign-in in the browser in time. Sign in again and finish within five minutes.',
  'denied': 'The sign-in was declined in the sign-in tab. Sign in again and choose to allow, as the bot account.',
  'answer-mismatch': 'The answer that came back did not belong to this sign-in. Sign in again and use only the sign-in tab this page opens.',
  'wrong-account': 'You approved as a different account. Sign in again and approve as the bot account, not as yourself.',
  'scope': 'The server gave the bot more or less access than Swarm Map asked for, so the sign-in was not kept. Sign in again and leave what is asked as it is.',
  'not-stored': 'The sign-in was given but could not be saved on this machine. Check that the data folder can be written to, remove this app from the bot account\'s settings, then sign in again.',
  'interrupted': 'The sign-in was stopped before it finished, and nothing was stored. Sign in again.',
  'failed': 'The sign-in failed for a reason Swarm Map has no advice for. Sign in again; if it fails the same way, signing in from a terminal on this machine says why.',
}

/** What to do next, for each word the launcher's `revoke` can fail with, as the page says it. */
export const REVOKE_GUIDANCE: Record<RevokeFailure, string> = {
  'secret-files': 'The folder that holds the sign-in files is not safe to use, so nothing was ended. Check that it is yours alone, then sign the bot out again.',
  'no-grant': 'No sign-in is stored for this bot, so there is nothing to end.',
  'grant-unreadable': 'The stored sign-in is damaged and cannot be ended from here. Remove this app from the bot account\'s own settings, then clear the sign-in files here.',
  'key-unreadable': 'The key of the stored sign-in is damaged, so it cannot be ended from here. Remove this app from the bot account\'s own settings, then clear the sign-in files here.',
  'locked': 'Another process is using this bot\'s sign-in. Stop the agent first, then sign the bot out again.',
  'not-confirmed': 'The bot account\'s server did not confirm that the sign-in is ended, so it is kept. Check the network, then sign the bot out again.',
  'nothing-stored': 'No sign-in files are on this machine for this bot, so there is nothing to clear.',
  'failed': 'Signing the bot out failed for a reason Swarm Map has no advice for. Signing the bot out from a terminal on this machine says why.',
}

/**
 * What the page is told when a handle typed for the bot account, or for someone who can approve,
 * was not taken (lib/door/connectors/colibri-handle.ts). One sentence each, in the page's words:
 * an account id, a handle, a look-up. Nothing a host, a name server or the directory sent is in
 * any of them. A new word does not compile until it has one here.
 */
export const LOOK_UP_GUIDANCE: Record<HandleRefusal | 'too-many', string> = {
  'not-a-handle': 'That is not a handle. A handle looks like name.example.com.',
  'no-account': 'No account was found for that handle. Check how it is written, or type the account id.',
  'two-accounts': 'That handle points at two different accounts, so neither was taken. Type the account id.',
  'not-read': 'The account that handle points at could not be read just now. Try again, or type the account id.',
  'not-named': 'The account that handle points at does not name the handle as its own, so it was not taken. Type the account id.',
  'proxy': 'Handles cannot be looked up here, because this Swarm Map sends its requests through a proxy. Type the account id.',
  'too-many': 'Too many handles were looked up in a short time. Wait a minute, then try again.',
}

/** How many handles one signed-in person may look up at once, and how soon one more is allowed. */
export const LOOK_UPS_AT_ONCE = 6
export const LOOK_UP_EVERY_MS = 10_000
/**
 * Whether `who` may look one more handle up now. Each person has a small allowance that fills
 * again with time, kept in memory, so a page cannot use the dashboard to ask many hosts in a row.
 */
export function lookUpAllowance(o: { atOnce?: number; everyMs?: number; now?: () => number } = {}): (who: string) => boolean {
  const atOnce = o.atOnce ?? LOOK_UPS_AT_ONCE
  const everyMs = o.everyMs ?? LOOK_UP_EVERY_MS
  const now = o.now ?? Date.now
  const left = new Map<string, { n: number; at: number }>()
  return (who) => {
    const had = left.get(who)
    const n = had === undefined ? atOnce : Math.min(atOnce, had.n + (now() - had.at) / everyMs)
    left.delete(who)
    // Whoever asked longest ago is forgotten first, and starts over with a full allowance.
    if (left.size >= 500) left.delete(left.keys().next().value as string)
    left.set(who, { n: n >= 1 ? n - 1 : n, at: now() })
    return n >= 1
  }
}

/** What is said when the launcher gave an address for the consent page that Swarm Map does not hand on. */
export const CONSENT_BAD_ADDRESS = 'The address of the sign-in tab was not one Swarm Map opens, so the sign-in was stopped. Check the bot account on this page, then sign in again.'

/**
 * Why an address the launcher gave for the consent page is not handed to a page, or undefined when
 * it is: an `https:` address, with no user name or password in it, on one line. A page makes a link
 * of it, so nothing else is let through. `allowLoopback` is for tests only: it also lets plain
 * http through, to 127.0.0.1 or localhost and nowhere else, as the launcher's own tests-only
 * allowance does for the servers it asks.
 */
export function consentUrlProblem(url: string, o: { allowLoopback?: boolean } = {}): string | undefined {
  if (typeof url !== 'string' || url.length === 0 || url.length > 4000 || /[\u0000-\u0020\u007f]/.test(url)) return 'it is not one address on one line'
  let u: URL
  try { u = new URL(url) } catch { return 'it is not an address' }
  if (u.username !== '' || u.password !== '') return 'it carries a sign-in of its own'
  if (u.protocol === 'https:') return undefined
  if (o.allowLoopback === true && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return undefined
  return 'it is not an https address'
}

/**
 * A sign-in as the bot, as a page is given it. `waiting` carries the address of the consent page,
 * to open in a browser on this machine, signed in as the bot account. The address is the account
 * server's own page with the name of the client and the reference of the pushed request: no code,
 * no state and no key. Once the sign-in has ended, the address is gone.
 */
export interface ColibriConsentView {
  /** `none`: no sign-in was started since Swarm Map came up. */
  state: 'none' | 'waiting' | 'stored' | 'failed' | 'cancelled' | 'timed-out'
  /** The consent page. Only while `waiting`. */
  url?: string
  /** Why it failed or ran out of time: the launcher's word, or `bad-address`. */
  code?: ConsentFailure | 'bad-address'
  /** What to do next, for that word. */
  guidance?: string
  startedAt?: string
  endedAt?: string
  /** Whether a grant and its key are stored now. The files are looked at, never opened. */
  signedIn: boolean
}

/** What signing the bot out came to. `cleared` removed the two files and ended nothing at the server. */
export type ColibriSignOutView =
  | { outcome: 'revoked' | 'cleared'; signedIn: boolean }
  | {
    outcome: 'failed'
    code: RevokeFailure
    /** What to do next, for that word. */
    guidance: string
    /** Whether clearing the files on this machine is the next step: the stored sign-in cannot be ended from here. */
    localClearing: boolean
    signedIn: boolean
  }

/** What is said after the two files were removed from this machine and nothing was asked of the server. */
export const CLEARED_NOT_ENDED = 'The sign-in files are removed from this machine. The sign-in itself was not ended at the bot account\'s server: remove this app\'s access in the bot account\'s own settings.'
