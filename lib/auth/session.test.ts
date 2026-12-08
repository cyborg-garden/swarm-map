import { describe, it, expect } from 'vitest'
import {
  SESSION_MESSAGE,
  computeSessionValue,
  hmacHex,
  timingSafeEqual,
  verifyToken,
  verifySession,
  signUserSession,
  readUserSession,
} from './session'

describe('session primitives', () => {
  it('computeSessionValue is deterministic and 64-char hex', async () => {
    const a = await computeSessionValue('secret-token')
    const b = await computeSessionValue('secret-token')
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('different tokens produce different session values', async () => {
    const a = await computeSessionValue('token-a')
    const b = await computeSessionValue('token-b')
    expect(a).not.toBe(b)
  })

  it('hmacHex matches computeSessionValue for the fixed message', async () => {
    expect(await hmacHex('k', SESSION_MESSAGE)).toBe(await computeSessionValue('k'))
  })

  it('timingSafeEqual: true for equal, false for differing or length-mismatched', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true)
    expect(timingSafeEqual('abc', 'abd')).toBe(false)
    expect(timingSafeEqual('abc', 'abcd')).toBe(false)
  })

  it('verifyToken accepts the correct token and rejects a wrong one', async () => {
    expect(await verifyToken('correct', 'correct')).toBe(true)
    expect(await verifyToken('wrong', 'correct')).toBe(false)
  })

  it('verifySession accepts a valid cookie and rejects a tampered one', async () => {
    const token = 'operator-token'
    const good = await computeSessionValue(token)
    expect(await verifySession(good, token)).toBe(true)

    // Flip one hex char → tampered cookie must be rejected.
    const tampered = (good[0] === 'a' ? 'b' : 'a') + good.slice(1)
    expect(await verifySession(tampered, token)).toBe(false)

    // Missing cookie → rejected.
    expect(await verifySession(undefined, token)).toBe(false)
    expect(await verifySession('', token)).toBe(false)
  })
})

describe('account sessions', () => {
  const TOKEN = 'operator-secret'
  const NOW = 1_800_000_000_000
  const claims = { uid: 'acct_0123456789ab', epoch: 3, exp: NOW + 60_000 }

  it('round-trips its claims', async () => {
    const cookie = await signUserSession(TOKEN, claims)
    expect(cookie).toMatch(/^u1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/)
    expect(await readUserSession(cookie, TOKEN, NOW)).toEqual(claims)
  })

  it('is refused once expired, to the millisecond', async () => {
    const cookie = await signUserSession(TOKEN, claims)
    expect(await readUserSession(cookie, TOKEN, claims.exp - 1)).toEqual(claims)
    expect(await readUserSession(cookie, TOKEN, claims.exp)).toBeNull()
  })

  it('is refused under another operator token', async () => {
    const cookie = await signUserSession(TOKEN, claims)
    expect(await readUserSession(cookie, 'other-secret', NOW)).toBeNull()
  })

  it('is refused when the claims are swapped under the old signature', async () => {
    const cookie = await signUserSession(TOKEN, claims)
    const other = await signUserSession(TOKEN, { ...claims, uid: 'acct_ffffffffffff' })
    const forged = `u1.${other.split('.')[1]}.${cookie.split('.')[2]}`
    expect(await readUserSession(forged, TOKEN, NOW)).toBeNull()
  })

  it('is never mistaken for the operator cookie, nor the operator cookie for it', async () => {
    const cookie = await signUserSession(TOKEN, claims)
    expect(await verifySession(cookie, TOKEN)).toBe(false)
    expect(await readUserSession(await computeSessionValue(TOKEN), TOKEN, NOW)).toBeNull()
  })

  it('a signature over claims is not a signature the operator cookie shares', async () => {
    // Were the two domains not separated, signing the operator message as a
    // "claims" body would mint the operator cookie.
    const body = 'aHNtLW9wZXJhdG9yLXYx'
    const signature = await hmacHex(TOKEN, 'hsm-account-v1.' + body)
    expect(signature).not.toBe(await computeSessionValue(TOKEN))
  })

  it.each([
    undefined,
    '',
    'u1',
    'u1.abc',
    'u1.abc.def.ghi',
    'u2.abc.def',
  ])('refuses the malformed cookie %j', async (cookie) => {
    expect(await readUserSession(cookie, TOKEN, NOW)).toBeNull()
  })

  it.each([
    ['no uid', { epoch: 1, exp: NOW + 1 }],
    ['empty uid', { uid: '', epoch: 1, exp: NOW + 1 }],
    ['epoch not a whole number', { uid: 'a', epoch: 1.5, exp: NOW + 1 }],
    ['epoch a string', { uid: 'a', epoch: '1', exp: NOW + 1 }],
    ['no expiry', { uid: 'a', epoch: 1 }],
    ['not an object', 7],
  ])('refuses well-signed claims with %s', async (_label, body) => {
    const encoded = Buffer.from(JSON.stringify(body)).toString('base64url')
    const signature = await hmacHex(TOKEN, 'hsm-account-v1.' + encoded)
    expect(await readUserSession(`u1.${encoded}.${signature}`, TOKEN, NOW)).toBeNull()
  })
})
