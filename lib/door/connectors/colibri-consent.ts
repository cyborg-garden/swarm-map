// Getting the Colibri connector its sign-in grant: one person's consent, for
// one account, for one room.
//
// It runs AT Protocol OAuth as a loopback public client and decides nothing
// about the room:
//   - It makes the key the grant is bound to (P-256, DPoP), here, for this
//     grant alone.
//   - It asks for the scope of exactly one room: to read it, and to make and
//     remove messages and reactions there, and read access to the member
//     records of the community's members space. Nothing wider: no right to
//     change a record, and no right to manage anything.
//   - It pushes the request to the account's own sign-in server, with PKCE and
//     a key proof, and hands the caller the address of the consent page. It
//     opens no browser.
//   - It takes the answer on a listener bound to 127.0.0.1, on a port the
//     system picks, or from text the caller reads from the operator. The
//     listener takes only an answer that carries this request's state.
//   - It trades the code for the grant, and hands the grant on only when the
//     answer is to this request, from the server that was found, for this
//     account, and for the room: no wider than was asked, and no less.
//     Otherwise it ends what was issued at the server and says why.
//
// Every request goes through the transport's guarded sender (httpSend), to
// servers found by the transport's own rules. Nothing is written here: the
// caller stores what is returned. No token, code or key is put in an error.
import { createHash, randomBytes, type JsonWebKey } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createColibriHttpTransport, dpopProof, httpSend, newP256, oauthEndpoints, readAccount, refuseProxy, type HttpAnswer, type P256, type Resolver } from './colibri-http.ts'
import { MEMBER, MEMBERS_SPACE_TYPE, MESSAGE, REACTION, ROOM_ACTIONS, parseSpace, scopeProblem } from './colibri.ts'

/** Where the sign-in server sends the browser back to. The port is the listener's, and is not part of the client's name. */
export const REDIRECT_PATH = '/callback'
const REDIRECT_HOST = 'http://127.0.0.1'
/** How long a person has to give consent. A pushed request does not live much longer than this at the server. */
export const CONSENT_WAIT_MS = 300_000

// What an account or a room key may be made of, so that neither can add a part to the scope.
const SCOPE_SAFE = /^[A-Za-z0-9._:-]+$/

/**
 * Why a consent left no grant stored, as one word that stays the same when the sentence beside it
 * is reworded. A program reads the word, never the sentence. The first five and `not-stored` are
 * given by the command that stores the grant (`consentCommand`); the rest by `obtainConsent`.
 */
export const CONSENT_FAILURES = [
  /** One of the two files, or the folder that holds them, is not a fit place for a secret. */
  'secret-files',
  /** Another process holds the grant, or the lock beside it cannot be read. */
  'locked',
  /** A grant is already stored, and nothing asked for it to be replaced. */
  'already-stored',
  /** Asked to replace a stored grant that cannot be read, or whose key cannot. Nothing was changed. */
  'stored-unusable',
  /** Asked to replace a stored grant that the server did not confirm as ended. Nothing was changed. */
  'not-ended',
  /** The sign-in server of the agent account was not found, or does not say who it is. */
  'server-not-found',
  /** The sign-in server lacks something consent needs, or refused the request or the code, or issued nothing to keep. */
  'server-refused',
  /** The listener on 127.0.0.1 could not be opened. */
  'listener',
  /** No answer came back in time. */
  'timed-out',
  /** The person said no at the consent page, or the server sent an error back in their place. */
  'denied',
  /** The answer is not to this request, or not from the server that was found: its state or its issuer does not match. */
  'answer-mismatch',
  /** Consent was given by another account than the agent's. */
  'wrong-account',
  /** The grant came back for more, or for less, than was asked. */
  'scope',
  /** A grant was issued and could not be written to its file. */
  'not-stored',
  /** The command was told to stop before an answer came back. */
  'interrupted',
  /** Anything else. */
  'failed',
] as const
export type ConsentFailure = (typeof CONSENT_FAILURES)[number]

/** A consent that left no grant, with its word. The message is the sentence, as before. */
export class ConsentFailed extends Error {
  readonly code: ConsentFailure
  constructor(code: ConsentFailure, message: string) {
    super(message)
    this.name = 'ConsentFailed'
    this.code = code
  }
}

/** The word a failed consent carries. One that carries none is `failed`. */
export const consentFailureOf = (err: unknown): ConsentFailure => (err instanceof ConsentFailed ? err.code : 'failed')

/** The community's members space, which the grant may read for roles and never write. */
export function membersSpaceOf(space: string): string {
  const ref = parseSpace(space)
  if (!ref) throw new Error('colibri consent: the room is not a channel space')
  return `at:space/${ref.authority}/${MEMBERS_SPACE_TYPE}/self`
}

/**
 * The room and the members space of a scope, with what the room part says it may do and what the
 * members part says it may read left to the caller.
 */
function scopeOf(space: string, roomActions: string, membersCollections: string): string {
  const ref = parseSpace(space)
  if (!ref) throw new Error('colibri consent: the room is not a channel space')
  if (![ref.authority, ref.type, ref.skey].every((part) => SCOPE_SAFE.test(part))) throw new Error('colibri consent: the room is named with a character a scope cannot carry')
  return `atproto space:${ref.type}?authority=${ref.authority}&skey=${ref.skey}&collection=${MESSAGE}&collection=${REACTION}${roomActions} space:${MEMBERS_SPACE_TYPE}?authority=${ref.authority}&skey=self${membersCollections}&action=read`
}

/**
 * The scope asked for: this one room, to read it and to make and remove messages and reactions
 * there, and read access to the member records of the community's members space. An action is
 * named once each, as `action=<name>`; a scope that names none carries all four, changing a record
 * among them, which the connector never does. The members part names member records: a part that
 * names no collection carries every collection its space type declares. It is the scope the
 * connector's own `scopeProblem()` passes.
 */
export function consentScope(space: string): string {
  const scope = scopeOf(space, ROOM_ACTIONS.map((a) => `&action=${a}`).join(''), `&collection=${MEMBER}`)
  const problem = grantScopeProblem(scope, space)
  if (problem) throw new Error(`colibri consent: the scope for this room would not be used (${problem})`)
  return scope
}

/**
 * Why the scope a grant came back with is not the one that was asked for, or undefined when it is.
 * It must pass the connector's own `scopeProblem()`, and be neither more nor less than was asked:
 * one part for the room, with messages and reactions, to read, make and remove and not to change;
 * one part for the members space, read-only, naming member records and no other collection, which
 * the connector's check holds. A grant with less would be stored and then leave the agent unable
 * to post, react or know roles, so it is refused here too.
 */
export function grantScopeProblem(scope: string, space: string): string | undefined {
  const members = membersSpaceOf(space)
  const wide = scopeProblem(scope, space, [members])
  if (wide) return wide
  let room: URLSearchParams | undefined
  let roles: URLSearchParams | undefined
  for (const token of scope.split(/\s+/).filter((t) => t !== '' && t !== 'atproto')) {
    const at = token.indexOf('?')
    const q = new URLSearchParams(token.slice(at + 1))
    const own = `at:space/${q.get('authority')}/${token.slice(6, at)}/${q.get('skey')}` === space
    if (own ? room : roles) return 'the grant names a part of its scope twice'
    if (own) room = q; else roles = q
  }
  if (!room) return 'the grant is not for the room'
  const lacks = [MESSAGE, REACTION].filter((c) => !room.getAll('collection').includes(c))
  if (lacks.includes(MESSAGE)) return 'the grant does not let the agent post messages in its room'
  if (lacks.includes(REACTION)) return 'the grant does not let the agent react in its room'
  // The connector's own check has held the three actions the agent needs to be there.
  if (room.getAll('action').some((a) => !ROOM_ACTIONS.includes(a))) return 'the grant names an action in its room that was not asked for'
  if (!roles) return 'the grant gives no read access to the community\'s members space, so the agent could not know who holds which role'
  return undefined
}

/** The client the grant is issued to. It follows from the room alone, so whoever signs in with the grant later names the same one. */
export function consentClientId(space: string): string {
  return `http://localhost?redirect_uri=${encodeURIComponent(`${REDIRECT_HOST}${REDIRECT_PATH}`)}&scope=${encodeURIComponent(consentScope(space))}`
}

/**
 * The client a stored grant was issued to when nothing beside it names one: the room with no
 * action named, and the members space with no collection named. A grant is ended under the name
 * it was issued to, so this is what ends such a one.
 */
export function unnamedScopeClientId(space: string): string {
  return `http://localhost?redirect_uri=${encodeURIComponent(`${REDIRECT_HOST}${REDIRECT_PATH}`)}&scope=${encodeURIComponent(scopeOf(space, '', ''))}`
}

interface Net {
  plcUrl?: string
  /** Allow servers on this machine, over https or plain http. For tests and a local test stack. Default false. */
  allowLoopbackHttp?: boolean
  resolve?: Resolver
  /** The process environment, read for proxy settings. Default `process.env`. */
  env?: Record<string, string | undefined>
  /** The longest any one request may take. Default 30 seconds. */
  timeoutMs?: number
}

export interface ConsentOptions extends Net {
  /** The agent's own account. The grant must be for it and no other. */
  did: string
  /** The agent's one room. */
  space: string
  /** Shown the address of the consent page, for a person to open. */
  show(url: string, how: { redirectUri: string }): void
  /** Read the address the browser was sent back to, from the operator. Without it a listener on 127.0.0.1 takes the answer. */
  paste?: (signal: AbortSignal) => Promise<string>
  /** How long to wait for the answer. Default `CONSENT_WAIT_MS`. */
  waitMs?: number
  /**
   * Stops the consent while nothing has been issued: before the request is pushed, and while the
   * answer is waited for. Once an answer is in hand it is seen through, so that a grant the server
   * issues is stored or ended and never left.
   */
  signal?: AbortSignal
}

/** What a consent yields. Both `grant` and `dpopKey` are secrets. */
export interface Consent {
  grant: string
  /** The private key the grant is bound to, as a P-256 JWK. */
  dpopKey: JsonWebKey
  scope: string
  clientId: string
}

const b64u = (b: Buffer): string => b.toString('base64url')
const object = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch { return undefined }
}
/** A server's own word for an error: a short code, and never anything else it sent back. */
const errorCode = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : 'error')
const PAGE = '<!doctype html><meta charset="utf-8"><title>Swarm Map</title><p>You can close this tab and go back to the terminal.</p>'

/**
 * A listener for the one answer to the request that carries `state`: a GET of the expected path
 * with that state, once. A request to that path with any other state is turned away and does not
 * use the listener up, so nothing else on this machine can end the wait by getting there first.
 * Anything else gets an empty 404.
 */
async function redirectListener(state: string): Promise<{ port: number; answer: Promise<URLSearchParams>; close(): void }> {
  let take: (q: URLSearchParams) => void = () => {}
  const answer = new Promise<URLSearchParams>((resolve) => { take = resolve })
  let answered = false
  const server = http.createServer((req, res) => {
    let u: URL | undefined
    try { u = new URL(req.url ?? '', REDIRECT_HOST) } catch { /* not an address */ }
    const empty = (status: number): void => { res.writeHead(status, { 'content-length': '0', connection: 'close' }); res.end() }
    if (answered || req.method !== 'GET' || u?.pathname !== REDIRECT_PATH) return empty(404)
    if (u.searchParams.get('state') !== state) return empty(400)
    answered = true
    const q = u.searchParams
    // The page says the same whatever came back, and carries nothing of it.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' })
    res.end(PAGE, () => take(q))
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { port: (server.address() as AddressInfo).port, answer, close: () => { server.closeAllConnections(); server.close() } }
}

/** What a pasted address carries, or a plain reason it is not the one the browser was sent back to. */
function pasted(text: string): URLSearchParams {
  let u: URL
  try { u = new URL(text.trim()) } catch { throw new Error('colibri consent: what was pasted is not an address') }
  if (u.origin !== REDIRECT_HOST || u.pathname !== REDIRECT_PATH) throw new Error(`colibri consent: what was pasted is not the address the browser was sent back to (${REDIRECT_HOST}${REDIRECT_PATH}?...)`)
  return u.searchParams.has('code') || u.searchParams.has('error') ? u.searchParams : new URLSearchParams(u.hash.slice(1))
}

/**
 * End a grant at the account's server, with the transport's own `revokeGrant`. Throws when the
 * server did not confirm; the message carries no secret.
 */
export async function endGrant(o: Net & { did: string; clientId: string; grant: string; dpopKey: JsonWebKey }): Promise<void> {
  const transport = createColibriHttpTransport({ did: o.did, clientId: o.clientId, loadDpopKey: () => o.dpopKey, plcUrl: o.plcUrl, allowLoopbackHttp: o.allowLoopbackHttp, resolve: o.resolve, env: o.env, timeoutMs: o.timeoutMs })
  try {
    if (!transport.revokeGrant) throw new Error('colibri http: the account server has no way to end a grant')
    await transport.revokeGrant(o.grant)
  } finally { transport.forget() }
}

/**
 * Ask a person for the grant and hand it back, checked. Throws, with a plain reason, when no grant
 * is to be used: whatever was issued by then has been ended at the server, and the reason says so
 * (or says that it could not be).
 */
export async function obtainConsent(opts: ConsentOptions): Promise<Consent> {
  refuseProxy(opts.env ?? process.env)
  const scope = consentScope(opts.space)
  const clientId = consentClientId(opts.space)
  const allowLoopbackHttp = opts.allowLoopbackHttp === true
  const timeoutMs = opts.timeoutMs ?? 30_000
  const send = (url: string, a: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; maxBytes?: number; anyAddress?: boolean }): Promise<HttpAnswer> =>
    httpSend(url, { ...a, maxBytes: a.maxBytes ?? 100_000, allowLoopbackHttp, resolve: opts.resolve, timeoutMs })
  const get = (url: string, o: { maxBytes: number; anyAddress?: boolean }): Promise<HttpAnswer> => send(url, { method: 'GET', headers: { accept: 'application/json' }, ...o })

  // Where this account signs in: found from the account's own document, by the transport's rules.
  // Told to stop: nothing has been issued until an answer is traded, so everything before that is simply left.
  const stopped = new Promise<never>((_, reject) => {
    const stop = (): void => reject(new ConsentFailed('interrupted', 'colibri consent: stopped before an answer came back. Nothing was issued'))
    if (opts.signal?.aborted) stop(); else opts.signal?.addEventListener('abort', stop, { once: true })
  })
  stopped.catch(() => {})
  const unlessStopped = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped])
  /** A failure with no word of its own is given this one. The sentence is kept. */
  const as = (code: ConsentFailure) => (err: unknown): never => { throw err instanceof ConsentFailed ? err : new ConsentFailed(code, (err as Error).message) }

  const account = await unlessStopped(readAccount(opts.did, { plc: (opts.plcUrl ?? 'https://plc.directory').replace(/\/+$/, ''), allowLoopbackHttp }, get).catch(() => undefined))
  if (!account) throw new ConsentFailed('server-not-found', 'colibri consent: the server of the agent account could not be found')
  const at = await unlessStopped(oauthEndpoints(account.pds, get)).catch(as('server-not-found'))
  if (!at.pushed || !at.authorization) throw new ConsentFailed('server-refused', 'colibri consent: the sign-in server does not say where to ask for consent')
  // Without a way to end a grant, one that turns out wrong could not be taken back. Nothing is asked for then.
  if (!at.revocation) throw new ConsentFailed('server-refused', 'colibri consent: the sign-in server has no way to end a grant, so none is asked for')

  const key: P256 = newP256()
  const nonces = new Map<string, string>()
  /** A form post with a key proof. A server that asks for its nonce in the proof is asked once more, with it. */
  const proven = async (url: string, fields: Record<string, string>): Promise<HttpAnswer> => {
    const origin = new URL(url).origin
    for (let attempt = 0; ; attempt++) {
      const res = await send(url, {
        method: 'POST', body: new URLSearchParams(fields).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', DPoP: dpopProof(key, 'POST', url, { nonce: nonces.get(origin) }) },
      })
      const nonce = res.headers['dpop-nonce']
      const fresh = typeof nonce === 'string' && nonce.length <= 512 && nonce !== nonces.get(origin)
      if (fresh) nonces.set(origin, nonce as string)
      const wants = (res.status === 400 || res.status === 401) && /use_dpop_nonce/.test(`${res.text.slice(0, 2000)}${String(res.headers['www-authenticate'] ?? '')}`)
      if (attempt === 0 && fresh && wants) continue
      return res
    }
  }

  const state = b64u(randomBytes(16))
  const listener = opts.paste ? undefined : await redirectListener(state).catch(() => { throw new ConsentFailed('listener', 'colibri consent: the listener on 127.0.0.1 could not be opened, so no answer could be taken. Nothing was asked') })
  const waiting = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    const redirectUri = `${REDIRECT_HOST}${listener ? `:${listener.port}` : ''}${REDIRECT_PATH}`
    const verifier = b64u(randomBytes(32))
    const par = await unlessStopped(proven(at.pushed, {
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', response_mode: 'query', scope, state,
      code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', login_hint: opts.did,
    })).catch(as('server-refused'))
    const requestUri = par.status >= 200 && par.status < 300 ? object(par.text)?.request_uri : undefined
    if (typeof requestUri !== 'string' || requestUri.length > 2000) throw new ConsentFailed('server-refused', `colibri consent: the sign-in server did not take the request (status ${par.status}${par.status >= 400 ? ` ${errorCode(object(par.text)?.error)}` : ''})`)
    opts.show(`${at.authorization}${at.authorization.includes('?') ? '&' : '?'}${new URLSearchParams({ client_id: clientId, request_uri: requestUri }).toString()}`, { redirectUri })

    const waitMs = opts.waitMs ?? CONSENT_WAIT_MS
    const late = new Promise<never>((_, reject) => {
      waiting.signal.addEventListener('abort', () => reject(new ConsentFailed('timed-out', 'colibri consent: no answer came back in time. Nothing was issued')), { once: true })
    })
    timer = setTimeout(() => waiting.abort(), waitMs)
    const q = await Promise.race([listener ? listener.answer : (opts.paste as NonNullable<ConsentOptions['paste']>)(waiting.signal).then(pasted), late, stopped])
    clearTimeout(timer)

    // The answer must be to this request and from the server that was found, before its code is used anywhere.
    if (q.get('state') !== state) throw new ConsentFailed('answer-mismatch', 'colibri consent: the answer is not to this request (its state does not match). Its code was not used')
    if ((q.get('iss') ?? '').replace(/\/$/, '') !== at.issuer) throw new ConsentFailed('answer-mismatch', 'colibri consent: the answer does not come from the sign-in server of this account (its issuer does not match). Its code was not used')
    if (q.has('error')) throw new ConsentFailed('denied', `colibri consent: consent was not given (${errorCode(q.get('error'))})`)
    const code = q.get('code')
    if (!code) throw new ConsentFailed('server-refused', 'colibri consent: the answer carries no code')

    const res = await proven(at.token, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }).catch(as('server-refused'))
    const b = object(res.text)
    if (res.status < 200 || res.status >= 300 || !b) throw new ConsentFailed('server-refused', `colibri consent: the code was not taken (status ${res.status}${b ? ` ${errorCode(b.error)}` : ''})`)
    const grant = typeof b.refresh_token === 'string' ? b.refresh_token : undefined
    const issued = grant ?? (typeof b.access_token === 'string' ? b.access_token : undefined)
    const unfit: [ConsentFailure, string] | undefined = !grant ? ['server-refused', 'the sign-in server issued no grant to keep']
      : String(b.token_type ?? '').toLowerCase() !== 'dpop' ? ['server-refused', 'the grant is not bound to the key']
        : b.sub !== opts.did ? ['wrong-account', 'consent was given by another account than the agent\'s']
          : ((problem) => (problem === undefined ? undefined : ['scope', problem] as [ConsentFailure, string]))(grantScopeProblem(String(b.scope ?? ''), opts.space))
    if (unfit !== undefined) {
      const [word, why] = unfit
      const dpopKey = key.privateKey.export({ format: 'jwk' })
      let ended = 'Nothing was issued that could be ended'
      if (issued) {
        ended = await endGrant({ did: opts.did, clientId, grant: issued, dpopKey, plcUrl: opts.plcUrl, allowLoopbackHttp, resolve: opts.resolve, env: opts.env, timeoutMs })
          .then(() => 'What was issued has been ended at the server', (err: Error) => `What was issued could NOT be ended at the server (${err.message}); end it from the account's own settings`)
      }
      throw new ConsentFailed(word, `colibri consent: ${why}. ${ended}`)
    }
    return { grant: grant as string, dpopKey: key.privateKey.export({ format: 'jwk' }), scope: String(b.scope), clientId }
  } finally {
    clearTimeout(timer)
    waiting.abort()
    listener?.close()
  }
}
