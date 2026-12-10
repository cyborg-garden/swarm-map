// What an agent on Colibri keeps between runs, and the two commands that get
// and end its sign-in grant. Nothing here starts an agent.
//
// Two secrets, each in a file the environment points at, as for the Discord
// token (secrets.ts): the grant, and the private key the grant is bound to.
//   - The grant changes at every sign-in and is good for one. Its store writes
//     the new one in one step (a temp file beside it, then a rename), so a
//     crash leaves the old grant or the new one and never part of either. One
//     process at a time holds the store: a lock file beside the grant names
//     its pid, and a second process is refused.
//   - The key is written once, when consent is given, and never again.
// One file that is no secret, in the run's state folder: the connector's
// cursor, so that nothing is delivered twice across a restart.
//
// No grant or key is put in a log line or an error.
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import type { JsonWebKey } from 'node:crypto'
import { consentClientId, endGrant, obtainConsent, type ConsentOptions } from '../../door/connectors/colibri-consent.ts'
import type { ColibriCursor, ColibriCursorStore } from '../../door/connectors/colibri.ts'
import { writeFileAtomic } from '../../services/atomic-file.ts'
import type { ColibriLabConfig } from './config.ts'
import { readSecretFile, secretFileProblem, secretFileWriteProblem } from './secrets.ts'

/** The file that holds the grant. It is rewritten at every sign-in. */
export const GRANT_FILE_ENV = 'SMLAB_COLIBRI_GRANT_FILE'
/** The file that holds the private key the grant is bound to, as a JWK on one line. */
export const DPOP_FILE_ENV = 'SMLAB_COLIBRI_DPOP_FILE'

type Env = Record<string, string | undefined>
const oneLine = (secret: string): boolean => secret.length >= 8 && !/\s/.test(secret)

// ---- The lock ----

const heldHere = new Set<string>()
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/**
 * Take the lock beside the grant file, or throw with a plain reason. The lock is a file made with
 * O_EXCL that holds this process's pid. One left by a process that is gone is taken over.
 * Returns what lets go of it.
 */
export function lockGrant(file: string): () => void {
  const lock = `${file}.lock`
  const mine = `${process.pid}\n`
  if (heldHere.has(lock)) throw new Error('the Colibri grant is already in use by this process')
  const make = (): boolean => {
    let fd: number
    try { fd = openSync(lock, 'wx', 0o600) } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
    try { writeSync(fd, mine) } finally { closeSync(fd) }
    return true
  }
  if (!make()) {
    let holder = NaN
    try { holder = Number(readFileSync(lock, 'utf8').trim()) } catch { /* gone, or not readable: treated as left behind */ }
    if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && pidAlive(holder)) {
      throw new Error(`the Colibri grant is in use by another process (pid ${holder}). A grant is good for one sign-in, so two processes cannot share it. Stop that one first; if it is not an agent, remove ${lock}`)
    }
    // Left by a process that is gone. Put this one's in its place in one step, then make sure no
    // other process that saw the same stale lock did the same a moment later.
    const tmp = `${lock}.${process.pid}.tmp`
    writeFileSync(tmp, mine, { mode: 0o600 })
    renameSync(tmp, lock)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    let now = ''
    try { now = readFileSync(lock, 'utf8') } catch { /* taken away */ }
    if (now !== mine) throw new Error('the Colibri grant was taken by another process that started at the same moment')
  }
  heldHere.add(lock)
  return () => {
    heldHere.delete(lock)
    try { if (readFileSync(lock, 'utf8') === mine) unlinkSync(lock) } catch { /* already gone */ }
  }
}

// ---- The grant ----

export interface GrantStore {
  /** The grant in the file now. Throws, without the value, if the file cannot be used. */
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
  const problem = secretFileProblem(GRANT_FILE_ENV, o.env, o.repoRoot)
  if (problem) throw new Error(problem)
  const file = o.env[GRANT_FILE_ENV] as string
  const release = lockGrant(file)
  // A write that a crash cut short left its temp file behind, with a grant in it. With the lock in hand, none is in use.
  const left = readdirSync(path.dirname(file)).filter((name) => name.startsWith(`.${path.basename(file)}.`) && name.endsWith('.tmp'))
  for (const name of left) { try { unlinkSync(path.join(path.dirname(file), name)) } catch { /* gone */ } }
  if (left.length > 0) o.log?.(`colibri: removed ${left.length} unfinished write(s) of the grant file; the grant in the file is the one in use`)
  return {
    read() {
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
    close: release,
  }
}

/** The key the grant is bound to, from its file. Throws, without the value, if the file cannot be used. */
export function readDpopKey(env: Env, repoRoot: string): JsonWebKey {
  const text = readSecretFile(DPOP_FILE_ENV, env, repoRoot)
  let jwk: unknown
  try { jwk = JSON.parse(text) } catch { jwk = undefined }
  const k = jwk as JsonWebKey | undefined
  if (!k || typeof k !== 'object' || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.d !== 'string') throw new Error(`${DPOP_FILE_ENV} points at a file that does not hold a P-256 key`)
  return k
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
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(cursor) + '\n', { mode: 0o600 })
      renameSync(tmp, file)
    },
  }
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
 * `consent`: get a grant for the config's one room and store it with its key. Throws with a plain
 * reason when nothing was stored. With a grant already stored it refuses, unless `replace`, which
 * ends the stored one at the server first.
 */
export async function consentCommand(o: GrantCommand & { paste?: ConsentOptions['paste']; replace?: boolean }): Promise<void> {
  for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
    const problem = secretFileWriteProblem(name, o.env, o.repoRoot)
    if (problem) throw new Error(problem)
  }
  const grantFile = o.env[GRANT_FILE_ENV] as string
  const dpopFile = o.env[DPOP_FILE_ENV] as string
  if (grantFile === dpopFile) throw new Error(`${GRANT_FILE_ENV} and ${DPOP_FILE_ENV} name the same file. Each secret has its own`)
  const net = { plcUrl: o.colibri.plcUrl, env: o.env, ...o.net }
  const clientId = consentClientId(o.colibri.space)
  const release = lockGrant(grantFile)
  try {
    if (exists(grantFile)) {
      if (!o.replace) throw new Error(`a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`)
      const old = readSecretFile(GRANT_FILE_ENV, o.env, o.repoRoot)
      const oldKey = readDpopKey(o.env, o.repoRoot)
      try { await endGrant({ ...net, did: o.colibri.did, clientId, grant: old, dpopKey: oldKey }) } catch (err) {
        throw new Error(`the stored grant could not be ended at the server (${(err as Error).message}). Nothing was changed`)
      }
      unlinkSync(grantFile)
      o.say('The stored grant is ended at the server, and its file is removed.')
    }
    const got = await obtainConsent({
      ...net, did: o.colibri.did, space: o.colibri.space, paste: o.paste,
      show: (url, how) => {
        o.say('Open this address in a browser and sign in as the agent account. It asks for one room: its messages and reactions, and who holds which role.')
        o.say('')
        o.say(`  ${url}`)
        o.say('')
        o.say(o.paste
          ? `The browser is then sent to an address that starts ${how.redirectUri}, which does not load. Paste that whole address here.`
          : `Waiting for the browser to come back to ${how.redirectUri} on this machine.`)
      },
    })
    try {
      if (!oneLine(got.grant)) throw new Error('the grant is not one secret on one line')
      // The key first: a key with no grant is of no use to anyone, a grant with no key cannot be ended.
      writeFileAtomic(dpopFile, `${JSON.stringify(got.dpopKey)}\n`, { mode: 0o600 })
      writeFileAtomic(grantFile, `${got.grant}\n`, { mode: 0o600 })
    } catch (err) {
      const ended = await endGrant({ ...net, did: o.colibri.did, clientId, grant: got.grant, dpopKey: got.dpopKey })
        .then(() => 'It has been ended at the server', (e: Error) => `It could NOT be ended at the server (${e.message}); end it from the account's own settings`)
      throw new Error(`the grant could not be stored (${(err as Error).message}). ${ended}`)
    }
    o.say(`The grant is stored (${GRANT_FILE_ENV}), and the key it is bound to (${DPOP_FILE_ENV}). Starting an agent on Colibri is not available yet.`)
  } finally { release() }
}

/** `revoke`: end the stored grant at the server, then remove its file. Throws, leaving the file, when the server did not confirm. */
export async function revokeCommand(o: GrantCommand): Promise<void> {
  for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
    const problem = secretFileProblem(name, o.env, o.repoRoot)
    if (problem) throw new Error(problem)
  }
  const grantFile = o.env[GRANT_FILE_ENV] as string
  const release = lockGrant(grantFile)
  try {
    const grant = readSecretFile(GRANT_FILE_ENV, o.env, o.repoRoot)
    const dpopKey = readDpopKey(o.env, o.repoRoot)
    try { await endGrant({ plcUrl: o.colibri.plcUrl, env: o.env, ...o.net, did: o.colibri.did, clientId: consentClientId(o.colibri.space), grant, dpopKey }) } catch (err) {
      throw new Error(`the server did not confirm that the grant is ended (${(err as Error).message}). The grant file is left in place`)
    }
    unlinkSync(grantFile)
    o.say(`The grant is ended at the server, and its file is removed (${GRANT_FILE_ENV}). The key file is left; a new consent writes a new key.`)
  } finally { release() }
}
