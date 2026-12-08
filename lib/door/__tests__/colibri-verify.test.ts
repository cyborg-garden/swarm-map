// @vitest-environment node
//
// What a read is checked against: the secret for one request, the code on a
// commit, the hash over a repo's records, and the hash of one record. The
// record and set hashes below were produced by the AT Protocol reference
// packages (@atproto/space 0.1.1 and its record encoder). With
// COLIBRI_REFERENCE_PACKAGES naming a folder that holds those packages, the
// secret and the code are checked against them too, both ways, with keys made
// for the run.
import { createECDH } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { cborEncode, cidOf, cidOfBytes, commitFromAnswer, commitHeader, commitMacHeaders, decapsulate, encapsulate, macRequest, p256DidKey, p256Point, SetHash, type Commit } from '../connectors/colibri-verify.ts'

// Keys are made when the tests run: none is kept in this file.
const author = createECDH('prime256v1'); author.generateKeys()
const authorDid = p256DidKey(author.getPublicKey(null, 'compressed'))
const share = encapsulate(authorDid)
const COMMIT: Commit = { ver: 1, repo: 'did:plc:alice', space: 'at:space/did:plc:org/a.b.room/k', rev: '3mwcj3b6uak2f', data: Buffer.from('QeqlVcNGuXu/nIMjZQW5d2nU3bskLEYl0VD9gH2irHo=', 'base64') }
const REF = { authorDid, keyShare: share.keyShare, headers: commitMacHeaders(COMMIT, share.keyShare, share.secret) as Record<string, string> }
const asked = { keyShare: share.keyShare, secret: share.secret, repo: 'did:plc:alice', space: 'at:space/did:plc:org/a.b.room/k' }
/** The folder holding the AT Protocol reference packages (`.../node_modules/@atproto`), for the cross-check at the end. */
const refDir = process.env.COLIBRI_REFERENCE_PACKAGES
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
  it('both sides of one request agree on its secret, and no two requests share one', () => {
    expect(decapsulate(author.getPrivateKey(), REF.keyShare)).toEqual(asked.secret)
    const a = encapsulate(REF.authorDid); const b = encapsulate(REF.authorDid)
    expect(decapsulate(author.getPrivateKey(), a.keyShare)).toEqual(a.secret)
    expect(asked.secret).toHaveLength(32)
    expect(a.keyShare).not.toBe(b.keyShare)
    expect(a.secret).not.toEqual(b.secret)
    expect(p256DidKey(Buffer.from(p256Point(REF.authorDid)).subarray(0, 33))).not.toBe(REF.authorDid)
    expect(() => p256Point('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toThrow('not a P-256 key')
  })

  it('takes a commit whose code a host made under the secret, and says what it is', () => {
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
      ['does not match', { ...REF.headers, signature: `mac=:${Buffer.alloc(32, 5).toString('base64')}:` }, asked],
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


describe.skipIf(!refDir)('Colibri read checks: against the reference packages', () => {
  it('agrees with the reference on the secret, the request and the code, each way round', async () => {
    const space = await import(/* @vite-ignore */ `${refDir}/space/dist/index.js`)
    const crypto = await import(/* @vite-ignore */ `${refDir}/crypto/dist/index.js`)
    const theirs = await crypto.P256Keypair.create({ exportable: true })
    const priv = Buffer.from(await theirs.export())
    // Their key share, opened here; ours, opened there.
    const enc = await space.encapsulate(theirs.did())
    expect(decapsulate(priv, enc.keyShare)).toEqual(Buffer.from(enc.sharedSecret))
    const ours = encapsulate(theirs.did())
    expect(Buffer.from(space.decapsulate(theirs, ours.keyShare))).toEqual(ours.secret)
    expect(space.formatMacRequest('atproto-space-commit', ours.keyShare)).toBe(macRequest(ours.keyShare))
    // A code their host makes is taken here, and one made here is taken by their check.
    const rc = new space.RepoCommit(); rc.add('a.b.c', 'k1', CIDS[0][1])
    const commit = rc.toCommit({ repo: 'did:plc:alice', space: 'at:space/did:plc:org/a.b.room/k', rev: '3mwcj3b6uak2f' })
    const req = space.parseMacRequest(macRequest(ours.keyShare), 'atproto-space-commit')
    const hdrs = space.createCommitMacHeaders(commit, { ...req, sharedSecret: space.decapsulate(theirs, ours.keyShare) }).headers
    const got = commitFromAnswer(hdrs, { keyShare: ours.keyShare, secret: ours.secret, repo: commit.repo, space: commit.space })
    expect(got.data).toEqual(Buffer.from(commit.data))
    expect(got.data).toEqual(new SetHash().add('a.b.c', 'k1', CIDS[0][1]).digest())
    const made = commitMacHeaders({ ...commit, data: Buffer.from(commit.data) }, ours.keyShare, ours.secret)
    expect(made).toEqual(hdrs)
    expect(() => space.verifyCommit(commit, { repo: commit.repo, space: commit.space, keyShare: ours.keyShare, sharedSecret: ours.secret, headers: new Headers(made) })).not.toThrow()
  })
})
