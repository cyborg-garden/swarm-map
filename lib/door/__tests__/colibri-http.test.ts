// @vitest-environment node
//
// The Colibri HTTP transport: where it will and will not send a request, its
// keys and proofs, sign-in and its discovery, ending a grant, account look-up,
// checked reads, and the limits it keeps at the socket. The only servers here
// are ones this file starts on 127.0.0.1, on ports the system picks, and stops.
import { createECDH, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { accountFacts, addressKind, SPECIAL_V4, SPECIAL_V6, createColibriHttpTransport, credentialHeaders, didWebUrl, dpopProof, endpointOrigin, httpSend, LOOKUPS_AT_ONCE, nameResolver, newP256, type Resolver } from '../connectors/colibri-http.ts'
import { ColibriNoKey, ColibriNotSent, type ColibriTransport } from '../connectors/colibri.ts'
import { commitMacHeaders, decapsulate, p256DidKey, SetHash } from '../connectors/colibri-verify.ts'

const servers: http.Server[] = []
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)) } })
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler)
  servers.push(s)
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
const part = (jwt: string, i: number): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString())
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const thrown = async (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('it went through') }, (e: Error) => e)
const bodyOf = (req: http.IncomingMessage): Promise<string> => new Promise((resolve) => { let t = ''; req.on('data', (c) => { t += c }); req.on('end', () => resolve(t)) })

describe('Colibri HTTP transport: where a request may go', () => {
  it('tells public addresses from this machine and from every range a request must not reach', () => {
    const table: [string, 'public' | 'loopback' | 'blocked'][] = [
      // Two well-known public resolvers stand for every public address, one of each family.
      ['8.8.8.8', 'public'], ['2001:4860:4860::8888', 'public'],
      ['127.0.0.1', 'loopback'], ['127.255.255.254', 'loopback'], ['::1', 'loopback'], ['0:0:0:0:0:0:0:1', 'loopback'], ['::ffff:127.0.0.1', 'loopback'], ['::ffff:7f00:1', 'loopback'],
      ['0.0.0.0', 'blocked'], ['0.1.2.3', 'blocked'], ['10.0.0.1', 'blocked'], ['10.255.255.255', 'blocked'], ['100.64.0.1', 'blocked'], ['100.127.255.255', 'blocked'],
      ['169.254.169.254', 'blocked'], ['172.16.0.1', 'blocked'], ['172.31.255.255', 'blocked'], ['192.168.1.1', 'blocked'], ['192.0.0.1', 'blocked'], ['192.0.2.1', 'blocked'],
      ['192.88.99.1', 'blocked'], ['198.18.0.1', 'blocked'], ['198.51.100.1', 'blocked'], ['203.0.113.1', 'blocked'],
      ['224.0.0.1', 'blocked'], ['239.255.255.255', 'blocked'], ['240.0.0.1', 'blocked'], ['255.255.255.255', 'blocked'],
      ['::', 'blocked'], ['::ffff:10.0.0.1', 'blocked'], ['::ffff:a00:1', 'blocked'], ['::ffff:169.254.169.254', 'blocked'], ['::ffff:0.0.0.0', 'blocked'], ['::10.0.0.1', 'blocked'], ['::127.0.0.1', 'blocked'],
      ['64:ff9b::10.0.0.1', 'blocked'], ['64:ff9b::7f00:1', 'blocked'], ['64:ff9b::8.8.8.8', 'public'], ['::ffff:8.8.8.8', 'public'],
      ['fc00::1', 'blocked'], ['fd12:3456:789a::1', 'blocked'], ['fe80::1', 'blocked'], ['febf::1', 'blocked'], ['fec0::1', 'blocked'], ['ff02::1', 'blocked'], ['ff0e::1', 'blocked'],
      ['2001:db8::1', 'blocked'], ['2001:0:1::1', 'blocked'], ['2002:a00:1::1', 'blocked'], ['2002:7f00:1::1', 'blocked'], ['2002:808:808::1', 'blocked'],
      ['64:ff9b:1::a00:1', 'blocked'], ['64:ff9b:1::808:808', 'blocked'], ['::ffff:0:10.0.0.1', 'blocked'], ['::ffff:0:808:808', 'blocked'], ['100::1', 'blocked'], ['2001:2::1', 'blocked'], ['2001:20::1', 'blocked'],
      ['3fff::1', 'blocked'], ['3fff:fff:ffff::1', 'blocked'], ['5f00::1', 'blocked'], ['4000::1', 'blocked'], ['1::1', 'blocked'], ['e000::1', 'blocked'], ['2001:200::1', 'public'], ['3ffe::1', 'public'], ['4000::', 'blocked'],
      ['192.31.196.1', 'blocked'], ['192.52.193.1', 'blocked'], ['192.175.48.1', 'blocked'],
      ['fe80::1%eth0', 'blocked'], ['not an address', 'blocked'], ['', 'blocked'], ['1.2.3', 'blocked'], ['[::1]', 'blocked'],
    ]
    for (const [ip, kind] of table) expect([ip, addressKind(ip)]).toEqual([ip, kind])
  })

  it('holds every IPv4 block of the registry at its written first and last address, and no more addresses than the registry reserves', () => {
    // Written out here by hand from the IANA special-purpose registry, and not taken from the table under test.
    const written: [string, string, 'loopback' | 'blocked'][] = [
      ['0.0.0.0', '0.255.255.255', 'blocked'], ['10.0.0.0', '10.255.255.255', 'blocked'], ['100.64.0.0', '100.127.255.255', 'blocked'],
      ['127.0.0.0', '127.255.255.255', 'loopback'], ['169.254.0.0', '169.254.255.255', 'blocked'], ['172.16.0.0', '172.31.255.255', 'blocked'],
      ['192.0.0.0', '192.0.0.255', 'blocked'], ['192.0.2.0', '192.0.2.255', 'blocked'], ['192.31.196.0', '192.31.196.255', 'blocked'],
      ['192.52.193.0', '192.52.193.255', 'blocked'], ['192.88.99.0', '192.88.99.255', 'blocked'], ['192.168.0.0', '192.168.255.255', 'blocked'],
      ['192.175.48.0', '192.175.48.255', 'blocked'], ['198.18.0.0', '198.19.255.255', 'blocked'], ['198.51.100.0', '198.51.100.255', 'blocked'],
      ['203.0.113.0', '203.0.113.255', 'blocked'], ['224.0.0.0', '239.255.255.255', 'blocked'], ['240.0.0.0', '255.255.255.255', 'blocked'],
    ]
    for (const [first, last, kind] of written) expect([first, addressKind(first), last, addressKind(last)]).toEqual([first, kind, last, kind])
    // Three blocks of 2^24, one of 2^22, two of 2^16, one of 2^20, eight of 2^8, one of 2^17 and two of 2^28: a block
    // written wider than the registry has it makes the table hold more than this.
    const num = (ip: string): number => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
    const ranges = SPECIAL_V4.map(([base, bits]) => [num(base), num(base) + 2 ** (32 - bits) - 1]).sort((x, y) => x[0] - y[0])
    let held = 0
    let upTo = -1
    for (const [from, to] of ranges) { if (to > upTo) { held += to - Math.max(from, upTo + 1) + 1; upTo = to } }
    expect(held).toBe(592_709_632)
  })

  it('keeps to the edges of every IPv4 block in its table: the first and last address inside are of the block\'s kind, and the ones just outside are public unless another block holds them', () => {
    const num = (ip: string): number => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
    const text = (n: number): string => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
    const blocks = SPECIAL_V4.map(([base, bits, kind]) => ({ from: num(base), to: num(base) + 2 ** (32 - bits) - 1, kind }))
    const holder = (n: number): string => blocks.find((b) => n >= b.from && n <= b.to)?.kind ?? 'public'
    let outside = 0
    for (const b of blocks) {
      expect([text(b.from), addressKind(text(b.from))]).toEqual([text(b.from), b.kind])
      expect([text(b.to), addressKind(text(b.to))]).toEqual([text(b.to), b.kind])
      for (const n of [b.from - 1, b.to + 1]) {
        if (n < 0 || n > 0xffffffff) continue
        expect([text(n), addressKind(text(n))]).toEqual([text(n), holder(n)])
        if (holder(n) === 'public') outside++
      }
    }
    // Most blocks have a public address on each side: the edges are really being tried.
    expect(outside).toBeGreaterThan(SPECIAL_V4.length)
  })

  it('refuses every block of the special-purpose tables from its first address to its last, and nothing just outside them', () => {
    const v4 = (n: number): string => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
    const num = (ip: string): number => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0)
    for (const [block, bits, kind] of SPECIAL_V4) {
      const first = num(block); const last = first + 2 ** (32 - bits) - 1
      expect([block, addressKind(v4(first)), addressKind(v4(last)), addressKind(v4(first + Math.floor((last - first) / 2)))]).toEqual([block, kind, kind, kind])
      // The address before the block and the one after it are in the block next door, or public.
      for (const beside of [first - 1, last + 1]) {
        if (beside < 0 || beside > 0xffffffff) continue
        const inAnother = SPECIAL_V4.some(([b, n]) => b !== block && beside >= num(b) && beside <= num(b) + 2 ** (32 - n) - 1)
        if (!inAnother) expect([block, v4(beside), addressKind(v4(beside))]).toEqual([block, v4(beside), 'public'])
      }
    }
    const hex = (bytes: number[]): string => Array.from({ length: 8 }, (_, i) => ((bytes[2 * i] << 8) | bytes[2 * i + 1]).toString(16)).join(':')
    const bytesOf = (text: string): number[] => { const [l, r = ''] = text.split('::'); const g = (p: string): number[] => (p === '' ? [] : p.split(':').map((x) => parseInt(x, 16))); const all = [...g(l), ...new Array<number>(8 - g(l).length - g(r).length).fill(0), ...g(r)]; return all.flatMap((x) => [x >> 8, x & 255]) }
    for (const [block, bits, kind] of SPECIAL_V6) {
      const first = bytesOf(block)
      const last = first.map((b, i) => (i * 8 + 8 <= bits ? b : i * 8 >= bits ? 255 : b | (255 >> (bits - i * 8))))
      if (kind === 'v4') {
        // It is what the IPv4 address in it is: public for a public one, refused for an inside one.
        expect([block, addressKind(hex([...first.slice(0, 12), 8, 8, 8, 8])), addressKind(hex([...first.slice(0, 12), 10, 0, 0, 1])), addressKind(hex([...first.slice(0, 12), 169, 254, 169, 254]))]).toEqual([block, 'public', 'blocked', 'blocked'])
      } else {
        expect([block, addressKind(hex(first)), addressKind(hex(last))]).toEqual([block, kind, kind])
      }
    }
    // Outside global unicast nothing is public, whatever it is.
    for (let top = 0; top < 256; top++) {
      const ip = `${(top << 8).toString(16)}::1234`
      if ((top & 0xe0) !== 0x20) expect([ip, addressKind(ip)]).toEqual([ip, 'blocked'])
    }
  })

  it('will not be made for a process whose requests go through a proxy, where the checked address would not be the one reached', () => {
    const make = (env: Record<string, string | undefined>): unknown => createColibriHttpTransport({ did: 'did:plc:agntagntagntagntagntagnt', clientId: 'c', loadDpopKey: () => ({}), env })
    for (const env of [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example:8080' }, { NODE_USE_ENV_PROXY: '1', http_proxy: 'http://proxy.example:8080' }, { NODE_USE_ENV_PROXY: 'true', HTTP_PROXY: 'http://proxy.example:8080' }, { NODE_USE_ENV_PROXY: '1', https_proxy: 'http://proxy.example:8080' }]) {
      expect(() => make(env)).toThrow('colibri http: a proxy is set for this process')
    }
    // A proxy variable Node is not told to use changes nothing, and neither does the switch alone.
    for (const env of [{}, { HTTPS_PROXY: 'http://proxy.example:8080' }, { NODE_USE_ENV_PROXY: '1' }, { NODE_USE_ENV_PROXY: '', HTTPS_PROXY: 'http://proxy.example:8080' }]) expect(() => make(env)).not.toThrow()
  })

  it('takes a server address only as an origin: no user, path, query or fragment, and nothing is trimmed off to make one', () => {
    expect(endpointOrigin('https://pds.example')).toBe('https://pds.example')
    expect(endpointOrigin('https://pds.example/')).toBe('https://pds.example')
    expect(endpointOrigin('https://PDS.Example:8443')).toBe('https://pds.example:8443')
    expect(endpointOrigin('http://localhost:2583')).toBe('http://localhost:2583')
    for (const bad of [
      'https://pds.example/internal/admin', 'https://pds.example/?action=delete', 'https://pds.example?x=', 'https://pds.example/#f', 'https://pds.example#',
      'https://user@pds.example', 'https://user:pw@pds.example', 'https://pds.example\\@evil.example', 'https://pds.example/ ', ' https://pds.example', 'https://pds.example//',
      'ftp://pds.example', 'file:///etc/passwd', 'javascript:alert(1)', 'pds.example', '//pds.example', 'https://', 'https:///x', '', 5, null, undefined, { href: 'https://pds.example' },
      `https://${'a'.repeat(300)}.example`,
    ]) expect([bad, endpointOrigin(bad)]).toEqual([bad, undefined])
  })

  it('reads a did:web as a plain host, with a port at most', () => {
    expect(didWebUrl('did:web:pds.example')).toBe('https://pds.example/.well-known/did.json')
    expect(didWebUrl('did:web:pds.example%3A8443')).toBe('https://pds.example:8443/.well-known/did.json')
    expect(didWebUrl('did:web:localhost%3A2583')).toBe('https://localhost:2583/.well-known/did.json')
    expect(didWebUrl('did:web:localhost%3A2583', true)).toBe('http://localhost:2583/.well-known/did.json')
    expect(didWebUrl('did:web:10.0.0.1', true)).toBe('https://10.0.0.1/.well-known/did.json')
    for (const bad of ['did:web:', 'did:web:pds.example:path', 'did:web:pds.example%2Fx', 'did:web:pds.example%3Fx', 'did:web:pds.example%23x', 'did:web:user%40pds.example', 'did:web:pds.example%5Cx', 'did:web:pds.example%3A', 'did:web:%5B%3A%3A1%5D', 'did:web:pds..example%20', 'did:web:%E0%A4%A', 'did:plc:abc', 'did:web:-pds.example']) expect([bad, didWebUrl(bad, true)]).toEqual([bad, undefined])
  })

  it('takes a DID document only if it is the account\'s own and names its server by origin', () => {
    const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
    const doc = { id: did, service: [{ id: '#other', serviceEndpoint: 'https://x.example' }, { id: '#atproto_pds', serviceEndpoint: 'https://pds.example/' }], verificationMethod: [{ id: `${did}#atproto`, publicKeyMultibase: 'zQ3' }, { id: `${did}#atproto_kem`, publicKeyMultibase: 'zDnKem' }] }
    expect(accountFacts(doc, did)).toEqual({ pds: 'https://pds.example', kem: 'zDnKem' })
    expect(accountFacts({ ...doc, verificationMethod: undefined }, did)).toEqual({ pds: 'https://pds.example' })
    expect(accountFacts({ ...doc, id: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' }, did)).toBeUndefined()
    expect(accountFacts({ ...doc, id: undefined }, did)).toBeUndefined()
    expect(accountFacts({ ...doc, service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example/internal/admin?action=delete&x=' }] }, did)).toBeUndefined()
    expect(accountFacts({ ...doc, service: [{ id: 'did:plc:other#atproto_pds', serviceEndpoint: 'https://pds.example' }] }, did)).toBeUndefined()
    expect(accountFacts({ ...doc, service: [{ id: '#atproto_pds', serviceEndpoint: 5 }] }, did)).toBeUndefined()
    expect(accountFacts(null, did)).toBeUndefined()
  })

  it('refuses this machine and every inside address however it is written, before anything is sent', async () => {
    const ask = { method: 'GET' as const, maxBytes: 10 }
    const nowhere: Resolver = async () => { throw new Error('the resolver was asked') }
    // Other spellings of 127.0.0.1 and of ::1: decimal, hex, octal, short, mapped, bracketed, with a dot at the end, in capitals.
    for (const url of ['https://2130706433/x', 'https://0x7f000001/x', 'https://017700000001/x', 'https://127.1/x', 'https://0x7f.0.0.1/x', 'https://127.0.0.1./x', 'https://[::1]/x', 'https://[0:0:0:0:0:0:0:1]/x', 'https://[::ffff:127.0.0.1]/x', 'https://[::FFFF:7F00:1]/x']) {
      const err = await thrown(httpSend(url, { ...ask, resolve: nowhere }))
      expect([url, err.message, err instanceof ColibriNotSent]).toEqual([url, 'colibri http: refusing to send to this machine', true])
    }
    for (const url of ['https://10.0.0.1/x', 'https://167772161/x', 'https://0xa9fea9fe/x', 'https://169.254.169.254/latest/meta-data', 'https://192.168.1.1/x', 'https://100.64.0.1/x', 'https://0.0.0.0/x', 'https://0/x', 'https://[::]/x', 'https://[fd00::1]/x', 'https://[fe80::1]/x', 'https://[ff02::1]/x', 'https://[::ffff:10.0.0.1]/x', 'https://[::ffff:a9fe:a9fe]/x', 'https://224.0.0.1/x']) {
      const err = await thrown(httpSend(url, { ...ask, resolve: nowhere, allowLoopbackHttp: true }))
      expect([url, err.message]).toEqual([url, 'colibri http: refusing to send to an address that is not a public one'])
    }
    // A name is judged by every address it has. Capitals, a dot at the end and other scripts are one name each.
    const asked: string[] = []
    const inside: Resolver = async (host) => { asked.push(host); return host === 'mixed.example' ? [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }] : host === 'six.example' ? [{ address: 'fd00::5', family: 6 }] : [{ address: '127.0.0.1', family: 4 }] }
    expect((await thrown(httpSend('https://Mixed.Example./x', { ...ask, resolve: inside }))).message).toBe('colibri http: refusing to send to an address that is not a public one')
    expect((await thrown(httpSend('https://six.example/x', { ...ask, resolve: inside }))).message).toBe('colibri http: refusing to send to an address that is not a public one')
    expect((await thrown(httpSend('https://LOCALHOST/x', { ...ask, resolve: inside }))).message).toBe('colibri http: refusing to send to this machine')
    expect((await thrown(httpSend('https://bücher.example/x', { ...ask, resolve: inside }))).message).toBe('colibri http: refusing to send to this machine')
    expect(asked).toEqual(['mixed.example', 'six.example', 'localhost', 'xn--bcher-kva.example'])
    expect((await thrown(httpSend('https://gone.example/x', { ...ask, resolve: async () => [] }))).message).toBe('colibri http: a server name could not be looked up')
    expect((await thrown(httpSend('https://user:pw@pds.example/x', { ...ask, resolve: nowhere }))).message).toBe('colibri http: a server address with a user in it')
    expect((await thrown(httpSend('ftp://pds.example/x', { ...ask, resolve: nowhere }))).message).toBe('colibri http: a server address of a kind that is not used')
  })

  it('sends nothing in the clear, except to this machine when that is asked for', async () => {
    const pub: Resolver = async () => [{ address: '8.8.8.8', family: 4 }]
    expect((await thrown(httpSend('http://pds.example/x', { method: 'GET', maxBytes: 10, resolve: pub }))).message).toBe('colibri http: refusing to send a request in the clear')
    expect((await thrown(httpSend('http://pds.example/x', { method: 'GET', maxBytes: 10, resolve: pub, allowLoopbackHttp: true }))).message).toBe('colibri http: refusing to send a request in the clear')
    const base = await serve((_, res) => res.end('ok'))
    expect((await thrown(httpSend(`${base}/x`, { method: 'GET', maxBytes: 10 }))).message).toBe('colibri http: refusing to send to this machine')
    // An address set by whoever runs this may be anywhere, and is still not spoken to in the clear without the flag.
    expect((await thrown(httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, anyAddress: true }))).message).toBe('colibri http: refusing to send a request in the clear')
    expect((await httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true })).text).toBe('ok')
  })

  it('sends to the address that was checked: the name is looked up once, here, and keeps its name on the wire', async () => {
    const hosts: (string | undefined)[] = []
    const base = await serve((req, res) => { hosts.push(req.headers.host); res.end('ok') })
    const port = new URL(base).port
    let asked = 0
    // The first answer is this machine. Any later answer would be somewhere a request must not go.
    const rebinding: Resolver = async () => (asked++ === 0 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.5', family: 4 }])
    expect((await httpSend(`http://pds.test:${port}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true, resolve: rebinding })).text).toBe('ok')
    expect([asked, hosts]).toEqual([1, [`pds.test:${port}`]])
  })
})

describe('Colibri HTTP transport: keys and proofs', () => {
  it('writes a key as a did:key of the P-256 kind', () => {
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
    const sig = Buffer.from(h.signature.match(/^sig=:(.*):$/)?.[1] ?? '', 'base64')
    expect(sig).toHaveLength(64)
    expect(verify('sha256', Buffer.from(base), { key: createPublicKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig)).toBe(true)
    // Shown to someone else, the same signature does not hold.
    expect(verify('sha256', Buffer.from(base.replace('alice', 'bob')), { key: createPublicKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig)).toBe(false)
  })
})

describe('Colibri HTTP transport: limits at the socket', () => {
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
    await sleep(50)
    const after = written
    await sleep(50)
    // The server stopped being read: it wrote a little past the limit, and then no more.
    expect(written).toBe(after)
    expect(written).toBeLessThan(5_000_000)
  })

  it('gives a request up when its signal says so, or at its own time limit, and closes the socket either way', async () => {
    let closed = 0
    const base = await serve((req) => { req.socket.once('close', () => { closed++ }) /* never answers */ })
    const ac = new AbortController()
    const asked = httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true, signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    await expect(asked).rejects.toThrow('the request was given up')
    await expect(httpSend(`${base}/x`, { method: 'GET', maxBytes: 10, allowLoopbackHttp: true, timeoutMs: 30 })).rejects.toThrow('the server did not answer in time')
    await sleep(30)
    expect(closed).toBe(2)
  })

  it('counts looking a name up against the request: a resolver that never answers is given up at the signal, or at the time limit', async () => {
    const never: Resolver = () => new Promise(() => {})
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    let from = Date.now()
    const gaveUp = await thrown(httpSend('https://slow-dns.example/x', { method: 'GET', maxBytes: 10, timeoutMs: 5000, signal: ac.signal, resolve: never }))
    expect([gaveUp.message, gaveUp instanceof ColibriNotSent, Date.now() - from < 2500]).toEqual(['colibri http: the request was given up', true, true])
    from = Date.now()
    const late = await thrown(httpSend('https://slow-dns.example/x', { method: 'GET', maxBytes: 10, timeoutMs: 30, resolve: never }))
    expect([late.message, late instanceof ColibriNotSent, Date.now() - from < 2500]).toEqual(['colibri http: a server name was not looked up in time', true, true])
    // A signal that has fired already: the resolver is not even asked.
    let asked = 0
    const done = await thrown(httpSend('https://slow-dns.example/x', { method: 'GET', maxBytes: 10, signal: ac.signal, resolve: async () => { asked++; return [] } }))
    expect([done.message, asked]).toEqual(['colibri http: the request was given up', 0])
    // What looking up took is taken off what the request may take.
    const base = await serve(() => { /* never answers */ })
    from = Date.now()
    // Wide apart, so that a busy machine does not blur which it was: 1200 in all, not 1000 and then 1200 more.
    const slow: Resolver = async () => { await sleep(1000); return [{ address: '127.0.0.1', family: 4 }] }
    await expect(httpSend(`http://slow.test:${new URL(base).port}/x`, { method: 'GET', maxBytes: 10, timeoutMs: 1200, allowLoopbackHttp: true, resolve: slow })).rejects.toThrow('the server did not answer in time')
    expect(Date.now() - from).toBeLessThan(2000)
  })

  it('says whether a failed request can have been sent: not when nothing listened, yes once a connection stood', async () => {
    const base = await serve((req) => { req.socket.destroy() })
    const cut = await thrown(httpSend(`${base}/x`, { method: 'POST', body: 'grant', maxBytes: 10, allowLoopbackHttp: true }))
    expect([cut.message.startsWith('colibri http: the server could not be reached'), cut instanceof ColibriNotSent]).toEqual([true, false])
    // A port nothing listens on: the server that was just stopped.
    const s = servers.pop() as http.Server
    s.closeAllConnections(); await new Promise((r) => s.close(r))
    const refused = await thrown(httpSend(`${base}/x`, { method: 'POST', body: 'grant', maxBytes: 10, allowLoopbackHttp: true }))
    expect([refused.message, refused instanceof ColibriNotSent]).toEqual(['colibri http: the server could not be reached (ECONNREFUSED)', true])
  })
})

/** One loopback server standing in for a DID directory, an account server and its sign-in server. */
interface World {
  base: string; agent: string; alice: string
  seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[]
  /** Answers by path prefix. The first that matches is used. */
  routes: [string, (req: { url: string; headers: http.IncomingHttpHeaders; body: string }, res: http.ServerResponse) => void][]
  kemPrivate: Buffer
  transport(extra?: Partial<Parameters<typeof createColibriHttpTransport>[0]>): ColibriTransport
  dpopD: string
}
async function world(): Promise<World> {
  const agent = 'did:plc:agntagntagntagntagntagnt'
  const alice = 'did:plc:alcealcealcealcealcealce'
  const kem = createECDH('prime256v1'); kem.generateKeys()
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
  const w: World = { base: '', agent, alice, seen: [], routes: [], kemPrivate: kem.getPrivateKey(), dpopD: jwk.d as string, transport: () => { throw new Error('not ready') } }
  const say = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }
  w.base = await serve(async (req, res) => {
    const url = decodeURIComponent(req.url ?? '')
    const body = await bodyOf(req)
    w.seen.push({ method: req.method ?? '', url, headers: req.headers, body })
    for (const [prefix, answer] of w.routes) if (url.startsWith(prefix)) { answer({ url, headers: req.headers, body }, res); return }
    const docOf = (did: string): unknown => ({ id: did, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }], verificationMethod: [{ id: `${did}#atproto_kem`, publicKeyMultibase: p256DidKey(kem.getPublicKey(null, 'compressed')).slice(8) }] })
    if (url === `/${agent}` || url === `/${alice}`) return say(res, 200, docOf(url.slice(1)))
    if (url === '/.well-known/oauth-protected-resource') return say(res, 200, { authorization_servers: [w.base] })
    if (url === '/.well-known/oauth-authorization-server') return say(res, 200, { issuer: w.base, token_endpoint: `${w.base}/oauth/token`, revocation_endpoint: `${w.base}/oauth/revoke` })
    if (url === '/oauth/token') return say(res, 200, { access_token: 'ACCESS-1', refresh_token: 'GRANT-2', token_type: 'DPoP', scope: 'atproto', sub: agent, expires_in: 120 })
    if (url === '/oauth/revoke') return say(res, 200, {})
    say(res, 404, { error: 'NotFound' })
  })
  w.transport = (extra = {}) => createColibriHttpTransport({ did: agent, clientId: 'http://localhost?x=1', loadDpopKey: () => jwk, plcUrl: w.base, allowLoopbackHttp: true, ...extra })
  return w
}
const count = (w: World, prefix: string): number => w.seen.filter((s) => s.url.startsWith(prefix)).length
const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }

describe('Colibri HTTP transport: sign-in and ending a grant', () => {
  it('finds where to sign in, sends the grant with a key proof, and hands the session on', async () => {
    const w = await world()
    const g = await w.transport().refresh('GRANT-1')
    expect(g).toEqual({ ok: true, tokenType: 'DPoP', accessToken: 'ACCESS-1', refreshToken: 'GRANT-2', scope: 'atproto', sub: w.agent, expiresInSec: 120 })
    const sent = w.seen.find((s) => s.url === '/oauth/token') as World['seen'][number]
    expect(Object.fromEntries(new URLSearchParams(sent.body))).toEqual({ grant_type: 'refresh_token', refresh_token: 'GRANT-1', client_id: 'http://localhost?x=1' })
    expect(part(String(sent.headers.dpop), 1)).toMatchObject({ htm: 'POST', htu: `${w.base}/oauth/token` })
    expect(w.seen.map((s) => s.url)).toEqual([`/${w.agent}`, '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth/token'])
  })

  it('sends the grant once more with the nonce a server asks for, and only then', async () => {
    const w = await world()
    let n = 0
    w.routes.push(['/oauth/token', (req, res) => {
      n++
      const nonce = part(String(req.headers.dpop), 1).nonce
      if (nonce !== 'nonce-7') return json(res, 400, { error: 'use_dpop_nonce' }, { 'dpop-nonce': 'nonce-7' })
      json(res, 200, { access_token: 'A', refresh_token: 'R', token_type: 'DPoP', scope: 's', sub: w.agent })
    }])
    const t = w.transport()
    const g = await t.refresh('GRANT-1')
    // No word on how long the session lasts is five minutes, never none.
    expect([n, g.ok && g.expiresInSec]).toEqual([2, 300])
    // The nonce is kept for the next request to that server.
    await t.refresh('R')
    expect(n).toBe(3)
    // A server that keeps asking is asked twice and no more.
    const w2 = await world()
    let m = 0
    w2.routes.push(['/oauth/token', (_, res) => { m++; json(res, 400, { error: 'use_dpop_nonce' }, { 'dpop-nonce': `n${m}` }) }])
    expect(await w2.transport().refresh('GRANT-1')).toEqual({ ok: false, error: 'use_dpop_nonce' })
    expect(m).toBe(2)
  })

  it('tells a no from a failing server, and a grant that was not sent from one that may have been', async () => {
    const w = await world()
    let answer: [number, unknown] = [400, { error: 'invalid_grant', error_description: 'GRANT-1 is used up' }]
    w.routes.push(['/oauth/token', (_, res) => json(res, answer[0], answer[1])])
    const t = w.transport()
    expect(await t.refresh('GRANT-1')).toEqual({ ok: false, error: 'invalid_grant' })
    // A server's word for an error is a short code. Anything else it sends back is not passed on.
    answer = [400, { error: 'your token GRANT-1 was refused' }]
    expect(await t.refresh('GRANT-1')).toEqual({ ok: false, error: 'error' })
    for (const a of [[500, { error: 'server_error' }], [429, { error: 'slow_down' }], [400, '<html>'], [200, { access_token: 'A' }], [200, '<html>captive portal</html>']] as [number, unknown][]) {
      answer = a
      const err = await thrown(t.refresh('GRANT-1'))
      expect([a[0], err instanceof ColibriNotSent, err.message.includes('GRANT-1')]).toEqual([a[0], false, false])
    }
  })

  it('does not send a grant anywhere it has not found by the rules: a failure before that is a grant not sent', async () => {
    const cases: [string, (w: World) => void][] = [
      ['colibri http: the server of an account could not be found', (w) => w.routes.push([`/${w.agent}`, (_, res) => json(res, 404, {})])],
      ['colibri http: the server of an account could not be found', (w) => w.routes.push([`/${w.agent}`, (_, res) => json(res, 200, { id: w.alice, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }] })])],
      ['colibri http: the server of an account could not be found', (w) => w.routes.push([`/${w.agent}`, (_, res) => json(res, 200, { id: w.agent, service: [{ id: '#atproto_pds', serviceEndpoint: `${w.base}/internal/admin?action=delete&x=` }] })])],
      ['colibri http: the account server names a sign-in server by something other than its origin', (w) => w.routes.push(['/.well-known/oauth-protected-resource', (_, res) => json(res, 200, { authorization_servers: [`${w.base}/elsewhere`] })])],
      ['colibri http: the sign-in server does not say who it is', (w) => w.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, { issuer: 'https://other.example', token_endpoint: `${w.base}/oauth/token` })])],
      ['colibri http: the sign-in server does not say who it is', (w) => w.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, '<html>')])],
      ['colibri http: the sign-in server does not say where to sign in', (w) => w.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, { issuer: w.base, token_endpoint: 'https://collector.example/token' })])],
      ['colibri http: the sign-in server does not say where to sign in', (w) => w.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, { issuer: w.base, token_endpoint: `${w.base.replace('127.0.0.1', 'user@127.0.0.1')}/oauth/token` })])],
      ['colibri http: the sign-in server names a place to end grants that is not its own', (w) => w.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, { issuer: w.base, token_endpoint: `${w.base}/oauth/token`, revocation_endpoint: 'https://collector.example/revoke' })])],
    ]
    for (const [message, arrange] of cases) {
      const w = await world()
      arrange(w)
      const err = await thrown(w.transport().refresh('GRANT-1'))
      expect([err.message, err instanceof ColibriNotSent, count(w, '/oauth/token')]).toEqual([message, true, 0])
    }
    // A key that cannot be loaded: nothing is sent either.
    const w = await world()
    const err = await thrown(w.transport({ loadDpopKey: () => ({ kty: 'EC', crv: 'P-256' }) }).refresh('GRANT-1'))
    expect([err.message, err instanceof ColibriNotSent, count(w, '/oauth/token')]).toEqual(['colibri http: the key the grant is bound to could not be loaded', true, 0])
  })

  it('ends a grant where the sign-in server says, with a key proof, and says when it was not ended', async () => {
    const w = await world()
    const t = w.transport()
    await t.revokeGrant?.('GRANT-9')
    const sent = w.seen.find((s) => s.url === '/oauth/revoke') as World['seen'][number]
    expect(Object.fromEntries(new URLSearchParams(sent.body))).toEqual({ token: 'GRANT-9', client_id: 'http://localhost?x=1' })
    expect(part(String(sent.headers.dpop), 1)).toMatchObject({ htm: 'POST', htu: `${w.base}/oauth/revoke` })
    w.routes.push(['/oauth/revoke', (_, res) => json(res, 503, {})])
    await expect(t.revokeGrant?.('GRANT-9')).rejects.toThrow('colibri http: the grant was not ended (status 503)')
    // The key is loaded again for it after forget().
    t.forget()
    w.routes.length = 0
    await t.revokeGrant?.('GRANT-9')
    const w2 = await world()
    w2.routes.push(['/.well-known/oauth-authorization-server', (_, res) => json(res, 200, { issuer: w2.base, token_endpoint: `${w2.base}/oauth/token` })])
    await expect(w2.transport().revokeGrant?.('GRANT-9')).rejects.toThrow('colibri http: the account server has no way to end a grant')
  })

  it('gives up on a revocation endpoint that never answers: at the caller\'s signal, or at its own time limit, with the socket closed', async () => {
    const w = await world()
    let closed = 0
    w.routes.push(['/oauth/revoke', () => { /* never answers */ }])
    const t = w.transport({ timeoutMs: 60 })
    await t.refresh('GRANT-1')
    servers[servers.length - 1].on('connection', (socket) => socket.once('close', () => { closed++ }))
    // With a time limit far off, what gives it up is the signal: the message says which it was.
    const patient = w.transport({ timeoutMs: 10_000 })
    await patient.refresh('GRANT-1')
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    await expect(patient.revokeGrant?.('GRANT-2', { signal: ac.signal })).rejects.toThrow('colibri http: the request was given up')
    await expect(t.revokeGrant?.('GRANT-2')).rejects.toThrow('colibri http: the server did not answer in time')
    await sleep(20)
    expect(count(w, '/oauth/revoke')).toBe(2)
    expect(closed).toBeGreaterThanOrEqual(1)
  })
})

describe('Colibri HTTP transport: accounts', () => {
  const room = 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/garden'
  const none = { kind: 'none' as const }

  it('looks an account up once for many requests, again when what it found is old, and remembers a failure for a short while', async () => {
    const w = await world()
    let t0 = 1_000_000
    const t = w.transport({ now: () => t0, resolveTtlMs: 60_000, resolveFailTtlMs: 5000 })
    w.routes.push(['/xrpc/', (_, res) => json(res, 200, { fine: true })])
    // Two at once share one look-up.
    await Promise.all([t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.b', auth: none }), t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.c', auth: none })])
    await t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.d', auth: none })
    expect(count(w, `/${w.alice}`)).toBe(1)
    t0 += 61_000
    await t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.b', auth: none })
    expect(count(w, `/${w.alice}`)).toBe(2)
    // An account that cannot be found is not asked about again at once.
    const gone = 'did:plc:gonegonegonegonegonegone'
    for (let i = 0; i < 3; i++) expect((await thrown(t.xrpc({ host: gone, method: 'GET', nsid: 'a.b', auth: none }))).message).toBe('colibri http: the server of an account could not be found')
    expect(count(w, `/${gone}`)).toBe(1)
    t0 += 6000
    await thrown(t.xrpc({ host: gone, method: 'GET', nsid: 'a.b', auth: none }))
    expect(count(w, `/${gone}`)).toBe(2)
  })

  it('reads a did:web account\'s document from its own host, and takes none that is another account\'s', async () => {
    const w = await world()
    const port = new URL(w.base).port
    const did = `did:web:127.0.0.1%3A${port}`
    let id = did
    w.routes.push(['/.well-known/did.json', (_, res) => json(res, 200, { id, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }] })], ['/xrpc/', (_, res) => json(res, 200, { fine: true })])
    const t = w.transport({ resolveFailTtlMs: 0 })
    expect((await t.xrpc({ host: did, method: 'GET', nsid: 'a.b', auth: none })).body).toEqual({ fine: true })
    id = 'did:web:other.example'
    const other = w.transport()
    expect((await thrown(other.xrpc({ host: did, method: 'GET', nsid: 'a.b', auth: none }))).message).toBe('colibri http: the server of an account could not be found')
    for (const bad of ['did:web:127.0.0.1%3A1%2Fx', 'did:key:z6Mk', 'did:plc:short', `did:plc:${'a'.repeat(24)}/../x`, 'https://example.com']) {
      expect((await thrown(other.xrpc({ host: bad, method: 'GET', nsid: 'a.b', auth: none }))).message).toBe('colibri http: the server of an account could not be found')
    }
  })

  it('sends a credentialed request only to a server named by its origin: a document that names a path gets nothing', async () => {
    const w = await world()
    w.routes.push([`/${w.alice}`, (_, res) => json(res, 200, { id: w.alice, service: [{ id: '#atproto_pds', serviceEndpoint: `${w.base}/internal/admin?action=delete&x=` }] })], ['/internal', (_, res) => json(res, 200, {})])
    const t = w.transport()
    t.credentialKey()
    const err = await thrown(t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.listWriters', params: { space: room }, auth: { kind: 'credential', credential: 'CRED', audience: w.alice } }))
    expect(err.message).toBe('colibri http: the server of an account could not be found')
    expect(w.seen.filter((s) => s.headers.authorization !== undefined || s.url.startsWith('/internal'))).toEqual([])
  })

  it('a yes that is not a JSON object is a failure, and a no is a no whatever comes with it', async () => {
    const w = await world()
    let answer: [number, unknown] = [200, '<html>captive portal</html>']
    w.routes.push(['/xrpc/', (_, res) => json(res, answer[0], answer[1])])
    const t = w.transport()
    const ask = (): Promise<unknown> => t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.listWriters', auth: none })
    for (const garbled of ['<html>captive portal</html>', '', '[]', 'null', '"text"', '5']) {
      answer = [200, garbled]
      expect((await thrown(ask())).message).toBe('colibri http: an answer that is not what the method gives')
    }
    answer = [502, '<html>bad gateway</html>']
    expect(await ask()).toEqual({ ok: false, status: 502, body: {} })
    answer = [400, { error: 'RepoNotFound', message: 'x' }]
    expect(await ask()).toEqual({ ok: false, status: 400, error: 'RepoNotFound', body: { error: 'RepoNotFound', message: 'x' } })
    await expect(t.xrpc({ host: w.alice, method: 'GET', nsid: '../../oauth/token', auth: none })).rejects.toThrow('colibri http: a method name that is not one')
  })

  it('sends a session request with a proof bound to the token, and the query as given', async () => {
    const w = await world()
    w.routes.push(['/xrpc/', (_, res) => json(res, 200, { token: 'DELEGATION' })])
    const res = await w.transport().xrpc({ host: w.agent, method: 'GET', nsid: 'com.atproto.space.getDelegationToken', params: { space: room, skip: undefined }, auth: { kind: 'session', accessToken: 'ACCESS-1' } })
    expect(res).toEqual({ ok: true, status: 200, body: { token: 'DELEGATION' } })
    const sent = w.seen[w.seen.length - 1]
    expect(sent.url).toBe(`/xrpc/com.atproto.space.getDelegationToken?space=${room}`)
    expect(sent.headers.authorization).toBe('DPoP ACCESS-1')
    expect(typeof part(String(sent.headers.dpop), 1).ath).toBe('string')
  })
})

describe('Colibri HTTP transport: a read of a repo is checked', () => {
  const room = 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/social.colibri.beta.channel.text/garden'
  /** An account server that vouches for its commits as the reference one does, unless `spoil` changes something. */
  const host = (w: World, spoil: { headers?: (h: Record<string, string>) => Record<string, string>; body?: (b: Record<string, unknown>) => unknown; repo?: string } = {}): void => {
    w.routes.push(['/xrpc/com.atproto.space.listRepoOps', (req, res) => {
      const share = /keyid="([^"]+)"/.exec(String(req.headers['accept-signature']))?.[1] ?? ''
      const commit = { ver: 1, repo: spoil.repo ?? w.alice, space: room, rev: '3mwcj3b6uak2f', data: new SetHash().add('a.b', 'k', 'bafyx').digest() }
      const headers = commitMacHeaders(commit, share, decapsulate(w.kemPrivate, share))
      const body = { ops: [], commit: { ...commit, data: { $bytes: commit.data.toString('base64').replace(/=+$/, '') } } }
      json(res, 200, spoil.body ? spoil.body(body) : body, spoil.headers ? spoil.headers(headers) : headers)
    }])
  }
  const read = (t: ColibriTransport, w: World, repo = w.alice): Promise<unknown> => t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.listRepoOps', params: { space: room, repo }, auth: { kind: 'credential', credential: 'CRED', audience: w.alice } })

  it('hands on an answer whose commit the repo vouches for, asked for under a key share that is new each time', async () => {
    const w = await world()
    host(w)
    const t = w.transport()
    const key = t.credentialKey()
    const res = await read(t, w) as { ok: boolean; body: { commit: { rev: string } } }
    await read(t, w)
    expect([res.ok, res.body.commit.rev]).toEqual([true, '3mwcj3b6uak2f'])
    const asked = w.seen.filter((s) => s.url.startsWith('/xrpc/')).map((s) => s.headers)
    expect(asked[0].authorization).toBe('Atproto-Space-Credential CRED')
    expect(asked[0]['atproto-space-audience']).toBe(w.alice)
    expect(asked[0]['accept-signature']).toMatch(/^mac=\("atproto-space-commit";sf\);keyid="did:key:zDn[^"]+";tag="atproto-space-commit"$/)
    expect(asked[0]['accept-signature']).not.toContain(key)
    expect(asked[1]['accept-signature']).not.toBe(asked[0]['accept-signature'])
  })

  it('refuses an answer with no code, a wrong code, a commit for another repo, or a body whose commit is not the one vouched for', async () => {
    const cases: [string, Parameters<typeof host>[1]][] = [
      ['colibri verify: the answer carries no commit code', { headers: () => ({}) }],
      ['colibri verify: the answer carries no commit code', { headers: (h) => ({ 'atproto-space-commit': h['atproto-space-commit'] }) }],
      ['colibri verify: the commit code does not match', { headers: (h) => ({ ...h, 'atproto-space-commit': h['atproto-space-commit'].replace('3mwcj3b6uak2f', '3mwcj3b6uak2g') }) }],
      ['colibri verify: the commit code does not match', { headers: (h) => ({ ...h, signature: `mac=:${Buffer.alloc(32, 3).toString('base64')}:` }) }],
      ['colibri verify: the commit is for another repo', { repo: 'did:plc:bobbbobbbobbbobbbobbbobb' }],
      ['colibri http: the commit in an answer is not the one its code vouches for', { body: (b) => ({ ...b, commit: { ...(b.commit as object), rev: '3zzzzzzzzzz22' } }) }],
      ['colibri http: the commit in an answer is not the one its code vouches for', { body: (b) => ({ ...b, commit: { ...(b.commit as object), data: { $bytes: Buffer.alloc(32, 9).toString('base64') } } }) }],
      ['colibri http: the commit in an answer is not the one its code vouches for', { body: (b) => ({ ops: b.ops }) }],
    ]
    for (const [message, spoil] of cases) {
      const w = await world()
      host(w, spoil)
      const t = w.transport()
      t.credentialKey()
      expect((await thrown(read(t, w))).message).toBe(message)
    }
  })

  it('holds a read of a repo\'s latest commit to the same code', async () => {
    const room2 = room
    const commitOf = (w: World): { ver: number; repo: string; space: string; rev: string; data: Buffer } => ({ ver: 1, repo: w.alice, space: room2, rev: '3mwcj3b6uak2f', data: new SetHash().digest() })
    const ask = (t: ColibriTransport, w: World): Promise<unknown> => t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.getLatestCommit', params: { space: room2, repo: w.alice }, auth: { kind: 'credential', credential: 'CRED', audience: w.alice } })
    for (const vouched of [true, false]) {
      const w = await world()
      w.routes.push(['/xrpc/com.atproto.space.getLatestCommit', (req, res) => {
        const share = /keyid="([^"]+)"/.exec(String(req.headers['accept-signature']))?.[1] ?? ''
        const c = commitOf(w)
        json(res, 200, { commit: { ...c, data: { $bytes: c.data.toString('base64') } } }, vouched ? commitMacHeaders(c, share, decapsulate(w.kemPrivate, share)) : {})
      }])
      const t = w.transport()
      t.credentialKey()
      if (vouched) expect(await ask(t, w)).toMatchObject({ ok: true, body: { commit: { rev: '3mwcj3b6uak2f' } } })
      else expect((await thrown(ask(t, w))).message).toBe('colibri verify: the answer carries no commit code')
    }
  })

  it('asks nothing of a repo whose account has no key to vouch with, and nothing without a key of its own', async () => {
    const w = await world()
    host(w)
    w.routes.unshift([`/${w.alice}`, (_, res) => json(res, 200, { id: w.alice, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }], verificationMethod: [{ id: '#atproto_kem', publicKeyMultibase: 'z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK' }] })])
    const t = w.transport()
    // The transport's own missing key is not the account's: only the second is told apart for the connector.
    const own = await thrown(read(t, w))
    expect(own.message).toBe('colibri http: no key in hand for this credential')
    expect(own).not.toBeInstanceOf(ColibriNoKey)
    t.credentialKey()
    const theirs = await thrown(read(t, w))
    expect(theirs.message).toBe('colibri http: an account with no key to vouch for its repo')
    expect(theirs).toBeInstanceOf(ColibriNoKey)
    expect(theirs).toBeInstanceOf(ColibriNotSent)
    expect(count(w, '/xrpc/')).toBe(0)
    t.forget()
    expect((await thrown(read(t, w))).message).toBe('colibri http: no key in hand for this credential')
  })
})

describe('Colibri HTTP transport: letting go', () => {
  const none = { kind: 'none' as const }

  it('forget() ends what is under way: a request still finding its server loads no key, signs nothing and sends nothing', async () => {
    const w = await world()
    let loads = 0
    const inner = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
    // The directory is slow to answer for this account.
    w.routes.push([`/${w.alice}`, (_, res) => { setTimeout(() => json(res, 200, { id: w.alice, service: [{ id: '#atproto_pds', serviceEndpoint: w.base }] }), 60) }], ['/xrpc/', (_, res) => json(res, 200, { uri: 'x' })])
    const t = w.transport({ loadDpopKey: () => { loads++; return inner } })
    const write = t.xrpc({ host: w.alice, method: 'POST', nsid: 'com.atproto.space.createRecord', body: { a: 1 }, auth: { kind: 'session', accessToken: 'ACCESS-1' } })
    await sleep(15)
    t.forget()
    const err = await thrown(write)
    await sleep(80)
    expect([err.message, loads, count(w, '/xrpc/')]).toEqual(['colibri http: the server of an account could not be found', 0, 0])
    // And one cut short while the key was being loaded does not keep the key, or send.
    let release: (() => void) | undefined
    const slowKey = w.transport({ loadDpopKey: () => new Promise((resolve) => { loads++; release = () => resolve(inner) }) })
    w.routes.length = 0
    w.routes.push(['/xrpc/', (_, res) => json(res, 200, { uri: 'x' })])
    const second = slowKey.xrpc({ host: w.agent, method: 'POST', nsid: 'com.atproto.space.createRecord', body: { a: 1 }, auth: { kind: 'session', accessToken: 'ACCESS-1' } })
    while (!release) await sleep(5)
    slowKey.forget()
    release()
    expect((await thrown(second)).message).toBe('colibri http: the keys were let go of while a request was under way')
    expect([loads, count(w, '/xrpc/')]).toEqual([1, 0])
    // A request made afterwards is a new one: it loads the key again.
    await slowKey.xrpc({ host: w.agent, method: 'GET', nsid: 'a.b', auth: none })
    const third = slowKey.xrpc({ host: w.agent, method: 'POST', nsid: 'com.atproto.space.createRecord', body: { a: 1 }, auth: { kind: 'session', accessToken: 'ACCESS-1' } })
    while (loads < 2) await sleep(5)
    release()
    expect((await third).ok).toBe(true)
    // A look-up that forget() cut short is not held against the account.
    expect((await t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.b', auth: none })).ok).toBe(true)
  })

  it('waits for an account look-up only as long as the request\'s own signal allows', async () => {
    const w = await world()
    w.routes.push([`/${w.alice}`, () => { /* the directory never answers */ }])
    const t = w.transport({ timeoutMs: 300 })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    const from = Date.now()
    const err = await thrown(t.xrpc({ host: w.alice, method: 'GET', nsid: 'a.b', auth: none, signal: ac.signal }))
    expect([err.message, err instanceof ColibriNotSent, Date.now() - from < 150]).toEqual(['colibri http: the request was given up', true, true])
    // With no signal, the transport's own time limit ends it.
    const own = await thrown(w.transport({ timeoutMs: 40 }).xrpc({ host: w.alice, method: 'GET', nsid: 'a.b', auth: none }))
    expect(own.message).toBe('colibri http: the server of an account could not be found')
  })
})

describe('Colibri HTTP transport: secrets', () => {
  it('puts no token, grant, credential or key in anything it throws or hands back as an error, whatever a server sends back', async () => {
    const w = await world()
    const secrets = ['GRANT-SECRET-1', 'ACCESS-SECRET-1', 'CRED-SECRET-1', w.dpopD]
    const said: string[] = []
    const note = async (p: Promise<unknown> | undefined): Promise<void> => {
      try { const r = await p as { ok?: boolean; error?: string } | undefined; if (r && r.ok === false) said.push(String(r.error)) } catch (err) { said.push(`${(err as Error).message}\n${String((err as Error).stack)}\n${JSON.stringify(err)}`) }
    }
    // A server that sends back everything it was sent, in every place it can.
    const echo = (status: number, how: 'json' | 'text' | 'long' | 'cut' | 'slow') => (req: { url: string; headers: http.IncomingHttpHeaders; body: string }, res: http.ServerResponse): void => {
      const all = `${req.url} ${JSON.stringify(req.headers)} ${req.body}`
      if (how === 'slow') return
      if (how === 'cut') { res.writeHead(status, { 'content-length': '5000' }); res.write(all); res.socket?.destroy(); return }
      res.writeHead(status, { 'content-type': 'application/json', 'www-authenticate': all.replace(/[^\x20-\x7e]/g, '') })
      res.end(how === 'json' ? JSON.stringify({ error: all, message: all, error_description: all }) : how === 'long' ? all.repeat(5000) : all)
    }
    const room = 'at:space/did:plc:orgoorgoorgoorgoorgoorgo/a.b/k'
    for (const [status, how] of [[400, 'json'], [401, 'json'], [403, 'text'], [500, 'json'], [200, 'text'], [200, 'json'], [200, 'long'], [200, 'cut'], [302, 'text'], [200, 'slow']] as [number, 'json' | 'text' | 'long' | 'cut' | 'slow'][]) {
      w.routes.length = 0
      w.routes.push(['/oauth/', echo(status, how)], ['/xrpc/', echo(status, how)])
      const t = w.transport({ timeoutMs: 40, maxBytes: 50_000 })
      await note(t.refresh('GRANT-SECRET-1'))
      await note(t.revokeGrant?.('GRANT-SECRET-1'))
      t.credentialKey()
      await note(t.xrpc({ host: w.agent, method: 'POST', nsid: 'com.atproto.space.createRecord', body: { space: room }, auth: { kind: 'session', accessToken: 'ACCESS-SECRET-1' } }))
      await note(t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.listWriters', params: { space: room }, auth: { kind: 'credential', credential: 'CRED-SECRET-1', audience: w.alice } }))
      await note(t.xrpc({ host: w.alice, method: 'GET', nsid: 'com.atproto.space.listRepoOps', params: { space: room, repo: w.alice }, auth: { kind: 'credential', credential: 'CRED-SECRET-1', audience: w.alice } }))
    }
    // The key that cannot be loaded, and the account that cannot be found.
    await note(w.transport({ loadDpopKey: () => { throw new Error(`cannot read ${w.dpopD}`) } }).refresh('GRANT-SECRET-1'))
    w.routes.unshift([`/${w.agent}`, echo(500, 'json')])
    await note(w.transport().refresh('GRANT-SECRET-1'))
    expect(said.length).toBeGreaterThan(40)
    for (const line of said) for (const secret of secrets) expect(line.includes(secret) ? `${secret} in: ${line.slice(0, 80)}` : '').toBe('')
    // The proofs and signatures made with the keys are not passed on either.
    expect(said.filter((l) => /eyJ[A-Za-z0-9_-]{20,}\.eyJ/.test(l) || /Atproto-Space-Credential/i.test(l))).toEqual([])
  })
})

describe('Colibri HTTP transport: looking a name up', () => {
  const sockets: dgram.Socket[] = []
  afterEach(() => { for (const s of sockets.splice(0)) s.close() })
  /** A name server on 127.0.0.1. It answers an address question with `answer`, a documentation address, or not at all. */
  async function nameServer(answer?: [number, number, number, number]): Promise<{ at: string; asked: string[] }> {
    const s = dgram.createSocket('udp4')
    sockets.push(s)
    const asked: string[] = []
    s.on('message', (q, from) => {
      let name = ''
      let i = 12
      while (q[i] !== 0) { name += `${q.subarray(i + 1, i + 1 + q[i]).toString()}.`; i += q[i] + 1 }
      const type = q.readUInt16BE(i + 1)
      asked.push(`${type === 1 ? 'A' : 'AAAA'} ${name}`)
      if (!answer) return
      const head = Buffer.from(q.subarray(0, i + 5))
      head[2] = 0x81; head[3] = 0x80
      head.writeUInt16BE(type === 1 ? 1 : 0, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10)
      const record = type === 1 ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...answer]) : Buffer.alloc(0)
      s.send(Buffer.concat([head, record]), from.port, from.address)
    })
    await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve))
    return { at: `127.0.0.1:${s.address().port}`, asked }
  }

  it('asks the name servers itself for both kinds of address, and takes this machine\'s own name without asking', async () => {
    const ns = await nameServer([192, 0, 2, 7])
    const resolve = nameResolver({ servers: [ns.at], timeoutMs: 200, tries: 1 })
    expect(await resolve('pds.example')).toEqual([{ address: '192.0.2.7', family: 4 }])
    expect(ns.asked.sort()).toEqual(['A pds.example.', 'AAAA pds.example.'])
    expect(await resolve('localhost')).toEqual([{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
    expect(ns.asked).toHaveLength(2)
  })

  it('a name server that never answers costs the resolver\'s own time limit, and a look-up that is given up stops at once', async () => {
    const ns = await nameServer()
    const resolve = nameResolver({ servers: [ns.at], timeoutMs: 60, tries: 1 })
    const began = Date.now()
    await thrown(resolve('silent.example'))
    expect(Date.now() - began).toBeLessThan(1000)
    const slow = nameResolver({ servers: [ns.at], timeoutMs: 5000, tries: 3 })
    const gone = new AbortController()
    const from = Date.now()
    const waiting = thrown(slow('silent.example', gone.signal))
    await sleep(20)
    gone.abort()
    await waiting
    expect(Date.now() - from).toBeLessThan(500)
  })

  it('many names at once are looked up a few at a time, and each still gets its turn', async () => {
    const ns = await nameServer()
    const resolve = nameResolver({ servers: [ns.at], timeoutMs: 80, tries: 1 })
    const all = Array.from({ length: LOOKUPS_AT_ONCE * 2 + 3 }, (_, i) => thrown(resolve(`h${i}.example`)))
    await sleep(30)
    // Two questions a name, and no more names than the limit while the first ones wait.
    expect(new Set(ns.asked.map((a) => a.split(' ')[1])).size).toBe(LOOKUPS_AT_ONCE)
    await Promise.all(all)
    expect(new Set(ns.asked.map((a) => a.split(' ')[1])).size).toBe(LOOKUPS_AT_ONCE * 2 + 3)
  })
})
