// What the Colibri connector checks a read against. No network code here.
//
// A member's server answers a read of a repo with the repo's commit: its
// revision, and a hash over every record the repo holds in the space. The
// server proves the commit comes from the holder of the repo's own key with a
// code made under a secret agreed for that one request. Three checks follow:
//   - the code is right for the commit (commitFromAnswer), so the commit is
//     the repo's own word and names the repo, space and revision asked for;
//   - the records read add up to the commit's hash (SetHash);
//   - each record's body encodes to the hash it is listed under (cidOf).
// Each follows the AT Protocol reference implementation (@atproto/space).
import { createECDH, createHash, createHmac, ECDH, timingSafeEqual } from 'node:crypto'
import { blake3 } from '@noble/hashes/blake3'

const utf8 = (s: string): Buffer => Buffer.from(s, 'utf8')

// ---- did:key for P-256 ----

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
export function unbase58(text: string): Buffer {
  const bytes: number[] = []
  for (const ch of text) {
    let carry = BASE58.indexOf(ch)
    if (carry < 0) throw new Error('colibri verify: not base58')
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8 }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8 }
  }
  for (const ch of text) { if (ch !== '1') break; bytes.push(0) }
  return Buffer.from(bytes.reverse())
}
/** A compressed P-256 point as a `did:key`. */
export const p256DidKey = (compressed: Uint8Array): string => `did:key:z${base58(Buffer.concat([Buffer.from([0x80, 0x24]), compressed]))}`
/** The uncompressed point (0x04, x, y) of a P-256 `did:key`, or of its bare multibase form. */
export function p256Point(didKey: string): Buffer {
  const multibase = didKey.startsWith('did:key:') ? didKey.slice(8) : didKey
  if (!multibase.startsWith('z')) throw new Error('colibri verify: not a P-256 key')
  const raw = unbase58(multibase.slice(1))
  if (raw.length !== 35 || raw[0] !== 0x80 || raw[1] !== 0x24) throw new Error('colibri verify: not a P-256 key')
  try {
    return Buffer.from(ECDH.convertKey(raw.subarray(2), 'prime256v1', undefined, undefined, 'uncompressed') as Buffer)
  } catch { throw new Error('colibri verify: not a P-256 key') }
}

// ---- The secret for one request ----

const u16 = (n: number): Buffer => Buffer.from([n >>> 8, n & 0xff])
const HPKE_VERSION = utf8('HPKE-v1')
// DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, export only.
const KEM_ID = Buffer.concat([utf8('KEM'), u16(0x0010)])
const SUITE_ID = Buffer.concat([utf8('HPKE'), u16(0x0010), u16(0x0001), u16(0xffff)])
const EMPTY = Buffer.alloc(0)
const hmac = (key: Uint8Array, data: Uint8Array): Buffer => createHmac('sha256', key).update(data).digest()
const labeledExtract = (id: Buffer, salt: Buffer, label: string, ikm: Uint8Array): Buffer => hmac(salt, Buffer.concat([HPKE_VERSION, id, utf8(label), ikm]))
// One block of HKDF-Expand: every length asked for here is 32 bytes.
const labeledExpand = (id: Buffer, prk: Buffer, label: string, info: Uint8Array): Buffer => hmac(prk, Buffer.concat([u16(32), HPKE_VERSION, id, utf8(label), info, Buffer.from([1])]))
/** HPKE base-mode set-up and an export with an empty context, from the ECDH result and both public points. */
function exportSecret(dh: Uint8Array, share: Uint8Array, author: Uint8Array): Buffer {
  const eaePrk = labeledExtract(KEM_ID, EMPTY, 'eae_prk', dh)
  const kemSecret = labeledExpand(KEM_ID, eaePrk, 'shared_secret', Buffer.concat([share, author]))
  const pskIdHash = labeledExtract(SUITE_ID, EMPTY, 'psk_id_hash', EMPTY)
  const infoHash = labeledExtract(SUITE_ID, EMPTY, 'info_hash', utf8('atproto-mac'))
  const secret = labeledExtract(SUITE_ID, kemSecret, 'secret', EMPTY)
  const exporter = labeledExpand(SUITE_ID, secret, 'exp', Buffer.concat([Buffer.from([0]), pskIdHash, infoHash]))
  return labeledExpand(SUITE_ID, exporter, 'sec', EMPTY)
}
/** A key share made for one request to the holder of `authorKey`, and the secret the two then have in common. */
export function encapsulate(authorKey: string): { keyShare: string; secret: Buffer } {
  const author = p256Point(authorKey)
  const mine = createECDH('prime256v1')
  mine.generateKeys()
  const share = mine.getPublicKey(null, 'uncompressed')
  return { keyShare: p256DidKey(mine.getPublicKey(null, 'compressed')), secret: exportSecret(mine.computeSecret(author), share, author) }
}
/** The repo host's side: the same secret, from the key share and the author's private key (32 bytes). */
export function decapsulate(authorPrivate: Uint8Array, keyShare: string): Buffer {
  const author = createECDH('prime256v1')
  author.setPrivateKey(Buffer.from(authorPrivate))
  const share = p256Point(keyShare)
  return exportSecret(author.computeSecret(share), share, author.getPublicKey(null, 'uncompressed'))
}

// ---- The code on a commit ----

export interface Commit { ver: number; repo: string; space: string; rev: string; data: Buffer }
const PROFILE = 'atproto-space-commit'
/** What is asked for: a code over the commit header, under the secret for `keyShare`. */
export const macRequestParams = (keyShare: string): string => `("${PROFILE}";sf);keyid="${keyShare}";tag="${PROFILE}"`
export const macRequest = (keyShare: string): string => `mac=${macRequestParams(keyShare)}`
const paddedBase64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
/** The commit header as the reference host writes it. */
export const commitHeader = (c: Commit): string => `ver=${c.ver}, repo="${c.repo}", space="${c.space}", rev="${c.rev}", data=:${paddedBase64(c.data)}:`
const macBase = (header: string, params: string): Buffer => utf8(`"${PROFILE}";sf: ${header.trim()}\n"@signature-params": ${params}`)
/** The repo host's side: the headers that answer a request for a code. For the fake and for tests. */
export function commitMacHeaders(c: Commit, keyShare: string, secret: Uint8Array): Record<string, string> {
  const header = commitHeader(c)
  const params = macRequestParams(keyShare)
  return { [PROFILE]: header, 'signature-input': `mac=${params}`, signature: `mac=:${paddedBase64(hmac(secret, macBase(header, params)))}:` }
}

/** The members of a structured-field dictionary, split where a comma stands outside a string, a list and a byte sequence. */
function members(field: string): Map<string, string> | undefined {
  const out = new Map<string, string>()
  let at = 0
  let quoted = false; let bytes = false; let depth = 0
  const take = (end: number): boolean => {
    const part = field.slice(at, end).trim()
    const eq = part.indexOf('=')
    if (eq <= 0 || !/^[a-z*][a-z0-9_\-.*]*$/.test(part.slice(0, eq))) return false
    out.set(part.slice(0, eq), part.slice(eq + 1))
    return true
  }
  for (let i = 0; i < field.length; i++) {
    const ch = field[i]
    if (quoted) { if (ch === '\\') i++; else if (ch === '"') quoted = false; continue }
    if (bytes) { if (ch === ':') bytes = false; continue }
    if (ch === '"') quoted = true
    else if (ch === ':') bytes = true
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { if (!take(i)) return undefined; at = i + 1 }
  }
  if (quoted || bytes || depth !== 0 || !take(field.length)) return undefined
  return out
}
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
function byteItem(item: string | undefined): Buffer | undefined {
  if (item === undefined || item.length < 2 || !item.startsWith(':') || !item.endsWith(':') || !BASE64.test(item.slice(1, -1))) return undefined
  return Buffer.from(item.slice(1, -1), 'base64')
}
// A string here is a DID, a space reference or a revision: none holds a quote, a backslash or a control character.
const stringItem = (item: string | undefined): string | undefined => (item !== undefined && /^"[\x20\x21\x23-\x5b\x5d-\x7e]*"$/.test(item) ? item.slice(1, -1) : undefined)

type Headers = Record<string, string | string[] | undefined>
const one = (h: Headers, name: string): string | undefined => { const v = h[name]; return typeof v === 'string' ? v : undefined }

/**
 * The commit an answer carries, once its code is checked. Throws unless the answer has a commit
 * header, a code for this request's key share that is right for that header under `secret`, and a
 * commit of the version, repo and space asked for.
 */
export function commitFromAnswer(headers: Headers, o: { keyShare: string; secret: Uint8Array; repo: string; space: string }): Commit {
  const header = one(headers, PROFILE)
  const inputs = members(one(headers, 'signature-input') ?? '')
  const signatures = members(one(headers, 'signature') ?? '')
  if (header === undefined || !inputs || !signatures) throw new Error('colibri verify: the answer carries no commit code')
  const params = macRequestParams(o.keyShare)
  // The host answers under the parameters that were asked for, for this key share and no other.
  const labels = [...inputs].filter(([, v]) => v === params).map(([k]) => k)
  if (labels.length !== 1) throw new Error('colibri verify: the answer carries no commit code for this request')
  const code = byteItem(signatures.get(labels[0]))
  const fields = members(header)
  if (!code || !fields) throw new Error('colibri verify: the commit code is malformed')
  const ver = fields.get('ver'); const repo = stringItem(fields.get('repo')); const space = stringItem(fields.get('space'))
  const rev = stringItem(fields.get('rev')); const data = byteItem(fields.get('data'))
  if (ver === undefined || !/^\d{1,3}$/.test(ver) || repo === undefined || space === undefined || rev === undefined || !data || fields.size !== 5) throw new Error('colibri verify: the commit header is malformed')
  const commit: Commit = { ver: Number(ver), repo, space, rev, data }
  // The code covers the header as written out again from its parts.
  const want = hmac(o.secret, macBase(commitHeader(commit), params))
  if (code.length !== want.length || !timingSafeEqual(code, want)) throw new Error('colibri verify: the commit code does not match')
  if (commit.ver !== 1) throw new Error('colibri verify: a commit of a version that is not known')
  if (commit.repo !== o.repo) throw new Error('colibri verify: the commit is for another repo')
  if (commit.space !== o.space) throw new Error('colibri verify: the commit is for another space')
  return commit
}

// ---- The hash over a repo's records ----

const LANES = 1024
/** A set hash: every record adds 1024 16-bit lanes, so the result depends on the set and not on the order. */
export class SetHash {
  private readonly lanes: Uint16Array
  constructor(state?: Uint8Array) {
    this.lanes = new Uint16Array(LANES)
    if (state) {
      if (state.length !== LANES * 2) throw new Error('colibri verify: a set hash state of the wrong length')
      for (let i = 0; i < LANES; i++) this.lanes[i] = state[2 * i] | (state[2 * i + 1] << 8)
    }
  }
  private fold(collection: string, rkey: string, cid: string, sign: 1 | -1): this {
    const wide = blake3(utf8(`${collection}/${rkey}/${cid}`), { dkLen: LANES * 2 })
    for (let i = 0; i < LANES; i++) this.lanes[i] += sign * (wide[2 * i] | (wide[2 * i + 1] << 8))
    return this
  }
  add(collection: string, rkey: string, cid: string): this { return this.fold(collection, rkey, cid, 1) }
  remove(collection: string, rkey: string, cid: string): this { return this.fold(collection, rkey, cid, -1) }
  /** One op: the version it replaced goes out, the version it wrote comes in. */
  applyOp(op: { collection: string; rkey: string; cid: string | null; prev: string | null }): this {
    if (op.prev) this.remove(op.collection, op.rkey, op.prev)
    if (op.cid) this.add(op.collection, op.rkey, op.cid)
    return this
  }
  state(): Buffer {
    const out = Buffer.alloc(LANES * 2)
    for (let i = 0; i < LANES; i++) out.writeUInt16LE(this.lanes[i], 2 * i)
    return out
  }
  copy(): SetHash { return new SetHash(this.state()) }
  /** What a commit's `data` holds. */
  digest(): Buffer { return createHash('sha256').update(this.state()).digest() }
}

// ---- The hash of one record ----

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
function base32(bytes: Uint8Array): string {
  let out = ''; let bits = 0; let acc = 0
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8
    while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5 }
    acc &= (1 << bits) - 1
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31]
  return out
}
function unbase32(text: string): Buffer {
  const out: number[] = []
  let bits = 0; let acc = 0
  for (const ch of text) {
    const v = B32.indexOf(ch)
    if (v < 0) throw new Error('colibri verify: not base32')
    acc = (acc << 5) | v; bits += 5
    if (bits >= 8) { out.push((acc >>> (bits - 8)) & 0xff); bits -= 8 }
    acc &= (1 << bits) - 1
  }
  return Buffer.from(out)
}
function head(major: number, n: number): Buffer {
  const m = major << 5
  if (n < 24) return Buffer.from([m | n])
  if (n < 0x100) return Buffer.from([m | 24, n])
  if (n < 0x10000) return Buffer.from([m | 25, n >>> 8, n & 0xff])
  if (n < 0x100000000) { const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(n, 1); return b }
  const b = Buffer.alloc(9); b[0] = m | 27; b.writeUInt32BE(Math.floor(n / 0x100000000), 1); b.writeUInt32BE(n >>> 0, 5); return b
}
/**
 * A record body in the canonical binary form its hash is taken over (DAG-CBOR): maps with keys
 * ordered by length and then by bytes, whole numbers only, `{"$link"}` as a link and `{"$bytes"}`
 * as bytes. Throws on anything the data model does not hold.
 */
export function cborEncode(v: unknown, depth = 0): Buffer {
  if (depth > 64) throw new Error('colibri verify: a record nested too deep')
  if (v === null) return Buffer.from([0xf6])
  if (v === true) return Buffer.from([0xf5])
  if (v === false) return Buffer.from([0xf4])
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('colibri verify: a number that is not a whole number')
    return v >= 0 ? head(0, v) : head(1, -v - 1)
  }
  if (typeof v === 'string') { const b = utf8(v); return Buffer.concat([head(3, b.length), b]) }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map((x) => cborEncode(x, depth + 1))])
  if (typeof v !== 'object') throw new Error('colibri verify: a value a record cannot hold')
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter((k) => o[k] !== undefined)
  if (keys.length === 1 && keys[0] === '$link' && typeof o.$link === 'string') {
    if (!o.$link.startsWith('b')) throw new Error('colibri verify: a link in a form that is not known')
    const cid = unbase32(o.$link.slice(1))
    return Buffer.concat([Buffer.from([0xd8, 0x2a]), head(2, cid.length + 1), Buffer.from([0]), cid])
  }
  if (keys.length === 1 && keys[0] === '$bytes' && typeof o.$bytes === 'string') {
    const b = Buffer.from(o.$bytes, 'base64')
    return Buffer.concat([head(2, b.length), b])
  }
  const pairs = keys.map((k) => ({ k: utf8(k), v: o[k] })).sort((a, b) => a.k.length - b.k.length || Buffer.compare(a.k, b.k))
  return Buffer.concat([head(5, pairs.length), ...pairs.flatMap((p) => [head(3, p.k.length), p.k, cborEncode(p.v, depth + 1)])])
}
/** The content hash a record body is listed under: a version 1 CID, DAG-CBOR, SHA-256, in base32. */
export const cidOf = (value: unknown): string => `b${base32(Buffer.concat([Buffer.from([0x01, 0x71, 0x12, 0x20]), createHash('sha256').update(cborEncode(value)).digest()]))}`
/** The content hash of raw bytes, as a blob is listed: a version 1 CID, raw, SHA-256, in base32. */
export const cidOfBytes = (bytes: Uint8Array): string => `b${base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), createHash('sha256').update(bytes).digest()]))}`
