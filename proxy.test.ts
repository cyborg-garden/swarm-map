import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { proxy } from './proxy'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { SESSION_COOKIE, computeSessionValue, signUserSession } from '@/lib/auth/session'
import { createAccount, removeAccount, updateAccount } from '@/lib/auth/accounts'
import * as accountsRoute from '@/app/api/accounts/route'
import * as accountRoute from '@/app/api/accounts/[id]/route'

const TOKEN = 'super-secret-operator-token'

// Real runtime agent-read paths (verified against the swarm_map_policy plugin).
const AGENT_GROUPS = '/api/harnesses/h_1/surfaces/signal/groups/g_abc'
const AGENT_ADMIN = '/api/harnesses/h_1/surfaces/signal/admins/u_123'
const AGENT_POLICY = '/api/harnesses/h_1/policy'
// Gated reads (operator-only / sensitive).
const ADMIN_ROSTER = '/api/harnesses/h_1/surfaces/signal/admins' // no userId → roster
const PIN = '/api/surfaces/signal/pin?phone=%2B15550001111'

function req(path: string, method: string, cookie?: string): NextRequest {
  const headers = new Headers()
  if (cookie) headers.set('cookie', `${SESSION_COOKIE}=${cookie}`)
  return new NextRequest(new URL(`http://localhost:3000${path}`), { method, headers })
}

/** A request carrying the mark Next puts on one not made at the route address. */
function dataReq(path: string, method: string, cookie?: string, mark = '1'): NextRequest {
  const request = req(path, method, cookie)
  request.headers.set('x-nextjs-data', mark)
  return request
}

/** NextResponse.next() carries the x-middleware-next marker; a block does not. */
function passedThrough(res: Response): boolean {
  return res.headers.get('x-middleware-next') === '1'
}

describe('proxy auth gate — token SET', () => {
  beforeEach(() => { process.env.HSM_OPERATOR_TOKEN = TOKEN })
  afterEach(() => { delete process.env.HSM_OPERATOR_TOKEN })

  // --- agent-read allowlist: ungated even with no cookie ---
  it('GET agent groups path (is_group_allowed) → passes ungated', async () => {
    expect(passedThrough(await proxy(req(AGENT_GROUPS, 'GET')))).toBe(true)
  })
  it('GET agent per-user admins path (is_platform_admin) → passes ungated', async () => {
    expect(passedThrough(await proxy(req(AGENT_ADMIN, 'GET')))).toBe(true)
  })
  it('GET agent policy path → passes ungated', async () => {
    expect(passedThrough(await proxy(req(AGENT_POLICY, 'GET')))).toBe(true)
  })
  // Each open pattern is exact: one more segment, a suffix or a prefix is a
  // different path, and needs a session like any other.
  it.each([
    `${AGENT_POLICY}/extra`,
    `${AGENT_POLICY}.rsc`,
    `${AGENT_POLICY}x`,
    `/x${AGENT_POLICY}`,
    `${AGENT_GROUPS}/extra`,
    `${AGENT_GROUPS}/extra.rsc`,
    `/x${AGENT_GROUPS}`,
    `${AGENT_ADMIN}/extra`,
    `${AGENT_ADMIN}/extra.rsc`,
    `/x${AGENT_ADMIN}`,
    '/api/harnesses/h_1/surfaces/signal/groups',
    '/api/harnesses/h_1/surfaces/signal/groupsx/g_abc',
    '/api/harnesses/h_1/extra/policy',
    '/api/health/docker/extra',
    '/api/health/docker.rsc',
    '/x/api/health/docker',
  ])('GET %s with no cookie → 401 (not one of the open paths)', async (p) => {
    expect((await proxy(req(p, 'GET'))).status).toBe(401)
  })
  it.each([`${AGENT_GROUPS}/extra`, `${AGENT_GROUPS}.rsc/extra`, `/x${AGENT_GROUPS}`, AGENT_POLICY, `${AGENT_POLICY}.rsc`])(
    'POST %s with no cookie → 401 (only the exact groups path is agent-callable)',
    async (p) => {
      expect((await proxy(req(p, 'POST'))).status).toBe(401)
    },
  )
  it('GET /api/health/docker → passes ungated (pre-auth readiness probe)', async () => {
    expect(passedThrough(await proxy(req('/api/health/docker', 'GET')))).toBe(true)
  })
  it('POST /api/health/docker → 401 (the probe is open for reads only)', async () => {
    expect((await proxy(req('/api/health/docker', 'POST'))).status).toBe(401)
  })
  it.each(['/api/harnesses', '/api/keys', '/api/settings'])('HEAD %s → 401 (a read like GET)', async (p) => {
    expect((await proxy(req(p, 'HEAD'))).status).toBe(401)
  })
  it('HEAD on an agent read path → passes ungated, like GET', async () => {
    expect(passedThrough(await proxy(req(AGENT_GROUPS, 'HEAD')))).toBe(true)
  })

  // --- open paths answer at their plain address only ---
  describe('a request Next marks as not made at the route address', () => {
    const OPEN: Array<[string, string]> = [
      ['GET', AGENT_GROUPS],
      ['GET', AGENT_ADMIN],
      ['GET', AGENT_POLICY],
      ['POST', AGENT_GROUPS],
      ['POST', '/api/auth/login'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/health/docker'],
    ]

    it.each(OPEN)('%s %s at its plain address passes with no session', async (method, p) => {
      expect(passedThrough(await proxy(req(p, method)))).toBe(true)
      expect(passedThrough(await proxy(req(`${p}?x=1`, method)))).toBe(true)
    })
    it.each(OPEN)('%s %s needs a session', async (method, p) => {
      const res = await proxy(dataReq(p, method))
      expect(res.status).toBe(401)
      expect(passedThrough(res)).toBe(false)
      expect((await proxy(dataReq(`${p}?x=1`, method))).status).toBe(401)
    })
    it.each(OPEN)('%s %s passes with a session, as that identity', async (method, p) => {
      const res = await proxy(dataReq(p, method, await computeSessionValue(TOKEN)))
      expect(passedThrough(res)).toBe(true)
      expect(res.headers.get('x-middleware-request-x-sm-actor-id')).toBe('operator')
    })
    it.each(OPEN)('%s %s is refused with a session that does not verify', async (method, p) => {
      expect((await proxy(dataReq(p, method, 'not-a-session'))).status).toBe(401)
    })
    it('any value of the mark counts, an empty one too', async () => {
      for (const value of ['1', '0', 'false', '']) {
        expect((await proxy(dataReq(AGENT_POLICY, 'GET', undefined, value))).status, JSON.stringify(value)).toBe(401)
      }
    })
    it('a gated path is gated either way', async () => {
      const good = await computeSessionValue(TOKEN)
      expect((await proxy(dataReq('/api/harnesses', 'GET'))).status).toBe(401)
      expect((await proxy(dataReq('/api/harnesses/import', 'POST'))).status).toBe(401)
      expect(passedThrough(await proxy(dataReq('/api/harnesses', 'GET', good)))).toBe(true)
      expect(passedThrough(await proxy(dataReq('/api/harnesses/import', 'POST', good)))).toBe(true)
    })
    it('OPTIONS passes as it does at the plain address', async () => {
      expect(passedThrough(await proxy(req(AGENT_POLICY, 'OPTIONS')))).toBe(true)
      expect(passedThrough(await proxy(dataReq(AGENT_POLICY, 'OPTIONS')))).toBe(true)
    })
  })

  // --- all other reads are gated (they can leak operator-sensitive data) ---
  it('GET /api/harnesses with no cookie → 401 (dashboard read, needs session)', async () => {
    const res = await proxy(req('/api/harnesses', 'GET'))
    expect(res.status).toBe(401)
  })
  it('GET decrypted signal PIN with no cookie → 401', async () => {
    expect((await proxy(req(PIN, 'GET'))).status).toBe(401)
  })
  it('GET /api/audit with no cookie → 401', async () => {
    expect((await proxy(req('/api/audit', 'GET'))).status).toBe(401)
  })
  it('GET admins ROSTER (no userId) with no cookie → 401 (distinct from the agent per-user path)', async () => {
    expect((await proxy(req(ADMIN_ROSTER, 'GET'))).status).toBe(401)
  })
  it('gated GET with a valid cookie → passes', async () => {
    const good = await computeSessionValue(TOKEN)
    expect(passedThrough(await proxy(req('/api/harnesses', 'GET', good)))).toBe(true)
  })

  // --- agent-callable POST: group-invite approval (the ONLY ungated mutation) ---
  it('POST agent groups path (group-invite approval) → passes ungated', async () => {
    expect(passedThrough(await proxy(req(AGENT_GROUPS, 'POST')))).toBe(true)
  })
  it('PUT / PATCH / DELETE on the groups path are still gated', async () => {
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      expect((await proxy(req(AGENT_GROUPS, m))).status).toBe(401)
    }
  })
  it('POST on the sibling admins path is still gated (only groups is agent-callable)', async () => {
    expect((await proxy(req(AGENT_ADMIN, 'POST'))).status).toBe(401)
  })

  // --- mutations always require the session ---
  it('POST with no cookie → 401', async () => {
    const res = await proxy(req('/api/harnesses/import', 'POST'))
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('auth required')
  })
  it('POST with a tampered cookie → 401', async () => {
    const good = await computeSessionValue(TOKEN)
    const tampered = (good[0] === 'a' ? 'b' : 'a') + good.slice(1)
    expect((await proxy(req('/api/harnesses/import', 'POST', tampered))).status).toBe(401)
  })
  it('POST with a valid cookie → passes', async () => {
    const good = await computeSessionValue(TOKEN)
    expect(passedThrough(await proxy(req('/api/harnesses/import', 'POST', good)))).toBe(true)
  })
  it('PUT / PATCH / DELETE with no cookie → 401', async () => {
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      expect((await proxy(req('/api/settings', m))).status).toBe(401)
    }
  })
  it('excludes /api/auth/login and /api/auth/logout from the gate', async () => {
    expect(passedThrough(await proxy(req('/api/auth/login', 'POST')))).toBe(true)
    expect(passedThrough(await proxy(req('/api/auth/logout', 'POST')))).toBe(true)
  })
})

describe('proxy auth gate — token UNSET (fail-closed)', () => {
  beforeEach(() => { delete process.env.HSM_OPERATOR_TOKEN })

  it('POST with no cookie → 503 (auth not configured — never silently open)', async () => {
    const res = await proxy(req('/api/harnesses/import', 'POST'))
    expect(res.status).toBe(503)
    expect(passedThrough(res)).toBe(false)
  })
  it('DELETE with no cookie → 503', async () => {
    expect((await proxy(req('/api/keys/k_1', 'DELETE'))).status).toBe(503)
  })
  it('gated GET (dashboard read) → 503', async () => {
    expect((await proxy(req('/api/harnesses', 'GET'))).status).toBe(503)
  })
  it('sensitive GET (signal pin) → 503 (never serve secrets unconfigured)', async () => {
    expect((await proxy(req(PIN, 'GET'))).status).toBe(503)
  })
  it('agent-read allowlist still passes so the fleet keeps working', async () => {
    expect(passedThrough(await proxy(req(AGENT_ADMIN, 'GET')))).toBe(true)
    expect(passedThrough(await proxy(req(AGENT_GROUPS, 'GET')))).toBe(true)
  })
  it('agent group-invite approval POST still passes (same fleet-keeps-working rationale)', async () => {
    expect(passedThrough(await proxy(req(AGENT_GROUPS, 'POST')))).toBe(true)
  })
  it('GET /api/health/docker still passes — the wizard must check Docker before login', async () => {
    expect(passedThrough(await proxy(req('/api/health/docker', 'GET')))).toBe(true)
  })
  it('an open path not asked for at its route address → 503, like any gated request', async () => {
    expect((await proxy(dataReq(AGENT_ADMIN, 'GET'))).status).toBe(503)
    expect((await proxy(dataReq(AGENT_GROUPS, 'POST'))).status).toBe(503)
    expect((await proxy(dataReq('/api/health/docker', 'GET'))).status).toBe(503)
  })
  it('GET /api/health/docker does NOT leak the gate to other health paths', async () => {
    expect((await proxy(req('/api/health', 'GET'))).status).toBe(503)
  })
})

describe('proxy auth gate — named accounts', () => {
  let dir: string
  let previousDataDir: string | undefined

  beforeEach(() => {
    process.env.HSM_OPERATOR_TOKEN = TOKEN
    previousDataDir = process.env.DATA_DIR
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-proxy-accounts-'))
    process.env.DATA_DIR = dir
  })
  afterEach(() => {
    delete process.env.HSM_OPERATOR_TOKEN
    process.env.DATA_DIR = previousDataDir
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const FAR = Date.now() + 60 * 60 * 1000

  async function sessionFor(role: 'owner' | 'admin', name = 'Rowan') {
    const { account } = createAccount({ name, role, createdBy: 'operator' })
    const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: FAR })
    return { account, cookie }
  }

  /** The value of a request header the gate set for the route handler, if any. */
  function forwarded(res: Response, name: string): string | null {
    return res.headers.get(`x-middleware-request-${name}`)
  }
  /** True when the gate replaced the request headers, so absent ones are gone. */
  function overrides(res: Response): string[] {
    return (res.headers.get('x-middleware-override-headers') ?? '').split(',').filter(Boolean)
  }

  it('an account session passes and the handler is told who it is', async () => {
    const { account, cookie } = await sessionFor('admin', 'Rowan Ó')
    const res = await proxy(req('/api/harnesses', 'POST', cookie))
    expect(passedThrough(res)).toBe(true)
    expect(forwarded(res, 'x-sm-actor-id')).toBe(account.id)
    expect(decodeURIComponent(forwarded(res, 'x-sm-actor-name')!)).toBe('Rowan Ó')
    expect(forwarded(res, 'x-sm-actor-role')).toBe('admin')
  })

  it('the operator cookie is told apart as the operator, an owner', async () => {
    const res = await proxy(req('/api/harnesses', 'POST', await computeSessionValue(TOKEN)))
    expect(passedThrough(res)).toBe(true)
    expect(forwarded(res, 'x-sm-actor-id')).toBe('operator')
    expect(forwarded(res, 'x-sm-actor-role')).toBe('owner')
  })

  it('an admin is refused the account routes, an owner is not', async () => {
    const admin = await sessionFor('admin', 'Rowan')
    const owner = await sessionFor('owner', 'Sage')
    for (const [path, method] of [
      ['/api/accounts', 'GET'],
      ['/api/accounts', 'POST'],
      ['/api/accounts/acct_1', 'PATCH'],
      ['/api/accounts/acct_1', 'DELETE'],
    ]) {
      const refused = await proxy(req(path, method, admin.cookie))
      expect(refused.status, `${method} ${path} as admin`).toBe(403)
      expect(passedThrough(await proxy(req(path, method, owner.cookie))), `${method} ${path} as owner`).toBe(true)
    }
  })

  it('an admin still reaches everything else', async () => {
    const { cookie } = await sessionFor('admin')
    expect(passedThrough(await proxy(req('/api/keys', 'GET', cookie)))).toBe(true)
    expect(passedThrough(await proxy(req('/api/settings', 'PUT', cookie)))).toBe(true)
    // A path that only starts like the account routes is not one of them.
    expect(passedThrough(await proxy(req('/api/accounts-export', 'GET', cookie)))).toBe(true)
  })

  it('a disabled account is signed out at once', async () => {
    const { account, cookie } = await sessionFor('admin')
    expect(passedThrough(await proxy(req('/api/harnesses', 'GET', cookie)))).toBe(true)
    updateAccount(account.id, { disabled: true })
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('a session from before a role change is refused, not upgraded', async () => {
    const { account, cookie } = await sessionFor('admin')
    updateAccount(account.id, { role: 'owner' })
    expect((await proxy(req('/api/accounts', 'GET', cookie))).status).toBe(401)
  })

  it('a demotion made by another copy of the accounts module is seen at once', async () => {
    // The gate and the route handlers are bundled apart, so each has its own
    // copy of lib/auth/accounts. Write through a second copy, and leave the
    // file with the same size and mtime it had: the gate must still refuse.
    const { account, cookie } = await sessionFor('owner')
    const file = path.join(dir, 'accounts.json')
    const pinned = new Date('2026-01-01T00:00:00Z')
    fs.utimesSync(file, pinned, pinned)
    expect(passedThrough(await proxy(req('/api/accounts', 'GET', cookie)))).toBe(true)

    vi.resetModules()
    const other = await import('@/lib/auth/accounts')
    other.updateAccount(account.id, { role: 'admin' })
    fs.utimesSync(file, pinned, pinned)

    expect((await proxy(req('/api/accounts', 'GET', cookie))).status).toBe(401)
  })

  it('an account whose name cannot go in a header is refused, not an error', async () => {
    const { cookie } = await sessionFor('owner')
    const file = path.join(dir, 'accounts.json')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('"Rowan"', '"Ro\\ud800wan"'))
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('no spelling of the account routes hands an admin an owner identity', async () => {
    // The owner-only rule has two locks: this gate refuses the canonical path,
    // and the handler refuses anyone the gate did not call an owner. A path
    // the gate's pattern misses must still arrive marked admin.
    const { cookie } = await sessionFor('admin')
    for (const spelling of [
      '/API/accounts', '/api/Accounts', '/api/%61ccounts', '/api//accounts',
      '/api/accounts%2Facct_1', '/api/accounts;x', '/api/accounts/', '/api/accounts?x=1',
    ]) {
      const res = await proxy(req(spelling, 'GET', cookie))
      if (res.status === 403) continue
      expect(passedThrough(res), spelling).toBe(true)
      expect(forwarded(res, 'x-sm-actor-role'), spelling).toBe('admin')

      // The second lock: hand the account handlers exactly what the gate
      // passed on, and they refuse.
      const headers = new Headers({ 'Content-Type': 'application/json' })
      for (const name of ['x-sm-actor-id', 'x-sm-actor-name', 'x-sm-actor-role']) {
        headers.set(name, forwarded(res, name)!)
      }
      const at = { params: Promise.resolve({ id: 'acct_1' }) }
      const handed = (method: string) =>
        new Request('http://localhost:3000/api/accounts', { method, headers, body: method === 'GET' ? undefined : '{"role":"owner","name":"x"}' })
      expect((await accountsRoute.GET(handed('GET'))).status, spelling).toBe(403)
      expect((await accountsRoute.POST(handed('POST'))).status, spelling).toBe(403)
      expect((await accountRoute.PATCH(handed('PATCH'), at)).status, spelling).toBe(403)
      expect((await accountRoute.DELETE(handed('DELETE'), at)).status, spelling).toBe(403)
    }
  })

  it('a session from before a code reset is refused', async () => {
    const { account, cookie } = await sessionFor('admin')
    updateAccount(account.id, { resetCode: true })
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('a removed account is signed out at once', async () => {
    const { account, cookie } = await sessionFor('owner')
    removeAccount(account.id)
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('an expired session is refused', async () => {
    const { account } = await sessionFor('admin')
    const cookie = await signUserSession(TOKEN, { uid: account.id, epoch: 1, exp: Date.now() - 1 })
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('a session signed with another token is refused', async () => {
    const { account } = await sessionFor('owner')
    const cookie = await signUserSession('some-other-token', { uid: account.id, epoch: 1, exp: FAR })
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('a well-signed session for an account that does not exist is refused', async () => {
    const cookie = await signUserSession(TOKEN, { uid: 'acct_000000000000', epoch: 1, exp: FAR })
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
  })

  it('a broken accounts file refuses accounts and still lets the operator in', async () => {
    const { cookie } = await sessionFor('owner')
    fs.writeFileSync(path.join(dir, 'accounts.json'), '{ nope')
    fs.utimesSync(path.join(dir, 'accounts.json'), new Date(), new Date(Date.now() + 5000))
    expect((await proxy(req('/api/harnesses', 'GET', cookie))).status).toBe(401)
    expect(passedThrough(await proxy(req('/api/harnesses', 'GET', await computeSessionValue(TOKEN))))).toBe(true)
  })

  describe('identity headers sent by the client are removed', () => {
    function spoofing(path: string, method: string, cookie?: string): NextRequest {
      const headers = new Headers({
        'x-sm-actor-id': 'operator',
        'x-sm-actor-name': 'operator',
        'x-sm-actor-role': 'owner',
      })
      if (cookie) headers.set('cookie', `${SESSION_COOKIE}=${cookie}`)
      return new NextRequest(new URL(`http://localhost:3000${path}`), { method, headers })
    }

    function expectStripped(res: Response) {
      expect(passedThrough(res)).toBe(true)
      for (const name of ['x-sm-actor-id', 'x-sm-actor-name', 'x-sm-actor-role']) {
        expect(overrides(res), name).not.toContain(name)
        expect(forwarded(res, name), name).toBeNull()
      }
      // The override list is what makes "absent" mean "removed".
      expect(res.headers.get('x-middleware-override-headers')).not.toBeNull()
    }

    it('on an agent-readable path, which passes with no session', async () => {
      expectStripped(await proxy(spoofing(AGENT_ADMIN, 'GET')))
    })
    it('on the agent-callable POST', async () => {
      expectStripped(await proxy(spoofing(AGENT_GROUPS, 'POST')))
    })
    it('on the login and logout routes', async () => {
      expectStripped(await proxy(spoofing('/api/auth/login', 'POST')))
      expectStripped(await proxy(spoofing('/api/auth/logout', 'POST')))
    })
    it('on the public health probe', async () => {
      expectStripped(await proxy(spoofing('/api/health/docker', 'GET')))
    })
    it('and replaced with the real identity for a signed-in admin', async () => {
      const { account, cookie } = await sessionFor('admin')
      const res = await proxy(spoofing('/api/harnesses', 'POST', cookie))
      expect(forwarded(res, 'x-sm-actor-id')).toBe(account.id)
      expect(forwarded(res, 'x-sm-actor-role')).toBe('admin')
    })
    it('and do not get a spoofing admin past the owner-only rule', async () => {
      const { cookie } = await sessionFor('admin')
      expect((await proxy(spoofing('/api/accounts', 'GET', cookie))).status).toBe(403)
    })
  })
})
