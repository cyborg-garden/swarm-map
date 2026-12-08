import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { POST } from './route'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { SESSION_COOKIE, USER_SESSION_TTL_MS, computeSessionValue, readUserSession } from '@/lib/auth/session'
import { createAccount, updateAccount } from '@/lib/auth/accounts'
import { resolveIdentity } from '@/lib/auth/identity'

const TOKEN = 'super-secret-operator-token'

function loginRequest(body: unknown): Request {
  return new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

afterEach(() => {
  delete process.env.HSM_OPERATOR_TOKEN
})

describe('POST /api/auth/login', () => {
  beforeEach(() => {
    process.env.HSM_OPERATOR_TOKEN = TOKEN
  })

  it('valid token → sets the hsm_session cookie', async () => {
    const res = await POST(loginRequest({ token: TOKEN }))
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie') || ''
    const expected = await computeSessionValue(TOKEN)
    expect(setCookie).toContain(`${SESSION_COOKIE}=${expected}`)
    expect(setCookie.toLowerCase()).toContain('httponly')
    expect(setCookie.toLowerCase()).toContain('samesite=lax')
    // http request → cookie must NOT be Secure (else browser drops it).
    expect(setCookie.toLowerCase()).not.toContain('secure')
  })

  it('wrong token → 401 and no cookie', async () => {
    const res = await POST(loginRequest({ token: 'nope' }))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    const body = await res.json()
    expect(body.error).toBeDefined()
  })

  it.each([[{}], [{ token: '' }], [{ token: 42 }], [{ token: null }]])('no usable token %j → 401, not an error', async (body) => {
    const res = await POST(loginRequest(body))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('marks the cookie Secure when served over https (x-forwarded-proto)', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ token: TOKEN }),
    })
    const res = await POST(req)
    expect((res.headers.get('set-cookie') || '').toLowerCase()).toContain('secure')
  })
})

describe('POST /api/auth/login — token unset (kill-switch)', () => {
  it('returns ok with authDisabled and sets no cookie', async () => {
    const res = await POST(loginRequest({ token: 'anything' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.authDisabled).toBe(true)
    expect(res.headers.get('set-cookie')).toBeNull()
  })
})

describe('POST /api/auth/login — an account sign-in code', () => {
  let dir: string
  let previousDataDir: string | undefined

  beforeEach(() => {
    process.env.HSM_OPERATOR_TOKEN = TOKEN
    previousDataDir = process.env.DATA_DIR
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-login-accounts-'))
    process.env.DATA_DIR = dir
  })
  afterEach(() => {
    process.env.DATA_DIR = previousDataDir
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function cookieValue(res: Response): string {
    const match = /hsm_session=([^;]+)/.exec(res.headers.get('set-cookie') || '')
    return match ? decodeURIComponent(match[1]) : ''
  }
  function auditLines(): Array<Record<string, unknown>> {
    try {
      return fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    } catch {
      return []
    }
  }

  it('sets a session that names the account, expires, and resolves to it', async () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const before = Date.now()
    const res = await POST(loginRequest({ token: code }))
    expect(res.status).toBe(200)

    const setCookie = (res.headers.get('set-cookie') || '').toLowerCase()
    expect(setCookie).toContain('httponly')
    expect(setCookie).toContain('samesite=lax')
    expect(setCookie).toContain('max-age=2592000')

    const claims = await readUserSession(cookieValue(res), TOKEN, Date.now())
    expect(claims).toMatchObject({ uid: account.id, epoch: 1 })
    expect(claims!.exp).toBeGreaterThanOrEqual(before + USER_SESSION_TTL_MS)

    expect(await resolveIdentity(cookieValue(res), TOKEN)).toEqual({
      id: account.id, name: 'Rowan', role: 'admin', kind: 'account',
    })
  })

  it('is not the operator cookie', async () => {
    const { code } = createAccount({ name: 'Rowan', role: 'owner', createdBy: 'operator' })
    const res = await POST(loginRequest({ token: code }))
    expect(cookieValue(res)).not.toBe(await computeSessionValue(TOKEN))
  })

  it('never echoes the code or the account back', async () => {
    const { code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const res = await POST(loginRequest({ token: code }))
    expect(await res.json()).toEqual({ ok: true })
  })

  it('a disabled account → 401 and no cookie', async () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    updateAccount(account.id, { disabled: true })
    const res = await POST(loginRequest({ token: code }))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('a code that was reset → 401', async () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    updateAccount(account.id, { resetCode: true })
    expect((await POST(loginRequest({ token: code }))).status).toBe(401)
  })

  it('an unknown code → 401, same answer as a wrong operator token', async () => {
    createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const unknown = await POST(loginRequest({ token: 'smc_' + 'A'.repeat(43) }))
    const wrong = await POST(loginRequest({ token: 'nope' }))
    expect(unknown.status).toBe(401)
    expect(await unknown.json()).toEqual(await wrong.json())
  })

  it('records who signed in, and nothing for a failed attempt', async () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    await POST(loginRequest({ token: 'nope' }))
    expect(auditLines()).toEqual([])
    await POST(loginRequest({ token: code }))
    await POST(loginRequest({ token: TOKEN }))
    expect(auditLines().map((l) => [l.who, l.what, l.target])).toEqual([
      ['Rowan', 'auth.login', account.id],
      ['operator', 'auth.login', 'operator'],
    ])
    expect(JSON.stringify(auditLines())).not.toContain(code)
  })
})
