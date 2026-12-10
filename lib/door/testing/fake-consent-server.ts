// A sign-in server for the consent tests: a DID directory, an account server
// and its authorization server in one, on 127.0.0.1 on a port the system
// picks. It issues made-up grants to whoever follows the steps, and keeps a
// record of everything it was sent. Nothing here is used outside tests.
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export const FAKE_AGENT = 'did:plc:agntagntagntagntagntagnt'
export const FAKE_ORG = 'did:plc:orgoorgoorgoorgoorgoorgo'
export const FAKE_ROOM = `at:space/${FAKE_ORG}/social.colibri.beta.channel.text/garden`

export interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
type Route = (req: Seen, res: http.ServerResponse) => void

export interface ConsentServer {
  base: string
  seen: Seen[]
  /** Answers that replace the built-in ones, by the start of the path. First match wins. */
  routes: [string, Route][]
  /** What the token endpoint answers with, over its defaults. */
  tokenAnswer: Record<string, unknown>
  /** When set, the token endpoint answers only once this has settled. */
  tokenGate?: Promise<void>
  /** What the server's own document says, over its defaults. */
  metadata: Record<string, unknown>
  /** The fields of each pushed request, newest last. */
  pushed: Record<string, string>[]
  /** Every grant issued, newest last, and every token it was told to end. */
  issued: string[]
  revoked: string[]
  count(prefix: string): number
  /**
   * What a browser would be sent back to after a person said yes at `authorizeUrl`: the redirect
   * address with a code, the request's state and the server's own name. `over` changes or drops
   * (with `null`) a part of it.
   */
  approve(authorizeUrl: string, over?: Record<string, string | null>): string
  close(): Promise<void>
}

export const answerJson = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

export async function startConsentServer(): Promise<ConsentServer> {
  const byRequestUri = new Map<string, Record<string, string>>()
  const byCode = new Map<string, Record<string, string>>()
  let n = 0
  const w: ConsentServer = {
    base: '', seen: [], routes: [], tokenAnswer: {}, metadata: {}, pushed: [], issued: [], revoked: [],
    count: (prefix) => w.seen.filter((s) => s.url.startsWith(prefix)).length,
    approve(authorizeUrl, over = {}) {
      const u = new URL(authorizeUrl)
      const asked = byRequestUri.get(u.searchParams.get('request_uri') ?? '')
      if (!asked || u.searchParams.get('client_id') !== asked.client_id) throw new Error('fake consent server: no such request')
      const code = `CODE-${++n}`
      byCode.set(code, asked)
      const back = new URL(asked.redirect_uri)
      for (const [k, v] of Object.entries({ code, state: asked.state, iss: w.base, ...over })) if (v !== null) back.searchParams.set(k, v)
      return back.toString()
    },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const url = decodeURIComponent(req.url ?? '')
      const seen = { method: req.method ?? '', url, headers: req.headers, body }
      w.seen.push(seen)
      for (const [prefix, answer] of w.routes) if (url.startsWith(prefix)) { answer(seen, res); return }
      const form = Object.fromEntries(new URLSearchParams(body))
      if (url === `/${FAKE_AGENT}`) return answerJson(res, 200, { id: FAKE_AGENT, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }] })
      if (url === '/.well-known/oauth-protected-resource') return answerJson(res, 200, { authorization_servers: [w.base] })
      if (url === '/.well-known/oauth-authorization-server') {
        return answerJson(res, 200, {
          issuer: w.base, token_endpoint: `${w.base}/oauth/token`, revocation_endpoint: `${w.base}/oauth/revoke`,
          pushed_authorization_request_endpoint: `${w.base}/oauth/par`, authorization_endpoint: `${w.base}/oauth/authorize`, ...w.metadata,
        })
      }
      if (url === '/oauth/par') {
        if (!req.headers.dpop) return answerJson(res, 400, { error: 'invalid_dpop_proof' })
        const requestUri = `urn:ietf:params:oauth:request_uri:req-${++n}`
        byRequestUri.set(requestUri, form)
        w.pushed.push(form)
        return answerJson(res, 201, { request_uri: requestUri, expires_in: 300 })
      }
      if (url === '/oauth/token') {
        const asked = byCode.get(form.code ?? '')
        const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url')
        if (form.grant_type !== 'authorization_code' || !req.headers.dpop || !asked || asked.code_challenge !== challenge || asked.redirect_uri !== form.redirect_uri || asked.client_id !== form.client_id) {
          return answerJson(res, 400, { error: 'invalid_grant' })
        }
        byCode.delete(form.code)
        const answer = { access_token: `ACCESS-FAKE-${++n}`, refresh_token: `GRANT-FAKE-${++n}`, token_type: 'DPoP', scope: asked.scope, sub: FAKE_AGENT, expires_in: 120, ...w.tokenAnswer }
        if (typeof answer.refresh_token === 'string') w.issued.push(answer.refresh_token)
        void (w.tokenGate ?? Promise.resolve()).then(() => answerJson(res, 200, answer))
        return
      }
      if (url === '/oauth/revoke') {
        if (!req.headers.dpop) return answerJson(res, 400, { error: 'invalid_dpop_proof' })
        w.revoked.push(form.token)
        return answerJson(res, 200, {})
      }
      answerJson(res, 404, { error: 'NotFound' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  w.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return w
}

/** Open an address the way a browser would, and hand back the status and the page. */
export function browse(url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
    }).on('error', reject)
  })
}
