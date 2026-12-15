// The chat surface a start puts the agent on: the connector the door is handed,
// the secret that connector signs in with, and the surface named live. One
// plain branch for each surface the launcher can start.
//
// A Colibri start does more than make a connector, because what it signs in
// with changes at every sign-in and because who can answer a request is only
// known once the room has been read:
//   - The grant and its key come from their two files (colibri.ts). The grant
//     store's lock is taken, so a second process on the same grant is refused.
//     Each new grant is told to the sanitizer first and then written in one step.
//   - The connector is wrapped. Its connect() reads the room and the member
//     records once, before the door listens, and refuses the start where the
//     agent could ask for a yes that nobody is able to give.
//   - A room lists an account as a writer once it has posted there, and no
//     request of an unlisted agent can be answered. Nothing but this process
//     posts as the agent, so where the room does not list it the start posts
//     one fixed line (announceLine) and reads again.
//   - The door's listener is kept back until the cell has joined the door
//     (agentJoined). With nobody listening the connector hands nothing on and
//     moves no place, so what is said meanwhile waits in the room for the agent.
//     The wait is said in the log and in the status file (waiting-for-agent).
//     It ends when the launcher says the cell has joined, or when the launcher
//     gives up on the cell and closes the surface, as for any cell that never
//     comes up.
//   - What the connector knows is written to the state folder for `status`.
//   - Closing it, however the run ends, lets go of the lock and keeps the grant.
import { lstatSync } from 'node:fs'
import path from 'node:path'
import type { SurfaceId } from '../../core/policy/types.ts'
import type { SurfaceConnector, SurfaceCreds } from '../../door/connector.ts'
import { consentClientId } from '../../door/connectors/colibri-consent.ts'
import { createColibriHttpTransport, type Resolver } from '../../door/connectors/colibri-http.ts'
import { ColibriConnectRefused, createColibriConnector, type ColibriOptions, type ColibriStatus, type ColibriTransport } from '../../door/connectors/colibri.ts'
import { createDiscordConnector } from '../../door/connectors/discord.ts'
import type { ReceiptLog } from '../../door/receipts.ts'
import { clearSurfaceStatus, createCursorStore, DPOP_FILE_ENV, GRANT_FILE_ENV, grantFileProblem, openGrantStore, readDpopKey, refusalOf, refusedStatus, StartRefused, startStatusWriter, storedGrantProblem, surfaceStatusOf, WAITING_FOR_AGENT, withCode, writeSurfaceStatus, type GrantStore, type StartRefusal, type StartWarning, type SurfaceStatus } from './colibri.ts'
import { approvalSecondsOf, channelIdsOf, colibriAnswerersOf, policyFor, type ColibriLabConfig, type LabConfig } from './config.ts'
import type { StartOptions } from './launch.ts'
import { secretFilePlaceProblem, secretFolderProblem } from './secrets.ts'

// The repo, which no secret file may be inside. The same folder launch.ts names.
const REPO = path.resolve(import.meta.dirname, '..', '..', '..')

export interface StartSurface {
  connector: SurfaceConnector
  creds: Partial<Record<SurfaceId, SurfaceCreds>>
  /** The surfaces whose connector is a real one: named to the door on purpose. */
  live: SurfaceId[]
  /**
   * Let go of what the surface holds beside the connector. The door closes the connector; this is
   * for a start that ends before there is a door. Safe to call more than once.
   */
  close?(): Promise<void>
  /**
   * The agent's cell has joined the door: from here on what the room says is read and handed on.
   * Left out by a surface that hands on from its connect.
   */
  agentJoined?(): void
}

/**
 * Tests only, for a Colibri start: a transport in place of the HTTP one (the in-memory fake), servers
 * on this machine, and shorter waits. The command line never sets any of it.
 */
export interface ColibriTestKnobs {
  /** Used in place of the HTTP transport. */
  transport?: ColibriTransport
  /** Allow servers on this machine, over https or plain http: a local test stack. */
  allowLoopbackHttp?: boolean
  resolve?: Resolver
  /** Settings of the connector a test shortens or replaces: its clock, how often it reads. */
  connector?: Partial<ColibriOptions>
  /** How long the start waits for the member records to be read to their end. Default 30 seconds. */
  guardWaitMs?: number
  /** How long a stop waits for a sign-in that is under way. Default 15 seconds. */
  closeWaitMs?: number
  /** How often the status file may be written, and how often what is known is looked at. Defaults 30 seconds and one second. */
  statusEveryMs?: number
  statusLookMs?: number
}

/** Why Discord closed the gateway for good, in words for whoever runs the agent. */
export function discordRefusal(code: number): string {
  return `Discord refused the bot (code ${code}${code === 4014 ? ': it asked for the Message Content intent, which is not switched on for this bot in the Developer Portal' : ''})`
}

type Env = Record<string, string | undefined>

/**
 * Why a config cannot be started as things stand on this machine, or undefined when nothing here
 * says so. Asked first, before a folder is made or Docker is asked anything. For Colibri: the grant
 * and its key are where they should be, and the grant is one this config signs in with. Nothing is
 * locked and no server is asked.
 */
export function startProblem(config: LabConfig, env: Env = process.env): string | undefined {
  return startRefusal(config, env)?.message
}

/**
 * Whether nothing is at the path a variable names: no file, no link, no folder. Only an absolute
 * path is looked at: a relative one is unfit as it stands, wherever it would lead from here.
 */
function notThere(file: string | undefined): boolean {
  if (!file || !path.isAbsolute(file)) return false
  try { lstatSync(file); return false } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' }
}

/** `startProblem`, as the refusal a start throws: the same sentence, with its word (START_REFUSALS). */
export function startRefusal(config: LabConfig, env: Env = process.env): StartRefused | undefined {
  if (!('colibri' in config)) return undefined
  const folder = secretFolderProblem(GRANT_FILE_ENV, env)
  if (folder) return new StartRefused('secret-files', folder)
  for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
    const problem = name === GRANT_FILE_ENV ? grantFileProblem(env, REPO) : secretFilePlaceProblem(name, env, REPO)
    if (!problem) continue
    // A file that is not there is told apart by looking for it, not by what the sentence about it says.
    return notThere(env[name]) ? new StartRefused('no-grant', `${problem}. Run consent to get the grant and its key`) : new StartRefused('secret-files', problem)
  }
  let unfit: string | undefined
  try { unfit = storedGrantProblem(env, REPO, config.colibri.space) } catch (err) { return new StartRefused('key-unreadable', (err as Error).message) }
  return unfit === undefined ? undefined : new StartRefused('old-client', unfit)
}

/** How many times the room is read again after the one line is posted, half a second apart at most. */
export const ANNOUNCE_READS = 5

/**
 * The one line a start posts as the agent where the room does not list it. The agent's name from
 * the config and fixed words: nothing from a model, and nothing from the cell. A name with an `@`
 * in it is not used, so that the line mentions nobody.
 */
export function announceLine(config: Pick<ColibriLabConfig, 'agentId' | 'persona'>): string {
  return `${config.persona.name.includes('@') ? config.agentId : config.persona.name.normalize('NFC')} is here.`
}

/** What a start did about a room that does not list the agent: nothing, because it is switched off; the line posted and the room read again; or the post refused. */
export type Announced = 'off' | { reads: number } | { error: string }

/**
 * Why the agent may not act in the room as the connector found it, and what to say when it may.
 * `asks` is whether any class of tool waits for an admin's yes; `admins` is how many accounts may
 * give one by name; `adminIds` names them where the connector is also told of approver roles, so that
 * an unheard role holder is not counted as an unheard admin; `announced` is what the start did where
 * the room did not list the agent. A refusal is
 * for a start that would leave the agent asking for a yes nobody can give. A warning names counts only.
 * Each has its word beside it: `code` for the refusal, and `warned` in step with `warn`.
 */
export function roomGuard(s: Pick<ColibriStatus, 'listed' | 'unheard'>, o: { asks: boolean; admins: number; adminIds?: string[]; waitedMs: number; announced?: Announced }): { refuse?: string; code?: StartRefusal; warn: string[]; warned: StartWarning[] } {
  const warn: string[] = []
  const warned: StartWarning[] = []
  if (!s.listed) {
    const why = 'the room does not list the agent\'s account as a writer, so no request the agent posts there can be answered'
    const tried = o.announced ?? 'off'
    const did = tried === 'off' ? 'A room lists an account once it has posted there. A start posts one line as the agent for that, and colibri.announce is false, so nothing was posted'
      : 'error' in tried ? `The start tried to post one line as the agent, which lists an account that may write, and the post failed (${tried.error})`
        : `The start posted one line as the agent and read the room ${tried.reads} more time(s), and the room still does not list it`
    const fix = tried === 'off' ? 'Nothing but a start can post as the agent: set colibri.announce to true for one start'
      : 'Check that the agent\'s account may write in the room, and start again'
    // Two words for the two things to do about it: switch the one line on, or see that the account may write.
    if (o.asks) return { refuse: `${why}, and a tool that waits for an admin would never run. ${did}. ${fix}`, code: tried === 'off' ? 'no-first-line' : 'not-listed', warn, warned }
    warn.push(`${why}. ${did}. No tool waits for an admin, so the agent is started all the same`)
    warned.push(tried === 'off' ? 'warn-no-first-line' : 'warn-not-listed')
  }
  const u = s.unheard
  // An admin whose account could not be looked up is not heard now, and may be on a later try.
  const lost = u?.members.filter((m) => m.why === 'unreachable').length ?? 0
  const passing = lost === 0 ? '' : `. ${lost} of the accounts that cannot be heard could not be looked up just now: no answer from the account's server in time, or an account that does not resolve. That may pass, so try again`
  if (!u) {
    const why = `who can be heard in the room is not known: the community's member records were not read to their end in ${Math.round(o.waitedMs / 1000)} seconds`
    if (o.asks) return { refuse: `${why}, so it cannot be told whether any admin's yes would be heard. Start again; if it says the same, the member records cannot be read with this grant`, code: 'members-unread', warn, warned }
    warn.push(`${why}. No tool waits for an admin, so the agent is started all the same`)
    warned.push('warn-members-unread')
    return { warn, warned }
  }
  // How many of the admins cannot be heard. With approver roles the connector counts their holders
  // too, so the admins are picked out by account. The members list puts those who may answer first.
  const unheardAdmins = o.adminIds === undefined ? u.mayAnswer : u.members.filter((m) => o.adminIds!.includes(m.did)).length
  if (o.admins > 0 && unheardAdmins >= o.admins) {
    const why = `none of the ${o.admins} admin(s) can be heard in the room`
    if (o.asks) return { refuse: `${why}, so nobody could say yes to a tool. An admin must post once in the channel, which lists the account as a writer; if one has, that admin's account is on a server the agent cannot read. Start again once an admin can be heard${passing}`, code: 'no-approver-heard', warn, warned }
    warn.push(`${why}. No tool waits for an admin, so the agent is started all the same${passing}`)
    warned.push('warn-no-approver-heard')
  } else if (unheardAdmins > 0) {
    warn.push(`${unheardAdmins} of the ${o.admins} admin(s) cannot be heard in the room, and cannot say yes to a tool until they have posted once in the channel${passing}`)
    warned.push('warn-approvers-unheard')
  }
  if (u.partial) { warn.push(`roles are withheld until the member records are read whole; ${u.count} member(s) could not be heard when they were last read to their end`); warned.push('warn-roles-withheld') }
  if (u.stale) { warn.push(`the member records could not be read for a while; ${u.count} member(s) could not be heard when they last were`); warned.push('warn-members-stale') }
  return { warn, warned }
}

type SurfaceOptions = Pick<StartOptions, 'config' | 'secrets' | 'log' | 'discord' | 'onFatal'> & Partial<Pick<StartOptions, 'stateDir' | 'colibri' | 'env'>> & {
  /** Told of every secret the surface comes to hold after the start: the door's sanitizer. */
  hold?: (secret: string) => void
  /** The run's receipts. The one line a start posts as the agent does not pass the door, so the surface writes its receipt. */
  receipts?: ReceiptLog
}

/**
 * A connect that failed, as the refusal of the start: its reason, what to do about it, and its word.
 * The connector says which kind of refusal it was; no sentence of its is read for that.
 */
function signInRefusal(err: unknown): StartRefused {
  const message = (err as Error).message
  const kind = err instanceof ColibriConnectRefused ? err.kind : undefined
  if (kind === 'sign-in') return new StartRefused('sign-in-refused', `${message}. The stored grant is spent, ended or not this account's. Run consent --replace to get a new one`)
  if (kind === 'session') return new StartRefused('scope', `${message}. The grant is not one this agent can run on. Run consent --replace to end it and get a new one`)
  return new StartRefused('sign-in-failed', message)
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * The Colibri connector for a start, with its grant, its stores and its guards. Not yet connected.
 * What the last start left in the status file is removed first, and a start that is refused here,
 * before there is a connector, writes why in its place.
 */
function colibriSurface(o: SurfaceOptions & { config: ColibriLabConfig }): StartSurface {
  if (!o.stateDir) throw new Error('a Colibri start needs the run\'s state folder')
  const stateDir = o.stateDir
  clearSurfaceStatus(stateDir)
  try { return colibriSurfaceIn(o, stateDir) } catch (err) {
    const refused = err instanceof StartRefused ? err : new StartRefused('failed', (err as Error).message)
    writeSurfaceStatus(stateDir, refusedStatus(refused.code))
    throw refused
  }
}

function colibriSurfaceIn(o: SurfaceOptions & { config: ColibriLabConfig }, stateDir: string): StartSurface {
  const { colibri } = o.config
  const env = o.env ?? process.env
  const knobs = o.colibri ?? {}
  const policy = policyFor(o.config)
  // Who may answer: the admins by account, and the holders of any approver role.
  const admins = colibriAnswerersOf(policy)
  const adminIds = admins.filter((a) => a.kind === 'user').map((a) => a.id)
  const byRole = admins.length > adminIds.length
  // Every grant this run comes to hold, so that no line this surface writes carries one whatever its text says.
  const held: string[] = []
  const hold = (secret: string): void => {
    if (secret.length >= 8 && !held.includes(secret)) held.push(secret)
    o.hold?.(secret)
  }
  const clean = (line: string): string => held.reduce((text, secret) => text.split(secret).join('[redacted]'), line)
  const log = (line: string): void => { o.log(clean(line)) }

  const unfit = startRefusal(o.config, env)
  if (unfit) throw unfit
  // The lock is taken here. A second process on the same grant is refused by name.
  let store: GrantStore
  try { store = openGrantStore({ env, repoRoot: REPO, hold, log }) } catch (err) { throw new StartRefused('locked', (err as Error).message) }
  let grantStored = true
  let started = false
  let announced = false
  let failedPosts = 0
  let refused: StartRefusal | undefined
  let warned: StartWarning[] = []
  /** Sign-ins that are under way. Each may bring a new grant, and the one it was sent with is spent by then. */
  const signingIn = new Set<Promise<unknown>>()
  let kept: string | undefined
  const keep = (next: string): void => {
    // The connector hands on the grant the transport already wrote. Once is enough.
    if (next === kept) return
    kept = next
    // Known as a secret first, and only then written: nothing in between can put it in a line.
    hold(next)
    try { store.rotate(next); grantStored = true } catch (err) {
      grantStored = false
      log(`colibri: the grant the last sign-in brought could NOT be stored (${(err as Error).message}). This run goes on with it; once it stops, a new consent is needed`)
    }
  }
  let inner: ReturnType<typeof createColibriConnector>
  let grant: string
  try {
    grant = store.read()
    const made = knobs.transport ?? createColibriHttpTransport({
      did: colibri.did, clientId: consentClientId(colibri.space), plcUrl: colibri.plcUrl, env,
      loadDpopKey: () => { const key = readDpopKey(env, REPO); if (typeof key.d === 'string') hold(key.d); return key },
      allowLoopbackHttp: knobs.allowLoopbackHttp, resolve: knobs.resolve,
    })
    // Every sign-in passes here. The grant it brings is written as soon as it is in hand, whoever still
    // waits for the answer, so a stop in the middle of a sign-in does not lose it.
    const transport: ColibriTransport = {
      ...made,
      credentialKey: () => made.credentialKey(), xrpc: (req) => made.xrpc(req), forget: () => made.forget(),
      ...(made.revokeGrant ? { revokeGrant: (g, opts) => made.revokeGrant!(g, opts) } : {}),
      refresh: (g, opts) => {
        const asked = made.refresh(g, opts).then((got) => { if (got.ok) keep(got.refreshToken); return got })
        const tracked = asked.catch(() => {}).finally(() => { signingIn.delete(tracked) })
        signingIn.add(tracked)
        return asked
      },
    }
    inner = createColibriConnector({
      transport, space: colibri.space, did: colibri.did, botRoster: colibri.botRoster, mentionNames: colibri.mentionNames,
      // Who the door lets answer a request, so that the connector says which of them it cannot hear.
      answerers: admins,
      cursor: createCursorStore(stateDir, log),
      onGrantRotated: keep,
      log,
      // Called for a stop that is for good, and also for things the connector only says out loud while it runs on.
      // While the start is still under way, the start itself fails with the reason, so nothing is told here.
      onFatal: (why) => { if (started && inner.status().state !== 'live') o.onFatal?.(clean(`Colibri stopped the agent: ${why}`)) },
      ...knobs.connector,
    })
  } catch (err) {
    store.close()
    throw err
  }

  // The door's listeners, kept until the cell has joined the door: a message handed on before then finds no harness, and is dropped.
  let joined = false
  const waiting: Parameters<SurfaceConnector['onEvent']>[0][] = []
  let writer: ReturnType<typeof startStatusWriter> | undefined
  /** What the status file holds: what the connector knows, and what this start did and found. */
  const known = (): Omit<SurfaceStatus, 'at'> => ({
    ...surfaceStatusOf(inner.status()), ...(announced ? { announced: true as const } : {}), ...(failedPosts > 0 ? { failedPosts } : {}), ...(grantStored ? {} : { grantStored: false as const }),
    ...(refused ? { refused } : {}), ...(warned.length > 0 ? { warned } : {}),
    // Between a room judged fit and the cell joining the door, and only then: a start that failed is not waiting.
    ...(started && !joined && !closing ? { waiting: WAITING_FOR_AGENT } : {}),
  })
  // One close, however often it is asked for. Whoever asks again waits for the same one, so nobody goes on
  // (or ends the process) while a sign-in is still being waited for.
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      await inner.close().catch(() => {})
      // A sign-in that was under way spent the stored grant. It is waited for, so that what it brings is in the file before the lock is let go of.
      if (signingIn.size > 0) await Promise.race([Promise.all([...signingIn]), pause(knobs.closeWaitMs ?? 15_000)])
      writer?.stop()
      // The grant stays in its file for the next start. Only the lock is let go of.
      store.close()
    })()
    return closing
  }

  const connector: SurfaceConnector = {
    id: inner.id,
    async connect(creds) {
      try {
        // A connector that was closed has let go of the lock. It does not sign in again.
        if (closing) throw new StartRefused('stopped-early', 'Colibri: stopped before the agent was started')
        try { await inner.connect(creds) } catch (err) { throw signInRefusal(err) }
        writer = startStatusWriter({ stateDir, log, everyMs: knobs.statusEveryMs, lookMs: knobs.statusLookMs, read: known })
        // Nobody listens yet, so nothing the room says has reached the agent. The room and the member
        // records are read to their end first, and the start is refused where a yes could not be heard.
        const waitMs = knobs.guardWaitMs ?? 30_000
        const began = Date.now()
        while (inner.status().state === 'live' && inner.status().unheard === undefined && Date.now() - began < waitMs) {
          await pause(Math.min(500, waitMs))
          await inner.pollNow()
        }
        let now = inner.status()
        if (now.state !== 'live') throw new StartRefused('stopped-early', `Colibri: ${now.why ?? 'the connector stopped before the room was read'}`)
        // Once in a start, and only where the room does not list the agent: one fixed line, sent as
        // any message is, so the room, the scope and the limits on sending hold for it too.
        let tried: Announced = 'off'
        if (!now.listed && colibri.announce) {
          try {
            const line = announceLine(o.config)
            const sent = await inner.send({ id: colibri.space, kind: 'channel' }, { text: line })
            announced = true
            log('colibri: the room did not list the agent as a writer, so one line was posted as the agent')
            // It did not pass the door, so the door wrote no receipt for it. This is the one.
            o.receipts?.write({
              ts: new Date().toISOString(), agentId: policy.agentId, policyHash: policy.hash,
              event: { kind: 'outbound', surface: 'colibri', room: colibri.space, messageId: sent.id, bytes: Buffer.byteLength(line) },
              verdict: 'deliver', rule: 'start.announce', why: 'The start posted its one fixed line as the agent, because the room did not list the agent as a writer.',
            })
            let reads = 0
            while (reads < ANNOUNCE_READS && inner.status().state === 'live' && !inner.status().listed) {
              await pause(Math.min(500, waitMs))
              await inner.pollNow()
              reads++
            }
            tried = { reads }
          } catch (err) {
            tried = { error: (err as Error).message.replace(/^colibri: /, '') }
          }
          now = inner.status()
          if (now.state !== 'live') throw new StartRefused('stopped-early', `Colibri: ${now.why ?? 'the connector stopped before the room was read'}`)
        }
        const judged = roomGuard(now, { asks: approvalSecondsOf(o.config) !== undefined, admins: adminIds.length, ...(byRole ? { adminIds } : {}), waitedMs: waitMs, announced: tried })
        judged.warn.forEach((line, i) => log(withCode(`colibri: WARNING: ${line}`, judged.warned[i])))
        warned = judged.warned
        if (judged.refuse) throw new StartRefused(judged.code ?? 'failed', `Colibri: ${judged.refuse}`)
        started = true
        if (!joined) log(`colibri: the room is not read until the agent's cell has joined the door (${WAITING_FOR_AGENT})`)
        // What the room was judged on is what `status` shows from the first moment.
        writer.flush()
      } catch (err) {
        // Why, as one word, is in the status file before the lock is let go of: with the connector's last word where there was one.
        refused = refusalOf(err) ?? 'failed'
        await close()
        if (!writer) writeSurfaceStatus(stateDir, refusedStatus(refused))
        throw new StartRefused(refused, clean((err as Error).message))
      }
    },
    onEvent: (cb) => { if (joined) inner.onEvent(cb); else waiting.push(cb) },
    // A post or a reaction that fails is the door's to deal with. It is also said here, for whoever runs the agent.
    send: (room, msg) => inner.send(room, msg).catch((err: Error) => { failedPosts++; log(`colibri: a post could not be made (${err.message.replace(/^colibri: /, '')})`); throw err }),
    facts: (q) => inner.facts(q),
    react: (room, messageId, emoji, on) => inner.react!(room, messageId, emoji, on).catch((err: Error) => { failedPosts++; log(`colibri: a reaction could not be ${on ? 'made' : 'taken back'} (${err.message.replace(/^colibri: /, '')})`); throw err }),
    close,
  }
  const agentJoined = (): void => {
    if (joined) return
    joined = true
    for (const cb of waiting.splice(0)) inner.onEvent(cb)
    if (started && !closing) log("colibri: the agent's cell has joined the door, and the room is read from here on")
    writer?.flush()
  }
  return { connector, creds: { colibri: { token: grant } }, live: ['colibri'], close, agentJoined }
}

/** The connector for the surface the config names, with its secret, not yet connected. */
export function surfaceFor(o: SurfaceOptions): StartSurface {
  const { config } = o
  if ('colibri' in config) return colibriSurface({ ...o, config })
  const connector = createDiscordConnector({
    ...(o.discord ?? {}),
    // The connector posts in these channels and their threads, and refuses any other before a request is made.
    sendScope: channelIdsOf(config), guildId: config.discord.guildId,
    messageContent: config.discord.readAllMessages, log: o.log, onFatal: (code) => o.onFatal?.(discordRefusal(code)),
    // An admin may answer a request with a reaction. Only asked of Discord when a class of tool asks.
    reactions: approvalSecondsOf(config) !== undefined,
  })
  return { connector, creds: { discord: { token: o.secrets.discordToken } }, live: ['discord'] }
}
