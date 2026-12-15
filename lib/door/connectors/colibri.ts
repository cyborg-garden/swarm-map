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
//   - A member the room does not list as a writer, or one whose account has no
//     key to vouch for its repo, is not read and so not heard: a member whose
//     records the community's server holds is one. status() counts and names
//     them, as far as the member records it holds go, and the log says when
//     that set changes.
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
import { createHash } from 'node:crypto'
import type { Facts, RoomRef } from '../../core/events.ts'
import type { ConnectorEvent, ConnectorInbound, OutboundMessage, SendReceipt, SurfaceConnector } from '../connector.ts'
import { readAnswer, readReaction, type Answer } from '../approvals.ts'
import { cidOf, SetHash } from './colibri-verify.ts'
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
  /**
   * Trade the stored grant for a fresh session. The answer carries the grant to keep for next time.
   * A failure before anything was sent is thrown as a `ColibriNotSent`; any other thrown error means
   * the grant may have reached the server.
   */
  refresh(refreshToken: string, opts?: { signal?: AbortSignal; maxBytes?: number }): Promise<Grant>
  /** Tell the account's server the grant is over. The request ends when the signal says so. */
  revokeGrant?(refreshToken: string, opts?: { signal?: AbortSignal; maxBytes?: number }): Promise<void>
  /** The public key that space credentials are issued to. */
  credentialKey(): string
  /**
   * One request. An answer to a read of a repo's ops (`com.atproto.space.listRepoOps`) carries the
   * repo's commit in `body.commit`; a transport to real servers hands it over only once it has
   * checked that the commit is the repo's own word for the repo and space asked for.
   */
  xrpc(req: XrpcRequest): Promise<XrpcResponse>
  /** Forget every key and token held. Nothing can be signed after this, until a new sign-in loads the keys again. */
  forget(): void
}

/** Thrown by a transport when a request failed before any of it was sent. Sending it again is safe. */
export class ColibriNotSent extends Error {}
/**
 * Thrown by a transport for a checked read of a repo whose account has no key to vouch for it. Nothing
 * was sent, and nothing of that repo can be read until its account has such a key.
 */
export class ColibriNoKey extends ColibriNotSent {}

/** What the connector remembers between runs, so nothing is delivered twice. It holds no secret and no text. */
export interface ColibriCursor {
  /** The shape this was saved in. A cursor of another shape is left unread, and the connector starts as on a first connect. */
  v?: number
  space: string
  /** Per writer, the last revision handed on. */
  revs: Record<string, string>
  /** Messages already handed on: id, content hash (empty once deleted), and `true` where its body was not read yet. */
  known: ([string, string] | [string, string, boolean])[]
  /** Per repo, the last revision whose commit was checked and the hash over the repo's records then, in base64. */
  hashes?: Record<string, [string, string]>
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
  /**
   * Who the door's rules let answer a request, as its policy names them: accounts, and role keys.
   * It decides nothing here. It puts such members first where `status().unheard` names who cannot
   * be read, and counts them. Not given, a member holding any role is taken to be one.
   */
  answerers?: { kind: 'user' | 'role'; id: string }[]
  /** How long after the log said who cannot be read it says so again, when that changed. Default five minutes. */
  unheardLogMs?: number
  /** How long the look-up of the accounts that may answer, made before anyone listens, may take in all. Default 30 seconds. */
  vouchWaitMs?: number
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
  /** How long all the pages of one writer may take in one read of the room. Default: one request time limit. */
  writerBudgetMs?: number
  /** How long one read of the room waits for writers' servers. A writer still being read then is picked up by a later read. Default two seconds, or the request time limit if shorter. */
  readWaitMs?: number
  /** How many of one writer's records are held in memory while its repo is read to its end. Past it the oldest are left out and counted. Default 1000. */
  maxHeldOps?: number
  /** How much of one writer's records is held in memory while its repo is read, roughly, in bytes. Past it the oldest are left out and counted. Default 4 MB. */
  maxHeldBytes?: number
  /** The same for all writers together. Default 32 MB. */
  maxHeldBytesTotal?: number
  /** How long after a sign-in whose answer was lost the same grant is tried once more. Default 30 seconds. */
  grantRetryMs?: number
  /** How long after a repo's log stopped adding up the whole repo is read again, the first time. It doubles with each try that fails, up to `resyncMaxMs`. Default five seconds. */
  resyncMs?: number
  /** The longest wait between tries to read a whole repo again. Default ten minutes. */
  resyncMaxMs?: number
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
  /** Records that were not handed on: of a writer new to the list, older than the last look (`byFloor`) or beyond its newest few; of any writer, beyond what is held while its repo is read (`byCap`). */
  dropped: { byFloor: number; byCap: number; reactions: number; replies: number; early: number; unjudged: number }
  /** Whether the room listed the agent as a writer at the last look. While it does not, no post can be answered. */
  listed: boolean
  /** How often a whole read that keeps starting again was held back from being said out loud. */
  resyncNotices: number
  /** Writers whose repo is being read whole because its log stopped adding up: how many pages are read, how often it failed, how often it started again because the repo changed, and why last. Absent when there are none. */
  resync?: { writer: string; pages: number; tries: number; restarts: number; why?: string }[]
  /**
   * Accounts in the room whose records the connector cannot read, by the member records and the
   * writer list as last read: members of the community the room does not list as writers
   * (`not-listed`), and listed writers whose account has no key to vouch for its repo (`no-key`).
   * A listed account the door lets answer by name whose key could not be looked up before anyone
   * listened is `unreachable` until a look-up or a read of its repo gets through.
   * Nothing such an account writes is heard, so no answer of its counts. A member whose records sit
   * in a repo of its own leaves the list with its first record in the room; one whose records the
   * community's server holds for it never does. `members` names fifty at most: first those the door
   * lets answer a request (`answerers`), then by account. `mayAnswer` counts those among all of them.
   * `partial` says more member records were waiting than are held while they are read
   * (`maxHeldOps`, `maxHeldBytes`), so that some were left out: the member records are then read
   * again whole, and until that is done nobody is given a role and this is the set as it was last
   * read to its end. `stale` says the member records could not be read for longer than roles
   * last (`rolesMaxStaleMs`), so this is the set as it was then. Absent until the member records
   * have been read to their end, and while they may not be read.
   */
  unheard?: { count: number; mayAnswer: number; members: { did: string; why: UnheardWhy }[]; partial?: true; stale?: true }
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

/** The parts a space scope is made of, and the actions it can name. Anything else is refused. */
const SCOPE_PARTS = ['authority', 'skey', 'collection', 'action']
const SCOPE_ACTIONS = ['read_self', 'read', 'create', 'update', 'delete']
/**
 * What the connector does in its room: it reads, makes records of its own and removes them. It
 * never changes a record, so a session for it names these actions and does not carry `update`.
 */
export const ROOM_ACTIONS: readonly string[] = ['read', 'create', 'delete']

/**
 * Why a session's scope is not the room-pinned one this connector needs, or
 * undefined when it is. The scope must name this room and nothing wider: one
 * community, one channel key, of its collections only messages and
 * reactions, and of the actions only reading, making and removing, all named
 * in the scope. A part or an action that is not known here is refused. `readOnly` lists spaces the session may also
 * read (the members space), and may not write: of what such a space holds only member records,
 * named in the scope.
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
    // A part of a scope that is not understood here could mean anything, so it is never read as nothing.
    if ([...q.keys()].some((name) => !SCOPE_PARTS.includes(name))) return 'the session carries a part of a scope that is not known here'
    if (q.getAll('action').some((a) => !SCOPE_ACTIONS.includes(a))) return 'the session carries an action that is not known here'
    if (authority.length !== 1 || skey.length !== 1) return 'the session is not pinned to one room'
    const ref = `at:space/${authority[0]}/${type}/${skey[0]}`
    if (ref === space) {
      // In its own room it writes messages and reactions, and nothing else a room can hold. What it
      // may write must be named: a scope that names nothing leaves that to whoever reads it.
      const collections = q.getAll('collection')
      if (collections.length === 0) return 'the session does not name what it may write in its room'
      if (collections.some((c) => c !== MESSAGE && c !== REACTION)) return 'the session may write more than messages and reactions in its room'
      // What it may do there must be named too: a scope that names no action carries every one of them.
      const may = q.getAll('action')
      if (may.length === 0) return 'the session does not name the actions it may take in its room, which gives it all of them'
      if (may.some((a) => a !== 'read_self' && !ROOM_ACTIONS.includes(a))) return 'the session may change records in its room, and the agent only makes and removes its own'
      // All three, or the agent would start and then fail at every post, or at every reaction it takes back.
      const missing = ROOM_ACTIONS.filter((a) => !may.includes(a))
      if (missing.length > 0) return `the session leaves out what the agent needs to do in its room (${missing.join(', ')})`
      pinned = true
      continue
    }
    const actions = q.getAll('action')
    if (!readOnly.includes(ref) || actions.length === 0 || actions.some((a) => a !== 'read')) return 'the session reaches a room other than its own'
    // What it may read there must be named: a scope that names no collection carries every one its space type declares.
    const reads = q.getAll('collection')
    if (reads.length === 0) return 'the session does not name what it may read in the members space, which gives it all of it'
    if (reads.some((c) => c !== MEMBER)) return 'the session reaches more of the members space than its member records'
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

/**
 * A refusal: the answer was no. Trying again will not change it. `kind` says which of the two a
 * refused sign-in was, for whoever acts on it without reading the sentence.
 */
class Refused extends Error {
  readonly kind?: ConnectRefusal
  constructor(message: string, kind?: ConnectRefusal) {
    super(message)
    this.kind = kind
  }
}
/** Why a connect was refused: the account's server said no to the grant (`sign-in`), or the session it gave is not one the connector uses (`session`). */
export type ConnectRefusal = 'sign-in' | 'session'
/** What `connect()` throws for a sign-in that was refused, with its kind. The message is the sentence, as for any failed connect. */
export class ColibriConnectRefused extends Error {
  readonly kind: ConnectRefusal
  constructor(message: string, kind: ConnectRefusal) {
    super(message)
    this.name = 'ColibriConnectRefused'
    this.kind = kind
  }
}
/** The connector was closed or revoked while this was under way. Nothing it had in hand is kept. */
class Stopped extends Error {}
/** An answer that does not add up to the repo's commit. None of it is used. */
class Unverified extends Error {}
/** A member's server answered with less than the room has seen of it, or with more than was asked for. */
class Misbehaved extends Error {}
/** A key in the form of a time: thirteen characters of the sortable alphabet. */
const TID = /^[234567a-z]{13}$/
/** How many times in a row a writer may fail to be read to its end before it has to wait its turn out. */
const STRIKES_FREE = 3
/** The longest a writer that keeps failing waits, in reads of the room. */
const BENCH_MAX = 4
/** Answers that mean the credential in hand is no longer good. */
const CREDENTIAL_GONE = new Set(['JwtExpired', 'CredentialRevoked', 'InvalidCredential'])
/** Answers that are not a no: the server is busy, or failing. Worth asking again. */
const retryable = (status: number): boolean => status >= 500 || status === 408 || status === 425 || status === 429
const MAX_FIELD = 512
const READS_AT_ONCE = 8
/** Why an account in the room cannot be heard. `unreachable` is only ever said of an account the door lets answer by name. */
export type UnheardWhy = 'not-listed' | 'no-key' | 'unreachable'

/** How many of the accounts the door lets answer are looked up for a key before anyone listens. */
const MAX_VOUCH_LOOKS = 50

/** How many writers whose servers were slow last time are read at once. They wait on each other and on nobody else. */
const SLOW_AT_ONCE = 2

/** A digest of what a batch of ops holds: every field of every op, written so that no two different batches read alike. */
export function batchDigest(ops: { rev: string; collection: string; rkey: string; cid: string | null }[]): string {
  return createHash('sha256').update(JSON.stringify(ops.map((o) => [o.rev, o.collection, o.rkey, o.cid]))).digest('hex')
}

/** Stands where a message is made out later. */
const HOLE = {} as ConnectorEvent
/** How many reads of the room a writer's batch waits for an answer in it to be judged. */
const REACTION_READS = 3
/** How many message keys of the agent's own repo one read keeps track of. */
const TRACK_MAX = 5000
/** How often a whole read may start again because its repo changed, before that is said out loud. */
const RESTARTS_LOUD = 5
/** The shape of the cursor. One saved in any other shape is not read. */
const CURSOR_VERSION = 2
const MAX_PENDING = 200
/** How many accounts that cannot be read `status()` names. It counts them all. */
const UNHEARD_SHOWN = 50

/** A time in microseconds as a revision: text that sorts in time order, as servers write them. */
const B32 = '234567abcdefghijklmnopqrstuvwxyz'
function tidOf(micros: number): string {
  let n = Math.max(0, Math.floor(micros))
  let out = ''
  for (let i = 0; i < 11; i++) { out = B32[n % 32] + out; n = Math.floor(n / 32) }
  return `${out}22`
}

/**
 * `cid` is empty once the message is deleted.
 * `unread` marks a message whose body has not been read yet: only a version already replaced was seen.
 */
interface Known { cid: string; unread?: boolean }
/** A post the connector wrote and confirmed: the key of its last piece, and for every piece the hash it went out with and whether the checked log of the agent's repo has shown it. */
interface Sent { rkey: string; parts: { rkey: string; cid: string; seen: boolean }[]; changed?: true }
/** `size` is roughly what the op holds in memory, worked out once. */
interface Op { rev: string; collection: string; rkey: string; cid: string | null; prev: string | null; value: unknown; size?: number }
const sizeOf = (o: Op): number => (o.size ??= 100 + (o.value === null || o.value === undefined ? 0 : JSON.stringify(o.value).length))
const byRev = (a: Op, b: Op): number => (a.rev < b.rev ? -1 : a.rev > b.rev ? 1 : 0)
/** A whole repo part-way read: its commit's revision, the hash so far, where the next page starts, and what is to be handed on. */
interface Whole { rev: string; hash: SetHash; cursor: string | undefined; ops: Op[]; bytes: number; seen: Set<string>; pages: number }
/**
 * Where a read of one repo got to. `since` and `cursor` say where the next page starts; `rev` is the last revision read.
 * `track`, for the agent's own repo only, holds for every message key the read went over the one hash it was
 * seen at, or nothing where it was seen at more than one or deleted. The key `''` says there were too many to hold.
 */
interface Partial { since: string | undefined; cursor: string | undefined; hash: SetHash; rev: string | undefined; held: Op[]; bytes?: number; track?: Map<string, string> }
/** What one read of a repo brought: the ops to hand on, and the state to keep if they are used. */
interface RepoRead { ops: Op[]; done: boolean; next: Partial; whole?: boolean; started?: number }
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
  const writerBudgetMs = opts.writerBudgetMs ?? requestTimeoutMs
  const readWaitMs = opts.readWaitMs ?? Math.min(2000, requestTimeoutMs)
  const maxHeld = opts.maxHeldOps ?? 1000
  const maxHeldBytes = opts.maxHeldBytes ?? 4_000_000
  const maxHeldBytesTotal = opts.maxHeldBytesTotal ?? 32_000_000
  const grantRetryMs = opts.grantRetryMs ?? 30_000
  const resyncMs = opts.resyncMs ?? 5000
  const resyncMaxMs = opts.resyncMaxMs ?? 600_000
  const revokeWaitMs = opts.revokeWaitMs ?? 3000
  const unheardLogMs = opts.unheardLogMs ?? 300_000
  const vouchWaitMs = opts.vouchWaitMs ?? 30_000
  const listeners: ((e: ConnectorEvent) => void)[] = []

  // What is delivered once stays delivered once: this outlives close() and a new connect().
  const revs = new Map<string, string>()
  const known = new Map<string, Known>()
  const reactionsSeen = new Set<string>()
  /** Writers the room listed at the last read. One that turns up outside it is newly listed. */
  let listed = new Set<string>()
  /** For a writer new to the list, the revision its messages are read from. Nothing older is ever handed on. */
  const floors = new Map<string, string>()
  /** Per repo, the hash over everything read from it, as of a commit that was checked. Reads carry on from there. */
  const hashes = new Map<string, { rev: string; state: Buffer }>()
  /** A repo whose read has not reached its end yet: where it got to, and what of it waits to be handed on. In memory only. */
  const partial = new Map<string, Partial>()
  /** Reads of writers that are under way, and those that have come back and wait for the next read of the room. */
  const inflight = new Map<string, { my: number; done: Promise<void> }>()
  const arrived = new Map<string, { my: number; read?: RepoRead; refused?: Refused }>()
  /** Writers whose server did not answer within one read of the room last time. */
  const slow = new Set<string>()
  /** Repos whose log stopped adding up: the whole repo is read again, at these times. */
  const resync = new Map<string, { tries: number; at: number; why?: string; restarts?: number }>()
  const wholes = new Map<string, Whole>()
  /** Fair turns: the read of the room each writer was last started in, how often in a row it was not read to its end, and until which read it waits. */
  const turns = new Map<string, number>()
  const strikes = new Map<string, number>()
  const benched = new Map<string, number>()
  let pollNo = 0
  const MEMBERS_KEY = '\nmembers'
  const dropped = { byFloor: 0, byCap: 0, reactions: 0, replies: 0, early: 0, unjudged: 0 }
  /** Reads of the agent's own repo: how many were begun, and which of them was the last to be checked and used. */
  let ownStarts = 0
  let ownApplied = 0
  /** Whether the room listed the agent as a writer at the last look. */
  let listedSelf = true
  /** Per writer, when it was last said out loud that its whole read keeps starting again, and how often that happened. */
  const noticed = new Map<string, number>()
  let resyncNotices = 0
  /** The posts this connector wrote and confirmed, since it connected. Only a reaction on one of these is an answer. */
  const sent = new Map<string, Sent>()
  /** When the list was last looked at. A writer new to the list is read from then on. */
  let seenAt: number | undefined
  /** Reactions whose message has not been read yet. Each waits a few reads, in memory only. */
  /** Per writer whose batch is held back for an answer in it: how many reads of the room it has waited, how many reads of the agent's repo had begun when it was last added to, and a digest of what it held then. */
  const stalled = new Map<string, { reads: number; after: number; sum: string }>()
  /** Records the agent tried to write and could not confirm. They are never handed back as heard. */
  const ownWrites = new Set<string>()
  let lastOwnMicros = 0
  let baselined = false
  let loaded = false
  const roles = new Map<string, string[]>()
  const memberOf = new Map<string, string>()
  /** Every member record of the community, by its key: the account it names, with roles or without. */
  const memberDids = new Map<string, string>()
  /** Listed writers whose last read was not sent, because their account has no key to vouch for its repo. */
  const noKey = new Set<string>()
  /** Listed accounts the door lets answer by name whose key could not be looked up before anyone listened: no answer, or an account that does not resolve. */
  const unreachable = new Set<string>()
  /** The connect, and the listed accounts that may answer by name, that were last looked up before anyone listened. */
  let vouchedFor: string | undefined
  let unreachableSaid = 0
  /**
   * Member records were left out for want of room, so what they said of roles and members is not
   * known: the records are read again whole, and until then nobody is given a role.
   */
  let membersCut = false
  /** When the last whole read on that account was due. The next is due no sooner than `resyncMaxMs` later. */
  let membersWholeAt: number | undefined
  /** Whether the members or the writers changed since it was last worked out who cannot be read. */
  let unheardDirty = true
  /** A digest of who could not be read when the log last said so, and when that was. No account is kept for it. */
  let unheardSaid: string | undefined
  let unheardSaidAt: number | undefined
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
  let state: Omit<ColibriStatus, 'holding' | 'dropped' | 'listed' | 'resyncNotices'> = { state: 'idle' }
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
  /** A grant whose sign-in may have reached the server with no answer coming back, and when it is tried once more. */
  let lost: { grant: string; tries: number; retryAt: number } | undefined
  const LOST_TWICE = 'a sign-in was sent twice and its answer lost both times; the grant may be used up, and a new grant is needed'
  const NO_GRANT = 'revoked here, but there was no grant in hand to end at the account server'

  const isBot = (did: string): boolean => did === self || isBotAccount(did, roster, opts.selfDeclaredBot?.(did))
  /** Roles are used only while they were read lately. Past that, nobody holds one. */
  function rolesFresh(): boolean {
    const fresh = rolesReadAt !== undefined && now() - rolesReadAt <= rolesMaxStaleMs
    if (!fresh && rolesReadAt !== undefined && !rolesWarned) { rolesWarned = true; log('colibri: roles could not be read for too long, so nobody is taken to hold one') }
    if (fresh) rolesWarned = false
    return fresh
  }
  /** Roles are given only while no member record was left out of what they were read from. */
  const rolesKnown = (): boolean => !membersCut && rolesFresh()
  const rolesOf = (did: string): string[] => (rolesKnown() ? roles.get(did) ?? [] : [])
  const ctx: MappingContext = {
    space, self, isBot, rolesOf,
    isOwnMessage: (rkey) => (known.get(recordId(space, self, MESSAGE, rkey))?.cid ?? '') !== '',
    mentionNames: opts.mentionNames, maxChars: opts.maxInboundChars, maxAttachments: opts.maxAttachments,
  }
  const sender = (did: string) => ({ id: did, display: did, isBot: isBot(did), isSelf: did === self, roles: rolesOf(did) })

  /** Stop reading and let go of every token and credential held here. Nothing is waited for. */
  function letGo(): void {
    gen++
    // What was posted before counts for nothing after: no reaction on it is an answer any more.
    sent.clear()
    stalled.clear()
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
  /**
   * Let go of everything. A sign-in under way may already have been acted on by the account's
   * server: it is left to settle, for one time limit at most, so that the grant it brings is handed
   * on, and the transport's keys are forgotten then. Nothing else uses them meanwhile.
   */
  function drop(): void {
    letGo()
    const at = gen
    const under = [...signing.values()]
    if (under.length === 0) { transport.forget(); return }
    let done = false
    // A connector that was connected again, or revoked, in the meantime looks after the keys itself.
    const forget = (): void => { if (!done) { done = true; clearTimeout(t); if (gen === at && !revoked) transport.forget() } }
    const t = setTimeout(forget, requestTimeoutMs)
    t.unref?.()
    void Promise.all(under.map((p) => p.catch(() => {}))).then(forget)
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
      v: CURSOR_VERSION, space, revs: Object.fromEntries(revs),
      known: [...known].map(([id, k]) => (k.unread ? [id, k.cid, true] : [id, k.cid])),
      reactions: [...reactionsSeen],
      listed: [...listed],
      floors: Object.fromEntries(floors),
      // The member records are read from their start by every new process, so their hash is not kept.
      hashes: Object.fromEntries([...hashes].filter(([k]) => k !== MEMBERS_KEY).map(([k, h]) => [k, [h.rev, h.state.toString('base64')]])),
      ...(seenAt !== undefined ? { seenAt } : {}),
      own: [...ownWrites],
    })
  }

  /** Give a request its time limit. The caller stops waiting then; the signal tells the transport to stop too. */
  function within<T>(make: (signal: AbortSignal) => Promise<T>, ms = requestTimeoutMs): Promise<T> {
    const ac = new AbortController()
    let t: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      t = setTimeout(() => { ac.abort(); reject(new Error('colibri: a server did not answer in time')) }, ms)
      t.unref?.()
    })
    // A transport that throws at once is a failed request like any other.
    const asked = new Promise<T>((resolve) => resolve(make(ac.signal)))
    return Promise.race([asked, late]).finally(() => clearTimeout(t))
  }
  const call = (req: XrpcRequest): Promise<XrpcResponse> => within((signal) => transport.xrpc({ ...req, signal, maxBytes }))

  /** How many grants were ended at the account's server. */
  let ended = 0
  let failedEnds = 0
  const STILL_ENDING = 'revoked here, but the account server had not confirmed the grant ended when the wait was over'
  /** Said once when a grant may still be good at the account server after a revoke. */
  function notEnded(why = 'revoked here, but a grant could not be ended at the account server'): void {
    if (state.state === 'revoked' && state.why !== undefined) return
    state = { state: 'revoked', why }
    log(`colibri: ${why}`)
    opts.onFatal?.(why)
  }
  /** Tell the account's server a grant is over, within one time limit. A failure is said, never passed over. */
  async function endGrant(token: string, ms = requestTimeoutMs): Promise<void> {
    try {
      const end = transport.revokeGrant?.bind(transport)
      if (!end) throw new Error('colibri: this transport cannot end a grant')
      await within((signal) => end(token, { signal, maxBytes }), ms)
      ended++
    } catch {
      failedEnds++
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
    if (!g.ok) throw new Refused('the sign-in was refused', 'sign-in')
    const problem = g.tokenType.toLowerCase() !== 'dpop' ? 'the session is not a scoped, key-bound one'
      : g.sub !== self ? 'the session belongs to another account'
        : scopeProblem(g.scope, space, wantRoles ? [membersSpace] : [])
    if (problem) {
      try {
        const end = transport.revokeGrant?.bind(transport)
        if (!end) throw new Error('colibri: this transport cannot end a grant')
        await within((signal) => end(g.refreshToken, { signal, maxBytes }))
        log('colibri: a session that was refused had its grant ended at the account server')
      } catch {
        log('colibri: a session that was refused had a grant that could not be ended, and it was handed back')
        opts.onGrantRotated?.(g.refreshToken)
      }
      throw new Refused(problem, 'session')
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
   *
   * A request that fails before anything was sent leaves the grant unused, and it is sent again
   * freely. A request that fails any other way may have reached the server: the grant is then
   * possibly spent. It is sent once more, `grantRetryMs` later, which is the only way on if the
   * server never saw it. If that is refused, or lost as well, the connector stops and says so.
   */
  function signIn(my: number): Promise<void> {
    const grant = refreshToken
    if (!grant) return Promise.reject(new Refused('there is no grant to sign in with'))
    let outstanding = signing.get(grant)
    if (!outstanding) {
      const again = lost?.grant === grant ? lost : undefined
      if (again && again.tries >= 2) return Promise.reject(new Refused(LOST_TWICE))
      if (again && now() < again.retryAt) return Promise.reject(new Error('colibri: a sign-in whose answer was lost is tried again later'))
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
        } catch (err) {
          // Not sent at all: the grant is as good as before. Anything else may have used it up.
          if (err instanceof ColibriNotSent) throw err
          lost = { grant, tries: (again?.tries ?? 0) + 1, retryAt: now() + grantRetryMs }
          if (lost.tries >= 2) throw new Refused(LOST_TWICE)
          log('colibri: a sign-in may have reached the server with no answer coming back; its grant is tried once more later')
          throw err
        } finally {
          clearTimeout(giveUp); clearTimeout(wedged)
          signing.delete(grant)
        }
        // Used only where this grant is still the one in hand: by this connect or by a later one given the same grant.
        if (refreshToken !== grant) {
          if (g.ok) await lateGrant(g.refreshToken)
          throw new Stopped()
        }
        // The second try of a grant whose first answer was lost, and the server says no: it was used the first time.
        if (!g.ok && again) throw new Refused('the sign-in grant was used and the answer was lost; a new grant is needed')
        if (lost?.grant === grant) lost = undefined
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
      // An answer that says yes and holds no token is a server failing, not a no.
      if (del.ok || retryable(del.status)) throw new Error('colibri: the account server did not answer')
      throw new Refused('this account was refused a pass to the room')
    }
    const az = await call({
      host: authority, method: 'POST', nsid: 'com.atproto.space.authorizeSpaceSync', auth: { kind: 'none' },
      body: { space: target, credentialKey: transport.credentialKey(), delegationToken: del.body.token },
    })
    if (!az.ok || typeof az.body.credential !== 'string') {
      if (az.ok || retryable(az.status)) throw new Error('colibri: the room server did not answer')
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
          roles.clear(); memberOf.clear(); hashes.delete(MEMBERS_KEY); partial.delete(MEMBERS_KEY); rolesReadAt = undefined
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
   * One repo's ops after `since` as its server lists them, up to the page limit. Not checked against
   * the repo's commit: used only to look for the agent's own post. Undefined when the server said no.
   */
  async function opsSince(my: number, repo: string, since: string | undefined): Promise<Op[] | undefined> {
    const ops: Op[] = []
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const res = await read(my, 'room', repo, 'com.atproto.space.listRepoOps', { space, repo, since, limit: String(pageSize), cursor })
      if (!res.ok) return undefined
      ops.push(...opsOf(res))
      const next = short(res.body.cursor) ? res.body.cursor : undefined
      if (next === undefined || next === cursor) break
      cursor = next
    }
    return ops
  }

  const UNVERIFIED = 'colibri: one repo was answered with something that does not add up to its commit, and none of it was used'
  /**
   * Read on in one repo from where the last read got to, a page at a time: up to the page limit, the
   * writer's time for one read of the room, and what is left of the room's cap. Every op is folded
   * into the hash over the repo's records, and a body must encode to the hash it is listed under.
   * When the end of the log is reached, the hash must be the one in the repo's commit and the last
   * revision read must be the commit's. Anything else throws, and nothing of the read is used.
   * Changes nothing here: the caller keeps the state that comes back if it uses the ops.
   * Undefined when the server said no.
   */
  async function readRepo(my: number, which: 'room' | 'members', target: string, repo: string, budget?: { left: number }, atLeast?: string): Promise<RepoRead | undefined> {
    const key = which === 'room' ? repo : MEMBERS_KEY
    const had = hashes.get(key)
    const from: Partial = partial.get(key) ?? { since: had?.rev, cursor: undefined, hash: new SetHash(had?.state), rev: had?.rev, held: [] }
    const hash = from.hash.copy()
    const track = key === self ? new Map(from.track) : undefined
    const ops: Op[] = []
    let cursor = from.cursor
    let rev = from.rev
    let done = false
    let commit: Raw | undefined
    const until = now() + writerBudgetMs
    // What one go brings in is held to the writer's bytes too: past them the paging stops, and goes on next time.
    let bytes = 0
    for (let page = 0; page < maxPages && !done; page++) {
      // The first page is always asked for. A further one only while there is time and room left.
      if (page > 0 && (now() >= until || (budget !== undefined && budget.left < pageSize) || bytes >= maxHeldBytes)) break
      const res = await read(my, which, repo, 'com.atproto.space.listRepoOps', { space: target, repo, since: from.since, limit: String(pageSize), cursor })
      if (!res.ok) {
        // A repo nothing was ever written to is not there. Where nothing was read from it before, that is an empty repo.
        if (res.error === 'RepoNotFound' && from.rev === undefined && cursor === undefined) {
          if (atLeast !== undefined) throw new Misbehaved()
          return { ops: [], done: true, next: { ...from, hash, track } }
        }
        log(`colibri: one repo could not be read (status ${res.status})`)
        return undefined
      }
      const got = opsOf(res)
      if (!Array.isArray(res.body.ops) || got.length !== res.body.ops.length) throw new Unverified()
      // A page holds what was asked for at most. A longer one is not read at all.
      if (got.length > pageSize) throw new Misbehaved()
      for (const op of got) {
        if (rev !== undefined && op.rev < rev) throw new Unverified()
        if (op.value !== null && op.cid !== null) {
          let listed: string
          try { listed = cidOf(op.value) } catch { throw new Unverified() }
          if (listed !== op.cid) throw new Unverified()
        }
        hash.applyOp(op)
        // What goes into the checked hash of the agent's own repo goes into its track in the same step.
        if (track && op.collection === MESSAGE) {
          const cid = op.cid ?? ''
          track.set(track.size >= TRACK_MAX && !track.has(op.rkey) ? '' : op.rkey, track.has(op.rkey) && track.get(op.rkey) !== cid ? '' : cid)
        }
        rev = op.rev
      }
      ops.push(...got)
      for (const op of got) bytes += sizeOf(op)
      // Every page draws on the room's cap, one that holds nothing too.
      if (budget) budget.left -= Math.max(1, got.length)
      const next = short(res.body.cursor) ? res.body.cursor : undefined
      if (next !== undefined && next === cursor) throw new Unverified()
      cursor = next
      done = cursor === undefined
      commit = res.body.commit as Raw | undefined
    }
    if (done) {
      const data = typeof commit?.data?.$bytes === 'string' ? Buffer.from(commit.data.$bytes, 'base64') : undefined
      if (!commit || commit.rev !== rev || !data || !data.equals(hash.digest())) throw new Unverified()
      // The room has seen this writer at a revision. An answer that stops short of it is an old one.
      if (atLeast !== undefined && (rev === undefined || rev < atLeast)) throw new Misbehaved()
    }
    return { ops, done, next: { since: from.since, cursor, hash, rev, held: from.held, track } }
  }

  /**
   * Read a whole repo, for one whose log no longer adds up to its commit: a server starts a log
   * over when an account moves hosts or its records are cleared, and says so in no other way.
   * The repo's commit is asked for, then every record it holds, a page at a time, as many pages
   * in one go as the writer's share allows; the rest follows in later reads of the room, from
   * where this one stopped, for as long as the commit stays the same. Each body must encode to
   * the hash it is listed under, and all of them together must add up to the commit. What comes
   * back at the end is the difference from what was handed on before: a known message that
   * changed, a known one that is gone, and of the rest only those whose key, a time, is later
   * than the writer's place. Those are marked: nothing shows how they came to be.
   */
  async function readWhole(my: number, which: 'room' | 'members', target: string, repo: string, budget?: { left: number }, atLeast?: string): Promise<RepoRead | undefined> {
    const key = which === 'room' ? repo : MEMBERS_KEY
    const head = await read(my, which, repo, 'com.atproto.space.getLatestCommit', { space: target, repo })
    if (!head.ok) { log(`colibri: one repo could not be read (status ${head.status})`); return undefined }
    const commit = head.body.commit as Raw | undefined
    const data = typeof commit?.data?.$bytes === 'string' ? Buffer.from(commit.data.$bytes, 'base64') : undefined
    if (!commit || !short(commit.rev) || !data) throw new Unverified()
    if (atLeast !== undefined && commit.rev < atLeast) throw new Misbehaved()
    // A repo that moved on while it was being read is read from its start again.
    let w = wholes.get(key)
    if (w && w.rev !== commit.rev) {
      const mark = resync.get(key)
      if (mark) {
        mark.restarts = (mark.restarts ?? 0) + 1
        mark.why = 'its repo changed while it was being read, so the read started again'
        if (mark.restarts === RESTARTS_LOUD) {
          // Said once a writer in `resyncMaxMs`, however often it happens: the rest are counted.
          if (now() - (noticed.get(key) ?? -Infinity) < resyncMaxMs) resyncNotices++
          else {
            noticed.set(key, now())
            const why = `the repo of ${which === 'room' ? repo : authority} keeps changing while it is read whole, so nothing new of it is heard`
            log(`colibri: ${why}`)
            opts.onFatal?.(why)
          }
        }
      }
      w = undefined
    }
    w ??= { rev: commit.rev, hash: new SetHash(), cursor: undefined, ops: [], bytes: 0, seen: new Set(), pages: 0 }
    wholes.set(key, w)
    const place = revs.get(repo)
    const until = now() + writerBudgetMs
    for (let page = 0; ; page++) {
      if (page > 0 && (now() >= until || (budget ? budget.left < pageSize : page >= maxPages))) return { ops: [], done: false, whole: true, next: { since: undefined, cursor: undefined, hash: w.hash, rev: w.rev, held: [] } }
      const res = await read(my, which, repo, 'com.atproto.space.listRecords', { space: target, repo, limit: String(pageSize), cursor: w.cursor })
      if (!res.ok) { log(`colibri: one repo could not be read (status ${res.status})`); return undefined }
      const rows: Raw[] = res.body.records
      if (!Array.isArray(rows) || rows.length > pageSize) throw new Unverified()
      for (const r of rows) {
        if (!short(r?.collection) || !short(r.rkey) || !short(r.cid) || r.value === null || r.value === undefined) throw new Unverified()
        let listed: string
        try { listed = cidOf(r.value) } catch { throw new Unverified() }
        if (listed !== r.cid) throw new Unverified()
        w.hash.add(r.collection, r.rkey, r.cid)
        const op: Op = { rev: w.rev, collection: r.collection, rkey: r.rkey, cid: r.cid, prev: null, value: r.value }
        if (which === 'members') { w.seen.add(r.rkey); if (r.collection === MEMBER) w.ops.push(op) } else if (r.collection === MESSAGE || r.collection === REACTION) {
          const id = recordId(space, repo, r.collection, r.rkey)
          const had = r.collection === MESSAGE ? known.get(id) : undefined
          if (had) { w.seen.add(id); if (had.cid !== r.cid) w.ops.push({ ...op, prev: r.cid }) } else if (place !== undefined && TID.test(r.rkey) && r.rkey > place) w.ops.push({ ...op, rev: r.rkey })
        }
      }
      // More waiting than is held: the oldest of them are left out, and counted.
      if (which === 'room') w.bytes = trim(key, w.ops)
      if (budget) budget.left -= Math.max(1, rows.length)
      w.pages++
      const next = short(res.body.cursor) ? res.body.cursor : undefined
      if (next === undefined) break
      if (next === w.cursor) throw new Unverified()
      w.cursor = next
    }
    if (!data.equals(w.hash.digest())) throw new Unverified()
    const ops = w.ops
    if (which === 'members') {
      for (const rkey of memberDids.keys()) if (!w.seen.has(rkey)) ops.push({ rev: w.rev, collection: MEMBER, rkey, cid: null, prev: null, value: null })
    } else {
      const mine = `${space}/${repo}/${MESSAGE}/`
      for (const [id, had] of known) {
        if (id.startsWith(mine) && had.cid !== '' && !w.seen.has(id)) ops.push({ rev: w.rev, collection: MESSAGE, rkey: id.slice(mine.length), cid: null, prev: had.cid, value: null })
      }
      ops.sort(byRev)
    }
    return { ops, done: true, whole: true, next: { since: undefined, cursor: undefined, hash: w.hash, rev: w.rev, held: [] } }
  }

  /**
   * One checked read of a repo: on from where it stood, or, for a repo whose log stopped adding up,
   * more of the whole of it. A log that does not add up marks the repo for a whole read. A whole
   * read that fails starts over after a wait that doubles each time, up to `resyncMaxMs`, and
   * `status()` says why.
   */
  async function readChecked(my: number, which: 'room' | 'members', target: string, repo: string, budget?: { left: number }, atLeast?: string): Promise<RepoRead | undefined> {
    const key = which === 'room' ? repo : MEMBERS_KEY
    const again = resync.get(key)
    if (!again) {
      try {
        return await readRepo(my, which, target, repo, budget, atLeast)
      } catch (err) {
        if (err instanceof Unverified) { partial.delete(key); resync.set(key, { tries: 0, at: now() }); log(UNVERIFIED) }
        throw err
      }
    }
    if (now() < again.at) return undefined
    const failed = (why: string): void => { wholes.delete(key); again.why = why; again.at = now() + Math.min(resyncMaxMs, resyncMs * 2 ** again.tries++) }
    try {
      const got = await readWhole(my, which, target, repo, budget, atLeast)
      if (!got) failed('its server did not hand over its records')
      else if (got.done && !(key === MEMBERS_KEY && membersCut)) log('colibri: one repo whose log no longer added up was read whole again, and it adds up')
      return got
    } catch (err) {
      if (err instanceof Stopped || err instanceof Refused) throw err
      failed(err instanceof Unverified ? 'its records do not add up to its commit' : err instanceof Misbehaved ? 'its server answered with less than the room has seen of it' : 'its server could not be reached')
      if (err instanceof Unverified) log('colibri: one repo could not be read whole and checked, and is tried again later')
      throw err
    }
  }

  /** The post of the door's that a message of the agent's belongs to: itself, or the post it is a piece of. */
  function requestOf(messageId: string): string | undefined {
    if (sent.has(messageId)) return messageId
    const at = parseRecordId(messageId, space)
    if (at?.did !== self) return undefined
    for (const [id, s] of sent) if (s.parts.some((p) => p.rkey === at.rkey)) return id
    return undefined
  }

  /**
   * Whether a reaction or a reply is an answer to a post of the door's. This is the only place that
   * says so. It answers with the post's id only when all of this is shown: the connector wrote the
   * post and confirmed it since it connected; a read of the agent's own repo that began after the
   * answer was read has been checked and used; the checked log has shown every piece of the post at
   * the hash it went out with, and none of those keys at any other hash or deleted, in every op from
   * before the post to that read; and the answer was made, by its writer's server's word, after the
   * post's key. `'early'` says it was made before the post. Anything else not shown is `undefined`.
   */
  function approvable(target: string, rev: string, after: number): string | undefined {
    const request = requestOf(target)
    const s = request === undefined ? undefined : sent.get(request)
    if (!s || s.changed || !TID.test(s.rkey) || !TID.test(rev)) return undefined
    if (rev <= s.rkey) return 'early'
    return s.parts.every((p) => p.seen) && ownApplied > after ? request : undefined
  }

  /** The message of the agent's own that an op points at: a reaction's target, or the parent of a reply. */
  function pointsAt(op: Op): string | undefined {
    const v = op.value as Raw | null
    const at = op.collection === REACTION ? v?.target : op.collection === MESSAGE ? v?.parent : undefined
    return at?.did === self && short(at.rkey) ? recordId(space, self, MESSAGE, at.rkey) : undefined
  }

  /** Whether a writer's ops hold what may be an answer, and whether one of them cannot be judged yet. */
  function answersIn(ops: Op[], after: number): { any: boolean; wait: boolean } {
    let any = false; let wait = false
    for (const op of ops) {
      const target = op.cid === null ? undefined : pointsAt(op)
      if (target === undefined) continue
      const request = requestOf(target)
      // One on a post found changed is judged at once: it is no answer.
      if (request === undefined || sent.get(request)?.changed) { if (request === undefined && sending > 0) any = wait = true; continue }
      any = true
      if (approvable(target, op.rev, after) === undefined) wait = true
    }
    return { any, wait }
  }

  /**
   * The agent's own repo was read on to a new checked place. Every op that went into the checked
   * hash also went into `track`, in the same step, so nothing between the old place and the new one
   * is missing from it. A post seen at the hash it went out with is marked; one seen at anything
   * else is no longer one that can be answered. A read with no such track, or a whole read, shows
   * nothing about what happened in between, and then no post can be answered.
   */
  function sawOwn(got: RepoRead): void {
    const track = got.next.track
    // A whole read carries no track.
    if (!track || track.has('')) { sent.clear(); return }
    for (const s of sent.values()) {
      for (const part of s.parts) {
        const cid = track.get(part.rkey)
        if (cid === part.cid) part.seen = true
        // Seen at another hash, or deleted: it stays known as a request, and can never be answered again.
        else if (cid !== undefined) s.changed = true
      }
    }
  }

  /**
   * Hold what waits of one writer to a number of records and of bytes: its oldest are left out and
   * counted. Then hold all writers together to a number of bytes: the oldest of whoever holds most
   * is left out, again and again, so a writer holding less than its even share loses nothing.
   * Returns the bytes this writer still holds.
   */
  function trim(key: string, ops: Op[]): number {
    ops.sort(byRev)
    const mine = { ops, bytes: 0 }
    for (const o of ops) mine.bytes += sizeOf(o)
    let over = 0
    // A member record left out may be the one that took a role away: see oweMembersWhole().
    // A whole read of the member records counts no bytes here, so nothing is ever left out of one.
    let ofMembers: object | undefined
    let cutNow = false
    const shed = (h: { ops: Op[]; bytes: number }): void => {
      h.bytes -= sizeOf(h.ops.shift() as Op); over++
      if (h === ofMembers) cutNow = true
    }
    if (key === MEMBERS_KEY) ofMembers = mine
    while (mine.ops.length > maxHeld || mine.bytes > maxHeldBytes) shed(mine)
    const holders: { ops: Op[]; bytes: number }[] = [mine]
    for (const [k, p] of partial) if (k !== key) { const h = { ops: p.held, bytes: p.bytes ?? 0 }; holders.push(h); if (k === MEMBERS_KEY) ofMembers = h }
    for (const [k, w] of wholes) if (k !== key) holders.push(w)
    const total = (): number => holders.reduce((n, h) => n + h.bytes, 0)
    while (total() > maxHeldBytesTotal) {
      const most = holders.reduce((a, b) => (b.bytes > a.bytes ? b : a))
      if (most.ops.length === 0) break
      shed(most)
    }
    // What the others still hold is written back where it is kept.
    for (const [k, p] of partial) if (k !== key) p.bytes = holders.find((h) => h.ops === p.held)?.bytes ?? p.bytes
    if (over > 0) {
      dropped.byCap += over
      log(`colibri: ${over} records were not handed on: more were waiting than are held while a repo is read`)
    }
    if (cutNow) oweMembersWhole()
    return mine.bytes
  }

  /**
   * Member records were left out for want of room. One of them may be the record that took a
   * member out or a role away, so nothing read from the rest is used: nobody is given a role, and
   * the member records are read whole, which leaves none out and replaces what was held of them.
   * It is said once, however often records are left out before that whole read is done.
   * Such a whole read is due at once the first time, and no sooner than `resyncMaxMs` after the
   * last one was due: however fast the records come, that is one whole read in that time.
   */
  function oweMembersWhole(): void {
    if (membersCut) return
    log('colibri: more member records were waiting than are held, so nobody is taken to hold a role until they are read whole')
    membersCut = true
    const at = Math.max(now(), membersWholeAt === undefined ? -Infinity : membersWholeAt + resyncMaxMs)
    membersWholeAt = at
    resync.set(MEMBERS_KEY, { tries: 0, at, why: 'more member records were waiting than are held' })
  }

  /**
   * Keep what a read brought. Until the repo's end is reached its ops are held in memory, the newest
   * `maxHeldOps` of them, and nothing is returned. At the end the checked hash is kept as the place
   * to read on from, and everything held comes back to be handed on.
   */
  function keep(key: string, got: RepoRead, place: string | undefined): Op[] | undefined {
    const all = [...got.next.held, ...got.ops.filter((o) => place === undefined || o.rev > place)]
    if (!got.done) {
      const bytes = trim(key, all)
      partial.set(key, { ...got.next, held: all, bytes })
      return undefined
    }
    partial.delete(key)
    if (key === self) sawOwn(got)
    // A repo read whole and checked is read on from there, like any other.
    resync.delete(key)
    if (got.next.rev !== undefined) hashes.set(key, { rev: got.next.rev, state: got.next.hash.state() })
    return all
  }

  /** The room's writers and their revisions, every page of the list. Undefined when it could not be read. */
  async function writersNow(my: number): Promise<Map<string, string> | undefined> {
    const out = new Map<string, string>()
    let cursor: string | undefined
    for (let page = 0; page < maxWriterPages; page++) {
      const res = await read(my, 'room', authority, 'com.atproto.space.listWriters', { space, limit: String(pageSize), cursor })
      if (!res.ok) { log(`colibri: the writer list could not be read (status ${res.status})`); return undefined }
      // An answer with no list in it is a failed read. It never empties the list.
      if (!Array.isArray(res.body.repos)) { log('colibri: the writer list could not be read (malformed answer)'); return undefined }
      const rows: Raw[] = res.body.repos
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
    let got: RepoRead | undefined
    try {
      got = await readChecked(my, 'members', membersSpace, authority)
    } catch (err) {
      if (err instanceof Stopped) throw err
      return
    }
    if (!got) return
    // Roles change only by member records read to the end of the log and checked against its commit.
    const ops = keep(MEMBERS_KEY, got, undefined)
    if (!ops) return
    // A whole read holds every member record there is: roles are known again.
    if (got.whole && membersCut) { membersCut = false; log('colibri: the member records were read whole, and roles are given again') }
    if (ops.some((op) => op.collection === MEMBER)) unheardDirty = true
    for (const op of ops) {
      if (op.collection !== MEMBER) continue
      const v = op.value as Raw | null
      // Who is a member is kept apart from who holds a role: a record that names no roles still names a member.
      if (op.cid !== null && v && short(v.subject)) memberDids.set(op.rkey, v.subject as string)
      else memberDids.delete(op.rkey)
      const before = memberOf.get(op.rkey)
      const named = op.cid !== null && v && short(v.subject) && Array.isArray(v.roles) ? (v.subject as string) : undefined
      // A record that is deleted, or now names someone else, no longer gives a role to whoever it named.
      if (before !== undefined && before !== named) roles.delete(before)
      if (named === undefined) { memberOf.delete(op.rkey); continue }
      memberOf.set(op.rkey, named)
      roles.set(named, (v as Raw).roles.filter((r: unknown): r is string => short(r)).slice(0, 64))
    }
    // Only a read that reached the end makes the roles current.
    rolesReadAt = now()
  }

  /** Whether the door's rules let this account answer a request: by name, or by a role it holds. With no `answerers` given, any role does. */
  function mayAnswer(did: string): boolean {
    const held = roles.get(did) ?? []
    if (!opts.answerers) return held.length > 0
    return opts.answerers.some((a) => (a.kind === 'user' ? a.id === did : held.includes(a.id)))
  }

  /**
   * Which accounts in the room cannot be read, worked out from what is already held: the member
   * records and the writer list as last read. A member of the community that the room does not list
   * as a writer has no repo the connector may ask for: it has written nothing here yet, or its
   * records are held for it by the community's server and not in a repo of its own. A listed writer
   * with no key to vouch for its repo is never sent a read. Neither is heard, so no answer of
   * theirs counts. An account the door lets answer by name (`answerers`) that the room does not
   * list is counted the same way, whether or not the community has a member record for it: a yes
   * from it would not be heard either. Those the door lets answer come first, those it names before
   * those who answer by a role, then by account. The
   * agent's own account is left out: `listed` speaks for it. Undefined while the member records
   * are not read.
   */
  function unheardNow(): { did: string; why: UnheardWhy; answers: boolean }[] | undefined {
    if (rolesReadAt === undefined) return undefined
    const why = new Map<string, UnheardWhy>()
    for (const did of memberDids.values()) if (did !== self && !listed.has(did)) why.set(did, 'not-listed')
    for (const a of opts.answerers ?? []) if (a.kind === 'user' && a.id !== self && !listed.has(a.id)) why.set(a.id, 'not-listed')
    for (const did of unreachable) if (did !== self) why.set(did, 'unreachable')
    for (const did of noKey) if (did !== self) why.set(did, 'no-key')
    // Those named as accounts come before those who answer by a role, so that a capped list never leaves a named one out.
    const named = (did: string): boolean => (opts.answerers ?? []).some((a) => a.kind === 'user' && a.id === did)
    return [...why].map(([did, w]) => ({ did, why: w, answers: mayAnswer(did), named: named(did) }))
      .sort((a, b) => (a.answers !== b.answers ? (a.answers ? -1 : 1) : a.named !== b.named ? (a.named ? -1 : 1) : a.did < b.did ? -1 : a.did > b.did ? 1 : 0))
      .map(({ did, why: w, answers }) => ({ did, why: w, answers }))
  }

  /**
   * Say in the log who cannot be read, when that is not what was last said, and at most once in
   * `unheardLogMs`: a set that changes with every read is said with its latest counts when that
   * time is up. It is worked out only when the members or the writers changed since the last
   * time, and what was said is kept as a digest. Nothing is read for this.
   */
  function sayUnheard(): void {
    if (!unheardDirty) return
    if (unheardSaidAt !== undefined && now() - unheardSaidAt < unheardLogMs) return
    const all = unheardNow()
    if (!all) return
    unheardDirty = false
    const sum = createHash('sha256').update(JSON.stringify(all.map((m) => [m.did, m.why, m.answers]))).digest('hex')
    // The first look that finds everyone readable has nothing to say.
    if (unheardSaid === undefined && all.length === 0) { unheardSaid = sum; return }
    if (sum === unheardSaid) return
    unheardSaid = sum
    unheardSaidAt = now()
    if (all.length === 0) { log('colibri: every member of the room can be read'); return }
    const unlisted = all.filter((m) => m.why === 'not-listed').length
    log(`colibri: ${all.length} member${all.length === 1 ? '' : 's'} of the room cannot be read (${unlisted} not listed as ${unlisted === 1 ? 'a writer' : 'writers'}, ${all.filter((m) => m.why === 'no-key').length} with no key to vouch for their repo; ${all.filter((m) => m.answers).length} of them may answer a request by the door's rules): nothing they write is heard, and no answer of theirs counts`)
  }

  /**
   * What of one writer's records is handed on. For a writer new to the list, the records its repo
   * held when it turned up are its backlog: those older than the last look are left out, on the
   * server's own word for the time; of the rest only the newest few are kept, whatever the server says.
   */
  function settle(repo: string, ops: Op[]): Op[] {
    const floor = floors.get(repo)
    if (floor === undefined) return ops
    // A change to a message that was handed on, or its removal, is passed whatever its age or number.
    const always = new Set(ops.filter((o) => o.collection === MESSAGE && known.has(recordId(space, repo, o.collection, o.rkey))))
    const rest = ops.filter((o) => !always.has(o))
    const kept = new Set(rest.filter((o) => o.rev > floor))
    const over = Math.max(0, kept.size - newWriterBacklog)
    for (const o of [...kept].slice(0, over)) kept.delete(o)
    dropped.byFloor += rest.length - kept.size - over
    dropped.byCap += over
    const left = rest.length - kept.size
    if (left > 0) log(`colibri: ${left} records from a writer new to the list were not handed on: older than the last look, or beyond its newest ${newWriterBacklog}`)
    return ops.filter((o) => always.has(o) || kept.has(o))
  }

  function sawReaction(id: string): void {
    reactionsSeen.add(id)
    if (reactionsSeen.size > knownMax) reactionsSeen.delete(reactionsSeen.values().next().value as string)
  }

  /**
   * Turn one writer's new ops into events, in the order they were written, and keep what they change.
   * What may be an answer to a post of the door's is judged here, against reads of the agent's repo
   * begun after `after`: a batch that holds none is applied with nothing to judge.
   */
  function apply(repo: string, ops: Op[], out: ConnectorEvent[], after = Infinity): void {
    const base = out.length
    const fresh = new Map<string, Op>()
    // The request an op answers. Anything else is counted, where there was a request to answer, and is undefined.
    // A reaction is judged and presented as its record stands at the end of what is handed on: an op
    // that a later one in the batch replaced or took back is not.
    const stands = new Map<string, Op>()
    for (const op of ops) if (op.collection === REACTION) stands.set(op.rkey, op)
    const judge = (op: Op, target: string, kind: 'reactions' | 'replies'): string | undefined => {
      // What the agent's own account wrote is never an answer, and nothing is counted for it.
      if (repo === self || requestOf(target) === undefined) return undefined
      const request = approvable(target, op.rev, after)
      if (request === 'early') { dropped.early++; log('colibri: an answer dated by its writer\'s server before the post it is on was not counted as one'); return undefined }
      // A request that stands unchanged, and still nothing to show it by: the agent's own repo was not read in time.
      if (request === undefined && !sent.get(requestOf(target) as string)?.changed) { dropped.unjudged++; log('colibri: the agent\'s own repo could not be read to judge an answer, so it was not counted as one'); return undefined }
      if (request === undefined) { dropped[kind]++; log(kind === 'reactions' ? 'colibri: a reaction that could not be shown to be on a post as it was made was not passed on' : 'colibri: a reply that could not be shown to be under a post as it was made was passed on without its reference') }
      return request
    }
    // A message is handed on as it is, unless it is a reply under a post of the agent's: that carries its
    // reference, the request's id, only as an answer. Otherwise it goes on without the reference.
    const hear = (e: ConnectorInbound, op: Op, at?: number): void => {
      const target = pointsAt(op)
      if (target !== undefined) {
        const request = judge(op, target, 'replies')
        if (request === undefined) delete e.replyTo
        else e.replyTo = request
      }
      if (at === undefined) out.push(e)
      else out[at] = e
    }
    // A new message is made out once the batch is read through, and takes the place where it was written.
    const slots = new Map<string, number>()
    for (const op of ops) {
      const id = recordId(space, repo, op.collection, op.rkey)
      // A record the agent tried to write and could not confirm is its own doing, not something heard.
      if (repo === self && ownWrites.has(id)) {
        if (op.collection === MESSAGE) remember(id, { cid: op.cid ?? '' })
        continue
      }
      if (op.collection === REACTION) {
        const v = op.value as Raw | null
        // A reaction that was taken off again has no body left, and is nothing.
        if (op.cid === null || reactionsSeen.has(id) || !v || stands.get(op.rkey) !== op) continue
        sawReaction(id)
        if (!short(v.emoji) || v.emoji.length > 64) continue
        // A reaction is only ever an answer to a post this connector made. On anything else it is nothing.
        const target = pointsAt(op)
        const request = target === undefined ? undefined : judge(op, target, 'reactions')
        if (request !== undefined) out.push({ kind: 'reaction', surface: 'colibri', room: space, emoji: v.emoji, messageId: request, sender: sender(repo) })
        continue
      }
      if (op.collection !== MESSAGE) continue
      const had = known.get(id)
      if (op.cid === null) {
        // Made and deleted before it was ever read: there is nothing to take back. If it comes back at this key, it was swapped.
        if (fresh.delete(id)) continue
        // Never read in a version with a body: nobody was handed it, so there is nothing to take back.
        if (had?.unread) { remember(id, { cid: '' }); continue }
        // The key is kept, marked: whatever is written at it later is not the message that was there.
        remember(id, { cid: '' })
        out.push({ kind: 'notice', what: 'delete', surface: 'colibri', room: space, messageId: id })
      } else if (had?.unread) {
        // Its body at last: the first version was replaced before it could be read. Handed on once, as it stands now.
        if (op.value === null) { remember(id, { cid: op.cid, unread: true }); continue }
        const event = toInbound(repo, op.rkey, op.value, ctx)
        remember(id, { cid: op.cid })
        if (event) hear(event, op)
      } else if (had) {
        // The same content again is a replay. Anything else is an edit.
        if (had.cid === op.cid) continue
        remember(id, { cid: op.cid })
        out.push({ kind: 'notice', what: 'edit', surface: 'colibri', room: space, messageId: id })
      } else if (op.prev === null || fresh.has(id)) {
        fresh.set(id, op)
        if (!slots.has(id)) { slots.set(id, out.length); out.push(HOLE) }
      } else {
        // An edit of a message from before this connector was listening.
        remember(id, { cid: op.cid })
        out.push({ kind: 'notice', what: 'edit', surface: 'colibri', room: space, messageId: id })
      }
    }
    for (const [id, op] of fresh) {
      // Replaced already, and the version that replaced it is further on than this read went: its body comes later.
      if (op.value === null) { remember(id, { cid: op.cid as string, unread: true }); continue }
      const event = toInbound(repo, op.rkey, op.value, ctx)
      remember(id, { cid: op.cid as string })
      if (event) hear(event, op, slots.get(id))
    }
    for (let i = out.length - 1; i >= 0; i--) if (out[i] === HOLE) out.splice(i, 1)
    // One writer's yes and no standing together on a request: the no goes first, so the door settles on it.
    // The door's own reading of an answer decides which is which. Nothing else changes place.
    const read = (e: ConnectorEvent): [string, Answer] | undefined => {
      const on = e.kind === 'reaction' ? e.messageId : e.kind === 'inbound' ? e.replyTo : undefined
      const says = e.kind === 'reaction' ? readReaction(e.emoji) : e.kind === 'inbound' ? readAnswer(e.text) : undefined
      return on !== undefined && says !== undefined && sent.has(on) ? [on, says] : undefined
    }
    // One request at a time, with places found afresh each time: a refusal moves to just before that
    // request's first answer, and to nowhere else.
    for (const on of new Set(out.slice(base).map((e) => read(e)?.[0]))) {
      if (on === undefined) continue
      const mine = out.map((e, i) => [i, read(e)] as const).filter(([i, r]) => i >= base && r?.[0] === on)
      const no = mine.find(([, r]) => r?.[1] === 'deny')
      if (no && mine[0][1]?.[1] === 'approve') out.splice(mine[0][0], 0, ...out.splice(no[0], 1))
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
      for (const repo of [...floors.keys()]) if (!writers.has(repo)) floors.delete(repo)
      // What was held of a writer that is no longer listed is let go of.
      for (const repo of [...partial.keys()]) if (repo !== MEMBERS_KEY && !writers.has(repo)) partial.delete(repo)
      if (listed.size !== writers.size || [...writers.keys()].some((repo) => !listed.has(repo))) unheardDirty = true
      listed = new Set(writers.keys())
      seenAt = lookedAt
      await readMembers(my)
      // Nothing is kept about the key of an account the room no longer lists.
      for (const repo of [...noKey]) if (!writers.has(repo)) noKey.delete(repo)
      for (const repo of [...unreachable]) if (!writers.has(repo)) unreachable.delete(repo)
      sayUnheard()
      // While the room does not list the agent as a writer, no post of its can be answered, now or later.
      // Known from the first look, listener or not, so that whoever starts the agent can ask before it acts.
      listedSelf = writers.has(self)
      if (!listedSelf) sent.clear()
      // With nobody listening there is nobody to hand a message to. Nothing is read, and no place moves.
      if (listeners.length === 0) {
        await vouchedAnswerers(my, writers)
        return
      }

      // Listed writers only: a repo the room does not list is never asked for. Each is read on its own,
      // so one that fails or never answers costs the others nothing.
      const moved = [...writers].filter(([repo, rev]) => revs.get(repo) !== rev || partial.has(repo) || resync.has(repo)|| arrived.has(repo) || inflight.has(repo)).map(([repo]) => repo)
      // What came back for a writer that is no longer listed, or for an earlier connect, is thrown away.
      for (const [repo, a] of arrived) if (a.my !== my || !writers.has(repo)) arrived.delete(repo)
      // What one read of the room hands on. Paging stops when it is used up.
      const waiting = new Set<string>()
      pollNo++
      // One read of the room reads `maxOpsPerTick` ops at most, a page being what was asked for at most.
      // So many writers are started in it, each with an equal share. The rest come first next time.
      const most = Math.max(1, Math.floor(maxOps / pageSize))
      const share = Math.max(pageSize, Math.floor(maxOps / Math.min(most, Math.max(1, moved.length))))
      const failing = (repo: string): boolean => (strikes.get(repo) ?? 0) >= STRIKES_FREE
      // A writer whose read failed has a strike: after a few in a row it waits out a number of reads of
      // the room, twice as many each time, `BENCH_MAX` at most. It keeps its place in the order all the
      // while, so with W writers that have something to read, each is started at least once in every
      // ceil(W / most) + BENCH_MAX reads of the room.
      const settled = (repo: string, got: RepoRead | undefined): void => {
        // Only a log read to its end clears the strikes. A read that got part of the way, or a whole
        // read that adds up, leaves them as they are.
        if (got) { if (got.done && !got.whole) { strikes.delete(repo); benched.delete(repo) } return }
        const n = (strikes.get(repo) ?? 0) + 1
        strikes.set(repo, n)
        if (n >= STRIKES_FREE) benched.set(repo, pollNo + Math.min(BENCH_MAX, 2 ** (n - STRIKES_FREE)))
      }
      // Nothing is kept about an account the room no longer lists.
      for (const kept of [strikes, benched, turns, resync, wholes, slow, noticed, stalled]) for (const repo of [...kept.keys()]) if (repo !== MEMBERS_KEY && !writers.has(repo)) kept.delete(repo)
      // Whoever was started longest ago goes first. Nothing else decides the order.
      const order = [...moved].sort((a, b) => (turns.get(a) ?? -1) - (turns.get(b) ?? -1))
      let started = 0
      const start = (repo: string): void => {
        const began = Date.now()
        const budget = { left: share }
        started++
        turns.set(repo, pollNo)
        const number = repo === self ? ++ownStarts : undefined
        const entry = { my, done: Promise.resolve() }
        inflight.set(repo, entry)
        entry.done = (async () => {
          try {
            const got = await readChecked(my, 'room', space, repo, budget, writers.get(repo))
            // An answer that was read came from an account with a key.
            if (got) { if (noKey.delete(repo) || unreachable.delete(repo)) unheardDirty = true; got.started = number }
            if (my === gen) { arrived.set(repo, { my, read: got }); settled(repo, got) }
          } catch (err) {
            if (my !== gen || err instanceof Stopped) return
            if (err instanceof Refused) { arrived.set(repo, { my, refused: err }); return }
            if (err instanceof ColibriNoKey && !noKey.has(repo)) { noKey.add(repo); unheardDirty = true }
            if (err instanceof Misbehaved) log('colibri: one writer was answered for with less than the room has seen of it, or with more than was asked, and none of it was used')
            else if (!(err instanceof Unverified)) log('colibri: one writer could not be reached, and is read again next time')
            settled(repo, undefined)
            arrived.set(repo, { my })
          } finally {
            // A server that answered within one read of the room is not a slow one.
            if (Date.now() - began < readWaitMs) slow.delete(repo)
            if (inflight.get(repo) === entry) inflight.delete(repo)
          }
        })()
      }
      // Each writer is read on its own, a few at a time. The room waits `readWaitMs` for them and no
      // longer: a writer whose server is still answering then is slow, is picked up by a later read
      // of the room, and from then on shares its turns with other slow ones only.
      const stopAt = Date.now() + readWaitMs
      for (;;) {
        for (const repo of order) {
          if (inflight.has(repo) || arrived.has(repo) || started >= most || (benched.get(repo) ?? 0) > pollNo) continue
          const lane = slow.has(repo)
          const slots = lane ? SLOW_AT_ONCE : READS_AT_ONCE
          const busy = [...inflight.keys()].filter((r) => slow.has(r) === lane)
          if (busy.length >= slots) continue
          // Writers that keep failing hold half the slots of a lane at most, so there is always one for the others.
          if (failing(repo) && busy.filter(failing).length >= Math.max(1, Math.floor(slots / 2))) continue
          start(repo)
        }
        const fast = [...inflight].filter(([repo, e]) => e.my === my && !slow.has(repo)).map(([, e]) => e.done)
        const left = stopAt - Date.now()
        if (fast.length === 0 || left <= 0) break
        let t: ReturnType<typeof setTimeout> | undefined
        await Promise.race([...fast, new Promise<void>((resolve) => { t = setTimeout(resolve, left); t.unref?.() })])
        clearTimeout(t)
        if (my !== gen) return
      }
      for (const [repo, e] of inflight) if (e.my === my) slow.add(repo)
      if (my !== gen) return

      // From here to the end nothing waits: what is decided is handed on and marked as read in one go.
      const reads = new Map<string, RepoRead>()
      const ready = new Map<string, Op[]>()
      for (const repo of moved) {
        const a = arrived.get(repo)
        if (!a) { waiting.add(repo); continue }
        arrived.delete(repo)
        if (a.refused) throw a.refused
        if (!a.read) { waiting.add(repo); continue }
        // A whole repo part-way read keeps its own state, and hands on nothing yet.
        if (!a.read.done && a.read.whole) { waiting.add(repo); continue }
        if (!a.read.done) {
          // Not at the end of its log yet: what was read is held, and nothing of it is handed on.
          keep(repo, a.read, revs.get(repo))
          waiting.add(repo)
          continue
        }
        const place = revs.get(repo)
        reads.set(repo, a.read)
        ready.set(repo, a.read.whole ? a.read.ops : [...a.read.next.held, ...a.read.ops.filter((o) => place === undefined || o.rev > place)])
      }
      let count = 0
      // A writer whose batch waits for an answer to be judged comes last here, so it takes none of the others'
      // room. A read it is put off in counts toward its wait, and once the wait is over it comes first.
      const turn = (repo: string): number => { const st = stalled.get(repo); return st === undefined ? 0 : st.reads >= REACTION_READS ? -1 : 1 }
      for (const repo of [...moved].sort((a, b) => turn(a) - turn(b))) {
        const ops = ready.get(repo)
        if (!ops) continue
        // Past the limit for one read, the rest waits its turn.
        if (count > 0 && count + ops.length > maxOps) { ready.delete(repo); waiting.add(repo); const st = stalled.get(repo); if (st) st.reads++; continue }
        count += ops.length
      }
      // The agent's own repo is set aside while a post of its own is being checked.
      if (sending > 0 && ready.delete(self)) waiting.add(self)
      const hand = (events: ConnectorEvent[]): void => { for (const e of events) for (const cb of listeners) { try { cb(e) } catch { log('colibri: a listener failed on an event') } } }
      // Hand on what these writers wrote, and only then, with a listener having been handed everything, move each one's place.
      const pass = (repos: string[], after?: number): void => {
        const out: ConnectorEvent[] = []
        for (const repo of repos) apply(repo, settle(repo, ready.get(repo) as Op[]), out, after ?? stalled.get(repo)?.after)
        hand(out)
        for (const repo of repos) {
          const got = reads.get(repo) as RepoRead
          keep(repo, got, undefined)
          if (repo === self && got.started !== undefined) ownApplied = got.started
          if (got.next.rev !== undefined) revs.set(repo, got.next.rev)
          // A writer stops being new once its repo has been read to its end.
          floors.delete(repo)
          stalled.delete(repo)
        }
        saveCursor()
      }
      // A writer whose ops hold what may be an answer to a post of the door's is set aside, all of what it
      // wrote together, so that it is handed on in the order it was written. The rest goes on now.
      const aside = [...ready.keys()].filter((repo) => repo !== self && answersIn(ready.get(repo) as Op[], Infinity).any)
      for (const repo of aside) {
        // What is new in it was read now: an answer in it is judged against a read of the agent's repo begun after this.
        const was = stalled.get(repo)
        const sum = batchDigest(ready.get(repo) as Op[])
        stalled.set(repo, { reads: was?.reads ?? 0, after: was && was.sum === sum ? was.after : ownStarts, sum })
      }
      pass([...ready.keys()].filter((repo) => !aside.includes(repo)), Infinity)
      if (aside.length === 0) return
      // The agent's own repo is read once more, now, and waited for no longer than any writer is. If it
      // does not come in time, it comes to a later read of the room.
      if (listedSelf && sending === 0 && !inflight.has(self) && !arrived.has(self) && aside.some((repo) => answersIn(ready.get(repo) as Op[], (stalled.get(repo) as { after: number }).after).wait)) {
        start(self)
        let t: ReturnType<typeof setTimeout> | undefined
        await Promise.race([inflight.get(self)?.done, new Promise<void>((resolve) => { t = setTimeout(resolve, readWaitMs); t.unref?.() })])
        clearTimeout(t)
        if (my !== gen) return
        const a = arrived.get(self)
        if (a?.read?.done && sending === 0) {
          arrived.delete(self)
          const place = revs.get(self)
          reads.set(self, a.read)
          ready.set(self, a.read.whole ? a.read.ops : [...a.read.next.held, ...a.read.ops.filter((o) => place === undefined || o.rev > place)])
          pass([self], Infinity)
        }
      }
      // A writer with an answer that cannot be judged yet waits a few reads of the room, with all it wrote
      // and with its place unmoved. Then it goes on: a reaction not shown to be an answer is let go of and
      // counted, and such a reply goes on as an ordinary message, without its reference.
      const go: string[] = []
      for (const repo of aside) {
        const st = stalled.get(repo) as { reads: number; after: number }
        // Waiting is leaving it unread: nothing of this read is kept, and it is read again from the same place.
        if (!(reads.get(repo) as RepoRead).whole && answersIn(ready.get(repo) as Op[], st.after).wait && ++st.reads <= REACTION_READS) waiting.add(repo)
        else go.push(repo)
      }
      pass(go)
    } catch (err) {
      if (err instanceof Stopped || my !== gen) return
      if (err instanceof Refused) { fatal(err.message); return }
      log('colibri: the room could not be read, and is read again next time')
    }
  }

  /**
   * Before anyone listens no writer's repo is read, so an account whose repo cannot be read would
   * only be found out once it wrote. For the listed accounts the door lets answer by name, the
   * repo's latest commit is asked for: the transport looks up the account's key first, as for any
   * read of a repo, and says when there is none (`no-key`). A look-up that fails any other way, or
   * brings no answer in time, leaves the account `unreachable`: it counts as not heard until a
   * later look-up or a read of its repo gets through. No record is asked for, and the answer is
   * not used. A few are asked at a time, and all of them together get `vouchWaitMs`.
   *
   * They are asked once for each connect, and again only when the set of them that the room lists
   * has changed: the room is read many times before anyone listens, and servers that never answer
   * would cost `vouchWaitMs` at each of those reads.
   */
  async function vouchedAnswerers(my: number, writers: Map<string, string>): Promise<void> {
    const listedNamed = (opts.answerers ?? []).filter((a) => a.kind === 'user' && a.id !== self && writers.has(a.id)).map((a) => a.id)
    const asking = `${my} ${[...listedNamed].sort().join(' ')}`
    if (asking === vouchedFor) return
    vouchedFor = asking
    const named = listedNamed.filter((id) => !noKey.has(id)).slice(0, MAX_VOUCH_LOOKS)
    if (named.length === 0) return
    const waiting = new Set(named)
    const settle = (id: string, how: 'heard' | 'no-key' | 'unreachable'): void => {
      if (my !== gen || !waiting.delete(id)) return
      const was = unreachable.has(id)
      if (how === 'unreachable') unreachable.add(id); else unreachable.delete(id)
      if (how === 'no-key') noKey.add(id)
      if (how === 'no-key' || was !== unreachable.has(id)) unheardDirty = true
    }
    let next = 0
    let over = false
    const one = async (): Promise<void> => {
      while (!over && next < named.length) {
        const id = named[next++]
        try {
          const res = await read(my, 'room', id, 'com.atproto.space.getLatestCommit', { space, repo: id })
          settle(id, res.ok ? 'heard' : 'unreachable')
        } catch (err) {
          if (err instanceof Stopped) return
          settle(id, err instanceof ColibriNoKey ? 'no-key' : 'unreachable')
        }
      }
    }
    let bound: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, named.length) }, one)),
      new Promise<void>((resolve) => { bound = setTimeout(resolve, vouchWaitMs) }),
    ])
    clearTimeout(bound)
    over = true
    // Whoever has not answered by now is not waited for. An answer that comes later is not used.
    for (const id of [...waiting]) settle(id, 'unreachable')
    if (my === gen && unreachable.size !== unreachableSaid) {
      unreachableSaid = unreachable.size
      if (unreachable.size > 0) log(`colibri: ${unreachable.size} of the ${named.length} listed account(s) that may answer a request could not be looked up: no answer in time, or an account that does not resolve. They count as not heard until a look-up gets through, which a later try may do`)
    }
  }

  /** `status().unheard`, worked out when asked for. */
  function unheardStatus(): Pick<ColibriStatus, 'unheard'> {
    const all = unheardNow()
    if (!all) return {}
    return { unheard: {
      count: all.length, mayAnswer: all.filter((m) => m.answers).length,
      members: all.slice(0, UNHEARD_SHOWN).map(({ did, why }) => ({ did, why })),
      ...(membersCut ? { partial: true as const } : {}),
      ...(now() - (rolesReadAt ?? now()) > rolesMaxStaleMs ? { stale: true as const } : {}),
    } }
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
        const got = await opsSince(my, self, since)
        shown = got !== undefined && got.some((o) => o.collection === collection && o.rkey === rkey && o.cid === cid)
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
        const wrote = await write(my, MESSAGE, {
          $type: MESSAGE, text: piece, createdAt: ts,
          ...(facets.length > 0 ? { facets } : {}),
          // The first piece sits under the message it answers.
          ...(i === 0 && parent && parent.collection === MESSAGE ? { parent: { did: parent.did, rkey: parent.rkey } } : {}),
        })
        made.push(wrote)
        remember(wrote.id, { cid: wrote.cid })
        last = { id: wrote.id, ts }
      }
    } catch (err) {
      // A reply that failed part-way is not left half-posted: the pieces that went out are taken back.
      const left = err instanceof ColibriSendError ? [...err.left] : []
      for (const piece of made.reverse()) {
        remember(piece.id, { cid: '' })
        ownWrites.add(piece.id)
        if (!(await takeBack(my, MESSAGE, piece.rkey))) left.unshift(piece.id)
      }
      const uncertain = err instanceof ColibriSendError && err.uncertain
      const what = err instanceof Error ? err.message : 'colibri: the post failed'
      if (made.length > 0 && left.length > 0) log('colibri: part of a failed post could not be taken back')
      throw new ColibriSendError(made.length > 0 ? `${what}. ${left.length > 0 ? 'Earlier pieces of it are still stored' : 'Its earlier pieces were taken back'}` : what, left, uncertain)
    }
    if (!last) throw new Error('colibri: there was nothing to post')
    // Only now is there a post that was handed to the door: all of it went out. Its id is its last piece's,
    // and a reaction there counts only while every piece is shown to have the hash it went out with.
    sent.set(last.id, { rkey: made[made.length - 1].rkey, parts: made.map((w) => ({ rkey: w.rkey, cid: w.cid, seen: false })) })
    if (sent.size > MAX_PENDING) sent.delete(sent.keys().next().value as string)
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
        if (saved && saved.v === CURSOR_VERSION && saved.space === space) {
          for (const [repo, rev] of Object.entries(saved.revs)) revs.set(repo, rev)
          for (const [id, cid, unread] of saved.known) known.set(id, unread ? { cid, unread } : { cid })
          seenAt = saved.seenAt
          for (const id of saved.own ?? []) ownWrites.add(id)
          for (const id of saved.reactions) reactionsSeen.add(id)
          listed = new Set(saved.listed ?? Object.keys(saved.revs))
          for (const [repo, rev] of Object.entries(saved.floors ?? {})) floors.set(repo, rev)
          for (const [key, h] of Object.entries(saved.hashes ?? {})) {
            const state = Buffer.from(String(h?.[1] ?? ''), 'base64')
            if (typeof h?.[0] === 'string' && state.length === 2048) hashes.set(key, { rev: h[0], state })
          }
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
        if (err instanceof Refused && err.kind) throw new ColibriConnectRefused(`colibri: ${err.message}`, err.kind)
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
          const wrote = await write(my, REACTION, { $type: REACTION, emoji, target: { did: target.did, rkey: target.rkey } })
          reactionsSeen.add(wrote.id)
          myReactions.set(key, wrote.rkey)
        } else if (mine) {
          if (!(await takeBack(my, REACTION, mine))) throw new Error('colibri: the reaction could not be taken off')
          myReactions.delete(key)
        }
      })
    },
    // Roles come from the member records as last read to their end, so a `fresh` ask (who may answer a
    // request) gets the same: there is nothing newer to read. While roles are not known, none is given.
    async facts(q): Promise<Facts> {
      const id = q.principal?.id
      const held = id === undefined || !rolesKnown() ? undefined : roles.get(id)
      return id !== undefined && held ? { rolesOf: { [id]: held } } : {}
    },
    pollNow,
    status: () => ({ ...state, dropped: { ...dropped }, listed: listedSelf, resyncNotices, ...unheardStatus(), ...(resync.size > 0 ? { resync: [...resync].map(([key, r]) => ({ writer: key === MEMBERS_KEY ? authority : key, pages: wholes.get(key)?.pages ?? 0, tries: r.tries, restarts: r.restarts ?? 0, ...(r.why ? { why: r.why } : {}) })) } : {}), holding: refreshToken !== undefined || session !== undefined || credential !== undefined || membersCredential !== undefined }),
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
      const bound = setTimeout(() => { if (!settled) notEnded(); forget() }, Math.max(revokeWaitMs, requestTimeoutMs * 6))
      bound.unref?.()
      // With no grant in hand and none given there is nothing to end, and that is said.
      if (!grant && !hadSignIn) notEnded(NO_GRANT)
      // A sign-in whose answer was lost may have left a newer grant at the server, and that one is not in hand to end.
      if (lost) notEnded('revoked here, but a sign-in was sent whose answer was lost, so a newer grant may be live and could not be ended')
      const before = ended
      // The grant in hand is ended within the wait, or said not to be.
      const ending = Promise.all([grant ? endGrant(grant, Math.min(revokeWaitMs, requestTimeoutMs)) : undefined, underWay])
        // A sign-in that was under way and brought nothing to end leaves the grant it was sent with unaccounted for.
        .then(() => { settled = true; clearTimeout(bound); if (!grant && hadSignIn && ended === before) notEnded(NO_GRANT); forget() })
      const failedBefore = failedEnds
      await Promise.race([ending, new Promise((resolve) => setTimeout(resolve, revokeWaitMs).unref?.())])
      // What is not known to be ended by now is said to be not ended: a sign-in still under way may yet bring a grant.
      if (!settled) {
        notEnded(STILL_ENDING)
        // If everything is ended after all, that is said, and the warning is withdrawn.
        void ending.then(() => {
          if (state.state === 'revoked' && state.why === STILL_ENDING && failedEnds === failedBefore && ended > before) { state = { state: 'revoked' }; log('colibri: the grant was ended at the account server after the wait') }
        })
      }
    },
  }
}
