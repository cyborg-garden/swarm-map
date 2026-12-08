import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  AccountError,
  createAccount,
  findAccountByCode,
  endSessions,
  findAccountForSession,
  listAccounts,
  removeAccount,
  updateAccount,
} from './accounts'

let dir: string
let previous: string | undefined

beforeEach(() => {
  previous = process.env.DATA_DIR
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-accounts-'))
  process.env.DATA_DIR = dir
})
afterEach(() => {
  process.env.DATA_DIR = previous
  fs.rmSync(dir, { recursive: true, force: true })
})

const file = () => path.join(dir, 'accounts.json')

function statusOf(fn: () => unknown): number | undefined {
  try {
    fn()
  } catch (err) {
    return err instanceof AccountError ? err.status : -1
  }
  return undefined
}

describe('accounts store', () => {
  it('no file means no accounts', () => {
    expect(listAccounts()).toEqual([])
    expect(findAccountByCode('smc_anything')).toBeNull()
  })

  it('creates an account and returns its code once', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(account).toMatchObject({ name: 'Rowan', role: 'admin', disabled: false, createdBy: 'operator' })
    expect(account.id).toMatch(/^acct_[0-9a-f]{12}$/)
    expect(code).toMatch(/^smc_[A-Za-z0-9_-]{43}$/)
    expect(listAccounts()).toEqual([account])
  })

  it('never stores the code, only its hash, and never returns the hash', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const raw = fs.readFileSync(file(), 'utf-8')
    expect(raw).not.toContain(code)
    expect(raw).toMatch(/"codeHash": "[0-9a-f]{64}"/)
    expect(account).not.toHaveProperty('codeHash')
    expect(account).not.toHaveProperty('epoch')
    expect(JSON.stringify(listAccounts())).not.toContain('codeHash')
  })

  it('writes the file readable by its owner only', () => {
    createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })

  it('finds an account by its code and by no other', () => {
    const a = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const b = createAccount({ name: 'Sage', role: 'owner', createdBy: 'operator' })
    expect(findAccountByCode(a.code)?.id).toBe(a.account.id)
    expect(findAccountByCode(b.code)?.id).toBe(b.account.id)
    expect(findAccountByCode(a.code + 'x')).toBeNull()
    expect(findAccountByCode('')).toBeNull()
    expect(findAccountByCode(a.code.slice(4))).toBeNull()
  })

  it.each([
    ['', 400],
    ['   ', 400],
    ['x'.repeat(65), 400],
    ['bad\nname', 400],
    ['lone\ud800surrogate', 400],
    ['admin', 400],
    ['Operator', 400],
    ['API', 400],
    ['scheduler', 400],
    ['test', 400],
    ['system', 400],
    ['agent', 400],
    [42, 400],
  ])('refuses the name %j', (name, status) => {
    expect(statusOf(() => createAccount({ name, role: 'admin', createdBy: 'operator' }))).toBe(status)
    expect(listAccounts()).toEqual([])
  })

  it('refuses a second account with the same name, whatever the case', () => {
    createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(statusOf(() => createAccount({ name: ' rowan ', role: 'admin', createdBy: 'operator' }))).toBe(409)
    expect(listAccounts()).toHaveLength(1)
  })

  it.each(['viewer', 'OWNER', undefined, null, 1])('refuses the role %j', (role) => {
    expect(statusOf(() => createAccount({ name: 'Rowan', role, createdBy: 'operator' }))).toBe(400)
  })

  it('a role change, a disable and a new code each move the epoch on', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const epoch = () => findAccountForSession(account.id)!.epoch
    expect(epoch()).toBe(1)
    expect(updateAccount(account.id, { role: 'owner' }).changed).toEqual(['role'])
    expect(epoch()).toBe(2)
    expect(updateAccount(account.id, { disabled: true }).changed).toEqual(['disabled'])
    expect(epoch()).toBe(3)
    expect(updateAccount(account.id, { resetCode: true }).changed).toEqual(['code'])
    expect(epoch()).toBe(4)
  })

  it('a patch that changes nothing leaves the epoch alone', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(updateAccount(account.id, { role: 'admin', disabled: false }).changed).toEqual([])
    expect(findAccountForSession(account.id)!.epoch).toBe(1)
  })

  it('a new code replaces the old one', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    const next = updateAccount(account.id, { resetCode: true }).code!
    expect(next).not.toBe(code)
    expect(findAccountByCode(code)).toBeNull()
    expect(findAccountByCode(next)?.id).toBe(account.id)
  })

  it('a disabled account cannot sign in, and can again once enabled', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    updateAccount(account.id, { disabled: true })
    expect(findAccountByCode(code)).toBeNull()
    updateAccount(account.id, { disabled: false })
    expect(findAccountByCode(code)?.id).toBe(account.id)
  })

  it.each([
    [{ role: 'viewer' }],
    [{ disabled: 'yes' }],
    [{ resetCode: false }],
  ])('refuses the patch %j and changes nothing', (patch) => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(statusOf(() => updateAccount(account.id, patch))).toBe(400)
    expect(findAccountForSession(account.id)).toMatchObject({ role: 'admin', disabled: false, epoch: 1 })
  })

  it('a refused field does not let the valid ones through', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(statusOf(() => updateAccount(account.id, { role: 'owner', disabled: 'yes' }))).toBe(400)
    expect(findAccountForSession(account.id)).toMatchObject({ role: 'admin', epoch: 1 })
  })

  it('removes an account', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    removeAccount(account.id)
    expect(listAccounts()).toEqual([])
    expect(findAccountByCode(code)).toBeNull()
    expect(findAccountForSession(account.id)).toBeNull()
  })

  it('unknown ids are 404', () => {
    expect(statusOf(() => updateAccount('acct_nope', { disabled: true }))).toBe(404)
    expect(statusOf(() => removeAccount('acct_nope'))).toBe(404)
  })

  describe('a broken accounts file', () => {
    it.each([
      ['not json', '{ nope'],
      ['wrong shape', JSON.stringify({ version: 1, accounts: [{ id: 'acct_x', role: 'owner' }] })],
      ['no list', JSON.stringify({ version: 1 })],
    ])('%s: nobody signs in, and it is never overwritten', (_label, content) => {
      fs.writeFileSync(file(), content)
      expect(findAccountByCode('smc_anything')).toBeNull()
      expect(findAccountForSession('acct_x')).toBeNull()
      expect(statusOf(() => listAccounts())).toBe(500)
      expect(statusOf(() => createAccount({ name: 'Rowan', role: 'owner', createdBy: 'operator' }))).toBe(500)
      expect(fs.readFileSync(file(), 'utf-8')).toBe(content)
    })
  })

  it('ending sessions moves the epoch on and leaves the code working', () => {
    const { account, code } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(endSessions(account.id, 1)).toBe('Rowan')
    expect(findAccountForSession(account.id)).toMatchObject({ epoch: 2, role: 'admin', disabled: false })
    expect(findAccountByCode(code)?.id).toBe(account.id)
  })

  it('ending sessions does nothing for a stale epoch, a disabled account or no account', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(endSessions(account.id, 0)).toBeNull()
    expect(endSessions(account.id, 2)).toBeNull()
    expect(endSessions('acct_nope', 1)).toBeNull()
    expect(findAccountForSession(account.id)!.epoch).toBe(1)
    updateAccount(account.id, { disabled: true })
    expect(endSessions(account.id, 2)).toBeNull()
    expect(findAccountForSession(account.id)!.epoch).toBe(2)
  })

  it('ending sessions throws when the accounts file cannot be read', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    fs.writeFileSync(file(), '{ nope')
    expect(statusOf(() => endSessions(account.id, 1))).toBe(500)
  })

  it('sees a change of the same size made within the same timestamp', () => {
    // owner and admin are the same length, and so are epochs 1 and 2: the file
    // keeps its size. Pin the mtime too, so nothing about the file's stat says
    // it changed. A reader that trusts either would hand back the old role.
    const { account } = createAccount({ name: 'Rowan', role: 'owner', createdBy: 'operator' })
    const pinned = new Date('2026-01-01T00:00:00Z')
    fs.utimesSync(file(), pinned, pinned)
    const before = fs.statSync(file())
    expect(findAccountForSession(account.id)).toMatchObject({ role: 'owner', epoch: 1 })

    updateAccount(account.id, { role: 'admin' })
    fs.utimesSync(file(), pinned, pinned)
    const after = fs.statSync(file())
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs])

    expect(findAccountForSession(account.id)).toMatchObject({ role: 'admin', epoch: 2 })
  })

  it('sees a change another writer made to the file', () => {
    const { account } = createAccount({ name: 'Rowan', role: 'admin', createdBy: 'operator' })
    expect(findAccountForSession(account.id)!.role).toBe('admin')
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8'))
    raw.accounts[0].role = 'owner'
    raw.accounts[0].epoch = 9
    fs.writeFileSync(file(), JSON.stringify(raw))
    fs.utimesSync(file(), new Date(), new Date(Date.now() + 5000))
    expect(findAccountForSession(account.id)).toMatchObject({ role: 'owner', epoch: 9 })
  })
})

describe('reserved names', () => {
  it('unknown is reserved, so no account can pass for an unattributed entry', () => {
    expect(() => createAccount({ name: 'unknown', role: 'admin', createdBy: 'operator' })).toThrow(/reserved/)
  })
})
