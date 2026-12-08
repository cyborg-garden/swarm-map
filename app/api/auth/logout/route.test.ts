import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { POST } from './route'
import { SESSION_COOKIE, computeSessionValue, signUserSession } from '@/lib/auth/session'
import { createAccount, findAccountForSession, updateAccount } from '@/lib/auth/accounts'
import { resolveIdentity } from '@/lib/auth/identity'

const TOKEN = 'super-secret-operator-token'
let dir: string
let previousDataDir: string | undefined

beforeEach(() => {
  process.env.HSM_OPERATOR_TOKEN = TOKEN
  previousDataDir = process.env.DATA_DIR
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-logout-'))
  process.env.DATA_DIR = dir
})
afterEach(() => {
  delete process.env.HSM_OPERATOR_TOKEN
  process.env.DATA_DIR = previousDataDir
  fs.chmodSync(dir, 0o700)
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A sign-out as the dashboard sends it, unless `headers` says otherwise. */
function logout(cookieHeader?: string, headers: Record<string, string> = { 'x-sm-sign-out': 'everywhere' }): Request {
  const all = new Headers(headers)
  if (cookieHeader !== undefined) all.set('cookie', cookieHeader)
  return new Request('http://localhost:3000/api/auth/logout', { method: 'POST', headers: all })
}
const jar = (value: string) => `theme=dark; ${SESSION_COOKIE}=${encodeURIComponent(value)}`

function cleared(res: Response): boolean {
  const setCookie = (res.headers.get('set-cookie') || '').toLowerCase()
  return setCookie.includes(`${SESSION_COOKIE}=;`) && setCookie.includes('max-age=0')
}
function auditLines(): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const FAR = () => Date.now() + 60 * 60 * 1000

async function rowan() {
  const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
  const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: FAR() })
  return { account, code, cookie }
}
const epochOf = (id: string) => findAccountForSession(id)!.epoch

describe('POST /api/auth/logout', () => {
  it('ends an account session on the server, so a copy of the cookie is worthless', async () => {
    const { account, cookie } = await rowan()
    expect(await resolveIdentity(cookie, TOKEN)).not.toBeNull()

    const res = await POST(logout(jar(cookie)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, sessionsEnded: true })
    expect(cleared(res)).toBe(true)
    expect(await resolveIdentity(cookie, TOKEN)).toBeNull()
    expect(auditLines().map((l) => [l.who, l.what, l.target])).toEqual([['Rowan', 'auth.logout', account.id]])
  })

  it('leaves other accounts alone', async () => {
    const { account, cookie } = await rowan()
    const sage = createAccount({ name: 'Sage', role: 'owner', createdBy: 'operator' })
    const sageCookie = await signUserSession(TOKEN, { uid: sage.account.id, epoch: 1, exp: FAR() })
    await POST(logout(jar(cookie)))

    expect(findAccountForSession(account.id)).toMatchObject({ epoch: 2, disabled: false })
    expect(epochOf(sage.account.id)).toBe(1)
    expect(await resolveIdentity(sageCookie, TOKEN)).not.toBeNull()
  })

  describe('without the sign-out header, as a page on another port would send it', () => {
    it.each([
      ['no header at all', {}],
      ['another value', { 'x-sm-sign-out': '1' }],
      ['a look-alike header', { 'x-sm-signout': 'everywhere' }],
      ['a browser saying same-origin, with no header', { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3000' }],
    ])('%s: the cookie is cleared, the sessions are left, and the reply says so', async (_label, headers) => {
      const { account, cookie } = await rowan()
      const res = await POST(logout(jar(cookie), headers))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, sessionsEnded: false })
      expect(cleared(res)).toBe(true)
      expect(epochOf(account.id)).toBe(1)
      expect(await resolveIdentity(cookie, TOKEN)).not.toBeNull()
      expect(auditLines()).toEqual([])
    })
  })

  it.each([
    ['a cookie signed with another token', async (id: string) => signUserSession('other-token', { uid: id, epoch: 1, exp: FAR() })],
    ['an expired cookie', async (id: string) => signUserSession(TOKEN, { uid: id, epoch: 1, exp: Date.now() - 1 })],
    ['a cookie from an earlier epoch', async (id: string) => signUserSession(TOKEN, { uid: id, epoch: 0, exp: FAR() })],
    ['a cookie for an account that does not exist', async () => signUserSession(TOKEN, { uid: 'acct_000000000000', epoch: 1, exp: FAR() })],
    ['garbage', async () => 'u1.%%%.zz'],
  ])('%s signs nobody out, and the cookie is still cleared', async (_label, forge) => {
    const { account } = await rowan()
    const res = await POST(logout(jar(await forge(account.id))))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, sessionsEnded: false })
    expect(cleared(res)).toBe(true)
    expect(epochOf(account.id)).toBe(1)
    expect(auditLines()).toEqual([])
  })

  it('a disabled account has no sessions to end', async () => {
    const { account } = await rowan()
    updateAccount(account.id, { disabled: true })
    const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 2, exp: FAR() })
    expect(await (await POST(logout(jar(cookie)))).json()).toEqual({ ok: true, sessionsEnded: false })
    expect(epochOf(account.id)).toBe(2)
  })

  it('the operator cookie is cleared and no account is touched', async () => {
    const { account } = await rowan()
    const res = await POST(logout(jar(await computeSessionValue(TOKEN))))
    expect(await res.json()).toEqual({ ok: true, sessionsEnded: false })
    expect(cleared(res)).toBe(true)
    expect(epochOf(account.id)).toBe(1)
  })

  it('no cookie, a cookie that will not decode, and no operator token all still clear', async () => {
    expect(cleared(await POST(logout()))).toBe(true)
    expect(cleared(await POST(logout(`${SESSION_COOKIE}=%E0%A4%A`)))).toBe(true)
    delete process.env.HSM_OPERATOR_TOKEN
    expect(cleared(await POST(logout(jar('anything'))))).toBe(true)
  })

  describe('when the sessions cannot be ended, it says so and still clears the cookie', () => {
    it.each([
      ['the accounts file cannot be replaced', () => fs.chmodSync(dir, 0o500)],
      ['the accounts file is not valid', () => fs.writeFileSync(path.join(dir, 'accounts.json'), '{ nope')],
      ['the accounts file cannot be read', () => fs.chmodSync(path.join(dir, 'accounts.json'), 0o000)],
    ])('%s', async (_label, breakIt) => {
      const { cookie } = await rowan()
      const good = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf-8')
      breakIt()
      const res = await POST(logout(jar(cookie)))
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'sessions on other devices could not be ended', sessionsEnded: false })
      expect(cleared(res)).toBe(true)
      expect(auditLines()).toEqual([])

      // What the 500 is there to admit: put the file back and the copy works.
      fs.chmodSync(dir, 0o700)
      fs.chmodSync(path.join(dir, 'accounts.json'), 0o600)
      fs.writeFileSync(path.join(dir, 'accounts.json'), good)
      expect(await resolveIdentity(cookie, TOKEN)).not.toBeNull()
    })

    it('but a cookie this server never signed, or the operator cookie, is no reason to fail', async () => {
      await rowan()
      fs.writeFileSync(path.join(dir, 'accounts.json'), '{ nope')
      expect((await POST(logout(jar('u1.abc.def')))).status).toBe(200)
      expect((await POST(logout(jar(await computeSessionValue(TOKEN))))).status).toBe(200)
    })
  })

  it('ends the session whichever of two same-named cookies holds it', async () => {
    for (const order of ['first', 'last'] as const) {
      const { account } = createAccount({ name: `Rowan ${order}`, role: 'admin', createdBy: 'operator' })
      const cookie = encodeURIComponent(await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: FAR() }))
      const pair = order === 'first'
        ? `${SESSION_COOKIE}=${cookie}; ${SESSION_COOKIE}=garbage`
        : `${SESSION_COOKIE}=garbage; ${SESSION_COOKIE}=${cookie}`
      await POST(logout(pair))
      expect(epochOf(account.id), order).toBe(2)
    }
  })

  it('the same session sent twice is ended once', async () => {
    const { account, cookie } = await rowan()
    const one = `${SESSION_COOKIE}=${encodeURIComponent(cookie)}`
    await POST(logout(`${one}; ${one}`))
    expect(epochOf(account.id)).toBe(2)
    expect(auditLines()).toHaveLength(1)
  })
})
