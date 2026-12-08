import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { POST } from './route'
import { SESSION_COOKIE, computeSessionValue, signUserSession } from '@/lib/auth/session'
import { createAccount, findAccountForSession } from '@/lib/auth/accounts'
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
  fs.rmSync(dir, { recursive: true, force: true })
})

function logout(cookie?: string, extra = ''): Request {
  const headers = new Headers()
  if (cookie !== undefined) headers.set('cookie', `theme=dark; ${SESSION_COOKIE}=${encodeURIComponent(cookie)}${extra}`)
  return new Request('http://localhost:3000/api/auth/logout', { method: 'POST', headers })
}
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

describe('POST /api/auth/logout', () => {
  it('ends an account session on the server, so a copy of the cookie is worthless', async () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: FAR() })
    expect(await resolveIdentity(cookie, TOKEN)).not.toBeNull()

    const res = await POST(logout(cookie))
    expect(res.status).toBe(200)
    expect(cleared(res)).toBe(true)
    expect(await resolveIdentity(cookie, TOKEN)).toBeNull()
    expect(auditLines().map((l) => [l.who, l.what, l.target])).toEqual([['Rowan', 'auth.logout', account.id]])
  })

  it('leaves the sign-in code working, and other accounts alone', async () => {
    const rowan = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const sage = createAccount({ name: 'Sage', role: 'owner', createdBy: 'operator' })
    const sageCookie = await signUserSession(TOKEN, { uid: sage.account.id, epoch: 1, exp: FAR() })
    await POST(logout(await signUserSession(TOKEN, { uid: rowan.account.id, epoch: 1, exp: FAR() })))

    expect(findAccountForSession(rowan.account.id)).toMatchObject({ epoch: 2, disabled: false })
    expect(findAccountForSession(sage.account.id)).toMatchObject({ epoch: 1 })
    expect(await resolveIdentity(sageCookie, TOKEN)).not.toBeNull()
  })

  it.each([
    ['a cookie signed with another token', async (id: string) => signUserSession('other-token', { uid: id, epoch: 1, exp: FAR() })],
    ['an expired cookie', async (id: string) => signUserSession(TOKEN, { uid: id, epoch: 1, exp: Date.now() - 1 })],
    ['a cookie from an earlier epoch', async (id: string) => signUserSession(TOKEN, { uid: id, epoch: 0, exp: FAR() })],
    ['garbage', async () => 'u1.%%%.zz'],
  ])('%s signs nobody out, and the cookie is still cleared', async (_label, forge) => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const res = await POST(logout(await forge(account.id)))
    expect(res.status).toBe(200)
    expect(cleared(res)).toBe(true)
    expect(findAccountForSession(account.id)!.epoch).toBe(1)
    expect(auditLines()).toEqual([])
  })

  it('the operator cookie is cleared and no account is touched', async () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const res = await POST(logout(await computeSessionValue(TOKEN)))
    expect(cleared(res)).toBe(true)
    expect(findAccountForSession(account.id)!.epoch).toBe(1)
  })

  it('no cookie, a cookie that will not decode, and no operator token all still clear', async () => {
    expect(cleared(await POST(logout()))).toBe(true)
    const undecodable = new Request('http://localhost:3000/api/auth/logout', {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE}=%E0%A4%A` },
    })
    expect(cleared(await POST(undecodable))).toBe(true)
    delete process.env.HSM_OPERATOR_TOKEN
    expect(cleared(await POST(logout('anything')))).toBe(true)
  })

  it('a broken accounts file does not stop a sign-out', async () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: FAR() })
    fs.writeFileSync(path.join(dir, 'accounts.json'), '{ nope')
    const res = await POST(logout(cookie))
    expect(res.status).toBe(200)
    expect(cleared(res)).toBe(true)
  })
})
