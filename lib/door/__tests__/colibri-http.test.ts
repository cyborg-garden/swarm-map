// @vitest-environment node
//
// The Colibri HTTP transport's own parts: keys, proofs, signed headers, server
// lookup, and the limits it keeps at the socket. The only server here is one
// this file starts on 127.0.0.1, on a port the system picks, and stops again.
import { createPublicKey, verify } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { base58, commitMacRequest, createColibriHttpTransport, credentialHeaders, dpopProof, httpSend, newP256, pdsOf } from '../connectors/colibri-http.ts'

const servers: http.Server[] = []
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)) } })
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler)
  servers.push(s)
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
const part = (jwt: string, i: number): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString())

describe('Colibri HTTP transport: keys and proofs', () => {
  it('writes a key as a did:key of the P-256 kind', () => {
    expect(base58(Buffer.from('hello world'))).toBe('StV1DL6CwTryKyV')
    expect(base58(Buffer.from([0, 0, 1]))).toBe('112')
    const k = newP256()
    expect(k.didKey).toMatch(/^did:key:zDn[1-9A-HJ-NP-Za-km-z]{40,50}$/)
    expect(Object.keys(k.jwk).sort()).toEqual(['crv', 'kty', 'x', 'y'])
  })

  it('makes a proof bound to the method, the address without its query, the nonce and the token, signed with the key', () => {
    const k = newP256()
    const proof = dpopProof(k, 'POST', 'https://pds.example/xrpc/a.b?x=1', { nonce: 'n1', accessToken: 'tok', now: 1_700_000_000_000 })
    expect(part(proof, 0)).toEqual({ alg: 'ES256', typ: 'dpop+jwt', jwk: k.jwk })
    expect(part(proof, 1)).toMatchObject({ htm: 'POST', htu: 'https://pds.example/xrpc/a.b', iat: 1_700_000_000, nonce: 'n1' })
    expect(typeof part(proof, 1).ath).toBe('string')
    expect(JSON.stringify(part(proof, 0))).not.toContain('"d"')
    const [h, p, sig] = proof.split('.')
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true)
  })

  it('signs a credential together with who it is shown to', () => {
    const k = newP256()
    const h = credentialHeaders(k, 'cred.jwt', 'did:plc:alice')
    expect(h.authorization).toBe('Atproto-Space-Credential cred.jwt')
    expect(h['signature-input']).toBe('sig=("authorization" "atproto-space-audience");tag="atproto-space-credential"')
    const base = `"authorization": Atproto-Space-Credential cred.jwt\n"atproto-space-audience": did:plc:alice\n"@signature-params": ("authorization" "atproto-space-audience");tag="atproto-space-credential"`
    const sig = Buffer.from(/^sig=:(.*):$/.exec(h.signature)?.[1] ?? '', 'base64')
    expect(sig).toHaveLength(64)
    expect(verify('sha256', Buffer.from(base), { key: createPublicKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig)).toBe(true)
    // Shown to someone else, the same signature does not hold.
    expect(verify('sha256', Buffer.from(base.replace('alice', 'bob')), { key: createPublicKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig)).toBe(false)
    expect(commitMacRequest('did:key:zDnShare')).toBe('mac=("atproto-space-commit";sf);keyid="did:key:zDnShare";tag="atproto-space-commit"')
  })

  it('finds an account\'s server in its DID document, and nothing in a document without one', () => {
    expect(pdsOf({ service: [{ id: '#other', serviceEndpoint: 'https://x' }, { id: 'did:plc:a#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example/' }] })).toBe('https://pds.example')
    expect(pdsOf({ service: [{ id: '#atproto_pds', serviceEndpoint: 5 }] })).toBeUndefined()
    expect(pdsOf(null)).toBeUndefined()
  })
})

describe('Colibri HTTP transport: limits at the socket', () => {
  it('sends nothing in the clear, except to this machine when that is asked for', async () => {
    await expect(httpSend('http://example.invalid/x', { method: 'GET', maxBytes: 10 })).rejects.toThrow('refusing to send a request in the clear')
    await expect(httpSend('http://example.invalid/x', { method: 'GET', maxBytes: 10, allowLoopbackHttp: true })).rejects.toThrow('refusing to send a request in the clear')
    const base = await serve((_, res) => res.end('ok'))
    await expect(httpSend(`${base}/x`, { method: 'GET', maxBytes: 10 })).rejects.toThrow('refusing to send a request in the clear')
    expect((await httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true })).text).toBe('ok')
  })

  it('stops reading the moment an answer is longer than the caller takes, with or without a declared length', async () => {
    let written = 0
    const base = await serve((req, res) => {
      if (req.url === '/declared') { res.setHeader('content-length', String(5_000_000)); res.flushHeaders(); return }
      // An endless answer, a chunk at a time, for as long as the other side keeps reading.
      const more = (): void => { if (res.destroyed) return; written += 65_536; res.write(Buffer.alloc(65_536, 97), () => setImmediate(more)) }
      more()
    })
    await expect(httpSend(`${base}/declared`, { method: 'GET', maxBytes: 1000, allowLoopbackHttp: true })).rejects.toThrow('the answer is longer than the caller takes')
    await expect(httpSend(`${base}/endless`, { method: 'GET', maxBytes: 100_000, allowLoopbackHttp: true })).rejects.toThrow('the answer is longer than the caller takes')
    await new Promise((r) => setTimeout(r, 50))
    const after = written
    await new Promise((r) => setTimeout(r, 50))
    // The server stopped being read: it wrote a little past the limit, and then no more.
    expect(written).toBe(after)
    expect(written).toBeLessThan(5_000_000)
  })

  it('gives a request up when its signal says so', async () => {
    const base = await serve(() => { /* never answers */ })
    const ac = new AbortController()
    const asked = httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true, signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    await expect(asked).rejects.toThrow('the request was given up')
  })

  it('looks an account up in the directory, signs a credential read, and keeps secrets out of what it throws', async () => {
    const seen: http.IncomingHttpHeaders[] = []
    let base = ''
    base = await serve((req, res) => {
      if (decodeURIComponent(req.url ?? '').startsWith('/did:plc:alice')) { res.end(JSON.stringify({ service: [{ id: '#atproto_pds', serviceEndpoint: base }] })); return }
      if (req.url?.startsWith('/xrpc/com.atproto.space.listRepoOps')) { seen.push(req.headers); res.end(JSON.stringify({ ops: [] })); return }
      res.statusCode = 404; res.end('{}')
    })
    const t = createColibriHttpTransport({ did: 'did:plc:agent', clientId: 'c', loadDpopKey: () => { throw new Error('not asked for here') }, plcUrl: base, allowLoopbackHttp: true })
    await expect(t.xrpc({ host: 'did:plc:alice', method: 'GET', nsid: 'com.atproto.space.listRepoOps', auth: { kind: 'credential', credential: 'SECRET-CREDENTIAL', audience: 'did:plc:alice' } })).rejects.toThrow('colibri http: no key in hand for this credential')
    const key = t.credentialKey()
    const res = await t.xrpc({ host: 'did:plc:alice', method: 'GET', nsid: 'com.atproto.space.listRepoOps', params: { space: 's', repo: 'did:plc:alice', since: undefined }, auth: { kind: 'credential', credential: 'SECRET-CREDENTIAL', audience: 'did:plc:alice' } })
    expect(res).toEqual({ ok: true, status: 200, body: { ops: [] } })
    expect(seen[0].authorization).toBe('Atproto-Space-Credential SECRET-CREDENTIAL')
    expect(seen[0]['atproto-space-audience']).toBe('did:plc:alice')
    expect(seen[0]['accept-signature']).toMatch(/^mac=\("atproto-space-commit";sf\);keyid="did:key:zDn/)
    expect(seen[0]['accept-signature']).not.toContain(key)
    // An account with no server on record: the error names neither the credential nor the account's secrets.
    const err = await t.xrpc({ host: 'did:plc:nobody', method: 'GET', nsid: 'x.y', auth: { kind: 'credential', credential: 'SECRET-CREDENTIAL', audience: 'a' } }).catch((e: Error) => e.message)
    expect(err).toBe('colibri http: the server of an account could not be found')
    t.forget()
    await expect(t.xrpc({ host: 'did:plc:alice', method: 'GET', nsid: 'com.atproto.space.listRepoOps', auth: { kind: 'credential', credential: 'x', audience: 'did:plc:alice' } })).rejects.toThrow('no key in hand')
  })
})
