// A fake Colibri: accounts, the servers that host them, and the channel spaces
// between them, all held in memory. It answers the calls the Colibri connector
// makes, through the same transport seam a real one would sit behind, and it
// opens no socket at all. It is test equipment, and it has to prove it is a
// fake before anything uses it: assertFakeColibri() refuses a grant that is not
// the one minted for this run, an account that is not a fake one, and a shell
// that carries a real-looking credential.
//
// What it does:
//   - A record lives in its writer's own repo, on its writer's own server.
//   - A scoped session writes where its scope reaches and is refused elsewhere.
//     A password session writes wherever it is aimed.
//   - The room lists as writers the members it gave write access. A write by
//     anyone else is stored in that account's own repo and is not listed.
//   - A credential is for one space and lasts ten minutes. A member that was
//     removed gets no new one.
//   - An edit keeps the record's address and changes its content hash. The op
//     that was replaced loses its body. A delete is an op with no hash.
//   - A repo vouches for its records with a commit: a revision and a hash over
//     everything it holds. Its log can be started over; the records stay.
//   - A member of the community need not be a writer of a room: an account
//     with a member record that the room never lists stands for a member whose
//     records are held somewhere the connector does not read.
import { randomBytes } from 'node:crypto'
import { cidOf, cidOfBytes, SetHash } from '../connectors/colibri-verify.ts'
import type { ColibriTransport, Grant, XrpcRequest, XrpcResponse } from '../connectors/colibri.ts'
import { ColibriNoKey, ColibriNotSent } from '../connectors/colibri.ts'
import { MEMBER, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, REACTION } from '../connectors/colibri.ts'

export class RefusingFakeColibri extends Error {
  constructor(detail: string) {
    super(`REFUSING TO RUN: F7 ${detail}`)
    this.name = 'RefusingFakeColibri'
  }
}

export const fakeColibriToken = (nonce: string): string => `FAKECOLIBRI-${nonce}`
/** Every fake account's id starts with this. No real one does. */
export const FAKE_DID = 'did:plc:fake'

/**
 * F7. Refuses unless everything says this is the fake: the grant is one this
 * run minted, the agent's account is a fake one, and the environment holds no
 * credential for a real account. Never prints a value.
 */
export function assertFakeColibri(
  cfg: { token: string; nonce: string; did: string },
  env: Record<string, string | undefined> = process.env,
): void {
  if (!/^[0-9a-f]{8}$/.test(cfg.nonce) || !cfg.token.startsWith(`${fakeColibriToken(cfg.nonce)}-`)) {
    throw new RefusingFakeColibri('the grant is not the fake one minted for this run (value not shown)')
  }
  if (!cfg.did.startsWith(FAKE_DID)) throw new RefusingFakeColibri('the agent account is not a fake account')
  const bad = Object.entries(env)
    .filter(([name, value]) => value !== undefined && value !== '' && /COLIBRI|ATPROTO|BSKY|PDS/i.test(name) && /TOKEN|SECRET|KEY|PASSWORD/i.test(name))
    .map(([name]) => name)
  if (bad.length > 0) throw new RefusingFakeColibri(`a real-looking credential is in the environment: ${bad.sort().join(', ')} (values not shown)`)
}

/** How long a space credential lasts. */
export const CREDENTIAL_SECONDS = 600
const DELEGATION_SECONDS = 60

interface Account { did: string; server: string; takenDown: boolean }
interface Member { read: boolean; write: boolean }
interface Op { rev: string; collection: string; rkey: string; cid: string | null; prev: string | null; value: unknown }
interface Repo { records: Map<string, { cid: string; value: unknown }>; ops: Op[]; hash: SetHash; rev?: string }
interface Space { uri: string; authority: string; members: Map<string, Member>; writers: Map<string, string>; rev: string; listedAt: Map<string, string>; removedAt: Map<string, string> }
interface Session { did: string; kind: 'oauth' | 'password'; scope: string; exp: number }
interface Credential { space: string; did: string; exp: number; jti: string; key: string }

export interface FakeCall { host: string; nsid: string; auth: XrpcRequest['auth']['kind']; repo?: string; space?: string }
export interface Written { uri: string; cid: string; rkey: string }
export interface FakeMessage { text: string; mention?: string[]; replyTo?: { did: string; rkey: string }; attachments?: { name: string; bytes: number }[] }

export interface FakeColibri {
  nonce: string
  /** Add an account. `server` names the server that hosts it. */
  addAccount(name: string, server?: string): string
  /** Make a channel space owned by `authority`. Returns its reference. */
  createSpace(authority: string, skey: string, type?: string): string
  /** The members space of a community: where its account writes who holds which role. */
  membersSpace(authority: string): string
  /** Start a repo's log over, as a server does when an account moves hosts: the records stay, the log of how they came to be is gone, and the repo is at a new revision. */
  clearLog(did: string, space: string): void
  setMember(space: string, did: string, access?: Partial<Member>): void
  /** Take a member out. Credentials already issued go on working until they run out. */
  removeMember(space: string, did: string): void
  /** Write a member record into the community's members space, as the community account. */
  setRoles(authority: string, did: string, roles: string[]): void
  /** A scoped grant for an account, as an owner's consent would leave it. Returns the refresh token. */
  grant(did: string, scope: string): string
  /** The scope of each session handed out, as written in the answer. */
  grantedScopes: string[]
  /** Requests a caller gave up through its signal, by name. */
  givenUp: string[]
  /** Make the next sign-ins go out and bring no answer back. `seen` says whether the server acted on them. */
  loseSignIn?: { times: number; seen: boolean }
  /** How many grants of this account the server would still honour. */
  liveGrants(did: string): number
  /** A plain password session. It carries no scope. */
  passwordSession(did: string): { accessJwt: string; refreshJwt: string }
  /** Take an account down on its own server. */
  takedown(did: string): void
  /** Tell every server that the credentials issued to this account are no longer good. */
  revokeCredentials(did: string): void
  /** Write as an account from its own client, under a password session. */
  say(did: string, space: string, msg: FakeMessage | string): Written
  edit(did: string, space: string, rkey: string, msg: FakeMessage | string): Written
  remove(did: string, space: string, rkey: string, collection?: string): void
  react(did: string, space: string, target: { did: string; rkey: string }, emoji: string): Written
  /** Put any record in any collection, to send what a client should not. */
  put(did: string, space: string, collection: string, value: unknown, rkey?: string): Written
  /** Every record now in an account's repo for a space. */
  records(did: string, space: string): { collection: string; rkey: string; cid: string; value: unknown }[]
  writers(space: string): string[]
  /** A transport for one connector. It holds its own credential key. */
  transport(): ColibriTransport
  /** Every call made through any transport. */
  calls: FakeCall[]
  /** How many times a transport was told to forget what it holds. */
  forgotten: number
  /** Make the answer to the next call to `nsid` (about `repo`, if given) wait until the returned function is called. */
  hold(nsid: string, repo?: string): () => void
  /** Make calls to `nsid` fail as an unreachable server would, until switched off. */
  down: Set<string>
  /** Accounts whose server cannot be reached: every call to it fails, until switched off. */
  downHosts: Set<string>
  /** Accounts whose server takes the call and never answers. */
  silentHosts: Set<string>
  /** Accounts with no key to vouch for their repo: a checked read of such a repo is not sent, as a transport to real servers would not send it. */
  noKeyHosts: Set<string>
  /** Answer `times` calls to `nsid` with this refusal instead of doing them, after letting `skip` calls through. */
  failNext(nsid: string, status: number, error: string, times?: number, skip?: number): void
  /** How many ops or writers one page holds when the caller names no limit. */
  pageSize: number
  /** A server that goes on showing the body of an op that a later one replaced. Off unless set. */
  keepBodies: boolean
  /** One more reaction by an account, dated at the very revision its repo already stands at. */
  reactSame(did: string, space: string, target: { did: string; rkey: string }, emoji: string): Written
  /** Write several messages in one commit: they share a revision. */
  sayMany(did: string, space: string, texts: string[]): Written[]
  now(): number
  advance(ms: number): void
  /** Set the clock of one account's server ahead (or, below zero, behind) by so much: its revisions are dated by it. */
  skew(did: string, ms: number): void
  /** Whether a credential string would still be honoured for its space. */
  credentialGood(credential: string): boolean
  /** The credentials issued so far, newest last. */
  issued: string[]
  accessTokenSeconds: number
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')

export function createFakeColibri(opts: { start?: number } = {}): FakeColibri {
  const nonce = randomBytes(4).toString('hex')
  const prefix = fakeColibriToken(nonce)
  const accounts = new Map<string, Account>()
  const spaces = new Map<string, Space>()
  const repos = new Map<string, Repo>()
  const sessions = new Map<string, Session>()
  const grants = new Map<string, { did: string; scope: string }>()
  const delegations = new Map<string, { did: string; space: string; exp: number }>()
  const credentials = new Map<string, Credential>()
  const revoked = new Set<string>()
  const held = new Map<string, Promise<void>>()
  const failing = new Map<string, { status: number; error: string; times: number; skip: number }>()
  let clock = opts.start ?? Date.now()
  let serial = 0

  /**
   * A revision or record key as a real server hands them out: the time in microseconds, written so
   * that text order is time order. Each one is a millisecond later than the last, so time passes
   * as things happen.
   */
  const B32 = '234567abcdefghijklmnopqrstuvwxyz'
  const skews = new Map<string, number>()
  const tid = (did?: string): string => {
    clock += 1
    let n = (clock + (did === undefined ? 0 : skews.get(did) ?? 0)) * 1000
    let out = ''
    for (let i = 0; i < 11; i++) { out = B32[n % 32] + out; n = Math.floor(n / 32) }
    // The last two characters name the clock that made it.
    return `${out}22`
  }
  const secret = (kind: string): string => `${prefix}-${kind}${++serial}-${randomBytes(6).toString('hex')}`
  const serverOf = (did: string): string | undefined => accounts.get(did)?.server
  const account = (did: string): Account => {
    const a = accounts.get(did)
    if (!a) throw new Error(`fake colibri: no such account ${did}`)
    return a
  }
  const repoOf = (space: string, did: string): Repo => {
    const key = `${space}|${did}`
    let r = repos.get(key)
    if (!r) { r = { records: new Map(), ops: [], hash: new SetHash() }; repos.set(key, r) }
    return r
  }
  const refuse = (status: number, error: string, message = error): XrpcResponse => ({ ok: false, status, error, body: { error, message } })
  const good = (body: Record<string, unknown> = {}): XrpcResponse => ({ ok: true, status: 200, body })

  function parseSpace(uri: string): { authority: string; type: string; skey: string } | undefined {
    const m = /^at:space\/(did:[^/]+)\/([^/]+)\/([^/]+)$/.exec(uri)
    return m ? { authority: m[1], type: m[2], skey: m[3] } : undefined
  }

  /** Whether a scoped session may do `action` to `collection` in `space`. */
  function scopeAllows(s: Session, space: string, action: string, collection?: string): boolean {
    const ref = parseSpace(space)
    if (!ref) return false
    for (const token of s.scope.split(/\s+/)) {
      if (!token.startsWith('space:')) continue
      const at = token.indexOf('?')
      const type = at < 0 ? token.slice(6) : token.slice(6, at)
      const q = new URLSearchParams(at < 0 ? '' : token.slice(at + 1))
      const authority = q.get('authority') ?? 'self'
      const skey = q.get('skey') ?? '*'
      const actions = q.getAll('action')
      const collections = q.getAll('collection')
      if (type !== '*' && type !== ref.type) continue
      if (authority !== '*' && (authority === 'self' ? s.did : authority) !== ref.authority) continue
      if (skey !== '*' && skey !== ref.skey) continue
      if (actions.length > 0 && !actions.includes(action)) continue
      if (collection !== undefined && collections.length > 0 && !collections.includes(collection)) continue
      return true
    }
    return false
  }

  function write(did: string, space: string, collection: string, rkey: string, value: unknown | null, sameRev?: string): Written {
    const repo = repoOf(space, did)
    const key = `${collection}/${rkey}`
    const prev = repo.records.get(key)?.cid ?? null
    const cid = value === null ? null : cidOf(value)
    const rev = sameRev ?? tid(did)
    // The op that is replaced keeps its place in the log and loses its body.
    if (!fake.keepBodies) for (const op of repo.ops) if (op.collection === collection && op.rkey === rkey) op.value = null
    repo.ops.push({ rev, collection, rkey, cid, prev, value })
    repo.rev = rev
    repo.hash.applyOp({ collection, rkey, cid, prev })
    if (cid === null) repo.records.delete(key)
    else repo.records.set(key, { cid, value })
    const sp = spaces.get(space)
    // Listed only where the room's owner gave this account write access. The write is stored either way.
    if (sp?.members.get(did)?.write) { sp.writers.set(did, rev); sp.rev = tid(); sp.listedAt.set(did, sp.rev); sp.removedAt.delete(did) }
    return { uri: `${space}/${did}/${collection}/${rkey}`, cid: cid ?? '', rkey }
  }

  function messageRecord(msg: FakeMessage | string): Record<string, unknown> {
    const m = typeof msg === 'string' ? { text: msg } : msg
    const facets = (m.mention ?? []).map((did) => {
      const at = m.text.indexOf('@')
      const start = at < 0 ? 0 : Buffer.byteLength(m.text.slice(0, at))
      const end = at < 0 ? 0 : start + Buffer.byteLength(m.text.slice(at).split(' ')[0])
      return { index: { byteStart: start, byteEnd: end }, features: [{ $type: MENTION, did }] }
    })
    return {
      $type: MESSAGE, text: m.text, createdAt: new Date(clock).toISOString(),
      ...(facets.length > 0 ? { facets } : {}),
      ...(m.replyTo ? { parent: m.replyTo } : {}),
      ...(m.attachments ? { attachments: m.attachments.map((a, i) => ({ name: a.name, blob: { $type: 'blob', ref: { $link: cidOfBytes(Buffer.from(`${i} ${a.name}`)) }, mimeType: 'image/png', size: a.bytes } })) } : {}),
    }
  }

  function sessionFor(req: XrpcRequest): Session | XrpcResponse {
    if (req.auth.kind !== 'session') return refuse(401, 'AuthMissing', 'Authentication Required')
    const s = sessions.get(req.auth.accessToken)
    if (!s || serverOf(req.host) !== serverOf(s.did)) return refuse(401, 'InvalidToken')
    if (account(s.did).takenDown) return refuse(401, 'AccountTakedown')
    if (clock >= s.exp) return refuse(401, 'ExpiredToken')
    return s
  }

  function credentialFor(req: XrpcRequest, space: string, key: string): Credential | XrpcResponse {
    if (req.auth.kind !== 'credential') return refuse(401, 'AuthMissing', 'Authentication Required')
    const c = credentials.get(req.auth.credential)
    if (!c || c.key !== key || req.auth.audience !== req.host) return refuse(401, 'InvalidCredential')
    if (revoked.has(c.jti)) return refuse(401, 'CredentialRevoked')
    if (clock >= c.exp) return refuse(401, 'JwtExpired')
    if (c.space !== space) return refuse(401, 'InvalidCredential', 'Credential is not scoped to this space')
    return c
  }

  function handle(req: XrpcRequest, key: string): XrpcResponse {
    const p = req.params ?? {}
    const body = (req.body ?? {}) as Record<string, unknown>
    switch (req.nsid) {
      case 'com.atproto.space.createRecord': case 'com.atproto.space.putRecord': case 'com.atproto.space.deleteRecord': {
        const s = sessionFor(req)
        if ('ok' in s) return s
        const space = String(body.space ?? ''); const collection = String(body.collection ?? '')
        if (body.repo !== s.did) return refuse(403, 'Forbidden', 'repo must match authenticated user')
        const action = req.nsid.endsWith('createRecord') ? 'create' : req.nsid.endsWith('putRecord') ? 'update' : 'delete'
        // Only a scoped session is ever told no. A password session's write is stored wherever it points.
        if (s.kind === 'oauth' && !scopeAllows(s, space, action, collection)) return refuse(403, 'ScopeMissingError', 'Missing required scope')
        const rkey = typeof body.rkey === 'string' ? body.rkey : tid()
        const w = write(s.did, space, collection, rkey, action === 'delete' ? null : body.record)
        return good(action === 'delete' ? {} : { uri: w.uri, cid: w.cid, validationStatus: 'unknown' })
      }
      case 'com.atproto.space.getDelegationToken': {
        const s = sessionFor(req)
        if ('ok' in s) return s
        const space = String(p.space ?? '')
        if (s.kind === 'oauth' && !scopeAllows(s, space, 'read')) return refuse(403, 'ScopeMissingError', 'Missing required scope')
        const token = secret('d')
        delegations.set(token, { did: s.did, space, exp: clock + DELEGATION_SECONDS * 1000 })
        return good({ token })
      }
      case 'com.atproto.space.authorizeSpaceSync': {
        const space = String(body.space ?? '')
        const d = delegations.get(String(body.delegationToken ?? ''))
        if (!d || d.space !== space || clock >= d.exp) return refuse(401, 'InvalidToken')
        const sp = spaces.get(space)
        // A room this account is not in looks exactly like a room that does not exist.
        if (!sp || req.host !== sp.authority || !sp.members.get(d.did)?.read) return refuse(400, 'SpaceNotFound')
        const iat = Math.floor(clock / 1000)
        const jti = randomBytes(16).toString('hex')
        const credential = `${b64({ alg: 'ES256K', typ: 'atproto-space-credential+jwt' })}.${b64({ iss: sp.authority, sub: space, iat, exp: iat + CREDENTIAL_SECONDS, jti })}.${prefix}`
        credentials.set(credential, { space, did: d.did, exp: (iat + CREDENTIAL_SECONDS) * 1000, jti, key: String(body.credentialKey ?? '') })
        issued.push(credential)
        return good({ credential, spaceRev: sp.rev })
      }
      case 'com.atproto.space.listWriters': {
        const space = String(p.space ?? '')
        const c = credentialFor(req, space, key)
        if ('ok' in c) return c
        const sp = spaces.get(space)
        if (!sp || req.host !== sp.authority) return refuse(400, 'SpaceNotFound')
        // In the order the room last heard of each account, a page at a time. An account that was
        // taken off the list is still named, as removed and with no revision.
        const rows = [
          ...[...sp.writers].map(([repo, repoRev]) => ({ $type: 'com.atproto.space.defs#repoWrite', repo, repoRev, spaceRev: sp.listedAt.get(repo) ?? '' })),
          ...[...sp.removedAt].map(([repo, spaceRev]) => ({ $type: 'com.atproto.space.defs#repoRemoved', repo, spaceRev })),
        ].sort((a, b) => (a.spaceRev < b.spaceRev ? -1 : 1)).filter((r) => r.spaceRev > (typeof p.cursor === 'string' ? p.cursor : ''))
        const page = rows.slice(0, Number(p.limit) || fake.pageSize)
        return good({ repos: page, ...(page.length > 0 ? { cursor: page[page.length - 1].spaceRev } : {}) })
      }
      case 'com.atproto.space.listRepoOps': {
        const space = String(p.space ?? ''); const repo = String(p.repo ?? '')
        const c = credentialFor(req, space, key)
        if ('ok' in c) return c
        // A repo is only on the server that hosts its account.
        if (serverOf(req.host) === undefined || serverOf(req.host) !== serverOf(repo)) return refuse(400, 'RepoNotFound')
        const since = typeof p.since === 'string' ? p.since : ''
        // Any repo asked for by name is served, listed as a writer or not. Asking only for listed ones is the reader's job.
        const held = repos.get(`${space}|${repo}`)
        // A repo nothing was ever written to is not there at all.
        if (!held || held.rev === undefined) return refuse(400, 'RepoNotFound')
        const all = held.ops
        // A page at a time. A full page carries a cursor, which names the last op by revision and place.
        const from = typeof p.cursor === 'string' ? Number(p.cursor.split('/')[1]) + 1 : 0
        const limit = Number(p.limit) || fake.pageSize
        const ops = all.map((o, idx) => ({ o, idx })).filter(({ o, idx }) => o.rev > since && idx >= from)
        const page = ops.slice(0, limit)
        const last = page[page.length - 1]
        return good({
          ops: page.map(({ o }) => ({ rev: o.rev, collection: o.collection, rkey: o.rkey, cid: o.cid, prev: o.prev, value: o.value })),
          ...(last && page.length === limit ? { cursor: `${last.o.rev}/${last.idx}` } : {}),
          // Every page carries the repo's commit as it stands: its newest revision and the hash over all it holds.
          commit: { ver: 1, repo, space, rev: held.rev, data: { $bytes: held.hash.digest().toString('base64').replace(/=+$/, '') } },
        })
      }
      case 'com.atproto.space.getLatestCommit': {
        const space = String(p.space ?? ''); const repo = String(p.repo ?? '')
        const c = credentialFor(req, space, key)
        if ('ok' in c) return c
        if (serverOf(req.host) === undefined || serverOf(req.host) !== serverOf(repo)) return refuse(400, 'RepoNotFound')
        const held = repos.get(`${space}|${repo}`)
        if (!held || held.rev === undefined) return refuse(400, 'RepoNotFound')
        return good({ commit: { ver: 1, repo, space, rev: held.rev, data: { $bytes: held.hash.digest().toString('base64').replace(/=+$/, '') } } })
      }
      case 'com.atproto.space.listRecords': {
        // Every record the repo holds now, whatever its log says, newest key first, a page at a time.
        const space = String(p.space ?? ''); const repo = String(p.repo ?? '')
        const c = credentialFor(req, space, key)
        if ('ok' in c) return c
        if (serverOf(req.host) === undefined || serverOf(req.host) !== serverOf(repo)) return refuse(400, 'RepoNotFound')
        const held = repos.get(`${space}|${repo}`)
        const rows = [...(held?.records ?? [])].map(([k, r]) => ({ collection: k.slice(0, k.indexOf('/')), rkey: k.slice(k.indexOf('/') + 1), cid: r.cid, value: r.value, uri: `${space}/${repo}/${k}` }))
          .sort((a, b) => (a.uri < b.uri ? 1 : -1)).filter((r) => typeof p.cursor !== 'string' || r.uri < p.cursor)
        const limit = Number(p.limit) || fake.pageSize
        const page = rows.slice(0, limit)
        return good({ records: page.map((r) => ({ collection: r.collection, rkey: r.rkey, cid: r.cid, value: r.value })), ...(page.length === limit ? { cursor: page[page.length - 1].uri } : {}) })
      }
      default: return refuse(501, 'MethodNotImplemented')
    }
  }

  /** A scope as a real server writes it in a session: authority, key, the type's collections, then actions and rights to manage. */
  // What Colibri's own space types declare. A scope that names no collection is written out with all of its type's.
  const DECLARED: Record<string, string[]> = {
    [MEMBERS_SPACE_TYPE]: ['social.colibri.beta.label', MEMBER, 'social.colibri.beta.role'],
    'social.colibri.beta.channel.text': ['social.colibri.beta.channel', 'social.colibri.beta.label', MESSAGE, REACTION],
  }
  function writtenOut(scope: string): string {
    return scope.split(/\s+/).filter((t) => t !== '').map((token) => {
      if (!token.startsWith('space:')) return token
      const at = token.indexOf('?')
      const type = at < 0 ? token.slice(6) : token.slice(6, at)
      const q = new URLSearchParams(at < 0 ? '' : token.slice(at + 1))
      const collections = q.getAll('collection').length > 0 ? [...new Set(q.getAll('collection'))].sort() : type === '*' ? [] : DECLARED[type] ?? []
      const parts = [
        ...q.getAll('authority').map((v) => `authority=${v}`), ...q.getAll('skey').map((v) => `skey=${v}`),
        ...collections.map((v) => `collection=${v}`), ...q.getAll('action').map((v) => `action=${v}`), ...q.getAll('manage').map((v) => `manage=${v}`),
      ]
      return `space:${type}${parts.length > 0 ? `?${parts.join('&')}` : ''}`
    }).join(' ')
  }

  const issued: string[] = []
  const fake: FakeColibri = {
    nonce, calls: [], grantedScopes: [], givenUp: [], forgotten: 0, down: new Set(), downHosts: new Set(), silentHosts: new Set(), noKeyHosts: new Set(), pageSize: 100, keepBodies: false, issued, accessTokenSeconds: 300,
    failNext(nsid, status, error, times = 1, skip = 0) { failing.set(nsid, { status, error, times, skip }) },
    sayMany(did, space, texts) {
      const rev = tid()
      return texts.map((text) => write(account(did).did, space, MESSAGE, tid(), messageRecord(text), rev))
    },
    addAccount(name, server = 'garden') {
      const did = `${FAKE_DID}${name}`
      accounts.set(did, { did, server, takenDown: false })
      return did
    },
    createSpace(authority, skey, type = 'social.colibri.beta.channel.text') {
      account(authority)
      const uri = `at:space/${authority}/${type}/${skey}`
      spaces.set(uri, { uri, authority, members: new Map(), writers: new Map(), rev: tid(), listedAt: new Map(), removedAt: new Map() })
      return uri
    },
    membersSpace(authority) {
      const uri = `at:space/${authority}/${MEMBERS_SPACE_TYPE}/self`
      if (!spaces.has(uri)) {
        spaces.set(uri, { uri, authority, members: new Map([[authority, { read: true, write: true }]]), writers: new Map(), rev: tid(), listedAt: new Map(), removedAt: new Map() })
      }
      return uri
    },
    clearLog(did, space) {
      const repo = repoOf(space, did)
      repo.ops = []
      repo.rev = tid()
      const sp = spaces.get(space)
      if (sp?.writers.has(did)) { sp.writers.set(did, repo.rev); sp.rev = tid(); sp.listedAt.set(did, sp.rev) }
    },
    setMember(space, did, access = {}) {
      const sp = spaces.get(space)
      if (!sp) throw new Error('fake colibri: no such space')
      sp.members.set(did, { read: true, write: true, ...access })
      if (!sp.members.get(did)?.write && sp.writers.delete(did)) { sp.rev = tid(); sp.removedAt.set(did, sp.rev) }
    },
    removeMember(space, did) {
      const sp = spaces.get(space)
      sp?.members.delete(did)
      if (sp?.writers.delete(did)) { sp.rev = tid(); sp.removedAt.set(did, sp.rev) }
    },
    setRoles(authority, did, roles) {
      const space = fake.membersSpace(authority)
      write(authority, space, MEMBER, `m${did.slice(FAKE_DID.length)}`, { $type: MEMBER, subject: did, roles })
    },
    grant(did, scope) {
      account(did)
      const token = secret('r')
      grants.set(token, { did, scope })
      return token
    },
    liveGrants: (did) => [...grants.values()].filter((g) => g.did === did).length,
    passwordSession(did) {
      account(did)
      const accessJwt = secret('pwa')
      sessions.set(accessJwt, { did, kind: 'password', scope: '', exp: clock + 2 * 3600_000 })
      return { accessJwt, refreshJwt: secret('pwr') }
    },
    takedown(did) { account(did).takenDown = true },
    revokeCredentials(did) { for (const c of credentials.values()) if (c.did === did) revoked.add(c.jti) },
    say: (did, space, msg) => write(account(did).did, space, MESSAGE, tid(), messageRecord(msg)),
    edit: (did, space, rkey, msg) => write(did, space, MESSAGE, rkey, { ...messageRecord(msg), updatedAt: new Date(clock).toISOString() }),
    remove(did, space, rkey, collection = MESSAGE) { write(did, space, collection, rkey, null) },
    react: (did, space, target, emoji) => write(account(did).did, space, REACTION, tid(), { $type: REACTION, emoji, target }),
    reactSame: (did, space, target, emoji) => write(account(did).did, space, REACTION, tid(), { $type: REACTION, emoji, target }, repoOf(space, did).rev),
    put: (did, space, collection, value, rkey) => write(account(did).did, space, collection, rkey ?? tid(), value),
    records(did, space) {
      return [...(repos.get(`${space}|${did}`)?.records ?? [])].map(([key, r]) => {
        const at = key.lastIndexOf('/')
        return { collection: key.slice(0, at), rkey: key.slice(at + 1), cid: r.cid, value: r.value }
      })
    },
    writers: (space) => [...(spaces.get(space)?.writers.keys() ?? [])],
    hold(nsid, repo = '') {
      let release = (): void => {}
      held.set(`${nsid} ${repo}`, new Promise<void>((resolve) => { release = resolve }))
      return release
    },
    now: () => clock,
    advance(ms) { clock += ms },
    skew(did, ms) { skews.set(did, ms) },
    credentialGood(credential) {
      const c = credentials.get(credential)
      return c !== undefined && !revoked.has(c.jti) && clock < c.exp
    },
    transport() {
      let key: string | undefined = `did:key:zFake${randomBytes(8).toString('hex')}`
      // forget() gives up a sign-in that is under way, as the HTTP transport does.
      let life = new AbortController()
      return {
        async refresh(refreshToken, o): Promise<Grant> {
          if (!refreshToken.startsWith(`${prefix}-`)) throw new RefusingFakeColibri('the grant is not the fake one minted for this run (value not shown)')
          fake.calls.push({ host: 'oauth', nsid: 'oauth.token', auth: 'none' })
          // A server that cannot be reached at all: nothing was sent, and the grant is as it was.
          if (fake.down.has('oauth.token')) throw new ColibriNotSent('fake colibri: unreachable')
          // The request goes out and no answer comes back. Whether the server acted on it is `seen`.
          const lose = fake.loseSignIn
          if (lose && lose.times > 0) {
            lose.times--
            if (lose.seen) { const g = grants.get(refreshToken); if (g) { grants.delete(refreshToken); grants.set(secret('r'), g) } }
            throw new Error('fake colibri: the answer was lost')
          }
          const late = held.get('oauth.token ')
          const answer = ((): Grant => {
          const g = grants.get(refreshToken)
          if (!g || account(g.did).takenDown) return { ok: false, error: 'invalid_grant' }
          // One use each: the answer carries the token for next time.
          grants.delete(refreshToken)
          const next = secret('r')
          grants.set(next, g)
          // A sign-in after forget() starts over with a key of its own.
          key ??= `did:key:zFake${randomBytes(8).toString('hex')}`
          const accessToken = secret('a')
          sessions.set(accessToken, { did: g.did, kind: 'oauth', scope: g.scope, exp: clock + fake.accessTokenSeconds * 1000 })
          // The answer writes the scope out in full, as a real server does: each space with the collections its type declares.
          const scope = writtenOut(g.scope)
          fake.grantedScopes.push(scope)
          return { ok: true, tokenType: 'DPoP', accessToken, refreshToken: next, scope, sub: g.did, expiresInSec: fake.accessTokenSeconds }
          })()
          // A held sign-in is done at the server already: it is the answer that is late.
          if (late) {
            held.delete('oauth.token ')
            // A caller that gives the request up gets no answer at all.
            const mine = life
            await Promise.race([late, new Promise<never>((_, reject) => { for (const signal of [o?.signal, mine.signal]) signal?.addEventListener('abort', () => reject(new Error('fake colibri: the request was given up'))) })])
          }
          // The keys were forgotten while the answer was on its way: a session that is handed over has its keys loaded.
          if (answer.ok) key ??= `did:key:zFake${randomBytes(8).toString('hex')}`
          return answer
        },
        async revokeGrant(refreshToken, o) {
          fake.calls.push({ host: 'oauth', nsid: 'oauth.revoke', auth: 'none' })
          const late = held.get('oauth.revoke ')
          // A revocation endpoint that does not answer: the request ends only when the caller gives it up.
          if (late) await Promise.race([late, new Promise<never>((_, reject) => o?.signal?.addEventListener('abort', () => { fake.givenUp.push('oauth.revoke'); reject(new Error('fake colibri: the request was given up')) }))])
          grants.delete(refreshToken)
        },
        credentialKey() {
          if (!key) throw new Error('fake colibri: this transport was told to forget its key')
          return key
        },
        async xrpc(req): Promise<XrpcResponse> {
          const p = req.params ?? {}
          const b = (req.body ?? {}) as Record<string, unknown>
          fake.calls.push({
            host: req.host, nsid: req.nsid, auth: req.auth.kind,
            ...(typeof (p.repo ?? b.repo) === 'string' ? { repo: String(p.repo ?? b.repo) } : {}),
            ...(typeof (p.space ?? b.space) === 'string' ? { space: String(p.space ?? b.space) } : {}),
          })
          if (fake.down.has(req.nsid) || fake.downHosts.has(req.host)) throw new Error('fake colibri: unreachable')
          if (fake.silentHosts.has(req.host)) return new Promise<XrpcResponse>(() => {})
          if ((req.nsid === 'com.atproto.space.listRepoOps' || req.nsid === 'com.atproto.space.getLatestCommit') && fake.noKeyHosts.has(String(p.repo))) throw new ColibriNoKey('fake colibri: an account with no key to vouch for its repo')
          const fail = failing.get(req.nsid)
          if (fail && fail.skip-- <= 0) {
            if (--fail.times <= 0) failing.delete(req.nsid)
            return refuse(fail.status, fail.error)
          }
          // A request under a credential is signed with the key the credential was issued to.
          const res = req.auth.kind === 'credential' && !key ? refuse(401, 'InvalidCredential') : handle(req, key ?? '')
          // A held call has its answer already: it is the answer that is late.
          for (const name of [`${req.nsid} ${String(p.repo ?? b.repo ?? '')}`, `${req.nsid} `]) {
            const wait = held.get(name)
            if (wait) { held.delete(name); await wait; break }
          }
          // An answer longer than the caller will take is not handed over.
          if (req.maxBytes !== undefined && JSON.stringify(res.body).length > req.maxBytes) throw new Error('fake colibri: the answer is longer than the caller takes')
          return res
        },
        forget() { key = undefined; fake.forgotten++; life.abort(); life = new AbortController() },
      }
    },
  }
  return fake
}
