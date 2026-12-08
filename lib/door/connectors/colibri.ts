// The Colibri connector: one channel of a Colibri community, read by polling
// and written with space records.
//
// A Colibri channel is a space: a room whose records live in each member's
// own repo, on each member's own server, and are read with a short-lived
// credential the room's owner issues. Like every connector this one decides
// nothing. Every message it reads becomes an event for the door, which asks
// decide(); every post is one the door already allowed.
//
// The rules it keeps:
//   - It signs in with a session scoped to its one room, and to nothing else.
//     A session that reaches further, or one that carries no scope, is not
//     used. Under a room-scoped session the servers refuse a write that is
//     out of bounds.
//   - A post counts as made only once the room lists this account as a writer
//     and shows the record. Until then it is a failed post.
//   - It reads the repos of listed writers only. Who wrote a record is the
//     repo it was read from. Nothing inside a record says who sent it.
//   - Which accounts are bots is the door's own list. What an account says of
//     itself can add to that list and never takes from it.
//   - A reaction is passed on only while the message it is on still has the
//     content hash the door knows. After any edit, a reaction on it is nothing.
//   - It asks for a fresh credential every minute, on a clock of its own. A
//     refusal stops it at once: it forgets what it holds and reads no more,
//     with no wait for the old credential to run out. close() and revoke() do
//     the same, and nothing that was under way when they came is kept.
//   - Each writer is read, handed on and marked as read on its own. A server
//     that fails or never answers holds up nobody else's messages, and a
//     writer's place moves only once a listener has been handed what was read.
//   - Every request has a time limit, every answer a size limit, and every
//     list a page limit.
//   - There are no direct messages here. Every room is a channel.
//
// No library, and no network code of its own: every request goes through the
// transport it is given, which is where request signing and the keys live.
import type { Facts, RoomRef } from '../../core/events.ts'
import type { ConnectorEvent, ConnectorInbound, OutboundMessage, ReactionEvent, SendReceipt, SurfaceConnector } from '../connector.ts'
import { chunk } from './discord.ts'

const NS = 'social.colibri.beta'
export const MESSAGE = `${NS}.message`
export const REACTION = `${NS}.reaction`
export const MENTION = `${NS}.richtext.facet#mention`
export const MEMBER = `${NS}.member`
/** The space a community's account writes its member records in. Its key is always `self`. */
export const MEMBERS_SPACE_TYPE = `${NS}.community.members`

/* eslint-disable @typescript-eslint/no-explicit-any -- records and answers are read field by field, each checked where it is used */
type Raw = Record<string, any>

export type XrpcAuth =
  | { kind: 'none' }
  /** The account's own session. The transport adds the proof that it holds the session's key. */
  | { kind: 'session'; accessToken: string }
  /** A space credential, shown to `audience`. The transport signs the request with the credential's key. */
  | { kind: 'credential'; credential: string; audience: string }

export interface XrpcRequest {
  /** The account whose server is asked. The transport finds that server. */
  host: string
  method: 'GET' | 'POST'
  nsid: string
  params?: Record<string, string | undefined>
  body?: Record<string, unknown>
  auth: XrpcAuth
  /** Aborted when the connector has stopped waiting. A transport gives the request up then. */
  signal?: AbortSignal
  /** The longest answer the connector takes. A transport fails the request instead of reading more. */
  maxBytes?: number
}
export interface XrpcResponse { ok: boolean; status: number; error?: string; body: Raw }

export type Grant =
  | { ok: true; tokenType: string; accessToken: string; refreshToken: string; scope: string; sub: string; expiresInSec: number }
  | { ok: false; error: string }

/**
 * Everything the connector needs from the network. A refusal is an answer
 * (`ok: false`); a server that cannot be reached is a thrown error.
 */
export interface ColibriTransport {
  /** Trade the stored grant for a fresh session. The answer carries the grant to keep for next time. */
  refresh(refreshToken: string, opts?: { signal?: AbortSignal; maxBytes?: number }): Promise<Grant>
  /** Tell the account's server the grant is over. Best effort. */
  revokeGrant?(refreshToken: string): Promise<void>
  /** The public key that space credentials are issued to. */
  credentialKey(): string
  xrpc(req: XrpcRequest): Promise<XrpcResponse>
  /** Forget every key and token held. Nothing can be signed after this, until a new sign-in loads the keys again. */
  forget(): void
}

/** What the connector remembers between runs, so nothing is delivered twice. It holds no secret and no text. */
export interface ColibriCursor {
  space: string
  /** Per writer, the last revision handed on. */
  revs: Record<string, string>
  /** Messages already handed on: id, content hash (empty once deleted), and whether it was ever edited. */
  known: ([string, string, boolean] | [string, string, boolean, boolean])[]
  /** Reaction records already looked at. */
  reactions: string[]
  /** The accounts the room listed as writers at the last read. */
  listed?: string[]
  /** For a writer that turned up on the list after the connector started: the revision its messages are read from. */
  floors?: Record<string, string>
  /** When the writer list was last looked at, in milliseconds. */
  seenAt?: number
  /** Records of the agent's own that it tried to write and could not confirm. */
  own?: string[]
}
export interface ColibriCursorStore { load(): ColibriCursor | undefined; save(cursor: ColibriCursor): void }

export interface ColibriOptions {
  transport: ColibriTransport
  /** The one channel this agent is for: `at:space/<community>/<type>/<key>`. */
  space: string
  /** This agent's own account. */
  did: string
  /** The accounts the door knows to be agents. An account on this list is a bot whatever it says of itself. */
  botRoster: string[]
  /**
   * What an account says of itself, where something has read its profile. A hint: `true` marks an
   * account off the roster as a bot too. `false` changes nothing.
   */
  selfDeclaredBot?: (did: string) => boolean | undefined
  /**
   * The names a client writes when it mentions this agent: its handle, its display name. A mention
   * counts as the agent's name written out only where the mentioned text is `@` and one of these,
   * or `@` and the agent's DID.
   */
  mentionNames?: string[]
  /**
   * A writer that turns up on the list is read from the last time the connector looked at the list
   * without it, less this allowance for clocks that differ between servers. Default five minutes.
   * It is advice: a server stamps its own revisions. The bound that holds whatever a server says
   * is `newWriterBacklog`.
   */
  listingSlackMs?: number
  /**
   * How many records are taken from a writer new to the list, of what its repo holds when it is
   * first read to its end: the newest ones. Default 20.
   */
  newWriterBacklog?: number
  /** How often the room is read. Default one second. */
  pollMs?: number
  /** How often a fresh credential is asked for. A removed agent stops within this long. Default one minute. */
  renewMs?: number
  /** Read who holds which role from the community's members space. Default true. */
  roles?: boolean
  /** Roles last read longer ago than this are not used: nobody holds one. Default twice `renewMs`. */
  rolesMaxStaleMs?: number
  cursor?: ColibriCursorStore
  /** Called with the grant to keep, each time the session is refreshed. It is a secret: store it, never log it. */
  onGrantRotated?: (refreshToken: string) => void
  /** A post longer than this is cut into pieces. */
  maxMessageChars?: number
  /** How many accounts one post may mention. Default none: nothing the model writes mentions anyone. */
  maxOutboundMentions?: number
  /** A message longer than this is cut before it is handed on. Default 16 000 characters. */
  maxInboundChars?: number
  /** How many attachments of one message are handed on. Default 10. */
  maxAttachments?: number
  /** How long one request may take. Default 15 seconds. */
  requestTimeoutMs?: number
  /** The longest answer taken from any server. Default 2 MB. */
  maxResponseBytes?: number
  /** How many ops or writers are asked for at a time. Default 100. */
  pageSize?: number
  /** How many pages of one writer's ops are read in one go. The rest waits for the next read. Default 10. */
  maxPagesPerWriter?: number
  /** How many pages of the writer list are read. Default 20. */
  maxWriterPages?: number
  /** How many ops are handed on in one read of the room. Writers beyond it wait for the next. Default 2000. */
  maxOpsPerTick?: number
  /** How many messages are remembered by content hash. One that is forgotten can no longer be approved by a reaction. Default 5000. */
  knownMax?: number
  /** State changes, as plain lines. Never a token, never message text. */
  log?: (line: string) => void
  /** Called once if the connector stops for good: a refused sign-in or a refused credential. */
  onFatal?: (why: string) => void
  /** How long revoke() waits for the account's server to hear that the grant is over. Default three seconds. */
  revokeWaitMs?: number
  now?: () => number
}

export interface ColibriStatus {
  /** `stopped` is for good, after a refusal: `why` says which. */
  state: 'idle' | 'live' | 'closed' | 'stopped' | 'revoked'
  why?: string
  /** Whether any token or credential is in memory here. Never true once closed, stopped or revoked. */
  holding: boolean
  /** Records of writers new to the list that were not handed on: older than the last look, or beyond the newest few. */
  dropped: { byFloor: number; byCap: number }
}

export interface ColibriConnector extends SurfaceConnector {
  /** Read the room once, now. The timer does the same. */
  pollNow(): Promise<void>
  /**
   * Cut the agent off: forget everything held, stop reading, end the grant, and never connect again.
   * A connector that is closed or stopped holds no grant, so the caller gives it the stored one to end.
   * When no grant could be ended, `status().why` and `onFatal` say so.
   */
  revoke(opts?: { grant?: string }): Promise<void>
  /** Whether the connector is running, and if it stopped for good, why. */
  status(): ColibriStatus
}

/**
 * A post that did not go through. `left` names the records of it that are still stored in the
 * room. `uncertain` is set when the server never answered, so the record may or may not be there.
 */
export class ColibriSendError extends Error {
  left: string[]
  uncertain: boolean
  constructor(message: string, left: string[] = [], uncertain = false) {
    super(message)
    this.name = 'ColibriSendError'
    this.left = left
    this.uncertain = uncertain
  }
}

export interface SpaceRef { authority: string; type: string; skey: string }
export function parseSpace(uri: string): SpaceRef | undefined {
  const m = /^at:space\/(did:[^/\s]+)\/([^/\s]+)\/([^/\s]+)$/.exec(uri)
  return m ? { authority: m[1], type: m[2], skey: m[3] } : undefined
}

/** A message's id: the address of its record. The account in it is the repo the record sits in. */
export const recordId = (space: string, did: string, collection: string, rkey: string): string => `${space}/${did}/${collection}/${rkey}`

export function parseRecordId(id: string, space: string): { did: string; collection: string; rkey: string } | undefined {
  if (!id.startsWith(`${space}/`)) return undefined
  const parts = id.slice(space.length + 1).split('/')
  if (parts.length !== 3 || parts.some((p) => p === '') || !parts[0].startsWith('did:')) return undefined
  return { did: parts[0], collection: parts[1], rkey: parts[2] }
}

/**
 * Why a session's scope is not the room-pinned one this connector needs, or
 * undefined when it is. The scope must name this room and nothing wider: one
 * community, one channel key. `readOnly` lists spaces the session may also
 * read (the members space), and may not write.
 */
export function scopeProblem(scope: string, space: string, readOnly: string[] = []): string | undefined {
  const tokens = scope.split(/\s+/).filter((t) => t !== '')
  if (!tokens.includes('atproto')) return 'the session carries no scope'
  let pinned = false
  for (const token of tokens) {
    if (token === 'atproto') continue
    if (!token.startsWith('space:')) return 'the session reaches beyond its room'
    const at = token.indexOf('?')
    const type = at < 0 ? token.slice(6) : token.slice(6, at)
    const q = new URLSearchParams(at < 0 ? '' : token.slice(at + 1))
    const authority = q.getAll('authority')
    const skey = q.getAll('skey')
    // An agent's session never carries a right to manage a room, its own or any other.
    if (q.has('manage') || q.getAll('action').includes('manage')) return 'the session carries a right to manage a room'
    if (authority.length !== 1 || skey.length !== 1) return 'the session is not pinned to one room'
    const ref = `at:space/${authority[0]}/${type}/${skey[0]}`
    if (ref === space) { pinned = true; continue }
    const actions = q.getAll('action')
    if (readOnly.includes(ref) && actions.length > 0 && actions.every((a) => a === 'read')) continue
    return 'the session reaches a room other than its own'
  }
  return pinned ? undefined : 'the session is not pinned to its room'
}

/** The door's roster decides. A self-description can only add. */
export function isBotAccount(did: string, roster: ReadonlySet<string>, selfDeclared?: boolean): boolean {
  return roster.has(did) || selfDeclared === true
}

export interface MappingContext {
  space: string
  self: string
  isBot: (did: string) => boolean
  rolesOf: (did: string) => string[]
  /** Whether this record key is a message of the agent's own that the connector posted or read, and that is still there. */
  isOwnMessage: (rkey: string) => boolean
  /** The names a mention of the agent is written with, besides its DID. */
  mentionNames?: string[]
  maxChars?: number
  maxAttachments?: number
}

/** Fields of a record are read up to these sizes, and no further. */
const MAX_FACETS = 100
const MAX_NAME = 200

/**
 * One message record as the door's event. `repo` is the account whose repo the
 * record was read from, and is the only source of who sent it. Returns
 * undefined for a record that is neither text nor attachments.
 */
export function toInbound(repo: string, rkey: string, value: unknown, ctx: MappingContext): ConnectorInbound | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Raw
  const attachments = (Array.isArray(v.attachments) ? v.attachments.slice(0, ctx.maxAttachments ?? 10) : []).map((a: Raw) => ({
    id: String(a?.blob?.ref?.$link ?? '').slice(0, MAX_NAME), name: String(a?.name ?? '').slice(0, MAX_NAME), bytes: Number(a?.blob?.size) || 0,
  }))
  // A message with nothing but attachments is still a message: its text is empty.
  if (typeof v.text !== 'string' && attachments.length === 0) return undefined
  const whole: string = typeof v.text === 'string' ? v.text : ''
  const bytes = Buffer.from(whole, 'utf8')
  const names = [ctx.self, ...(ctx.mentionNames ?? [])].map((n) => `@${n}`.toLowerCase())
  let mention = false
  let inlineMention = false
  for (const facet of Array.isArray(v.facets) ? v.facets.slice(0, MAX_FACETS) : []) {
    const feats = Array.isArray(facet?.features) ? facet.features.slice(0, MAX_FACETS) : []
    if (!feats.some((f: Raw) => f?.$type === MENTION && f.did === ctx.self)) continue
    mention = true
    const start = facet?.index?.byteStart; const end = facet?.index?.byteEnd
    // Written in the text: the stretch the mention covers is the agent's own name, and nothing else.
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= bytes.length
      && names.includes(bytes.subarray(start, end).toString('utf8').toLowerCase())) inlineMention = true
  }
  const parent = v.parent !== null && typeof v.parent === 'object' && typeof v.parent.did === 'string' && typeof v.parent.rkey === 'string'
    && v.parent.did !== '' && v.parent.rkey !== '' && v.parent.did.length <= MAX_NAME && v.parent.rkey.length <= MAX_NAME
    ? { did: v.parent.did as string, rkey: v.parent.rkey as string } : undefined
  const max = ctx.maxChars ?? 16_000
  let text = whole
  if (text.length > max) {
    // Never between the two halves of one character.
    text = text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max)
  }
  return {
    kind: 'inbound', surface: 'colibri', messageId: recordId(ctx.space, repo, MESSAGE, rkey),
    // There is no direct message on this surface: every room is a channel.
    room: { id: ctx.space, kind: 'channel' }, isDm: false,
    ...(parent ? { replyTo: recordId(ctx.space, parent.did, MESSAGE, parent.rkey) } : {}),
    sender: { id: repo, display: repo, isBot: ctx.isBot(repo), isSelf: repo === ctx.self, roles: ctx.rolesOf(repo) },
    mention, inlineMention,
    // A reply to the agent names a message of the agent's that is really there. Naming its account is not enough.
    replyToAgent: parent !== undefined && parent.did === ctx.self && ctx.isOwnMessage(parent.rkey),
    text,
    attachments,
  }
}

/** A refusal: the answer was no. Trying again will not change it. */
class Refused extends Error {}
/** The connector was closed or revoked while this was under way. Nothing it had in hand is kept. */
class Stopped extends Error {}
/** Answers that mean the credential in hand is no longer good. */
const CREDENTIAL_GONE = new Set(['JwtExpired', 'CredentialRevoked', 'InvalidCredential'])
/** Answers that are not a no: the server is busy, or failing. Worth asking again. */
const retryable = (status: number): boolean => status >= 500 || status === 408 || status === 425 || status === 429
const MAX_FIELD = 512
const READS_AT_ONCE = 8

const REACTION_READS = 3
const MAX_PENDING = 200

/** A time in microseconds as a revision: text that sorts in time order, as servers write them. */
const B32 = '234567abcdefghijklmnopqrstuvwxyz'
function tidOf(micros: number): string {
  let n = Math.max(0, Math.floor(micros))
  let out = ''
  for (let i = 0; i < 11; i++) { out = B32[n % 32] + out; n = Math.floor(n / 32) }
  return `${out}22`
}

/**
 * `cid` is empty once the message is deleted. `edited` is for good: it also covers a delete.
 * `unread` marks a message whose body has not been read yet: only a version already replaced was seen.
 */
interface Known { cid: string; edited: boolean; unread?: boolean }
interface Reacted { id: string; target: string; event: ReactionEvent; reads: number }
interface Op { rev: string; collection: string; rkey: string; cid: string | null; prev: string | null; value: unknown }
interface Held { value: string; space: string }
interface Written { id: string; rkey: string; cid: string }

export function createColibriConnector(opts: ColibriOptions): ColibriConnector {
  const ref = parseSpace(opts.space)
  if (!ref) throw new Error('colibri: the room is not a space reference')
  const { transport, space } = opts
  const self = opts.did
  const authority = ref.authority
  const membersSpace = `at:space/${authority}/${MEMBERS_SPACE_TYPE}/self`
  const wantRoles = opts.roles !== false
  const roster = new Set(opts.botRoster)
  const log = opts.log ?? (() => {})
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? 1000
  const renewMs = opts.renewMs ?? 60_000
  const rolesMaxStaleMs = opts.rolesMaxStaleMs ?? renewMs * 2
  const requestTimeoutMs = opts.requestTimeoutMs ?? 15_000
  const maxBytes = opts.maxResponseBytes ?? 2_000_000
  const pageSize = opts.pageSize ?? 100
  const maxPages = opts.maxPagesPerWriter ?? 10
  const maxWriterPages = opts.maxWriterPages ?? 20
  const maxOps = opts.maxOpsPerTick ?? 2000
  const knownMax = opts.knownMax ?? 5000
  const maxMentions = opts.maxOutboundMentions ?? 0
  const listingSlackMs = opts.listingSlackMs ?? 300_000
  const newWriterBacklog = opts.newWriterBacklog ?? 20
  const listeners: ((e: ConnectorEvent) => void)[] = []

  // What is delivered once stays delivered once: this outlives close() and a new connect().
  const revs = new Map<string, string>()
  const known = new Map<string, Known>()
  const reactionsSeen = new Set<string>()
  /** Writers the room listed at the last read. One that turns up outside it is newly listed. */
  let listed = new Set<string>()
  /** For a writer new to the list, the revision its messages are read from. Nothing older is ever handed on. */
  const floors = new Map<string, string>()
  /** A new writer's newest records, kept in memory until its repo has been read to its end. */
  const backlog = new Map<string, Op[]>()
  const dropped = { byFloor: 0, byCap: 0 }
  /** When the list was last looked at. A writer new to the list is read from then on. */
  let seenAt: number | undefined
  /** Reactions whose message has not been read yet. Each waits a few reads, in memory only. */
  const pending = new Map<string, Reacted>()
  /** Records the agent tried to write and could not confirm. They are never handed back as heard. */
  const ownWrites = new Set<string>()
  let lastOwnMicros = 0
  let baselined = false
  let loaded = false
  const roles = new Map<string, string[]>()
  const memberOf = new Map<string, string>()
  let membersRev: string | undefined
  /** When the member records were last read to their end. */
  let rolesReadAt: number | undefined
  let rolesWarned = false
  const myReactions = new Map<string, string>()

  // Everything secret. All of it is let go of by letGo().
  let refreshToken: string | undefined
  let session: { accessToken: string; expAt: number } | undefined
  let credential: Held | undefined
  let membersCredential: Held | undefined
  let renewAt = 0

  let live = false
  let revoked = false
  let state: Omit<ColibriStatus, 'holding' | 'dropped'> = { state: 'idle' }
  /** Bumped by every stop and every connect, so work that was under way can tell, and keep nothing. */
  let gen = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewTimer: ReturnType<typeof setInterval> | undefined
  let line: Promise<void> = Promise.resolve()
  let posting: Promise<unknown> = Promise.resolve()
  /** Posts under way. While there is one, the agent's own repo is not read: the post is checked first. */
  let sending = 0
  /** Sign-in requests that are out, by the grant each was sent with. A grant is never sent twice. */
  const signing = new Map<string, Promise<void>>()
  let renewing: { my: number; done: Promise<void> } | undefined

  const isBot = (did: string): boolean => did === self || isBotAccount(did, roster, opts.selfDeclaredBot?.(did))
  /** Roles are used only while they were read lately. Past that, nobody holds one. */
  function rolesFresh(): boolean {
    const fresh = rolesReadAt !== undefined && now() - rolesReadAt <= rolesMaxStaleMs
    if (!fresh && rolesReadAt !== undefined && !rolesWarned) { rolesWarned = true; log('colibri: roles could not be read for too long, so nobody is taken to hold one') }
    if (fresh) rolesWarned = false
    return fresh
  }
  const rolesOf = (did: string): string[] => (rolesFresh() ? roles.get(did) ?? [] : [])
  const ctx: MappingContext = {
    space, self, isBot, rolesOf,
    isOwnMessage: (rkey) => (known.get(recordId(space, self, MESSAGE, rkey))?.cid ?? '') !== '',
    mentionNames: opts.mentionNames, maxChars: opts.maxInboundChars, maxAttachments: opts.maxAttachments,
  }
  const sender = (did: string) => ({ id: did, display: did, isBot: isBot(did), isSelf: did === self, roles: rolesOf(did) })

  /** Stop reading and let go of every token and credential held here. Nothing is waited for. */
  function letGo(): void {
    gen++
    live = false
    if (timer) clearTimeout(timer)
    if (renewTimer) clearInterval(renewTimer)
    timer = undefined
    renewTimer = undefined
    refreshToken = undefined
    session = undefined
    credential = undefined
    membersCredential = undefined
  }
  function drop(): void {
    letGo()
    transport.forget()
  }

  function fatal(why: string): void {
    if (!live) return
    drop()
    state = { state: 'stopped', why }
    log(`colibri: stopped for good: ${why}`)
    opts.onFatal?.(why)
  }

  /** Keep a message's hash. When there are too many, the oldest of someone else's goes first: it can then no longer be approved. */
  function remember(id: string, k: Known): void {
    known.delete(id)
    known.set(id, k)
    if (known.size <= knownMax) return
    const mine = `${space}/${self}/`
    let out: string | undefined
    for (const key of known.keys()) { if (!key.startsWith(mine)) { out = key; break } }
    known.delete(out ?? (known.keys().next().value as string))
  }

  function saveCursor(): void {
    opts.cursor?.save({
      space, revs: Object.fromEntries(revs),
      known: [...known].map(([id, k]) => (k.unread ? [id, k.cid, k.edited, true] : [id, k.cid, k.edited])),
      reactions: [...reactionsSeen],
      listed: [...listed],
      floors: Object.fromEntries(floors),
      ...(seenAt !== undefined ? { seenAt } : {}),
      own: [...ownWrites],
    })
  }

  /** Give a request its time limit. The caller stops waiting then; the signal tells the transport to stop too. */
  function within<T>(make: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController()
    let t: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      t = setTimeout(() => { ac.abort(); reject(new Error('colibri: a server did not answer in time')) }, requestTimeoutMs)
      t.unref?.()
    })
    // A transport that throws at once is a failed request like any other.
    const asked = new Promise<T>((resolve) => resolve(make(ac.signal)))
    return Promise.race([asked, late]).finally(() => clearTimeout(t))
  }
  const call = (req: XrpcRequest): Promise<XrpcResponse> => within((signal) => transport.xrpc({ ...req, signal, maxBytes }))

  /** Said once when a grant may still be good at the account server after a revoke. */
  function notEnded(why = 'revoked here, but a grant could not be ended at the account server'): void {
    if (state.state === 'revoked' && state.why !== undefined) return
    state = { state: 'revoked', why }
    log(`colibri: ${why}`)
    opts.onFatal?.(why)
  }
  /** Tell the account's server a grant is over, within one time limit. A failure is said, never passed over. */
  async function endGrant(token: string): Promise<void> {
    try {
      const end = transport.revokeGrant?.bind(transport)
      if (!end) throw new Error('colibri: this transport cannot end a grant')
      await within(() => end(token))
    } catch {
      notEnded()
    }
  }
  /** A grant that arrived after the connector stopped. It is never used: ended if the agent was revoked, handed back for safe keeping if not. */
  async function lateGrant(token: string): Promise<void> {
    if (revoked) await endGrant(token)
    else opts.onGrantRotated?.(token)
  }

  /**
   * Take a fresh session. Refused unless it is this account's, key-bound, and pinned to this room.
   * A session that is refused came with a grant of its own: that one is ended at the server, or,
   * failing that, handed back, so that none is left live and unknown.
   */
  async function take(g: Grant): Promise<void> {
    if (!g.ok) throw new Refused('the sign-in was refused')
    const problem = g.tokenType.toLowerCase() !== 'dpop' ? 'the session is not a scoped, key-bound one'
      : g.sub !== self ? 'the session belongs to another account'
        : scopeProblem(g.scope, space, wantRoles ? [membersSpace] : [])
    if (problem) {
      try {
        const end = transport.revokeGrant?.bind(transport)
        if (!end) throw new Error('colibri: this transport cannot end a grant')
        await within(() => end(g.refreshToken))
        log('colibri: a session that was refused had its grant ended at the account server')
      } catch {
        log('colibri: a session that was refused had a grant that could not be ended, and it was handed back')
        opts.onGrantRotated?.(g.refreshToken)
      }
      throw new Refused(problem)
    }
    session = { accessToken: g.accessToken, expAt: now() + g.expiresInSec * 1000 }
    if (g.refreshToken !== refreshToken) {
      refreshToken = g.refreshToken
      opts.onGrantRotated?.(g.refreshToken)
    }
  }

  /**
   * A fresh session from the grant. A grant is good for one use, so it is sent once: while a request
   * with it is unanswered, every sign-in with that grant waits for that same request, across a close
   * and a new connect too. A caller waits one time limit. The request stays out for four and is then
   * given up; if it has still not settled a time limit later, the grant may be spent with nothing
   * to show for it, and the connector stops for good.
   */
  function signIn(my: number): Promise<void> {
    const grant = refreshToken
    if (!grant) return Promise.reject(new Refused('there is no grant to sign in with'))
    let outstanding = signing.get(grant)
    if (!outstanding) {
      const ac = new AbortController()
      const giveUp = setTimeout(() => ac.abort(), requestTimeoutMs * 4)
      const wedged = setTimeout(() => {
        signing.delete(grant)
        if (refreshToken === grant) fatal('a sign-in was never answered, so its grant may be spent')
        else log('colibri: a sign-in was never answered, so its grant may be spent')
      }, requestTimeoutMs * 5)
      giveUp.unref?.(); wedged.unref?.()
      outstanding = (async () => {
        let g: Grant
        try {
          g = await transport.refresh(grant, { signal: ac.signal, maxBytes })
        } finally {
          clearTimeout(giveUp); clearTimeout(wedged)
          signing.delete(grant)
        }
        // Used only where this grant is still the one in hand: by this connect or by a later one given the same grant.
        if (refreshToken !== grant) {
          if (g.ok) await lateGrant(g.refreshToken)
          throw new Stopped()
        }
        await take(g)
      })()
      signing.set(grant, outstanding)
      void outstanding.catch(() => {})
    }
    const out = outstanding
    return within(() => out).then(() => { if (my !== gen) throw new Stopped() })
  }

  /**
   * A call to this account's own server, under its session. A session that ran out is renewed once.
   * `evenIfStopped` hands the answer back although the connector stopped meanwhile, for a write whose
   * outcome has to be known.
   */
  async function own(my: number, method: 'GET' | 'POST', nsid: string, part: { params?: Record<string, string | undefined>; body?: Record<string, unknown> }, evenIfStopped = false): Promise<XrpcResponse> {
    for (let attempt = 0; ; attempt++) {
      if (my !== gen) throw new Stopped()
      if (!session || now() >= session.expAt - 30_000) await signIn(my)
      if (my !== gen || !session) throw new Stopped()
      const res = await call({ host: self, method, nsid, ...part, auth: { kind: 'session', accessToken: session.accessToken } })
      if (my !== gen) { if (evenIfStopped) return res; throw new Stopped() }
      if (res.status !== 401 || attempt > 0) return res
      session = undefined
    }
  }

  /** Ask the room's owner for a credential. A no is a Refused. A busy or failing server is not a no. */
  async function credentialFor(my: number, target: string): Promise<Held> {
    const del = await own(my, 'GET', 'com.atproto.space.getDelegationToken', { params: { space: target } })
    if (!del.ok || typeof del.body.token !== 'string') {
      if (retryable(del.status)) throw new Error('colibri: the account server did not answer')
      throw new Refused('this account was refused a pass to the room')
    }
    const az = await call({
      host: authority, method: 'POST', nsid: 'com.atproto.space.authorizeSpaceSync', auth: { kind: 'none' },
      body: { space: target, credentialKey: transport.credentialKey(), delegationToken: del.body.token },
    })
    if (!az.ok || typeof az.body.credential !== 'string') {
      if (retryable(az.status)) throw new Error('colibri: the room server did not answer')
      throw new Refused('the room refused this account a credential')
    }
    return { value: az.body.credential, space: target }
  }

  /** The renew step, one at a time. The room credential must be had; without the members one, roles go stale and then nobody has one. */
  function renew(my: number): Promise<void> {
    if (renewing?.my === my) return renewing.done
    const done = (async () => {
      const fresh = await credentialFor(my, space)
      if (my !== gen) throw new Stopped()
      credential = fresh
      renewAt = now() + renewMs
      if (!wantRoles) return
      try {
        const forMembers = await credentialFor(my, membersSpace)
        if (my !== gen) throw new Stopped()
        membersCredential = forMembers
      } catch (err) {
        if (err instanceof Stopped || my !== gen) throw new Stopped()
        membersCredential = undefined
        if (err instanceof Refused) {
          // A plain no: this account may not read roles, so it knows of none.
          if (roles.size > 0) log('colibri: roles cannot be read, so nobody is taken to hold one')
          roles.clear(); memberOf.clear(); membersRev = undefined; rolesReadAt = undefined
        }
      }
    })()
    const entry = { my, done }
    renewing = entry
    void done.catch(() => {}).finally(() => { if (renewing === entry) renewing = undefined })
    return done
  }

  /** The renewal clock. It runs beside the reads, so a slow member server never delays it. */
  async function renewIfDue(timer = false): Promise<boolean> {
    const my = gen
    if (!live) return false
    // The timer asks every time it fires: its interval is the renewal interval. A read asks only when one is due.
    if (!timer && credential && now() < renewAt) return true
    try {
      await renew(my)
      return my === gen
    } catch (err) {
      if (err instanceof Stopped || my !== gen) return false
      if (err instanceof Refused) { fatal(err.message); return false }
      // Not a no, but not a yes either: nothing is read until a fresh credential is in hand.
      log('colibri: the room could not be reached, so nothing is read until it can')
      return false
    }
  }

  /** A read under a credential. For the room, a credential that is no longer good is replaced once. */
  async function read(my: number, which: 'room' | 'members', host: string, nsid: string, params: Record<string, string | undefined>): Promise<XrpcResponse> {
    for (let attempt = 0; ; attempt++) {
      const held = which === 'room' ? credential : membersCredential
      if (my !== gen) throw new Stopped()
      if (!held) throw new Error('colibri: no credential in hand')
      const res = await call({ host, method: 'GET', nsid, params, auth: { kind: 'credential', credential: held.value, audience: host } })
      if (my !== gen) throw new Stopped()
      if (res.ok || which !== 'room' || attempt > 0 || !CREDENTIAL_GONE.has(res.error ?? '')) return res
      await renew(my)
    }
  }

  const short = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_FIELD
  const opsOf = (res: XrpcResponse): Op[] => (Array.isArray(res.body.ops) ? res.body.ops : [])
    .filter((o: Raw) => short(o?.rev) && short(o.collection) && short(o.rkey))
    .map((o: Raw) => ({ rev: o.rev, collection: o.collection, rkey: o.rkey, cid: short(o.cid) ? o.cid : null, prev: short(o.prev) ? o.prev : null, value: o.value ?? null }))

  /**
   * One repo's ops after `since`, a page at a time, up to the page limit. Returns whole revisions
   * only, and the revision to carry on from. Undefined when the server said no.
   */
  async function opsAfter(my: number, which: 'room' | 'members', target: string, repo: string, since: string | undefined, budget?: { left: number }): Promise<{ ops: Op[]; next: string | undefined; done: boolean } | undefined> {
    const ops: Op[] = []
    let cursor: string | undefined
    let done = false
    for (let page = 0; page < maxPages && !done; page++) {
      const res = await read(my, which, repo, 'com.atproto.space.listRepoOps', { space: target, repo, since, limit: String(pageSize), cursor })
      if (!res.ok) { log(`colibri: one repo could not be read (status ${res.status})`); return undefined }
      const got = opsOf(res)
      ops.push(...got)
      // Once one read of the room has all it will hand on, no further page is fetched.
      if (budget) budget.left -= got.length
      cursor = short(res.body.cursor) ? res.body.cursor : undefined
      done = cursor === undefined
      // The cap never cuts a commit in two: paging stops for it only once a second revision is in hand.
      if (budget && budget.left <= 0 && ops.some((o) => o.rev !== ops[0].rev)) break
    }
    // In the order the server keeps them. Ops of one revision stay together.
    ops.sort((a, b) => (a.rev < b.rev ? -1 : a.rev > b.rev ? 1 : 0))
    if (done) return { ops, next: ops.length > 0 ? ops[ops.length - 1].rev : undefined, done }
    // More is waiting. The last revision read may be cut in two by the page, so it is left for next time.
    const last = ops[ops.length - 1]?.rev
    const whole = ops.filter((o) => o.rev !== last)
    if (whole.length === 0) {
      log('colibri: one revision holds more ops than are read at a time, and was passed over')
      return { ops: [], next: last, done }
    }
    return { ops: whole, next: whole[whole.length - 1].rev, done }
  }

  /** The room's writers and their revisions, every page of the list. Undefined when it could not be read. */
  async function writersNow(my: number): Promise<Map<string, string> | undefined> {
    const out = new Map<string, string>()
    let cursor: string | undefined
    for (let page = 0; page < maxWriterPages; page++) {
      const res = await read(my, 'room', authority, 'com.atproto.space.listWriters', { space, limit: String(pageSize), cursor })
      if (!res.ok) { log(`colibri: the writer list could not be read (status ${res.status})`); return undefined }
      const rows: Raw[] = Array.isArray(res.body.repos) ? res.body.repos : []
      for (const r of rows) {
        if (!short(r?.repo)) continue
        // An entry with a revision is a writer. One without is an account taken off the list.
        if (short(r.repoRev) && !String(r.$type ?? '').endsWith('#repoRemoved')) out.set(r.repo, r.repoRev)
        else out.delete(r.repo)
      }
      const next = short(res.body.cursor) ? res.body.cursor : undefined
      // A page that is not full is the last one.
      if (rows.length < pageSize || next === undefined || next === cursor) return out
      cursor = next
    }
    log('colibri: the writer list is longer than is read, and was cut')
    return out
  }

  /** Who holds which role: read from the community account's own repo, and from no other. */
  async function readMembers(my: number): Promise<void> {
    if (!membersCredential) return
    let got: Awaited<ReturnType<typeof opsAfter>>
    try {
      got = await opsAfter(my, 'members', membersSpace, authority, membersRev)
    } catch (err) {
      if (err instanceof Stopped) throw err
      return
    }
    if (!got) return
    for (const op of got.ops) {
      if (op.collection !== MEMBER) continue
      const v = op.value as Raw | null
      const before = memberOf.get(op.rkey)
      const named = op.cid !== null && v && short(v.subject) && Array.isArray(v.roles) ? (v.subject as string) : undefined
      // A record that is deleted, or now names someone else, no longer gives a role to whoever it named.
      if (before !== undefined && before !== named) roles.delete(before)
      if (named === undefined) { memberOf.delete(op.rkey); continue }
      memberOf.set(op.rkey, named)
      roles.set(named, (v as Raw).roles.filter((r: unknown): r is string => short(r)).slice(0, 64))
    }
    if (got.next !== undefined) membersRev = got.next
    // Only a read that reached the end makes the roles current.
    if (got.done) rolesReadAt = now()
  }

  /** The accounts whose messages a batch of ops reacts to. */
  function reactsTo(ops: Op[]): Set<string> {
    const out = new Set<string>()
    for (const op of ops) {
      const did = (op.value as Raw | null)?.target?.did
      if (op.collection === REACTION && op.cid !== null && typeof did === 'string') out.add(did)
    }
    return out
  }

  /**
   * What of one writer's batch is handed on. For a writer new to the list, the records its repo held
   * when it turned up are its backlog: those older than the last look are left out, on the server's
   * own word for the time; of the rest only the newest few are kept, whatever the server says. They
   * are held here, in memory, until the repo has been read to its end, and handed on then.
   */
  function settle(repo: string, ops: Op[], done: boolean): Op[] {
    const floor = floors.get(repo)
    if (floor === undefined) return ops
    const recent = ops.filter((o) => o.rev > floor)
    const kept = [...(backlog.get(repo) ?? []), ...recent]
    const over = Math.max(0, kept.length - newWriterBacklog)
    kept.splice(0, over)
    dropped.byFloor += ops.length - recent.length
    dropped.byCap += over
    const left = ops.length - recent.length + over
    if (left > 0) log(`colibri: ${left} records from a writer new to the list were not handed on: older than the last look, or beyond its newest ${newWriterBacklog}`)
    if (done) { backlog.delete(repo); return kept }
    backlog.set(repo, kept)
    return []
  }

  function sawReaction(id: string): void {
    reactionsSeen.add(id)
    if (reactionsSeen.size > knownMax) reactionsSeen.delete(reactionsSeen.values().next().value as string)
  }

  /** Turn one writer's new ops into events, and keep what they change. Reactions are held back until every writer is applied. */
  function apply(repo: string, ops: Op[], out: ConnectorEvent[], reactions: Reacted[]): void {
    const fresh = new Map<string, { op: Op; versions: number }>()
    const churned = new Set<string>()
    for (const op of ops) {
      const id = recordId(space, repo, op.collection, op.rkey)
      // A record the agent tried to write and could not confirm is its own doing, not something heard.
      if (repo === self && ownWrites.has(id)) {
        if (op.collection === MESSAGE) remember(id, { cid: op.cid ?? '', edited: true })
        continue
      }
      if (op.collection === REACTION) {
        const v = op.value as Raw | null
        // A reaction that was taken off again has no body left, and is nothing.
        if (op.cid === null || reactionsSeen.has(id) || !v) continue
        if (!short(v.emoji) || v.emoji.length > 64 || !short(v.target?.did) || !short(v.target?.rkey)) { sawReaction(id); continue }
        // It is marked as seen only once its message is known, or has not turned up after a few reads.
        reactions.push({ id, target: v.target.did, reads: 0, event: { kind: 'reaction', surface: 'colibri', room: space, emoji: v.emoji, messageId: recordId(space, v.target.did, MESSAGE, v.target.rkey), sender: sender(repo) } })
        continue
      }
      if (op.collection !== MESSAGE) continue
      const had = known.get(id)
      if (op.cid === null) {
        // Made and deleted before it was ever read: there is nothing to take back. If it comes back at this key, it was swapped.
        if (fresh.delete(id)) { churned.add(id); continue }
        // Never read in a version with a body: nobody was handed it, so there is nothing to take back.
        if (had?.unread) { remember(id, { cid: '', edited: true }); continue }
        // The key is kept, marked: whatever is written at it later is not the message that was there.
        remember(id, { cid: '', edited: true })
        out.push({ kind: 'notice', what: 'delete', surface: 'colibri', room: space, messageId: id })
      } else if (had?.unread) {
        // Its body at last: the first version was replaced before it could be read. Handed on once, as it stands now.
        if (op.value === null) { remember(id, { cid: op.cid, edited: true, unread: true }); continue }
        const event = toInbound(repo, op.rkey, op.value, ctx)
        remember(id, { cid: op.cid, edited: true })
        if (event) out.push(event)
      } else if (had) {
        // The same content again is a replay. Anything else is an edit, and marks the message for good.
        if (had.cid === op.cid) continue
        remember(id, { cid: op.cid, edited: true })
        out.push({ kind: 'notice', what: 'edit', surface: 'colibri', room: space, messageId: id })
      } else if (op.prev === null || fresh.has(id)) {
        fresh.set(id, { op, versions: (fresh.get(id)?.versions ?? 0) + 1 })
      } else {
        // An edit of a message from before this connector was listening.
        remember(id, { cid: op.cid, edited: true })
        out.push({ kind: 'notice', what: 'edit', surface: 'colibri', room: space, messageId: id })
      }
    }
    for (const [id, f] of fresh) {
      // Replaced already, and the version that replaced it is further on than this read went: its body comes later.
      if (f.op.value === null) { remember(id, { cid: f.op.cid as string, edited: true, unread: true }); continue }
      const event = toInbound(repo, f.op.rkey, f.op.value, ctx)
      // Read in a later version than the first: a reaction may have been on the earlier one.
      remember(id, { cid: f.op.cid as string, edited: f.versions > 1 || churned.has(id) })
      if (event) out.push(event)
    }
  }

  async function tick(): Promise<void> {
    const my = gen
    if (!live) return
    try {
      if (!(await renewIfDue())) return
      const lookedAt = now()
      const writers = await writersNow(my)
      if (!writers) return
      if (!baselined) {
        // The first look: what is already in the room is history, and is not answered.
        for (const [repo, rev] of writers) revs.set(repo, rev)
        listed = new Set(writers.keys())
        baselined = true
        saveCursor()
      }
      // A writer that was not on the list at the last look came onto it since then. It is read from that
      // look on: what it wrote earlier was written while the room did not list it, and is never handed on.
      // Revisions are times, so the look is a revision too. A cursor from before looks were timed falls
      // back to the latest place it holds.
      const since = seenAt !== undefined ? tidOf((seenAt - listingSlackMs) * 1000) : [...revs.values()].sort().at(-1)
      for (const repo of writers.keys()) if (!listed.has(repo) && !floors.has(repo) && since !== undefined) floors.set(repo, since)
      for (const repo of [...floors.keys()]) if (!writers.has(repo)) { floors.delete(repo); backlog.delete(repo) }
      listed = new Set(writers.keys())
      seenAt = lookedAt
      await readMembers(my)
      // With nobody listening there is nobody to hand a message to. Nothing is read, and no place moves.
      if (listeners.length === 0) return

      // Listed writers only: a repo the room does not list is never asked for. Each is read on its own,
      // so one that fails or never answers costs the others nothing.
      const moved = [...writers].filter(([repo, rev]) => revs.get(repo) !== rev)
      const batches = new Map<string, { ops: Op[]; next: string | undefined; done: boolean }>()
      // What one read of the room hands on. Paging stops when it is used up, so no more is held than that and a page per reader.
      const budget = { left: maxOps }
      const waiting = new Set<string>()
      let at = 0
      await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, moved.length) }, async () => {
        while (at < moved.length) {
          const [repo] = moved[at++]
          if (budget.left <= 0) { waiting.add(repo); continue }
          try {
            const got = await opsAfter(my, 'room', space, repo, revs.get(repo), budget)
            if (!got) { waiting.add(repo); continue }
            // The place moves to what this server handed over, and no further: where it is behind the room, the rest is read later.
            batches.set(repo, { ops: got.ops, next: got.next, done: got.done })
          } catch (err) {
            if (err instanceof Stopped || err instanceof Refused) throw err
            log('colibri: one writer could not be reached, and is read again next time')
            waiting.add(repo)
          }
        }
      }))
      if (my !== gen) return

      // From here to the end nothing waits: what is decided is handed on and marked as read in one go.
      let count = 0
      for (const [repo] of moved) {
        const got = batches.get(repo)
        if (!got) continue
        // Past the limit for one read, the rest waits its turn.
        if (count > 0 && count + got.ops.length > maxOps) { batches.delete(repo); waiting.add(repo); continue }
        count += got.ops.length
      }
      // The agent's own repo is set aside while a post of its own is being checked.
      if (sending > 0 && batches.delete(self)) waiting.add(self)
      // A reaction is judged against its message's writer as read to date. Where that writer is still
      // waiting, the one who reacted waits too.
      for (let again = true; again;) {
        again = false
        for (const [repo, got] of batches) {
          if (![...reactsTo(got.ops)].some((did) => waiting.has(did))) continue
          batches.delete(repo); waiting.add(repo); again = true
        }
      }
      const out: ConnectorEvent[] = []
      const reactions: Reacted[] = [...pending.values()]
      pending.clear()
      for (const [repo] of moved) {
        const got = batches.get(repo)
        if (got) apply(repo, settle(repo, got.ops, got.done), out, reactions)
      }
      // A reaction counts only on a message still at the content hash that was handed on or posted.
      for (const r of reactions) {
        const target = known.get(r.event.messageId)
        if (target && !target.unread) {
          sawReaction(r.id)
          if (!target.edited) out.push(r.event)
          else log('colibri: a reaction on an edited or unknown message was not passed on')
          continue
        }
        // Its message has not been read yet. It waits for it: a few reads of that writer, and no longer.
        if (!waiting.has(r.target)) r.reads++
        if (r.reads <= REACTION_READS && pending.size < MAX_PENDING) { pending.set(r.id, r); continue }
        sawReaction(r.id)
        log('colibri: a reaction on an edited or unknown message was not passed on')
      }
      for (const e of out) {
        for (const cb of listeners) { try { cb(e) } catch { log('colibri: a listener failed on an event') } }
      }
      // Only now, with a listener having been handed everything, does each writer's place move.
      for (const [repo, got] of batches) {
        if (got.next === undefined) continue
        revs.set(repo, got.next)
        // A writer stops being new once its repo has been read to its end.
        if (got.done) floors.delete(repo)
      }
      saveCursor()
    } catch (err) {
      if (err instanceof Stopped || my !== gen) return
      if (err instanceof Refused) { fatal(err.message); return }
      log('colibri: the room could not be read, and is read again next time')
    }
  }

  const pollNow = (): Promise<void> => {
    line = line.then(tick).catch(() => {})
    return line
  }
  function schedule(my: number): void {
    if (!live || my !== gen) return
    timer = setTimeout(() => { void pollNow().then(() => schedule(my)) }, pollMs)
    timer.unref?.()
  }

  function unpostable(room: RoomRef): Error | undefined {
    if (!live) return new Error('colibri: not connected')
    if (room.kind !== 'channel' || room.id !== space) return new Error('colibri: refusing to post outside the room this connector was started for')
    return undefined
  }

  /** Mention facets for the listed writers named in the text as `@<did>`, up to the limit. Nobody else can be mentioned. */
  function facetsFor(text: string): Raw[] {
    if (maxMentions <= 0) return []
    const facets: Raw[] = []
    for (const did of listed) {
      const needle = `@${did}`
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
        if (/[A-Za-z0-9]/.test(text[at + needle.length] ?? '')) continue
        const byteStart = Buffer.byteLength(text.slice(0, at))
        facets.push({ index: { byteStart, byteEnd: byteStart + Buffer.byteLength(needle) }, features: [{ $type: MENTION, did }] })
      }
    }
    return facets.sort((a, b) => a.index.byteStart - b.index.byteStart).slice(0, maxMentions)
  }

  /** Delete one of the agent's own records. True only when the server said it is gone. */
  async function takeBack(my: number, collection: string, rkey: string): Promise<boolean> {
    try {
      return (await own(my, 'POST', 'com.atproto.space.deleteRecord', { body: { space, repo: self, collection, rkey } })).ok
    } catch {
      return false
    }
  }

  /**
   * Write one record, then check the room shows it: this account is a listed writer and the record
   * is there with the hash the server gave. A write that cannot be confirmed is taken back and fails.
   * The error says what is left in the room, so what is reported is what is there.
   */
  async function write(my: number, collection: string, record: Raw): Promise<Written> {
    // The agent's own place in its repo, as it is now. Reads of that repo wait while this post is checked.
    const since = revs.get(self)
    // The key is chosen here, so the record is known for the agent's own whatever becomes of the request.
    lastOwnMicros = Math.max(lastOwnMicros + 1, now() * 1000)
    const key = tidOf(lastOwnMicros)
    const attempt = recordId(space, self, collection, key)
    ownWrites.add(attempt)
    if (ownWrites.size > MAX_PENDING) ownWrites.delete(ownWrites.values().next().value as string)
    let res: XrpcResponse
    try {
      res = await own(my, 'POST', 'com.atproto.space.createRecord', { body: { space, repo: self, collection, rkey: key, record } }, true)
    } catch (err) {
      if (err instanceof Refused) throw new ColibriSendError(`colibri: the post was not made: ${err.message}`)
      if (err instanceof Stopped) throw new ColibriSendError('colibri: closed before the post was made')
      throw new ColibriSendError('colibri: the account server did not answer, so the post may or may not be in the room', [], true)
    }
    const cid = res.body.cid; const uri = res.body.uri
    if (!res.ok || !short(cid) || !short(uri)) throw new ColibriSendError(`colibri: the post was refused (status ${res.status})`)
    const rkey = uri.slice(uri.lastIndexOf('/') + 1)
    const id = recordId(space, self, collection, rkey)
    // The key the server says it used, should it differ from the one chosen.
    ownWrites.add(id)
    if (my !== gen) throw new ColibriSendError('colibri: closed before the post could be confirmed. It is stored in the room and was not taken back', [id])
    let shown = false
    try {
      const writers = await writersNow(my)
      if (writers?.has(self)) {
        const got = await opsAfter(my, 'room', space, self, since)
        shown = got !== undefined && got.ops.some((o) => o.collection === collection && o.rkey === rkey && o.cid === cid)
      }
    } catch { /* not confirmed */ }
    if (shown && my === gen) { ownWrites.delete(attempt); ownWrites.delete(id); return { id, rkey, cid } }
    if (await takeBack(my, collection, rkey)) throw new ColibriSendError('colibri: the post was not confirmed as visible in the room, so it counts as failed')
    log('colibri: a post that was not confirmed could not be taken back')
    throw new ColibriSendError('colibri: the post was not confirmed as visible in the room, and could not be taken back. It is still stored', [id])
  }

  async function post(my: number, msg: OutboundMessage): Promise<SendReceipt> {
    const parent = msg.inReplyTo ? parseRecordId(msg.inReplyTo, space) : undefined
    const made: Written[] = []
    let last: SendReceipt | undefined
    try {
      for (const [i, piece] of chunk(msg.text, opts.maxMessageChars ?? 2000).entries()) {
        const ts = new Date(now()).toISOString()
        const facets = facetsFor(piece)
        const sent = await write(my, MESSAGE, {
          $type: MESSAGE, text: piece, createdAt: ts,
          ...(facets.length > 0 ? { facets } : {}),
          // The first piece sits under the message it answers.
          ...(i === 0 && parent && parent.collection === MESSAGE ? { parent: { did: parent.did, rkey: parent.rkey } } : {}),
        })
        made.push(sent)
        // The hash the door's post went out with. A reaction on it counts only while it still has this hash.
        remember(sent.id, { cid: sent.cid, edited: false })
        last = { id: sent.id, ts }
      }
    } catch (err) {
      // A reply that failed part-way is not left half-posted: the pieces that went out are taken back.
      const left = err instanceof ColibriSendError ? [...err.left] : []
      for (const piece of made.reverse()) {
        remember(piece.id, { cid: '', edited: true })
        ownWrites.add(piece.id)
        if (!(await takeBack(my, MESSAGE, piece.rkey))) left.unshift(piece.id)
      }
      const uncertain = err instanceof ColibriSendError && err.uncertain
      const what = err instanceof Error ? err.message : 'colibri: the post failed'
      if (made.length > 0 && left.length > 0) log('colibri: part of a failed post could not be taken back')
      throw new ColibriSendError(made.length > 0 ? `${what}. ${left.length > 0 ? 'Earlier pieces of it are still stored' : 'Its earlier pieces were taken back'}` : what, left, uncertain)
    }
    if (!last) throw new Error('colibri: there was nothing to post')
    return last
  }

  /** One post at a time, so the pieces of a long reply stay in order and each is checked against a repo that is standing still. */
  function queued<T>(room: RoomRef, work: (my: number) => Promise<T>): Promise<T> {
    const refused = unpostable(room)
    if (refused) return Promise.reject(refused)
    const turn = posting.catch(() => {}).then(async () => {
      const again = unpostable(room)
      if (again) throw again
      sending++
      try { return await work(gen) } finally { sending-- }
    })
    posting = turn
    return turn
  }

  return {
    id: 'colibri',
    async connect(creds) {
      if (revoked) throw new Error('colibri: this connector was revoked')
      if (state.state === 'stopped') throw new Error(`colibri: this connector stopped for good: ${state.why}`)
      if (!creds.token) throw new Error('colibri: no grant was given')
      // A connect starts over: whatever an earlier one left running is stopped first.
      letGo()
      if (state.state === 'live') state = { state: 'closed' }
      const my = gen
      if (!loaded) {
        loaded = true
        const saved = opts.cursor?.load()
        if (saved && saved.space === space) {
          for (const [repo, rev] of Object.entries(saved.revs)) revs.set(repo, rev)
          for (const [id, cid, edited, unread] of saved.known) known.set(id, unread ? { cid, edited, unread } : { cid, edited })
          seenAt = saved.seenAt
          for (const id of saved.own ?? []) ownWrites.add(id)
          for (const id of saved.reactions) reactionsSeen.add(id)
          listed = new Set(saved.listed ?? Object.keys(saved.revs))
          for (const [repo, rev] of Object.entries(saved.floors ?? {})) floors.set(repo, rev)
          baselined = true
        }
      }
      refreshToken = creds.token
      try {
        await signIn(my)
        await renew(my)
      } catch (err) {
        // Closed or revoked meanwhile: that already let go of everything, and nothing was kept since.
        if (err instanceof Stopped || my !== gen) throw new Error('colibri: closed')
        drop()
        throw new Error(`colibri: ${err instanceof Refused ? err.message : 'the room could not be reached'}`)
      }
      live = true
      state = { state: 'live' }
      await pollNow()
      if (my !== gen) throw new Error(state.state === 'stopped' ? 'colibri: the room refused this account' : 'colibri: closed')
      log('colibri: connected')
      schedule(my)
      renewTimer = setInterval(() => { void renewIfDue(true) }, renewMs)
      renewTimer.unref?.()
    },
    onEvent(cb) { listeners.push(cb) },
    send(room: RoomRef, msg: OutboundMessage): Promise<SendReceipt> {
      return queued(room, (my) => post(my, msg))
    },
    async react(room: RoomRef, messageId: string, emoji: string, on: boolean): Promise<void> {
      const refused = unpostable(room)
      if (refused) throw refused
      const target = parseRecordId(messageId, space)
      if (!target || target.collection !== MESSAGE) throw new Error('colibri: that is not a message in this room')
      const key = `${messageId}\n${emoji}`
      await queued(room, async (my) => {
        const mine = myReactions.get(key)
        if (on) {
          if (mine) return
          const sent = await write(my, REACTION, { $type: REACTION, emoji, target: { did: target.did, rkey: target.rkey } })
          reactionsSeen.add(sent.id)
          myReactions.set(key, sent.rkey)
        } else if (mine) {
          if (!(await takeBack(my, REACTION, mine))) throw new Error('colibri: the reaction could not be taken off')
          myReactions.delete(key)
        }
      })
    },
    async facts(q): Promise<Facts> {
      const id = q.principal?.id
      const held = id === undefined || !rolesFresh() ? undefined : roles.get(id)
      return id !== undefined && held ? { rolesOf: { [id]: held } } : {}
    },
    pollNow,
    status: () => ({ ...state, dropped: { ...dropped }, holding: refreshToken !== undefined || session !== undefined || credential !== undefined || membersCredential !== undefined }),
    async close() {
      drop()
      if (state.state !== 'stopped' && state.state !== 'revoked') state = { state: 'closed' }
    },
    async revoke(o) {
      const grant = refreshToken ?? o?.grant
      const underWay = Promise.all([...signing.values()].map((p) => p.catch(() => {})))
      const hadSignIn = signing.size > 0
      revoked = true
      state = { state: 'revoked' }
      // Cut off here first: from this line nothing is read and nothing is held. Then the account's
      // server is told the grant is over. A sign-in that was under way may still bring a new grant, and
      // that one is ended too: the transport keeps its keys until that request has settled, for six time
      // limits at most, and forgets them then. revoke() itself returns after `revokeWaitMs`.
      letGo()
      let forgot = false
      const forget = (): void => { if (!forgot) { forgot = true; transport.forget() } }
      let settled = false
      const bound = setTimeout(() => { if (!settled) notEnded(); forget() }, Math.max(opts.revokeWaitMs ?? 3000, requestTimeoutMs * 6))
      bound.unref?.()
      // With no grant in hand and none given there is nothing to end, and that is said.
      if (!grant && !hadSignIn) notEnded('revoked here, but there was no grant in hand to end at the account server')
      const ending = Promise.all([grant ? endGrant(grant) : undefined, underWay])
        .then(() => { settled = true; clearTimeout(bound); forget() })
      await Promise.race([ending, new Promise((resolve) => setTimeout(resolve, opts.revokeWaitMs ?? 3000).unref?.())])
    },
  }
}
