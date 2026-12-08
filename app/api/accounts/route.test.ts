import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { GET, POST } from './route'
import { PATCH, DELETE } from './[id]/route'
import { GET as ME } from '../auth/me/route'
import { findAccountByCode, listAccounts } from '@/lib/auth/accounts'
import { applyIdentityHeaders, OPERATOR_IDENTITY, type Identity } from '@/lib/auth/identity'

let dir: string
let previousDataDir: string | undefined

beforeEach(() => {
  previousDataDir = process.env.DATA_DIR
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-accounts-route-'))
  process.env.DATA_DIR = dir
})
afterEach(() => {
  process.env.DATA_DIR = previousDataDir
  fs.rmSync(dir, { recursive: true, force: true })
})

const OWNER: Identity = { id: 'acct_aaaaaaaaaaaa', name: 'Sage', role: 'owner', kind: 'account' }
const ADMIN: Identity = { id: 'acct_bbbbbbbbbbbb', name: 'Rowan', role: 'admin', kind: 'account' }

/** A request as the gate would pass it on: identity in headers, or none. */
function request(method: string, as: Identity | null, body?: unknown, url = 'http://localhost:3000/api/accounts'): Request {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (as) applyIdentityHeaders(headers, as)
  return new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}
const at = (id: string) => ({ params: Promise.resolve({ id }) })

function auditLines(): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

async function make(name = 'Ash', role = 'admin', as: Identity = OWNER) {
  const res = await POST(request('POST', as, { name, role }))
  return { res, body: await res.json() }
}

describe('account routes', () => {
  it('an owner makes an account and is handed its code once', async () => {
    const { res, body } = await make()
    expect(res.status).toBe(201)
    expect(body.account).toMatchObject({ name: 'Ash', role: 'admin', disabled: false, createdBy: 'Sage' })
    expect(findAccountByCode(body.code)?.id).toBe(body.account.id)

    const list = await (await GET(request('GET', OWNER))).json()
    expect(list.accounts).toEqual([body.account])
    expect(JSON.stringify(list)).not.toContain(body.code)
    expect(JSON.stringify(list)).not.toContain('codeHash')
  })

  it('the operator token counts as an owner', async () => {
    const { res, body } = await make('Ash', 'owner', OPERATOR_IDENTITY)
    expect(res.status).toBe(201)
    expect(body.account.createdBy).toBe('operator')
  })

  describe('everyone else is refused, and nothing changes', () => {
    it.each([
      ['an admin', ADMIN, 403],
      ['a request with no identity', null, 401],
    ])('%s', async (_label, as, status) => {
      const existing = (await make()).body.account
      const calls = [
        () => GET(request('GET', as)),
        () => POST(request('POST', as, { name: 'Zed', role: 'owner' })),
        () => PATCH(request('PATCH', as, { role: 'owner' }), at(existing.id)),
        () => PATCH(request('PATCH', as, { resetCode: true }), at(existing.id)),
        () => DELETE(request('DELETE', as), at(existing.id)),
      ]
      for (const call of calls) {
        const res = await call()
        expect(res.status).toBe(status)
        const text = JSON.stringify(await res.json())
        expect(text).not.toContain('smc_')
        expect(text).not.toContain(existing.id)
      }
      expect(listAccounts()).toEqual([existing])
    })

    it('an admin cannot make themselves an owner', async () => {
      const mine = (await make('Rowan', 'admin')).body.account
      const asMe: Identity = { ...ADMIN, id: mine.id }
      expect((await PATCH(request('PATCH', asMe, { role: 'owner' }), at(mine.id))).status).toBe(403)
      expect(listAccounts()[0].role).toBe('admin')
    })
  })

  it('PATCH changes a role, disables, and makes a new code', async () => {
    const { body } = await make()
    const id = body.account.id

    let res = await PATCH(request('PATCH', OWNER, { role: 'owner' }), at(id))
    expect((await res.json()).account.role).toBe('owner')

    res = await PATCH(request('PATCH', OWNER, { disabled: true }), at(id))
    expect((await res.json()).account.disabled).toBe(true)
    expect(findAccountByCode(body.code)).toBeNull()

    res = await PATCH(request('PATCH', OWNER, { disabled: false, resetCode: true }), at(id))
    const reset = await res.json()
    expect(reset.code).toMatch(/^smc_/)
    expect(reset.code).not.toBe(body.code)
    expect(findAccountByCode(reset.code)?.id).toBe(id)
  })

  it('an owner cannot change or remove their own account, whatever the page shows', async () => {
    const mine = (await make('Sage', 'owner')).body.account
    const asMe: Identity = { id: mine.id, name: 'Sage', role: 'owner', kind: 'account' }
    for (const patch of [{ resetCode: true }, { role: 'admin' }, { disabled: true }]) {
      const res = await PATCH(request('PATCH', asMe, patch), at(mine.id))
      expect(res.status, JSON.stringify(patch)).toBe(409)
      expect(JSON.stringify(await res.json())).not.toContain('smc_')
    }
    expect((await DELETE(request('DELETE', asMe), at(mine.id))).status).toBe(409)
    expect(listAccounts()).toEqual([mine])
    expect(auditLines().map((l) => l.what)).toEqual(['account.create'])

    // The operator has no account: an id that happens to read "operator" is just unknown.
    expect((await PATCH(request('PATCH', OPERATOR_IDENTITY, { disabled: true }), at('operator'))).status).toBe(404)
    expect((await DELETE(request('DELETE', OPERATOR_IDENTITY), at('operator'))).status).toBe(404)

    // Another owner, and the operator, still can.
    expect((await PATCH(request('PATCH', OWNER, { role: 'admin' }), at(mine.id))).status).toBe(200)
    expect((await DELETE(request('DELETE', OPERATOR_IDENTITY), at(mine.id))).status).toBe(200)
  })

  it('PATCH with no code reset returns no code', async () => {
    const { body } = await make()
    const res = await PATCH(request('PATCH', OWNER, { role: 'owner' }), at(body.account.id))
    expect(await res.json()).not.toHaveProperty('code')
  })

  it.each([
    [{ name: 'Renamed' }],
    [{ codeHash: 'a'.repeat(64) }],
    [{ epoch: 0 }],
    [{ role: 'viewer' }],
    [[]],
    ['text'],
  ])('PATCH refuses %j', async (patch) => {
    const { body } = await make()
    const res = await PATCH(request('PATCH', OWNER, patch), at(body.account.id))
    expect(res.status).toBe(400)
    expect(listAccounts()).toEqual([body.account])
  })

  it('POST refuses a name that is not valid text', async () => {
    expect((await make('lone\ud800surrogate', 'admin')).res.status).toBe(400)
    expect(listAccounts()).toEqual([])
  })

  it('POST refuses a bad body, a bad role and a taken name', async () => {
    expect((await POST(request('POST', OWNER, 'text'))).status).toBe(400)
    expect((await make('Ash', 'viewer')).res.status).toBe(400)
    expect((await make('Ash', 'admin')).res.status).toBe(201)
    expect((await make('ash', 'admin')).res.status).toBe(409)
  })

  it('DELETE removes the account; an unknown id is 404', async () => {
    const { body } = await make()
    expect((await DELETE(request('DELETE', OWNER), at(body.account.id))).status).toBe(200)
    expect(listAccounts()).toEqual([])
    expect((await DELETE(request('DELETE', OWNER), at(body.account.id))).status).toBe(404)
    expect((await PATCH(request('PATCH', OWNER, { disabled: true }), at('acct_nope'))).status).toBe(404)
  })

  it('every change is on the audit log under the owner who made it, with no code', async () => {
    const { body } = await make()
    const id = body.account.id
    const reset = await (await PATCH(request('PATCH', OWNER, { resetCode: true }), at(id))).json()
    await PATCH(request('PATCH', OWNER, { role: 'admin' }), at(id)) // no change: no entry
    await DELETE(request('DELETE', OPERATOR_IDENTITY), at(id))

    expect(auditLines().map((l) => [l.who, l.what, l.target])).toEqual([
      ['Sage', 'account.create', id],
      ['Sage', 'account.update', id],
      ['operator', 'account.remove', id],
    ])
    const text = JSON.stringify(auditLines())
    expect(text).not.toContain(body.code)
    expect(text).not.toContain(reset.code)
  })
})

describe('GET /api/auth/me', () => {
  it('says who the session is', async () => {
    const res = await ME(request('GET', ADMIN))
    expect(await res.json()).toEqual(ADMIN)
  })
  it('names the operator', async () => {
    expect(await (await ME(request('GET', OPERATOR_IDENTITY))).json()).toEqual(OPERATOR_IDENTITY)
  })
  it('401 with no identity', async () => {
    expect((await ME(request('GET', null))).status).toBe(401)
  })
  it.each([
    ['an unknown role', { 'x-sm-actor-id': 'a', 'x-sm-actor-name': 'a', 'x-sm-actor-role': 'viewer' }],
    ['a name that will not decode', { 'x-sm-actor-id': 'a', 'x-sm-actor-name': '%E0%A4%A', 'x-sm-actor-role': 'owner' }],
    ['no id', { 'x-sm-actor-name': 'a', 'x-sm-actor-role': 'owner' }],
  ])('401 with %s', async (_label, headers) => {
    const res = await ME(new Request('http://localhost:3000/api/auth/me', { headers }))
    expect(res.status).toBe(401)
  })
})
