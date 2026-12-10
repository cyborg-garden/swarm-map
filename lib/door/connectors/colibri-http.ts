// The Colibri connector's network transport: plain HTTP to AT Protocol servers,
// with Node's own http, dns and crypto.
//
// It does what the connector's `ColibriTransport` asks and decides nothing:
//   - It trades the stored grant for a session at the account's own server,
//     with a proof that it holds the key the grant is bound to (DPoP).
//   - It sends a request under that session with the same kind of proof.
//   - It sends a request under a space credential signed with the key the
//     credential was issued to.
//   - It asks for a repo's ops under a key share made for that one request,
//     and hands the answer over only when the code on it shows the commit is
//     the repo's own word, for the repo and space asked for
//     (colibri-verify.ts).
//   - It finds the server and the key of an account in the account's DID
//     document, and takes the document only if it is that account's.
//   - It ends a grant at the account's server.
//
// Where a request goes is decided by other people's documents, so it is
// checked here. A server address is an origin and nothing more: https, a host,
// maybe a port. The host's name is looked up here, every address it has must
// be a public one, and the request is sent to the address that was checked.
// Only the DID directory, which is set by whoever runs this, is exempt.
// Loopback, and plain http to it, is allowed only for a local test stack.
//
// Every request ends at its signal or at the transport's own time limit,
// whichever comes first, and its socket is closed then. An answer is counted
// as it arrives, and the socket is closed the moment it is longer than the
// caller takes. No token, key or credential is put in an error. forget() drops
// every key and nonce held; a request still under way ends within its time
// limit and keeps nothing after.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto'
import { Resolver as DnsResolver } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { ColibriNoKey, ColibriNotSent, type ColibriTransport, type Grant, type XrpcRequest, type XrpcResponse } from './colibri.ts'
import { commitFromAnswer, encapsulate, macRequest, p256DidKey } from './colibri-verify.ts'

export interface Address { address: string; family: number }
/** Every address a host name has. A look-up that can be given up stops at the signal. */
export type Resolver = (host: string, signal?: AbortSignal) => Promise<Address[]>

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
  /** Where `did:plc` documents are read. Set by whoever runs this, and not held to the public-address rule. Default `https://plc.directory`. */
  plcUrl?: string
  /** Allow servers on this machine (loopback), over https or plain http. For a local test stack. Default false. */
  allowLoopbackHttp?: boolean
  /** How long what was found for an account is kept. Default five minutes. */
  resolveTtlMs?: number
  /** How long a failed look-up of an account is remembered, so it is not repeated at once. Default 30 seconds. */
  resolveFailTtlMs?: number
  /** The longest answer taken where the caller names no limit. Default 2 MB. */
  maxBytes?: number
  /** The longest any one request may take, whatever its signal says. Default 30 seconds. */
  timeoutMs?: number
  /** How a host name is looked up. Default: `nameResolver()`, which asks the system's name servers. */
  resolve?: Resolver
  /** The process environment, read once for proxy settings. Default `process.env`. */
  env?: Record<string, string | undefined>
  now?: () => number
}

/** One HTTP exchange. `text` is the whole answer, never longer than the limit. */
export interface HttpAnswer { status: number; headers: http.IncomingHttpHeaders; text: string }
export interface HttpAsk {
  method: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  maxBytes: number
  /** The longest the request may take. Default 30 seconds. */
  timeoutMs?: number
  /** Allow a server on this machine, over https or plain http. */
  allowLoopbackHttp?: boolean
  /** The address was set by whoever runs this, so it need not be a public one. Plain http still needs the loopback flag. */
  anyAddress?: boolean
  resolve?: Resolver
}

// ---- Where a request may go ----

/** The 16 bytes of an IPv6 address in text, or undefined. */
function v6Bytes(text: string): number[] | undefined {
  if (text.includes('%') || isIP(text) !== 6) return undefined
  let s = text
  let tail: number[] = []
  const lastColon = s.lastIndexOf(':')
  if (s.slice(lastColon + 1).includes('.')) {
    tail = s.slice(lastColon + 1).split('.').map(Number)
    s = `${s.slice(0, lastColon + 1)}0:0`
  }
  const halves = s.split('::')
  const groups = (part: string): number[] => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)))
  const l = groups(halves[0]); const r = halves.length > 1 ? groups(halves[1]) : []
  const all = halves.length > 1 ? [...l, ...new Array<number>(Math.max(0, 8 - l.length - r.length)).fill(0), ...r] : l
  if (all.length !== 8 || all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return undefined
  const bytes = all.flatMap((g) => [g >> 8, g & 0xff])
  if (tail.length === 4) bytes.splice(12, 4, ...tail)
  return bytes
}
const v4Bytes = (text: string): number[] => text.split('.').map(Number)
const inBlock = (x: number[], block: number[], bits: number): boolean => {
  for (let i = 0; i < bits; i += 8) {
    const mask = bits - i >= 8 ? 0xff : (0xff << (8 - (bits - i))) & 0xff
    if ((x[i >> 3] & mask) !== (block[i >> 3] & mask)) return false
  }
  return true
}

export type AddressKind = 'public' | 'loopback' | 'blocked'
/**
 * The IPv4 blocks that are not ordinary public addresses, after the IANA special-purpose
 * registry: the block, its length in bits, and what an address in it is. Any other IPv4 address
 * is public.
 */
export const SPECIAL_V4: readonly [string, number, AddressKind][] = [
  ['0.0.0.0', 8, 'blocked'], // this network
  ['10.0.0.0', 8, 'blocked'], // private
  ['100.64.0.0', 10, 'blocked'], // shared address space
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'blocked'], // link-local
  ['172.16.0.0', 12, 'blocked'], // private
  ['192.0.0.0', 24, 'blocked'], // protocol assignments
  ['192.0.2.0', 24, 'blocked'], // documentation
  ['192.31.196.0', 24, 'blocked'], // AS112
  ['192.52.193.0', 24, 'blocked'], // AMT
  ['192.88.99.0', 24, 'blocked'], // 6to4 relay
  ['192.168.0.0', 16, 'blocked'], // private
  ['192.175.48.0', 24, 'blocked'], // AS112
  ['198.18.0.0', 15, 'blocked'], // benchmarking
  ['198.51.100.0', 24, 'blocked'], // documentation
  ['203.0.113.0', 24, 'blocked'], // documentation
  ['224.0.0.0', 4, 'blocked'], // multicast
  ['240.0.0.0', 4, 'blocked'], // reserved, and broadcast
]
/**
 * The IPv6 blocks that are judged by name. `v4` means the address stands for the IPv4 address in
 * its last four bytes and is what that one is. An IPv6 address in none of these is public only if
 * it is global unicast (2000::/3); everything else is blocked.
 */
export const SPECIAL_V6: readonly [string, number, AddressKind | 'v4'][] = [
  ['::1', 128, 'loopback'],
  ['::ffff:0:0', 96, 'v4'], // IPv4-mapped
  ['64:ff9b::', 96, 'v4'], // IPv4 through a translator
  ['2001::', 23, 'blocked'], // protocol assignments: Teredo, benchmarking, ORCHID and the rest
  ['2001:db8::', 32, 'blocked'], // documentation
  ['2002::', 16, 'blocked'], // 6to4
  ['3fff::', 20, 'blocked'], // documentation
]
const V4_ROWS = SPECIAL_V4.map(([block, bits, kind]) => ({ block: v4Bytes(block), bits, kind }))
const V6_ROWS = SPECIAL_V6.map(([block, bits, kind]) => ({ block: v6Bytes(block) as number[], bits, kind }))
function v4Kind(x: number[]): AddressKind {
  for (const row of V4_ROWS) if (inBlock(x, row.block, row.bits)) return row.kind
  return 'public'
}
/**
 * What kind of place an IP address is: `public`, this machine (`loopback`), or one a request from
 * here must never be sent to (`blocked`). IPv4 is public unless a row of `SPECIAL_V4` says
 * otherwise. IPv6 is blocked unless it is global unicast and no row of `SPECIAL_V6` says
 * otherwise. Text that is not an address is `blocked`.
 */
export function addressKind(ip: string): AddressKind {
  if (isIP(ip) === 4) return v4Kind(v4Bytes(ip))
  const x = v6Bytes(ip)
  if (!x) return 'blocked'
  for (const row of V6_ROWS) {
    if (!inBlock(x, row.block, row.bits)) continue
    if (row.kind !== 'v4') return row.kind
    const inner = v4Kind(x.slice(12))
    // Only the mapped form of this machine is this machine. Through a translator it is nowhere to send to.
    return inner === 'loopback' && row.block[1] !== 0 ? 'blocked' : inner
  }
  return (x[0] & 0xe0) === 0x20 ? 'public' : 'blocked'
}

/**
 * A server address as other people's documents may give it: an origin and nothing more. https
 * (or http, which is only ever sent to this machine under the test flag), a host, maybe a port.
 * Anything with a user, a path, a query or a fragment is refused, not trimmed.
 */
export function endpointOrigin(text: unknown): string | undefined {
  if (typeof text !== 'string' || text.length > 300 || /[?#@\\\s]/.test(text)) return undefined
  let u: URL
  try { u = new URL(text) } catch { return undefined }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return undefined
  if (u.pathname !== '/' || !/^https?:\/\/[^/]+\/?$/i.test(text) || u.hostname === '') return undefined
  return u.origin
}

/** How many names are looked up at once. The rest wait their turn, inside their own request's time. */
export const LOOKUPS_AT_ONCE = 8
/**
 * A resolver that asks name servers itself, with a time limit and a number of tries of its own, and
 * that stops when its request is given up. It holds no thread while it waits, and looks up
 * `LOOKUPS_AT_ONCE` names at a time. `localhost` is this machine and is not asked for.
 */
export function nameResolver(o: { servers?: string[]; timeoutMs?: number; tries?: number } = {}): Resolver {
  let busy = 0
  const queue: (() => void)[] = []
  return async (host, signal) => {
    if (host === 'localhost' || host.endsWith('.localhost')) return [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
    if (busy >= LOOKUPS_AT_ONCE) await new Promise<void>((go) => queue.push(go))
    else busy++
    const r = new DnsResolver({ timeout: o.timeoutMs ?? 2000, tries: o.tries ?? 2 })
    if (o.servers) r.setServers(o.servers)
    const stop = (): void => r.cancel()
    try {
      if (signal?.aborted) throw new Error('given up')
      signal?.addEventListener('abort', stop)
      const [v4, v6] = await Promise.allSettled([r.resolve4(host), r.resolve6(host)])
      if (v4.status === 'rejected' && v6.status === 'rejected') throw new Error('not found')
      return [...(v4.status === 'fulfilled' ? v4.value.map((address) => ({ address, family: 4 })) : []), ...(v6.status === 'fulfilled' ? v6.value.map((address) => ({ address, family: 6 })) : [])]
    } finally {
      signal?.removeEventListener('abort', stop)
      // The turn goes to the next one waiting, or is given back.
      const next = queue.shift()
      if (next) next(); else busy--
    }
  }
}
const systemResolve = nameResolver()
/** Wait for `p` no longer than `ms` and no longer than the signal allows. */
function bounded<T>(p: Promise<T>, signal: AbortSignal | undefined, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const done = (): void => { clearTimeout(t); signal?.removeEventListener('abort', gaveUp) }
    const gaveUp = (): void => { done(); reject(new ColibriNotSent('colibri http: the request was given up')) }
    const t = setTimeout(() => { done(); reject(new ColibriNotSent('colibri http: a server name was not looked up in time')) }, ms)
    if (signal?.aborted) { gaveUp(); return }
    signal?.addEventListener('abort', gaveUp)
    p.then((v) => { done(); resolve(v) }, () => { done(); reject(new ColibriNotSent('colibri http: a server name could not be looked up')) })
  })
}

/**
 * Send one request and read its answer, counting as it arrives. The host's name is looked up here,
 * its addresses are checked, and the request goes to the address that was checked. An answer longer
 * than `maxBytes` closes the socket and fails the request. Redirects are not followed. A failure
 * before anything could have been sent is a `ColibriNotSent`.
 */
export async function httpSend(url: string, ask: HttpAsk): Promise<HttpAnswer> {
  let u: URL
  try { u = new URL(url) } catch { throw new ColibriNotSent('colibri http: a server address is not a URL') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ColibriNotSent('colibri http: a server address of a kind that is not used')
  if (u.username !== '' || u.password !== '') throw new ColibriNotSent('colibri http: a server address with a user in it')
  // A name with a dot at its end is the same name.
  const name = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const limitMs = ask.timeoutMs ?? 30_000
  const began = Date.now()
  if (ask.signal?.aborted) throw new ColibriNotSent('colibri http: the request was given up')
  let addresses: Address[]
  if (isIP(name) !== 0) addresses = [{ address: name, family: isIP(name) }]
  else {
    if (u.hostname.endsWith('.')) u.hostname = name
    // Looking the name up counts against the request's time, and stops at its signal.
    addresses = await bounded(Promise.resolve().then(() => (ask.resolve ?? systemResolve)(name, ask.signal)), ask.signal, limitMs)
  }
  if (addresses.length === 0) throw new ColibriNotSent('colibri http: a server name could not be looked up')
  const kinds = addresses.map((a) => addressKind(a.address))
  if (!ask.anyAddress) {
    // Every address the name has must be allowed, so that no answer of the resolver leads inside.
    if (kinds.includes('blocked')) throw new ColibriNotSent('colibri http: refusing to send to an address that is not a public one')
    if (kinds.includes('loopback') && !ask.allowLoopbackHttp) throw new ColibriNotSent('colibri http: refusing to send to this machine')
  }
  if (u.protocol === 'http:' && !(ask.allowLoopbackHttp && kinds.every((k) => k === 'loopback'))) throw new ColibriNotSent('colibri http: refusing to send a request in the clear')
  const pin = addresses[0]

  return new Promise((resolve, reject) => {
    let maySent = false
    let over = false
    const fail = (message: string): void => { reject(maySent ? new Error(message) : new ColibriNotSent(message)) }
    const req = (u.protocol === 'http:' ? http : https).request(u, {
      method: ask.method, signal: ask.signal,
      headers: { ...ask.headers, ...(ask.body !== undefined ? { 'content-length': String(Buffer.byteLength(ask.body)) } : {}) },
      // The addresses that were checked, and no other: the name is not looked up a second time.
      lookup: ((_host: string, o: { all?: boolean }, cb: (err: Error | null, address: string | Address[], family?: number) => void) => {
        if (o.all) cb(null, addresses); else cb(null, pin.address, pin.family)
      }) as never,
    }, (res) => {
      const declared = Number(res.headers['content-length'])
      if (Number.isFinite(declared) && declared > ask.maxBytes) {
        over = true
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
          over = true
          req.destroy()
          reject(new Error('colibri http: the answer is longer than the caller takes'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', () => { if (!over) reject(new Error('colibri http: the answer was cut off')) })
    })
    // Once a connection stands, the request may have been sent, whatever happens after.
    req.on('socket', (socket) => {
      if (!socket.connecting) maySent = true
      else socket.once('connect', () => { maySent = true })
    })
    const limit = setTimeout(() => { req.destroy(new Error('time limit')) }, Math.max(1, limitMs - (Date.now() - began)))
    req.on('close', () => clearTimeout(limit))
    req.on('error', (err) => {
      if (over) return
      if (ask.signal?.aborted) fail('colibri http: the request was given up')
      else if (err.message === 'time limit') fail('colibri http: the server did not answer in time')
      else fail(`colibri http: the server could not be reached (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
    })
    if (ask.body !== undefined) req.write(ask.body)
    req.end()
  })
}

// ---- Keys and proofs ----

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url')

/** A P-256 key pair held in memory, with its public half as a `did:key`. */
export interface P256 { privateKey: KeyObject; jwk: JsonWebKey; didKey: string }
export function p256From(privateKey: KeyObject): P256 {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('colibri http: the key is not a P-256 key')
  const x = Buffer.from(jwk.x, 'base64url'); const y = Buffer.from(jwk.y, 'base64url')
  // did:key carries the compressed point.
  return { privateKey, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, didKey: p256DidKey(Buffer.concat([Buffer.from([y[y.length - 1] % 2 === 0 ? 0x02 : 0x03]), x])) }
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

// ---- Accounts ----

/** What an account's DID document says: its server, and the key its repo's commits are vouched for with. */
export interface AccountFacts { pds: string; kem?: string }
/** Read a DID document. Undefined unless it is the document of `did` and names a server by its origin alone. */
export function accountFacts(doc: unknown, did: string): AccountFacts | undefined {
  const d = doc as { id?: unknown; service?: unknown; verificationMethod?: unknown } | null | undefined
  if (!d || typeof d !== 'object' || d.id !== did || !Array.isArray(d.service)) return undefined
  let pds: string | undefined
  for (const s of d.service) {
    if (typeof s?.id === 'string' && (s.id === '#atproto_pds' || s.id === `${did}#atproto_pds`)) { pds = endpointOrigin(s.serviceEndpoint); break }
  }
  if (!pds) return undefined
  let kem: string | undefined
  for (const m of Array.isArray(d.verificationMethod) ? d.verificationMethod : []) {
    if (typeof m?.id === 'string' && (m.id === '#atproto_kem' || m.id === `${did}#atproto_kem`) && typeof m.publicKeyMultibase === 'string' && m.publicKeyMultibase.length < 200) { kem = m.publicKeyMultibase; break }
  }
  return { pds, ...(kem ? { kem } : {}) }
}
/** Where the document of a `did:web` account is read, or undefined for a DID that is not a plain host. */
export function didWebUrl(did: string, allowLoopbackHttp = false): string | undefined {
  if (!did.startsWith('did:web:')) return undefined
  let host: string
  try { host = decodeURIComponent(did.slice(8)) } catch { return undefined }
  // A host, maybe with a port, and nothing else: no path, no user, nothing a URL would read as more.
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/i.test(host)) return undefined
  const name = host.split(':')[0].toLowerCase()
  const local = allowLoopbackHttp && (name === 'localhost' || addressKind(name) === 'loopback')
  return `${local ? 'http' : 'https'}://${host}/.well-known/did.json`
}

/** A server's own word for an error: a short code, and never anything else it may have sent back. */
const errorCode = (v: unknown): string | undefined => (typeof v === 'string' ? (/^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : 'error') : undefined)
const MAX_KEPT = 2000

/** A JSON object, or undefined for anything else. */
const json = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch { return undefined }
}

/**
 * With a proxy set for the process, Node sends every request to the proxy, and the address that
 * was checked here is never the one connected to. Nothing here runs like that: this throws.
 */
export function refuseProxy(env: Record<string, string | undefined>): void {
  if (env.NODE_USE_ENV_PROXY && ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].some((k) => env[k])) {
    throw new Error('colibri http: a proxy is set for this process (NODE_USE_ENV_PROXY with HTTP_PROXY or HTTPS_PROXY), so requests would not go to the addresses that are checked; unset it to run this connector')
  }
}

/** One GET of a small public document, through the guarded sender. */
export type GetDocument = (url: string, o: { maxBytes: number; anyAddress?: boolean }) => Promise<HttpAnswer>

/**
 * What an account's DID document says, read where that kind of DID is read: `did:plc` at the
 * directory, `did:web` at its own host. Undefined for a document that is not the account's.
 * Throws for a DID of a kind that is not read.
 */
export async function readAccount(did: string, o: { plc: string; allowLoopbackHttp: boolean }, get: GetDocument): Promise<AccountFacts | undefined> {
  let res: HttpAnswer
  if (/^did:plc:[a-z2-7]{24}$/.test(did)) res = await get(`${o.plc}/${did}`, { maxBytes: 100_000, anyAddress: true })
  else {
    const url = didWebUrl(did, o.allowLoopbackHttp)
    if (!url) throw new Error('unknown kind')
    res = await get(url, { maxBytes: 100_000 })
  }
  return res.status === 200 ? accountFacts(json(res.text), did) : undefined
}

/** Where a sign-in server takes requests. Every address is at the origin of `issuer`. */
export interface OauthEndpoints {
  issuer: string
  token: string
  revocation?: string
  /** Where a request for consent is pushed before a person is sent to `authorization`. */
  pushed?: string
  /** The page a person opens to give consent. It is never requested from here. */
  authorization?: string
}

/**
 * Where the account server at `pds` has its accounts signed in. The server names who signs its
 * accounts in, by origin; that server's own document must carry that origin as its `issuer`, and
 * every endpoint it names must be at that same origin. One that is named elsewhere is refused,
 * not left out.
 */
export async function oauthEndpoints(pds: string, get: GetDocument): Promise<OauthEndpoints> {
  // The server names who signs its accounts in. Where it does not say, it does so itself.
  const named = await get(`${pds}/.well-known/oauth-protected-resource`, { maxBytes: 100_000 }).catch(() => undefined)
  const servers = named?.status === 200 ? json(named.text)?.authorization_servers : undefined
  const issuer = Array.isArray(servers) && servers.length > 0 ? endpointOrigin(servers[0]) : pds
  if (!issuer) throw new Error('colibri http: the account server names a sign-in server by something other than its origin')
  const meta = await get(`${issuer}/.well-known/oauth-authorization-server`, { maxBytes: 100_000 })
  const m = meta.status === 200 ? json(meta.text) : undefined
  const at = (v: unknown): string | undefined => {
    if (typeof v !== 'string' || /[#@\\\s]/.test(v)) return undefined
    try { const u = new URL(v); return u.origin === issuer && u.username === '' ? u.toString() : undefined } catch { return undefined }
  }
  // The sign-in server's document must be its own, and its endpoints must be at its own origin.
  if (!m || typeof m.issuer !== 'string' || m.issuer.replace(/\/$/, '') !== issuer) throw new Error('colibri http: the sign-in server does not say who it is')
  const token = at(m.token_endpoint)
  if (!token) throw new Error('colibri http: the sign-in server does not say where to sign in')
  const revocation = m.revocation_endpoint === undefined ? undefined : at(m.revocation_endpoint)
  if (m.revocation_endpoint !== undefined && !revocation) throw new Error('colibri http: the sign-in server names a place to end grants that is not its own')
  const pushed = m.pushed_authorization_request_endpoint === undefined ? undefined : at(m.pushed_authorization_request_endpoint)
  const authorization = m.authorization_endpoint === undefined ? undefined : at(m.authorization_endpoint)
  if ((m.pushed_authorization_request_endpoint !== undefined && !pushed) || (m.authorization_endpoint !== undefined && !authorization)) throw new Error('colibri http: the sign-in server names a place to ask for consent that is not its own')
  return { issuer, token, ...(revocation ? { revocation } : {}), ...(pushed ? { pushed } : {}), ...(authorization ? { authorization } : {}) }
}

export function createColibriHttpTransport(opts: ColibriHttpOptions): ColibriTransport {
  const now = opts.now ?? Date.now
  const cap = opts.maxBytes ?? 2_000_000
  const plc = (opts.plcUrl ?? 'https://plc.directory').replace(/\/+$/, '')
  const ttl = opts.resolveTtlMs ?? 300_000
  const failTtl = opts.resolveFailTtlMs ?? 30_000
  const timeoutMs = opts.timeoutMs ?? 30_000
  const allowLoopbackHttp = opts.allowLoopbackHttp === true
  refuseProxy(opts.env ?? process.env)

  // Everything secret. forget() lets go of all of it.
  // One life of the keys. forget() ends it: every request begun in it is given up, and loads and uses no key after.
  let life = new AbortController()
  const over = (mine: AbortController): void => { if (mine.signal.aborted) throw new Error('colibri http: the keys were let go of while a request was under way') }
  let dpop: P256 | undefined
  let credentialKey: P256 | undefined
  const nonces = new Map<string, string>()
  // Nothing secret: what accounts' documents say, look-ups under way, and look-ups that failed lately.
  const accounts = new Map<string, { facts: AccountFacts; at: number }>()
  const failed = new Map<string, number>()
  const looking = new Map<string, Promise<AccountFacts>>()
  let oauth: (OauthEndpoints & { at: number }) | undefined

  type Ask = Omit<HttpAsk, 'maxBytes' | 'allowLoopbackHttp' | 'resolve' | 'timeoutMs'> & { maxBytes?: number }
  const ask = (mine: AbortController, url: string, a: Ask): Promise<HttpAnswer> => httpSend(url, { ...a, signal: a.signal ? AbortSignal.any([mine.signal, a.signal]) : mine.signal, maxBytes: a.maxBytes ?? cap, allowLoopbackHttp, resolve: opts.resolve, timeoutMs })
  const keep = <V>(map: Map<string, V>, key: string, value: V): void => {
    map.delete(key)
    map.set(key, value)
    if (map.size > MAX_KEPT) map.delete(map.keys().next().value as string)
  }

  /** An account's server and key, from its DID document. One look-up at a time for one account; a failure is remembered for a short while. */
  function accountOf(did: string, mine: AbortController, signal?: AbortSignal): Promise<AccountFacts> {
    // One look-up is shared by everyone who asks. Each of them waits for it only as long as their own signal allows.
    const found = lookUp(did, mine)
    if (!signal) return found
    return new Promise<AccountFacts>((resolve, reject) => {
      const gaveUp = (): void => reject(new ColibriNotSent('colibri http: the request was given up'))
      if (signal.aborted) { gaveUp(); return }
      signal.addEventListener('abort', gaveUp, { once: true })
      found.then(resolve, reject).finally(() => signal.removeEventListener('abort', gaveUp))
    })
  }
  function lookUp(did: string, mine: AbortController): Promise<AccountFacts> {
    const had = accounts.get(did)
    if (had && now() - had.at < ttl) return Promise.resolve(had.facts)
    const failedAt = failed.get(did)
    if (failedAt !== undefined && now() - failedAt < failTtl) return Promise.reject(new ColibriNotSent('colibri http: the server of an account could not be found'))
    const under = looking.get(did)
    if (under) return under
    const found = (async (): Promise<AccountFacts> => {
      try {
        const facts = await readAccount(did, { plc, allowLoopbackHttp }, (url, o) => ask(mine, url, { method: 'GET', headers: { accept: 'application/json' }, ...o }))
        if (!facts) throw new Error('no facts')
        keep(accounts, did, { facts, at: now() })
        failed.delete(did)
        return facts
      } catch {
        // A look-up cut short by forget() says nothing about the account.
        if (!mine.signal.aborted) keep(failed, did, now())
        // Nothing was sent to the account's own server: its address is not even known.
        throw new ColibriNotSent('colibri http: the server of an account could not be found')
      } finally {
        looking.delete(did)
      }
    })()
    looking.set(did, found)
    return found
  }

  /** Where this account's server takes sign-ins and ends grants. Both must be at the origin of whoever signs its accounts in. */
  async function endpoints(mine: AbortController, signal?: AbortSignal): Promise<OauthEndpoints> {
    if (oauth && now() - oauth.at < ttl) return oauth
    const { pds } = await accountOf(opts.did, mine, signal)
    oauth = { ...(await oauthEndpoints(pds, (url, o) => ask(mine, url, { method: 'GET', signal, ...o }))), at: now() }
    return oauth
  }

  /** The key the grant is bound to, for a request of this life of the keys. After forget() it is neither loaded nor handed out. */
  async function key(mine: AbortController): Promise<P256> {
    over(mine)
    if (dpop) return dpop
    let loaded: P256
    try { loaded = p256From(createPrivateKey({ key: await opts.loadDpopKey(), format: 'jwk' })) } catch { throw new Error('colibri http: the key the grant is bound to could not be loaded') }
    over(mine)
    dpop = loaded
    return loaded
  }

  /** A request with a key proof. A server that asks for its nonce in the proof is asked once more, with it. */
  async function proven(mine: AbortController, k: P256, url: string, a: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal?: AbortSignal; maxBytes?: number; accessToken?: string }): Promise<HttpAnswer> {
    const origin = new URL(url).origin
    for (let attempt = 0; ; attempt++) {
      over(mine)
      const proof = dpopProof(k, a.method, url, { nonce: nonces.get(origin), accessToken: a.accessToken, now: now() })
      const res = await ask(mine, url, { method: a.method, headers: { ...a.headers, DPoP: proof, ...(a.accessToken ? { authorization: `DPoP ${a.accessToken}` } : {}) }, body: a.body, signal: a.signal, maxBytes: a.maxBytes })
      const nonce = res.headers['dpop-nonce']
      const fresh = typeof nonce === 'string' && nonce.length <= 512 && nonce !== nonces.get(origin)
      if (fresh) keep(nonces, origin, nonce as string)
      const wants = (res.status === 400 || res.status === 401) && /use_dpop_nonce/.test(`${res.text.slice(0, 2000)}${String(res.headers['www-authenticate'] ?? '')}`)
      // A request turned away for its nonce was not acted on. It is sent once more, with the nonce.
      if (attempt === 0 && fresh && wants) continue
      return res
    }
  }
  const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString()
  /** What has to be known before a grant can be sent anywhere. A failure here means the grant was not sent. */
  async function ready(mine: AbortController, signal?: AbortSignal): Promise<{ at: OauthEndpoints; k: P256 }> {
    try {
      return { at: await endpoints(mine, signal), k: await key(mine) }
    } catch (err) {
      throw new ColibriNotSent(err instanceof Error ? err.message : 'colibri http: the sign-in server could not be found')
    }
  }

  return {
    async refresh(refreshToken, o): Promise<Grant> {
      const mine = life
      const { at, k } = await ready(mine, o?.signal)
      const res = await proven(mine, k, at.token, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: opts.clientId }), signal: o?.signal, maxBytes: o?.maxBytes,
      })
      const b = json(res.text)
      if (res.status >= 200 && res.status < 300) {
        if (!b || typeof b.access_token !== 'string' || typeof b.refresh_token !== 'string' || typeof b.sub !== 'string') throw new Error('colibri http: the sign-in answer is not a session')
        const lasts = Number(b.expires_in)
        return {
          ok: true, tokenType: String(b.token_type ?? ''), accessToken: b.access_token, refreshToken: b.refresh_token,
          // A server that does not say how long the session lasts is taken to mean five minutes, never none.
          scope: String(b.scope ?? ''), sub: b.sub, expiresInSec: Number.isFinite(lasts) && lasts > 0 ? lasts : 300,
        }
      }
      // A plain no from the server. Anything else is a server that is failing, and is not an answer.
      const code = errorCode(b?.error)
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 425 && res.status !== 429 && code) return { ok: false, error: code }
      throw new Error(`colibri http: the sign-in was not answered (status ${res.status})`)
    },

    async revokeGrant(refreshToken, o): Promise<void> {
      const mine = life
      const { at, k } = await ready(mine, o?.signal)
      if (!at.revocation) throw new Error('colibri http: the account server has no way to end a grant')
      const res = await proven(mine, k, at.revocation, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({ token: refreshToken, client_id: opts.clientId }), signal: o?.signal, maxBytes: o?.maxBytes,
      })
      if (res.status < 200 || res.status >= 300) throw new Error(`colibri http: the grant was not ended (status ${res.status})`)
    },

    credentialKey(): string {
      credentialKey ??= newP256()
      return credentialKey.didKey
    },

    async xrpc(req: XrpcRequest): Promise<XrpcResponse> {
      if (!/^[a-zA-Z0-9.-]{1,200}$/.test(req.nsid)) throw new ColibriNotSent('colibri http: a method name that is not one')
      const mine = life
      const host = await accountOf(req.host, mine, req.signal)
      over(mine)
      const u = new URL(`${host.pds}/xrpc/${req.nsid}`)
      for (const [k, v] of Object.entries(req.params ?? {})) if (v !== undefined) u.searchParams.set(k, v)
      const url = u.toString()
      const body = req.body !== undefined ? JSON.stringify(req.body) : undefined
      const headers: Record<string, string> = { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }
      let res: HttpAnswer
      /** For a read of a repo's ops: what the answer's commit code is checked with. */
      let check: { keyShare: string; secret: Buffer; repo: string; space: string } | undefined
      if (req.auth.kind === 'session') {
        res = await proven(mine, await key(mine), url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes, accessToken: req.auth.accessToken })
      } else if (req.auth.kind === 'credential') {
        if (!credentialKey) throw new ColibriNotSent('colibri http: no key in hand for this credential')
        Object.assign(headers, credentialHeaders(credentialKey, req.auth.credential, req.auth.audience))
        if (req.nsid === 'com.atproto.space.listRepoOps' || req.nsid === 'com.atproto.space.getLatestCommit') {
          const repo = req.params?.repo; const space = req.params?.space
          if (typeof repo !== 'string' || typeof space !== 'string') throw new ColibriNotSent('colibri http: a read of a repo that names no repo')
          // The repo vouches for its commit under a secret agreed with its own key, for this request alone.
          const kem = (repo === req.host ? host : await accountOf(repo, mine, req.signal)).kem
          over(mine)
          let share: { keyShare: string; secret: Buffer }
          try {
            if (!kem) throw new Error('no key')
            share = encapsulate(kem)
          } catch { throw new ColibriNoKey('colibri http: an account with no key to vouch for its repo') }
          check = { ...share, repo, space }
          headers['accept-signature'] = macRequest(share.keyShare)
        }
        res = await ask(mine, url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes })
      } else {
        res = await ask(mine, url, { method: req.method, headers, body, signal: req.signal, maxBytes: req.maxBytes })
      }
      const b = json(res.text)
      const ok = res.status >= 200 && res.status < 300
      // A yes is a JSON object, or it is not an answer at all.
      if (ok && !b) throw new Error('colibri http: an answer that is not what the method gives')
      if (ok && check) {
        // The commit in the answer must be the one the code vouches for, part by part.
        const commit = commitFromAnswer(res.headers, check)
        const said = (b as Record<string, unknown>).commit as { ver?: unknown; repo?: unknown; space?: unknown; rev?: unknown; data?: { $bytes?: unknown } } | undefined
        const data = typeof said?.data?.$bytes === 'string' ? Buffer.from(said.data.$bytes, 'base64') : undefined
        if (!said || said.ver !== commit.ver || said.repo !== commit.repo || said.space !== commit.space || said.rev !== commit.rev || !data || !data.equals(commit.data)) throw new Error('colibri http: the commit in an answer is not the one its code vouches for')
      }
      const code = ok ? undefined : errorCode(b?.error)
      return { ok, status: res.status, ...(code ? { error: code } : {}), body: b ?? {} }
    },

    forget(): void {
      // Whatever is under way is given up here, and can neither load a key nor use one.
      life.abort()
      life = new AbortController()
      dpop = undefined
      credentialKey = undefined
      nonces.clear()
    },
  }
}
