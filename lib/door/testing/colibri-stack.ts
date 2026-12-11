// Set-up helpers for the opt-in test that runs the Colibri connector against a
// local AT Protocol stack: a PLC directory and reference servers on this
// machine. Nothing here is used by the connector or by the default test suite.
//
// It makes throwaway accounts, a channel-like space and a members space, and
// obtains a room-scoped grant for the agent with no browser: it drives the
// server's own sign-in and consent API the way its page would. That last part
// is test set-up only. A real agent's grant comes from a person's consent.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dpopProof, httpSend, newP256, type HttpAnswer, type P256 } from '../connectors/colibri-http.ts'
import { MEMBER, MEMBERS_SPACE_TYPE, MESSAGE, REACTION } from '../connectors/colibri.ts'

export const CHANNEL_TYPE = 'social.colibri.beta.channel.text'
/** The members space's other collections, which the connector never reads. */
export const MEMBERS_ROLE = 'social.colibri.beta.role'
export const MEMBERS_LABEL = 'social.colibri.beta.label'

export interface StackNet { plc: string; garden: { url: string }; outside: { url: string }; adminAuth: string; lexiconAuthority: string }
export interface StackAccount { did: string; handle: string; password: string; pds: string; accessJwt: string }
export interface StackAnswer { ok: boolean; status: number; error?: string; body: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any

/** The stack's connection facts, from the file its start script writes. Only this machine is ever accepted. */
export function loadStackNet(path: string): StackNet {
  const net = JSON.parse(readFileSync(path, 'utf8')) as StackNet
  for (const url of [net.plc, net.garden.url, net.outside.url]) {
    const host = new URL(url).hostname
    if (host !== 'localhost' && host !== '127.0.0.1') throw new Error('colibri stack: REFUSING TO RUN: the stack is not on this machine')
  }
  return net
}

const b64u = (b: Buffer): string => b.toString('base64url')
const send = (url: string, method: 'GET' | 'POST', headers: Record<string, string>, body?: string): Promise<HttpAnswer> =>
  httpSend(url, { method, headers, body, maxBytes: 5_000_000, allowLoopbackHttp: true })
const parsed = (res: HttpAnswer): StackAnswer => {
  let body: Record<string, unknown> = {}
  try { body = res.text ? JSON.parse(res.text) : {} } catch { /* not JSON */ }
  const ok = res.status >= 200 && res.status < 300
  return { ok, status: res.status, ...(typeof body.error === 'string' ? { error: body.error } : {}), body }
}

/** One XRPC call with plain headers. Never throws on a refusal. */
export async function stackCall(base: string, method: 'GET' | 'POST', nsid: string, input: Record<string, unknown> | undefined, headers: Record<string, string> = {}): Promise<StackAnswer> {
  const u = new URL(`${base}/xrpc/${nsid}`)
  if (method === 'GET') for (const [k, v] of Object.entries(input ?? {})) if (v !== undefined) u.searchParams.set(k, String(v))
  const body = method === 'POST' && input !== undefined ? JSON.stringify(input) : undefined
  return parsed(await send(u.toString(), method, { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body))
}
const must = (r: StackAnswer, what: string): StackAnswer => {
  if (!r.ok) throw new Error(`colibri stack: ${what} failed (status ${r.status} ${r.error ?? ''})`)
  return r
}
export const bearer = (a: StackAccount): Record<string, string> => ({ authorization: `Bearer ${a.accessJwt}` })

export async function mintAccount(net: StackNet, name: string, where: 'garden' | 'outside' = 'garden'): Promise<StackAccount> {
  const pds = net[where].url
  const inviteCode = where === 'garden' ? must(await stackCall(pds, 'POST', 'com.atproto.server.createInviteCode', { useCount: 1 }, { authorization: net.adminAuth }), 'createInviteCode').body.code : undefined
  const password = randomBytes(12).toString('hex')
  const handle = `${name}${randomBytes(3).toString('hex')}${where === 'garden' ? '.test' : '.test2'}`
  const r = must(await stackCall(pds, 'POST', 'com.atproto.server.createAccount', { handle, email: `${name}${randomBytes(3).toString('hex')}@example.test`, password, inviteCode }), 'createAccount')
  return { did: r.body.did, handle: r.body.handle, password, pds, accessJwt: r.body.accessJwt }
}

/**
 * Publish the space types the connector reads, so the server will grant a scope that names them.
 * With `lexiconDir`, the folder of Colibri's own published lexicons (the `lexicons` folder of its
 * lexicon package), the documents published are Colibri's, unchanged: the two space types, and the
 * message and reaction records. Without it, two small stand-ins for the space types are published.
 * The members stand-in declares the three collections Colibri's own does, so a scope that names
 * none of them is written out by the server as it would be for Colibri's.
 */
export async function publishLexicons(net: StackNet, lexiconPassword: string, lexiconDir?: string): Promise<void> {
  const s = must(await stackCall(net.garden.url, 'POST', 'com.atproto.server.createSession', { identifier: net.lexiconAuthority, password: lexiconPassword }), 'lexicon sign-in')
  const own = (name: string): { id: string } => JSON.parse(readFileSync(join(lexiconDir as string, 'social/colibri/beta', name), 'utf8'))
  const docs: { id: string; [k: string]: unknown }[] = lexiconDir ? ['channel/text.json', 'community/members.json', 'message.json', 'reaction.json'].map(own) : [
    { lexicon: 1, id: CHANNEL_TYPE, defs: { main: { type: 'space', key: 'any', title: 'Text channel', description: 'A text channel, for a local test.', collections: [MESSAGE, REACTION] } } },
    { lexicon: 1, id: MEMBERS_SPACE_TYPE, defs: { main: { type: 'space', key: 'any', title: 'Community members', description: 'Member records, roles and labels, for a local test.', collections: [MEMBER, MEMBERS_ROLE, MEMBERS_LABEL] } } },
  ]
  for (const doc of docs) {
    must(await stackCall(net.garden.url, 'POST', 'com.atproto.repo.putRecord', {
      repo: s.body.did, collection: 'com.atproto.lexicon.schema', rkey: doc.id, validate: false, record: { $type: 'com.atproto.lexicon.schema', ...doc },
    }, { authorization: `Bearer ${s.body.accessJwt}` }), `publish ${doc.id}`)
  }
}

export async function createSpace(org: StackAccount, spaceType: string, skey: string): Promise<string> {
  const r = await stackCall(org.pds, 'POST', 'com.atproto.space.createSpace', { spaceType, skey, policy: { $type: 'com.atproto.memberspace.policy' } }, bearer(org))
  if (!r.ok && r.error !== 'SpaceAlreadyExists') must(r, 'createSpace')
  return `at:space/${org.did}/${spaceType}/${skey}`
}
export const putMembers = async (org: StackAccount, space: string, members: { did: string; read: boolean; write: boolean }[]): Promise<void> => {
  must(await stackCall(org.pds, 'POST', 'com.atproto.memberspace.putMembers', { space, members }, bearer(org)), 'putMembers')
}
export const removeMembers = async (org: StackAccount, space: string, dids: string[]): Promise<void> => {
  must(await stackCall(org.pds, 'POST', 'com.atproto.memberspace.removeMembers', { space, dids }, bearer(org)), 'removeMembers')
}
/** Write one record into `a`'s own repo in a space, under its password session. */
export const writeRecord = (a: StackAccount, space: string, collection: string, record: Record<string, unknown>, rkey?: string): Promise<StackAnswer> =>
  stackCall(a.pds, 'POST', 'com.atproto.space.createRecord', { space, repo: a.did, collection, ...(rkey ? { rkey } : {}), record: { $type: collection, ...record } }, bearer(a))

class Jar {
  cookies = new Map<string, string>()
  take(res: HttpAnswer): void {
    for (const c of res.headers['set-cookie'] ?? []) {
      const pair = c.split(';')[0]
      const i = pair.indexOf('=')
      const k = pair.slice(0, i).trim(); const v = pair.slice(i + 1)
      if (v === '' || /max-age=0|expires=thu, 01 jan 1970/i.test(c)) this.cookies.delete(k)
      else this.cookies.set(k, v)
    }
  }
  header(): string { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }
}

export interface HeadlessGrant { refreshToken: string; scope: string; did: string; clientId: string; dpop: P256 }

/**
 * Say yes at a consent page as `account`, with no browser: the page for its cookies, sign-in, then
 * consent, then the server's hop to the client. Hands back the address a browser would end on.
 * Test set-up only.
 */
export async function headlessApprove(issuer: string, account: StackAccount, authorizeUrl: string): Promise<string> {
  const jar = new Jar()
  const page = await send(authorizeUrl, 'GET', { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' })
  jar.take(page)
  if (page.status !== 200) throw new Error(`colibri stack: the authorize page answered ${page.status}`)
  const api = async (path: string, body: Record<string, unknown>, token?: string): Promise<StackAnswer> => {
    const res = await send(`${issuer}/@atproto/oauth-provider/~api${path}`, 'POST', {
      'content-type': 'application/json', cookie: jar.header(), 'x-csrf-token': jar.cookies.get('csrf-token') ?? '', origin: issuer, referer: authorizeUrl,
      'sec-fetch-mode': 'same-origin', 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty', ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, JSON.stringify(body))
    jar.take(res)
    return parsed(res)
  }
  const signIn = must(await api('/sign-in', { locale: 'en', identifier: account.handle, password: account.password, remember: false }), 'sign-in')
  const consent = must(await api('/consent', { did: signIn.body.account.did }, signIn.body.ephemeralToken), 'consent')
  // The server's own page then sends the browser on to where the client asked, in the way it asked.
  const hop = await send(String(consent.body.url), 'GET', {
    accept: 'text/html', cookie: jar.header(), origin: issuer, referer: authorizeUrl, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin',
  })
  const on = hop.headers.location
  if (hop.status < 300 || hop.status >= 400 || typeof on !== 'string') throw new Error(`colibri stack: the server did not send the browser on (status ${hop.status})`)
  return on
}

/**
 * A grant for `account` with exactly `scope`, with no browser and no person: pushed request, the
 * authorize page for its cookies, sign-in, consent, then the code for tokens. Test set-up only.
 */
export async function headlessGrant(issuer: string, account: StackAccount, scope: string): Promise<HeadlessGrant> {
  const redirectUri = 'http://127.0.0.1:47611/callback' // never listened on: the code comes back in JSON
  const clientId = `http://localhost?redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}`
  const dpop = newP256()
  const nonces = new Map<string, string>()
  const proven = async (url: string, fields: Record<string, string>): Promise<StackAnswer> => {
    for (let attempt = 0; ; attempt++) {
      const res = await send(url, 'POST', { 'content-type': 'application/x-www-form-urlencoded', DPoP: dpopProof(dpop, 'POST', url, { nonce: nonces.get(url) }) }, new URLSearchParams(fields).toString())
      const nonce = res.headers['dpop-nonce']
      if (typeof nonce === 'string') nonces.set(url, nonce)
      if (attempt === 0 && (res.status === 400 || res.status === 401) && /use_dpop_nonce/.test(res.text)) continue
      return parsed(res)
    }
  }
  const meta = parsed(await send(`${issuer}/.well-known/oauth-authorization-server`, 'GET', {})).body
  const verifier = b64u(randomBytes(32))
  const par = must(await proven(meta.pushed_authorization_request_endpoint, {
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: b64u(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256', state: b64u(randomBytes(8)), scope, login_hint: account.handle,
  }), 'pushed authorization request')
  const authorizeUrl = `${meta.authorization_endpoint}?client_id=${encodeURIComponent(clientId)}&request_uri=${encodeURIComponent(par.body.request_uri)}`
  const back = new URL(await headlessApprove(issuer, account, authorizeUrl))
  const code = back.searchParams.get('code') ?? new URLSearchParams(back.hash.slice(1)).get('code')
  if (!code) throw new Error('colibri stack: consent gave no code')
  const tokens = must(await proven(meta.token_endpoint, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }), 'token exchange')
  return { refreshToken: tokens.body.refresh_token, scope: tokens.body.scope, did: tokens.body.sub, clientId, dpop }
}
