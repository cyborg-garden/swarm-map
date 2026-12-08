// @vitest-environment node
//
// What a read is checked against: the secret for one request, the code on a
// commit, the hash over a repo's records, and the hash of one record. The
// fixed values below were produced by the AT Protocol reference packages
// (@atproto/space 0.1.1 and its record encoder) from throwaway keys.
import { describe, expect, it } from 'vitest'
import { cborEncode, cidOf, cidOfBytes, commitFromAnswer, commitHeader, commitMacHeaders, decapsulate, encapsulate, macRequest, p256DidKey, p256Point, SetHash, type Commit } from '../connectors/colibri-verify.ts'

const REF = {
  authorPrivate: 'c2961f4345bc35eb47feec7b357eb00df2e8095771d9b4dbe7977b9ebb3c5be7',
  authorDid: 'did:key:zDnaezLY1BHR8rZphB2AWiCjAFrnSxemnDWC12EVA2B1gQh9Z',
  keyShare: 'did:key:zDnaeyGsTjVw9pURf3Cnj4yCCDkd4RJ83Xo5fvkDEqqY1KVKL',
  agreed: '38445e0782fdd302b7c8feb6e36267e87d50e9c15e7968c0db1f8f57fe5c977f',
  headers: {
    'atproto-space-commit': 'ver=1, repo="did:plc:alice", space="at:space/did:plc:org/a.b.room/k", rev="3mwcj3b6uak2f", data=:QeqlVcNGuXu/nIMjZQW5d2nU3bskLEYl0VD9gH2irHo=:',
    'signature-input': 'mac=("atproto-space-commit";sf);keyid="did:key:zDnaeyGsTjVw9pURf3Cnj4yCCDkd4RJ83Xo5fvkDEqqY1KVKL";tag="atproto-space-commit"',
    signature: 'mac=:KSg/zDAPmflq9TkN3VSRN0+xKSD2sgzmy+ZqFlobBzE=:',
  },
}
const asked = { keyShare: REF.keyShare, secret: Buffer.from(REF.agreed, 'hex'), repo: 'did:plc:alice', space: 'at:space/did:plc:org/a.b.room/k' }
const CIDS: [unknown, string][] = [
  [{ $type: 'social.colibri.beta.message', text: 'héllo ✅', createdAt: '2026-12-08T00:00:00.000Z' }, 'bafyreiekjm75s4kskydsy37qh3whh4gi36yt3ajufhmlzkn7jsiogmyhhu'],
  [{ a: 1, bb: -1, c: [true, false, null, 23, 24, 255, 256, 65535, 65536, 4294967295, 4294967296, -24, -25, -4294967297], z: { y: '', x: { w: 'deep' } }, aa: 'k' }, 'bafyreifsqi4j7ilrjkjuihugzttbsmxksrh3muqidohyb3jmdzv37ggomq'],
  [{ $type: 'blob', ref: { $link: 'bafyreiekjm75s4kskydsy37qh3whh4gi36yt3ajufhmlzkn7jsiogmyhhu' }, mimeType: 'image/png', size: 3, raw: { $bytes: 'AQID' } }, 'bafyreihaeixhly2gclypirpn5puk5zrilummuxfkunfyxfxufqn3liiqxm'],
]

describe('Colibri read checks: one record', () => {
  it('gives a record body the hash the reference gives it: key order, number widths, links and bytes', () => {
    for (const [value, cid] of CIDS) expect(cidOf(value)).toBe(cid)
  })
  it('gives one hash whatever order the keys were written in, and another for any change', () => {
    expect(cidOf({ b: 1, a: 'x' })).toBe(cidOf({ a: 'x', b: 1 }))
    expect(cidOf({ a: 'x', b: 2 })).not.toBe(cidOf({ a: 'x', b: 1 }))
    expect(cidOf({ a: 'x', b: 1, c: undefined })).toBe(cidOf({ a: 'x', b: 1 }))
  })
  it('refuses what a record cannot hold', () => {
    expect(() => cborEncode(1.5)).toThrow('not a whole number')
    expect(() => cborEncode({ ref: { $link: 'Qmnotbase32' } })).toThrow('a link in a form that is not known')
    expect(() => cborEncode({ ref: { $link: 'b!!!' } })).toThrow('not base32')
    let deep: unknown = 1
    for (let i = 0; i < 70; i++) deep = [deep]
    expect(() => cborEncode(deep)).toThrow('nested too deep')
    expect(cidOfBytes(Buffer.alloc(0))).toBe('bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')
  })
})

describe('Colibri read checks: the hash over a repo', () => {
  const els: [string, string, string][] = [['a.b.c', 'k1', CIDS[0][1]], ['a.b.c', 'k2', CIDS[1][1]], ['x.y.z', 'self', 'bafyreids7xrzyvu67u2wkrxppwg6cvdnotonyfz3vir2euyv62kkxtqhbq']]
  it('adds up to the reference digest, in any order, and takes a record out again', () => {
    const digest = '41eaa555c346b97bbf9c83236505b97769d4ddbb242c4625d150fd807da2ac7a'
    expect(els.reduce((h, e) => h.add(...e), new SetHash()).digest().toString('hex')).toBe(digest)
    expect([...els].reverse().reduce((h, e) => h.add(...e), new SetHash()).digest().toString('hex')).toBe(digest)
    const more = els.reduce((h, e) => h.add(...e), new SetHash()).add('a.b.c', 'k9', CIDS[2][1])
    expect(more.digest().toString('hex')).not.toBe(digest)
    expect(more.remove('a.b.c', 'k9', CIDS[2][1]).digest().toString('hex')).toBe(digest)
  })
  it('follows ops: an edit swaps one version for the next, a delete takes the last out, and the state can be stored', () => {
    const h = new SetHash()
    h.applyOp({ collection: 'a.b.c', rkey: 'k1', cid: CIDS[1][1], prev: null })
    h.applyOp({ collection: 'a.b.c', rkey: 'k1', cid: CIDS[0][1], prev: CIDS[1][1] })
    expect(h.digest()).toEqual(new SetHash().add('a.b.c', 'k1', CIDS[0][1]).digest())
    expect(new SetHash(h.state()).digest()).toEqual(h.digest())
    expect(h.copy().applyOp({ collection: 'a.b.c', rkey: 'k1', cid: null, prev: CIDS[0][1] }).digest()).toEqual(new SetHash().digest())
    expect(() => new SetHash(Buffer.alloc(10))).toThrow('wrong length')
  })
})

describe('Colibri read checks: the secret and the code on a commit', () => {
  it('derives the reference secret from a key share and the repo key, and both sides agree on a fresh one', () => {
    expect(decapsulate(Buffer.from(REF.authorPrivate, 'hex'), REF.keyShare).toString('hex')).toBe(REF.agreed)
    const a = encapsulate(REF.authorDid); const b = encapsulate(REF.authorDid)
    expect(decapsulate(Buffer.from(REF.authorPrivate, 'hex'), a.keyShare)).toEqual(a.secret)
    expect(a.keyShare).not.toBe(b.keyShare)
    expect(a.secret).not.toEqual(b.secret)
    expect(p256DidKey(Buffer.from(p256Point(REF.authorDid)).subarray(0, 33))).not.toBe(REF.authorDid)
    expect(() => p256Point('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toThrow('not a P-256 key')
  })

  it('takes a commit whose code the reference host made, and says what it is', () => {
    const c = commitFromAnswer(REF.headers, asked)
    expect({ ...c, data: c.data.toString('base64') }).toEqual({ ver: 1, repo: 'did:plc:alice', space: asked.space, rev: '3mwcj3b6uak2f', data: 'QeqlVcNGuXu/nIMjZQW5d2nU3bskLEYl0VD9gH2irHo=' })
    expect(macRequest(REF.keyShare)).toBe(REF.headers['signature-input'])
    expect(commitMacHeaders(c, REF.keyShare, asked.secret)).toEqual(REF.headers)
  })

  it('refuses a commit changed in any part, a code under another secret or for another request, and a commit for another repo or space', () => {
    const header = REF.headers['atproto-space-commit']
    const bad: [string, Record<string, string | undefined>, typeof asked][] = [
      ['does not match', { ...REF.headers, 'atproto-space-commit': header.replace('3mwcj3b6uak2f', '3mwcj3b6uak2g') }, asked],
      ['does not match', { ...REF.headers, 'atproto-space-commit': header.replace('did:plc:alice', 'did:plc:alicf') }, asked],
      ['does not match', { ...REF.headers, 'atproto-space-commit': header.replace('QeqlV', 'QeqlW') }, asked],
      ['does not match', { ...REF.headers, signature: 'mac=:KSg/zDAPmflq9TkN3VSRN0+xKSD2sgzmy+ZqFlobBzA=:' }, asked],
      ['does not match', REF.headers, { ...asked, secret: Buffer.alloc(32, 1) }],
      ['no commit code for this request', REF.headers, { ...asked, keyShare: REF.authorDid }],
      ['no commit code', { ...REF.headers, signature: undefined }, asked],
      ['no commit code', { ...REF.headers, 'atproto-space-commit': undefined }, asked],
      ['malformed', { ...REF.headers, signature: 'mac="text"' }, asked],
      ['malformed', { ...REF.headers, signature: 'other=:AAAA:' }, asked],
      ['header is malformed', { ...REF.headers, 'atproto-space-commit': `${header}, extra=1` }, asked],
      ['header is malformed', { ...REF.headers, 'atproto-space-commit': header.replace('ver=1, ', '') }, asked],
    ]
    for (const [why, headers, o] of bad) expect(() => commitFromAnswer(headers, o)).toThrow(why)
    // A true code, for a commit that is not the one asked for.
    const other: Commit = { ver: 1, repo: 'did:plc:bob', space: asked.space, rev: '3mwcj3b6uak2f', data: Buffer.alloc(32) }
    expect(() => commitFromAnswer(commitMacHeaders(other, REF.keyShare, asked.secret), asked)).toThrow('for another repo')
    expect(() => commitFromAnswer(commitMacHeaders({ ...other, repo: asked.repo, space: 'at:space/did:plc:org/a.b.room/other' }, REF.keyShare, asked.secret), asked)).toThrow('for another space')
    expect(() => commitFromAnswer(commitMacHeaders({ ...other, repo: asked.repo, ver: 2 }, REF.keyShare, asked.secret), asked)).toThrow('version that is not known')
    expect(commitHeader(other)).toContain('repo="did:plc:bob"')
  })

  it('finds the code among several, and takes a header list for no header', () => {
    const many = { ...REF.headers, 'signature-input': `sig=("x");tag="other", ${REF.headers['signature-input']}`, signature: `sig=:AAAA:, ${REF.headers.signature}` }
    expect(commitFromAnswer(many, asked).rev).toBe('3mwcj3b6uak2f')
    expect(() => commitFromAnswer({ ...REF.headers, signature: [REF.headers.signature, REF.headers.signature] }, asked)).toThrow('no commit code')
  })
})
