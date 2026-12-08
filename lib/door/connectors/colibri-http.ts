// The Colibri connector's network transport: plain HTTP to AT Protocol servers,
// with Node's own http and crypto and nothing else.
//
// It does what the connector's `ColibriTransport` asks and decides nothing:
//   - It trades the stored grant for a session at the account's own server,
//     with a proof that it holds the key the grant is bound to (DPoP).
//   - It sends a request under that session with the same kind of proof.
//   - It sends a request under a space credential signed with the key the
//     credential was issued to, and asks the repo's host to answer a read of
//     a repo's ops under a key share.
//   - It finds the server of an account from the account's DID document.
//   - It ends a grant at the account's server.
// Every request can be given up through its signal. An answer is counted as it
// arrives, and the socket is closed the moment it is longer than the caller
// takes. No request is sent in the clear, except to this machine when that is
// asked for. No token, key or credential is ever put in an error or a log.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { ColibriTransport, Grant, XrpcRequest, XrpcResponse } from './colibri.ts'

export interface ColibriHttpOptions {
  /** The agent's own account. Its server is where the grant is refreshed and ended. */
  did: string
  /** The OAuth client the grant was issued to. */
  clientId: string
  /**
   * The private key the grant is bound to, as a P-256 JWK. Asked for at a sign-in and when a grant
   * is ended, each time the key is not in memory: `forget()` drops it. It is a secret.
   */
  loadDpopKey: () => JsonWebKey | Promise<JsonWebKey>
  /** Where `did:plc` documents are read. Default `https://plc.directory`. */
  plcUrl?: string
  /** Allow plain http to this machine (localhost, 127.0.0.1, ::1). For a local test stack. Default false. */
  allowLoopbackHttp?: boolean
  /** How long a server address found for an account is kept. Default five minutes. */
  resolveTtlMs?: number
  /** The longest answer taken where the caller names no limit. Default 2 MB. */
  maxBytes?: number
  now?: () => number
}

/** One HTTP exchange. `text` is the whole answer, never longer than the limit. */
export interface HttpAnswer { status: number; headers: http.IncomingHttpHeaders; text: string }
export interface HttpAsk { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; signal?: AbortSignal; maxBytes: number; allowLoopbackHttp?: boolean }

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Send one request and read its answer, counting as it arrives. An answer longer than `maxBytes`
 * closes the socket and fails the request. Redirects are not followed.
 */
export function httpSend(url: string, ask: HttpAsk): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    let u: URL
    try { u = new URL(url) } catch { reject(new Error('colibri http: a server address is not a URL')); return }
    const plain = u.protocol === 'http:'
    if (u.protocol !== 'https:' && !(plain && ask.allowLoopbackHttp && LOOPBACK.has(u.hostname))) {
      reject(new Error('colibri http: refusing to send a request in the clear'))
      return
    }
    const req = (plain ? http : https).request(u, { method: ask.method, headers: { ...ask.headers, ...(ask.body !== undefined ? { 'content-length': String(Buffer.byteLength(ask.body)) } : {}) }, signal: ask.signal }, (res) => {
      const declared = Number(res.headers['content-length'])
      if (Number.isFinite(declared) && declared > ask.maxBytes) {
        req.destroy()
        reject(new Error('colibri http: the answer is longer than the caller takes'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > ask.maxBytes) {
          // Stop at the socket: nothing more is read, and what was read is thrown away.
          req.destroy()
          reject(new Error('colibri http: the answer is longer than the caller takes'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', () => reject(new Error('colibri http: the answer was cut off')))
    })
    req.on('error', (err) => reject(new Error(ask.signal?.aborted ? 'colibri http: the request was given up' : `colibri http: the server could not be reached (${(err as NodeJS.ErrnoException).code ?? 'error'})`)))
    if (ask.body !== undefined) req.write(ask.body)
    req.end()
  })
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url')
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function base58(bytes: Uint8Array): string {
  const digits: number[] = []
  for (const byte of bytes) {
    let carry = byte
    for (let i = 0; i < digits.length; i++) { carry += digits[i] << 8; digits[i] = carry % 58; carry = Math.floor(carry / 58) }
    while (carry > 0) { digits.push(carry % 58); carry = Math.floor(carry / 58) }
  }
  let out = ''
  for (const b of bytes) { if (b !== 0) break; out += '1' }
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58[digits[i]]
  return out
}

/** A P-256 key pair held in memory, with its public half as a `did:key`. */
export interface P256 { privateKey: KeyObject; jwk: JsonWebKey; didKey: string }
export function p256From(privateKey: KeyObject): P256 {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('colibri http: the key is not a P-256 key')
  const x = Buffer.from(jwk.x, 'base64url'); const y = Buffer.from(jwk.y, 'base64url')
  // did:key carries the compressed point, after the two bytes that name the curve.
  const point = Buffer.concat([Buffer.from([0x80, 0x24, y[y.length - 1] % 2 === 0 ? 0x02 : 0x03]), x])
  return { privateKey, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, didKey: `did:key:z${base58(point)}` }
}
export const newP256 = (): P256 => p256From(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
/** A signature as the 64 bytes r then s. */
const signP256 = (key: KeyObject, data: Buffer): Buffer => sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' })

/** The proof that a request comes from the holder of the key a grant or session is bound to. */
export function dpopProof(key: P256, method: string, url: string, o: { nonce?: string; accessToken?: string; now?: number } = {}): string {
  const u = new URL(url)
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: key.jwk }
  const payload = {
    jti: b64u(randomBytes(12)), htm: method, htu: `${u.origin}${u.pathname}`, iat: Math.floor((o.now ?? Date.now()) / 1000),
    ...(o.nonce ? { nonce: o.nonce } : {}),
    ...(o.accessToken ? { ath: b64u(createHash('sha256').update(o.accessToken).digest()) } : {}),
  }
  const signed = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`
  return `${signed}.${b64u(signP256(key.privateKey, Buffer.from(signed)))}`
}

const SIG_PARAMS = '("authorization" "atproto-space-audience");tag="atproto-space-credential"'
/** The headers that show a space credential to `audience`, signed with the key it was issued to. */
export function credentialHeaders(key: P256, credential: string, audience: string): Record<string, string> {
  const authorization = `Atproto-Space-Credential ${credential}`
  const base = `"authorization": ${authorization}\n"atproto-space-audience": ${audience}\n"@signature-params": ${SIG_PARAMS}`
  return {
    authorization, 'atproto-space-audience': audience,
    'signature-input': `sig=${SIG_PARAMS}`,
    signature: `sig=:${signP256(key.privateKey, Buffer.from(base)).toString('base64')}:`,
  }
}
/** Ask the repo's host to authenticate the commit it answers with, under a key share made for this one request. */
export const commitMacRequest = (keyShare: string): string => `mac=("atproto-space-commit";sf);keyid="${keyShare}";tag="atproto-space-commit"`

/** The server of an account, from its DID document: the service named `#atproto_pds`. */
export function pdsOf(doc: unknown): string | undefined {
  const services = (doc as { service?: unknown })?.service
  if (!Array.isArray(services)) return undefined
  for (const s of services) {
    if (typeof s?.id === 'string' && s.id.endsWith('#atproto_pds') && typeof s.serviceEndpoint === 'string') return s.serviceEndpoint.replace(/\/+$/, '')
  }
  return undefined
}

export function createColibriHttpTransport(opts: ColibriHttpOptions): ColibriTransport {
  const now = opts.now ?? Date.now
  const cap = opts.maxBytes ?? 2_000_000
  const plc = (opts.plcUrl ?? 'https://plc.directory').replace(/\/+$/, '')
  const ttl = opts.resolveTtlMs ?? 300_000
  const allowLoopbackHttp = opts.allowLoopbackHttp === true

  // Everything secret. forget() lets go of all of it.
  let dpop: P256 | undefined
  let credentialKey: P256 | undefined
  const nonces = new Map<string, string>()
  // Nothing secret: where servers are.
  const servers = new Map<string, { url: string; at: number }>()
  let oauth: { token: string; revocation?: string; at: number } | undefined

  const ask = (url: string, a: Omit<HttpAsk, 'maxBytes' | 'allowLoopbackHttp'> & { maxBytes?: number }): Promise<HttpAnswer> =>
    httpSend(url, { ...a, maxBytes: a.maxBytes ?? cap, allowLoopbackHttp })
  const json = (text: string): Record<string, unknown> => {
    try {
      const v: unknown = text === '' ? {} : JSON.parse(text)
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
    } catch { return {} }
  }

  async function serverOf(did: string, signal?: AbortSignal): Promise<string> {
    const had = servers.get(did)
    if (had && now() - had.at < ttl) return had.url
    let docUrl: string
    if (did.startsWith('did:plc:')) docUrl = `${plc}/${encodeURIComponent(did)}`
    else if (did.startsWith('did:web:')) {
      const host = decodeURIComponent(did.slice(8))
      if (host.includes('/') || host === '') throw new Error('colibri http: an account id of a kind that cannot be looked up')
      docUrl = `${LOOPBACK.has(host.split(':')[0]) && allowLoopbackHttp ? 'http' : 'https'}://${host}/.well-known/did.json`
    } else throw new Error('colibri http: an account id of a kind that cannot be looked up')
    const res = await ask(docUrl, { method: 'GET', headers: { accept: 'application/json' }, signal, maxBytes: 100_000 })
    const url = res.status === 200 ? pdsOf(json(res.text)) : undefined
    if (!url) throw new Error('colibri http: the server of an account could not be found')
    servers.set(did, { url, at: now() })
    return url
  }

  /** Where this account's server takes sign-ins and ends grants. */
  async function endpoints(signal?: AbortSignal): Promise<{ token: string; revocation?: string }> {
    if (oauth && now() - oauth.at < ttl) return oauth
    const pds = await serverOf(opts.did, signal)
    // The server names who signs its accounts in. Where it does not say, it does so itself.
    const named = await ask(`${pds}/.well-known/oauth-protected-resource`, { method: 'GET', signal, maxBytes: 100_000 }).catch(() => undefined)
    const issuers = named?.status === 200 ? json(named.text).authorization_servers : undefined
    const issuer = Array.isArray(issuers) && typeof issuers[0] === 'string' ? issuers[0].replace(/\/+$/, '') : pds
    const meta = await ask(`${issuer}/.well-known/oauth-authorization-server`, { method: 'GET', signal, maxBytes: 100_000 })
    const m = json(meta.text)
    if (meta.status !== 200 || typeof m.token_endpoint !== 'string') throw new Error('colibri http: the account server does not say where to sign in')
    oauth = { token: m.token_endpoint, ...(typeof m.revocation_endpoint === 'string' ? { revocation: m.revocation_endpoint } : {}), at: now() }
    return oauth
  }

  async function key(): Promise<P256> {
    if (!dpop) {
      const jwk = await opts.loadDpopKey()
      let loaded: P256
      try { loaded = p256From(createPrivateKey({ key: jwk, format: 'jwk' })) } catch { throw new Error('colibri http: the key the grant is bound to could not be loaded') }
      dpop = loaded
    }
    return dpop
  }

  /** A request with a key proof. A server that asks for its nonce in the proof is asked once more, with it. */
  async function proven(url: string, a: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal?: AbortSignal; maxBytes?: number; accessToken?: string }): Promise<HttpAnswer> {
    const k = await key()
    const origin = new URL(url).origin
    for (let attempt = 0; ; attempt++) {
      const proof = dpopProof(k, a.method, url, { nonce: nonces.get(origin), accessToken: a.accessToken, now: now() })
      const res = await ask(url, { method: a.method, headers: { ...a.headers, DPoP: proof, ...(a.accessToken ? { authorization: `DPoP ${a.accessToken}` } : {}) }, body: a.body, signal: a.signal, maxBytes: a.maxBytes })
      const nonce = res.headers['dpop-nonce']
      const fresh = typeof nonce === 'string' && nonce !== nonces.get(origin)
      if (typeof nonce === 'string') nonces.set(origin, nonce)
      const wants = (res.status === 400 || res.status === 401) && /use_dpop_nonce/.test(`${res.text}${String(res.headers['www-authenticate'] ?? '')}`)
      if (attempt === 0 && fresh && wants) continue
      return res
    }
  }
  const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString()

  return {
    async refresh(refreshToken, o): Promise<Grant> {
      const at = await endpoints(o?.signal)
      const res = await proven(at.token, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: opts.clientId }), signal: o?.signal, maxBytes: o?.maxBytes,
      })
      const b = json(res.text)
      if (res.status >= 200 && res.status < 300) {
        if (typeof b.access_token !== 'string' || typeof b.refresh_token !== 'string' || typeof b.sub !== 'string') throw new Error('colibri http: the sign-in answer is not a session')
        return {
          ok: true, tokenType: String(b.token_type ?? ''), accessToken: b.access_token, refreshToken: b.refresh_token,
          scope: String(b.scope ?? ''), sub: b.sub, expiresInSec: Number(b.expires_in) || 0,
        }
      }
      // A plain no from the server. Anything else is a server that is failing, and is not an answer.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 425 && res.status !== 429 && typeof b.error === 'string') return { ok: false, error: b.error.slice(0, 80) }
      throw new Error(`colibri http: the sign-in was not answered (status ${res.status})`)
    },

    async revokeGrant(refreshToken): Promise<void> {
      const at = await endpoints()
      if (!at.revocation) throw new Error('colibri http: the account server has no way to end a grant')
      const res = await proven(at.revocation, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ token: refreshToken, client_id: opts.clientId }),
      })
      if (res.status < 200 || res.status >= 300) throw new Error(`colibri http: the grant was not ended (status ${res.status})`)
    },

    credentialKey(): string {
      credentialKey ??= newP256()
      return credentialKey.didKey
    },

    async xrpc(req: XrpcRequest): Promise<XrpcResponse> {
      const base = await serverOf(req.host, req.signal)
      const u = new URL(`${base}/xrpc/${encodeURIComponent(req.nsid)}`)
      for (const [k, v] of Object.entries(req.params ?? {})) if (v !== undefined) u.searchParams.set(k, v)
      const url = u.toString()
      const body = req.body !== undefined ? JSON.stringify(req.body) : undefined
      const headers: Record<string, string> = { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }
      let res: HttpAnswer
      if (req.auth.kind === 'session') {
        res = await proven(url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes, accessToken: req.auth.accessToken })
      } else if (req.auth.kind === 'credential') {
        if (!credentialKey) throw new Error('colibri http: no key in hand for this credential')
        Object.assign(headers, credentialHeaders(credentialKey, req.auth.credential, req.auth.audience))
        // A read of a repo's ops is answered under a key share, new for each request.
        if (req.nsid === 'com.atproto.space.listRepoOps') headers['accept-signature'] = commitMacRequest(newP256().didKey)
        res = await ask(url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes })
      } else {
        res = await ask(url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes })
      }
      const b = json(res.text)
      const ok = res.status >= 200 && res.status < 300
      return { ok, status: res.status, ...(!ok && typeof b.error === 'string' ? { error: b.error.slice(0, 80) } : {}), body: b }
    },

    forget(): void {
      dpop = undefined
      credentialKey = undefined
      nonces.clear()
    },
  }
}
