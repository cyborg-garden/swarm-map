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
//     out of bounds, where a wider one would be stored without a word.
//   - A post counts as made only once the room lists this account as a writer
//     and shows the record. Until then it is a failed post.
//   - It reads the repos of listed writers only. Who wrote a record is the
//     repo it was read from. Nothing inside a record says who sent it.
//   - Which accounts are bots is the door's own list. What an account says of
//     itself can add to that list and never takes from it.
//   - A reaction is passed on only while the message it is on still has the
//     content hash the door knows. After any edit, a reaction on it is nothing.
//   - It asks for a fresh credential every minute. A refusal stops it at once:
//     it forgets what it holds and reads no more, with no wait for the old
//     credential to run out. close() and revoke() do the same.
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
  refresh(refreshToken: string): Promise<Grant>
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
  /** Per writer, the last revision read. */
  revs: Record<string, string>
  /** Messages already handed on: id, content hash, and whether an edit was ever seen. */
  known: [string, string, boolean][]
  /** Reaction records already looked at. */
  reactions: string[]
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
  /** How often the room is read. Default one second. */
  pollMs?: number
  /** How often a fresh credential is asked for. A removed agent stops within this long. Default one minute. */
  renewMs?: number
  /** Read who holds which role from the community's members space. Default true. */
  roles?: boolean
  cursor?: ColibriCursorStore
  /** Called with the grant to keep, each time the session is refreshed. It is a secret: store it, never log it. */
  onGrantRotated?: (refreshToken: string) => void
  /** A post longer than this is cut into pieces. */
  maxMessageChars?: number
  /** State changes, as plain lines. Never a token, never message text. */
  log?: (line: string) => void
  /** Called once if the connector stops for good: a refused sign-in or a refused credential. */
  onFatal?: (why: string) => void
  /** How long revoke() waits for the account's server to hear that the grant is over. Default three seconds. */
  revokeWaitMs?: number
  now?: () => number
}

export interface ColibriConnector extends SurfaceConnector {
  /** Read the room once, now. The timer does the same. */
  pollNow(): Promise<void>
  /** Cut the agent off: forget everything held, stop reading, end the grant, and never connect again. */
  revoke(): Promise<void>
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
}

/**
 * One message record as the door's event. `repo` is the account whose repo the
 * record was read from, and is the only source of who sent it. Returns
 * undefined for a record that is not a message with text.
 */
export function toInbound(repo: string, rkey: string, value: unknown, ctx: MappingContext): ConnectorInbound | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Raw
  if (typeof v.text !== 'string') return undefined
  const text: string = v.text
  const bytes = Buffer.byteLength(text)
  let mention = false
  let inlineMention = false
  for (const facet of Array.isArray(v.facets) ? v.facets : []) {
    const names = (Array.isArray(facet?.features) ? facet.features : []).some((f: Raw) => f?.$type === MENTION && f.did === ctx.self)
    if (!names) continue
    mention = true
    const start = facet?.index?.byteStart; const end = facet?.index?.byteEnd
    // Written in the text: the mention covers a real stretch of it.
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= bytes) inlineMention = true
  }
  const parent = v.parent !== null && typeof v.parent === 'object' && typeof v.parent.did === 'string' && typeof v.parent.rkey === 'string' && v.parent.did !== '' && v.parent.rkey !== ''
    ? { did: v.parent.did as string, rkey: v.parent.rkey as string } : undefined
  return {
    kind: 'inbound', surface: 'colibri', messageId: recordId(ctx.space, repo, MESSAGE, rkey),
    // There is no direct message on this surface: every room is a channel.
    room: { id: ctx.space, kind: 'channel' }, isDm: false,
    ...(parent ? { replyTo: recordId(ctx.space, parent.did, MESSAGE, parent.rkey) } : {}),
    sender: { id: repo, display: repo, isBot: ctx.isBot(repo), isSelf: repo === ctx.self, roles: ctx.rolesOf(repo) },
    mention, inlineMention,
    replyToAgent: parent?.did === ctx.self,
    text,
    attachments: (Array.isArray(v.attachments) ? v.attachments : []).map((a: Raw) => ({
      id: String(a?.blob?.ref?.$link ?? ''), name: String(a?.name ?? ''), bytes: Number(a?.blob?.size) || 0,
    })),
  }
}

/** A refusal: the answer was no. Trying again will not change it. */
class Refused extends Error {}
/** Answers that mean the credential in hand is no longer good. */
const CREDENTIAL_GONE = new Set(['JwtExpired', 'CredentialRevoked', 'InvalidCredential'])
const KNOWN_MAX = 5000

interface Known { cid: string; edited: boolean }
interface Op { rev: string; collection: string; rkey: string; cid: string | null; prev: string | null; value: unknown }
interface Held { value: string; space: string }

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
  const listeners: ((e: ConnectorEvent) => void)[] = []

  // What is delivered once stays delivered once: this outlives close() and a new connect().
  const revs = new Map<string, string>()
  const known = new Map<string, Known>()
  const reactionsSeen = new Set<string>()
  let baselined = false
  const roles = new Map<string, string[]>()
  const memberOf = new Map<string, string>()
  let membersRev: string | undefined
  let listed = new Set<string>()
  const myReactions = new Map<string, string>()

  // Everything secret. All of it is dropped by drop().
  let refreshToken: string | undefined
  let session: { accessToken: string; expAt: number } | undefined
  let credential: Held | undefined
  let membersCredential: Held | undefined
  let renewAt = 0

  let live = false
  let revoked = false
  /** Bumped by every stop, so work that was under way when it happened can tell, and hand on nothing. */
  let gen = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let line: Promise<void> = Promise.resolve()
  let posting: Promise<unknown> = Promise.resolve()

  const isBot = (did: string): boolean => did === self || isBotAccount(did, roster, opts.selfDeclaredBot?.(did))
  const ctx: MappingContext = { space, self, isBot, rolesOf: (did) => roles.get(did) ?? [] }
  const emit = (e: ConnectorEvent): void => { for (const cb of listeners) cb(e) }

  /** Stop reading and let go of every token and credential held here. Nothing is waited for. */
  function letGo(): void {
    gen++
    live = false
    if (timer) clearTimeout(timer)
    timer = undefined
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
    log(`colibri: stopped for good: ${why}`)
    opts.onFatal?.(why)
  }

  function remember(id: string, k: Known): void {
    known.delete(id)
    known.set(id, k)
    if (known.size > KNOWN_MAX) known.delete(known.keys().next().value as string)
  }

  function saveCursor(): void {
    opts.cursor?.save({
      space, revs: Object.fromEntries(revs),
      known: [...known].map(([id, k]) => [id, k.cid, k.edited]),
      reactions: [...reactionsSeen],
    })
  }

  /** A fresh session from the grant. Refused unless it is this account's, key-bound, and pinned to this room. */
  async function openSession(): Promise<void> {
    if (!refreshToken) throw new Refused('there is no grant to sign in with')
    const g = await transport.refresh(refreshToken)
    if (!g.ok) throw new Refused('the sign-in was refused')
    if (g.tokenType.toLowerCase() !== 'dpop') throw new Refused('the session is not a scoped, key-bound one')
    if (g.sub !== self) throw new Refused('the session belongs to another account')
    const problem = scopeProblem(g.scope, space, wantRoles ? [membersSpace] : [])
    if (problem) throw new Refused(problem)
    session = { accessToken: g.accessToken, expAt: now() + g.expiresInSec * 1000 }
    if (g.refreshToken !== refreshToken) {
      refreshToken = g.refreshToken
      opts.onGrantRotated?.(g.refreshToken)
    }
  }

  /** A call to this account's own server, under its session. A session that ran out is renewed once. */
  async function own(method: 'GET' | 'POST', nsid: string, part: { params?: Record<string, string | undefined>; body?: Record<string, unknown> }): Promise<XrpcResponse> {
    for (let attempt = 0; ; attempt++) {
      if (!session || now() >= session.expAt - 30_000) await openSession()
      const res = await transport.xrpc({ host: self, method, nsid, ...part, auth: { kind: 'session', accessToken: (session as { accessToken: string }).accessToken } })
      if (res.status !== 401 || attempt > 0) return res
      session = undefined
    }
  }

  /** Ask the room's owner for a credential. A no is a Refused. */
  async function credentialFor(target: string): Promise<Held> {
    const del = await own('GET', 'com.atproto.space.getDelegationToken', { params: { space: target } })
    if (!del.ok || typeof del.body.token !== 'string') {
      if (del.status >= 500) throw new Error('colibri: the account server did not answer')
      throw new Refused('this account was refused a pass to the room')
    }
    const az = await transport.xrpc({
      host: authority, method: 'POST', nsid: 'com.atproto.space.authorizeSpaceSync', auth: { kind: 'none' },
      body: { space: target, credentialKey: transport.credentialKey(), delegationToken: del.body.token },
    })
    if (!az.ok || typeof az.body.credential !== 'string') {
      if (az.status >= 500) throw new Error('colibri: the room server did not answer')
      throw new Refused('the room refused this account a credential')
    }
    return { value: az.body.credential, space: target }
  }

  /** The renew step. The room credential must be had; the members one is a nicety, and without it nobody has a role. */
  async function renew(): Promise<void> {
    credential = await credentialFor(space)
    renewAt = now() + renewMs
    if (!wantRoles) return
    try {
      membersCredential = await credentialFor(membersSpace)
    } catch {
      if (membersCredential || roles.size > 0) log('colibri: roles cannot be read, so nobody is taken to hold one')
      membersCredential = undefined
      roles.clear(); memberOf.clear(); membersRev = undefined
    }
  }

  /** A read under a credential. If the credential is no longer good, one fresh one is asked for. */
  async function read(held: Held, host: string, nsid: string, params: Record<string, string | undefined>): Promise<XrpcResponse> {
    return transport.xrpc({ host, method: 'GET', nsid, params, auth: { kind: 'credential', credential: held.value, audience: host } })
  }
  async function readRoom(host: string, nsid: string, params: Record<string, string | undefined>): Promise<XrpcResponse> {
    if (!credential) throw new Error('colibri: no credential in hand')
    const res = await read(credential, host, nsid, params)
    if (res.ok || !CREDENTIAL_GONE.has(res.error ?? '')) return res
    await renew()
    return read(credential as Held, host, nsid, params)
  }

  const opsOf = (res: XrpcResponse): Op[] => (Array.isArray(res.body.ops) ? res.body.ops : [])
    .filter((o: Raw) => typeof o?.rev === 'string' && typeof o.collection === 'string' && typeof o.rkey === 'string')
    .map((o: Raw) => ({ rev: o.rev, collection: o.collection, rkey: o.rkey, cid: typeof o.cid === 'string' ? o.cid : null, prev: typeof o.prev === 'string' ? o.prev : null, value: o.value ?? null }))
    .sort((a: Op, b: Op) => (a.rev < b.rev ? -1 : a.rev > b.rev ? 1 : 0))

  /** Who holds which role: read from the community account's own repo, and from no other. */
  async function readMembers(stale: () => boolean): Promise<void> {
    if (!membersCredential) return
    const res = await read(membersCredential, authority, 'com.atproto.space.listRepoOps', { space: membersSpace, repo: authority, since: membersRev })
    if (stale() || !res.ok) return
    for (const op of opsOf(res)) {
      membersRev = op.rev
      if (op.collection !== MEMBER) continue
      const v = op.value as Raw | null
      if (op.cid === null) {
        const subject = memberOf.get(op.rkey)
        if (subject) roles.delete(subject)
        memberOf.delete(op.rkey)
      } else if (v && typeof v.subject === 'string' && Array.isArray(v.roles)) {
        memberOf.set(op.rkey, v.subject)
        roles.set(v.subject, v.roles.filter((r: unknown): r is string => typeof r === 'string'))
      }
    }
  }

  /** Turn one writer's new ops into events. Reactions are held back until every writer has been read. */
  function apply(repo: string, ops: Op[], out: ConnectorEvent[], reactions: { id: string; event: ReactionEvent }[]): void {
    const fresh = new Map<string, { op: Op; versions: number }>()
    for (const op of ops) {
      const id = recordId(space, repo, op.collection, op.rkey)
      if (op.collection === REACTION) {
        const v = op.value as Raw | null
        if (op.cid === null || reactionsSeen.has(id) || !v) continue
        reactionsSeen.add(id)
        if (reactionsSeen.size > KNOWN_MAX) reactionsSeen.delete(reactionsSeen.values().next().value as string)
        if (typeof v.emoji !== 'string' || typeof v.target?.did !== 'string' || typeof v.target?.rkey !== 'string') continue
        reactions.push({ id, event: {
          kind: 'reaction', surface: 'colibri', room: space, emoji: v.emoji,
          messageId: recordId(space, v.target.did, MESSAGE, v.target.rkey),
          sender: { id: repo, display: repo, isBot: isBot(repo), isSelf: repo === self, roles: ctx.rolesOf(repo) },
        } })
        continue
      }
      if (op.collection !== MESSAGE) continue
      const had = known.get(id)
      if (op.cid === null) {
        // Made and deleted before it was ever read: there is nothing to take back.
        if (fresh.delete(id)) continue
        known.delete(id)
        out.push({ kind: 'notice', what: 'delete', surface: 'colibri', room: space, messageId: id })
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
      const event = toInbound(repo, f.op.rkey, f.op.value, ctx)
      // Read in a later version than the first: a reaction may have been on the earlier one.
      remember(id, { cid: f.op.cid as string, edited: f.versions > 1 })
      if (event) out.push(event)
    }
  }

  async function tick(): Promise<void> {
    const my = gen
    const stale = (): boolean => my !== gen || !live
    if (stale()) return
    try {
      if (!credential || now() >= renewAt) await renew()
      if (stale()) return
      const w = await readRoom(authority, 'com.atproto.space.listWriters', { space })
      if (stale()) return
      if (!w.ok) { log(`colibri: the writer list could not be read (status ${w.status})`); return }
      const writers: { repo: string; repoRev: string }[] = (Array.isArray(w.body.repos) ? w.body.repos : [])
        .filter((r: Raw) => typeof r?.repo === 'string' && typeof r.repoRev === 'string')
      listed = new Set(writers.map((r) => r.repo))
      if (!baselined) {
        // The first look: what is already in the room is history, and is not answered.
        for (const r of writers) revs.set(r.repo, r.repoRev)
        baselined = true
      }
      await readMembers(stale)
      if (stale()) return
      const out: ConnectorEvent[] = []
      const reactions: { id: string; event: ReactionEvent }[] = []
      // Listed writers only: a repo the room does not list is never asked for.
      for (const r of writers) {
        if (revs.get(r.repo) === r.repoRev) continue
        const res = await readRoom(r.repo, 'com.atproto.space.listRepoOps', { space, repo: r.repo, since: revs.get(r.repo) })
        if (stale()) return
        if (!res.ok) { log(`colibri: one writer could not be read (status ${res.status})`); continue }
        const ops = opsOf(res)
        apply(r.repo, ops, out, reactions)
        revs.set(r.repo, ops.length > 0 && ops[ops.length - 1].rev > r.repoRev ? ops[ops.length - 1].rev : r.repoRev)
      }
      // A reaction counts only on a message still at the content hash that was handed on or posted.
      for (const r of reactions) {
        const target = known.get(r.event.messageId)
        if (target && !target.edited) out.push(r.event)
        else log('colibri: a reaction on an edited or unknown message was not passed on')
      }
      saveCursor()
      for (const e of out) { if (stale()) return; emit(e) }
    } catch (err) {
      if (stale()) return
      if (err instanceof Refused) { fatal(err.message); return }
      // Not a no, but not a yes either: this read is abandoned, and the next one starts by asking again.
      log('colibri: the room could not be reached, so nothing is read until it can')
    }
  }

  const pollNow = (): Promise<void> => {
    line = line.then(tick).catch(() => {})
    return line
  }
  function schedule(): void {
    if (!live) return
    timer = setTimeout(() => { void pollNow().then(schedule) }, pollMs)
    timer.unref?.()
  }

  function unpostable(room: RoomRef): Error | undefined {
    if (!live) return new Error('colibri: not connected')
    if (room.kind !== 'channel' || room.id !== space) return new Error('colibri: refusing to post outside the room this connector was started for')
    return undefined
  }

  /** Mention facets for the listed writers named in the text as `@<did>`. Nobody else can be mentioned. */
  function facetsFor(text: string): Raw[] {
    const facets: Raw[] = []
    for (const did of listed) {
      const needle = `@${did}`
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
        if (/[A-Za-z0-9]/.test(text[at + needle.length] ?? '')) continue
        const byteStart = Buffer.byteLength(text.slice(0, at))
        facets.push({ index: { byteStart, byteEnd: byteStart + Buffer.byteLength(needle) }, features: [{ $type: MENTION, did }] })
      }
    }
    return facets.sort((a, b) => a.index.byteStart - b.index.byteStart)
  }

  /**
   * Write one record, then check the room shows it: this account is a listed writer and the record
   * is there with the hash the server gave. A write that cannot be confirmed is taken back and fails.
   */
  async function write(collection: string, record: Raw): Promise<{ id: string; rkey: string; cid: string }> {
    const res = await own('POST', 'com.atproto.space.createRecord', { body: { space, repo: self, collection, record } })
    const cid = res.body.cid; const uri = res.body.uri
    if (!res.ok || typeof cid !== 'string' || typeof uri !== 'string') throw new Error(`colibri: the post was refused (status ${res.status})`)
    const rkey = uri.slice(uri.lastIndexOf('/') + 1)
    let shown = false
    try {
      const w = await readRoom(authority, 'com.atproto.space.listWriters', { space })
      const isWriter = w.ok && (Array.isArray(w.body.repos) ? w.body.repos : []).some((r: Raw) => r?.repo === self)
      if (isWriter) {
        const ops = await readRoom(self, 'com.atproto.space.listRepoOps', { space, repo: self, since: revs.get(self) })
        shown = ops.ok && opsOf(ops).some((o) => o.collection === collection && o.rkey === rkey && o.cid === cid)
      }
    } catch { /* not confirmed */ }
    if (!shown) {
      await own('POST', 'com.atproto.space.deleteRecord', { body: { space, repo: self, collection, rkey } }).catch(() => {})
      throw new Error('colibri: the post was not confirmed as visible in the room, so it counts as failed')
    }
    return { id: recordId(space, self, collection, rkey), rkey, cid }
  }

  async function post(msg: OutboundMessage): Promise<SendReceipt> {
    const parent = msg.inReplyTo ? parseRecordId(msg.inReplyTo, space) : undefined
    let last: SendReceipt | undefined
    for (const [i, piece] of chunk(msg.text, opts.maxMessageChars ?? 2000).entries()) {
      const ts = new Date(now()).toISOString()
      const facets = facetsFor(piece)
      const sent = await write(MESSAGE, {
        $type: MESSAGE, text: piece, createdAt: ts,
        ...(facets.length > 0 ? { facets } : {}),
        // The first piece sits under the message it answers.
        ...(i === 0 && parent && parent.collection === MESSAGE ? { parent: { did: parent.did, rkey: parent.rkey } } : {}),
      })
      // The hash the door's post went out with. A reaction on it counts only while it still has this hash.
      remember(sent.id, { cid: sent.cid, edited: false })
      last = { id: sent.id, ts }
    }
    if (!last) throw new Error('colibri: there was nothing to post')
    return last
  }

  return {
    id: 'colibri',
    async connect(creds) {
      if (revoked) throw new Error('colibri: this connector was revoked')
      if (!creds.token) throw new Error('colibri: no grant was given')
      const saved = opts.cursor?.load()
      if (saved && saved.space === space && !baselined) {
        for (const [repo, rev] of Object.entries(saved.revs)) revs.set(repo, rev)
        for (const [id, cid, edited] of saved.known) known.set(id, { cid, edited })
        for (const id of saved.reactions) reactionsSeen.add(id)
        baselined = true
      }
      refreshToken = creds.token
      const my = ++gen
      try {
        await openSession()
        await renew()
      } catch (err) {
        drop()
        throw new Error(`colibri: ${err instanceof Refused ? err.message : 'the room could not be reached'}`)
      }
      if (my !== gen) throw new Error('colibri: closed')
      live = true
      await pollNow()
      if (!live) throw new Error('colibri: the room refused this account')
      log('colibri: connected')
      schedule()
    },
    onEvent(cb) { listeners.push(cb) },
    send(room: RoomRef, msg: OutboundMessage): Promise<SendReceipt> {
      const refused = unpostable(room)
      if (refused) return Promise.reject(refused)
      const turn = posting.catch(() => {}).then(() => {
        const again = unpostable(room)
        if (again) throw again
        return post(msg)
      })
      posting = turn
      return turn
    },
    async react(room: RoomRef, messageId: string, emoji: string, on: boolean): Promise<void> {
      const refused = unpostable(room)
      if (refused) throw refused
      const target = parseRecordId(messageId, space)
      if (!target || target.collection !== MESSAGE) throw new Error('colibri: that is not a message in this room')
      const key = `${messageId}\n${emoji}`
      const mine = myReactions.get(key)
      if (on) {
        if (mine) return
        const sent = await write(REACTION, { $type: REACTION, emoji, target: { did: target.did, rkey: target.rkey } })
        reactionsSeen.add(sent.id)
        myReactions.set(key, sent.rkey)
      } else if (mine) {
        myReactions.delete(key)
        const res = await own('POST', 'com.atproto.space.deleteRecord', { body: { space, repo: self, collection: REACTION, rkey: mine } })
        if (!res.ok) throw new Error(`colibri: the reaction could not be taken off (status ${res.status})`)
      }
    },
    async facts(q): Promise<Facts> {
      const id = q.principal?.id
      const held = id === undefined ? undefined : roles.get(id)
      return id !== undefined && held ? { rolesOf: { [id]: held } } : {}
    },
    pollNow,
    async close() { drop() },
    async revoke() {
      const grant = refreshToken
      revoked = true
      // Cut off here first: from this line nothing is read and nothing is held. Then the account's
      // server is told the grant is over, for a few seconds at most, and the keys are forgotten.
      letGo()
      try {
        if (grant && transport.revokeGrant) {
          await Promise.race([transport.revokeGrant(grant).catch(() => {}), new Promise((resolve) => setTimeout(resolve, opts.revokeWaitMs ?? 3000).unref?.())])
        }
      } finally {
        transport.forget()
      }
    },
  }
}
