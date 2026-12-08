import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  SurfaceAdminService, isValidIdentity, isSupportedSurface, isValidHarnessId, sanitizeGroupId, agentDataDir,
  type HarnessDirectory,
} from '../surface-admins'
import { Storage } from '../storage'
import type { Harness } from '@/lib/types'

// Each test gets an isolated fake $HOME (for agent .env files) and an isolated
// Storage base dir (for harnesses.json). No Docker, no real home touched.
let home: string
let dataDir: string
let storage: Storage
let audit: { append: ReturnType<typeof vi.fn> }
let svc: SurfaceAdminService
// Ids of agents the app lists (as Docker discovery would) whether or not they
// have a stored row yet. writeAgentEnv adds to it: an agent with a .env on
// disk is a running agent in these tests.
let listed: Set<string>
let directory: HarnessDirectory & { updateConfig: ReturnType<typeof vi.fn> }

function writeAgentEnv(harnessName: string, content: string) {
  const agentDir = harnessName === 'personal'
    ? path.join(home, '.hermes')
    : path.join(home, `.hermes-${harnessName}`)
  fs.mkdirSync(agentDir, { recursive: true })
  fs.writeFileSync(path.join(agentDir, '.env'), content)
  listed.add('h_' + harnessName.replace(/-/g, '_'))
}

// Stands in for HarnessService: get() is an exact-id lookup over the listed
// agents, updateConfig() saves a field the way the real one does (merge onto
// the stored row, or store the listed agent as a new row).
function makeDirectory(): typeof directory {
  const get = (id: string) => {
    const row = storage.read<Partial<Harness>[]>('harnesses.json', []).find((h) => h.id === id)
    if (!row && !listed.has(id)) return undefined
    return { id, name: id.replace(/^h_/, '').replace(/_/g, '-'), ...row } as Harness
  }
  return {
    get,
    updateConfig: vi.fn((id: string, partial: Partial<Harness>) => {
      const rows = storage.read<Partial<Harness>[]>('harnesses.json', [])
      const idx = rows.findIndex((h) => h.id === id)
      if (idx !== -1) rows[idx] = { ...rows[idx], ...partial }
      else {
        const current = get(id)
        if (!current) return undefined
        rows.push({ ...current, ...partial })
      }
      storage.write('harnesses.json', rows)
      return get(id)
    }),
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-home-'))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-data-'))
  vi.spyOn(os, 'homedir').mockReturnValue(home)
  storage = new Storage(dataDir)
  audit = { append: vi.fn() }
  listed = new Set()
  directory = makeDirectory()
  svc = new SurfaceAdminService(storage, audit as never, directory)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('isValidIdentity', () => {
  it('accepts a Signal UUID and a phone number', () => {
    expect(isValidIdentity('signal', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(true)
    expect(isValidIdentity('signal', '+6421234567')).toBe(true)
  })
  it('accepts a Telegram numeric id', () => {
    expect(isValidIdentity('telegram', '123456789')).toBe(true)
    expect(isValidIdentity('telegram', '-1001234567')).toBe(true)
  })
  it('holds Discord to the canonical snowflake bound (15–21 digits, from the registry)', () => {
    expect(isValidIdentity('discord', '123456789012345678')).toBe(true) // 18-digit snowflake
    expect(isValidIdentity('discord', '123456789012345')).toBe(true) // 15 — canonical floor
    expect(isValidIdentity('discord', '123456789012345678901')).toBe(true) // 21 — canonical ceiling
    // The old hand-rolled bound (5–25) accepted these; the canonical
    // registry pattern — now the single source — rejects them.
    expect(isValidIdentity('discord', '12345')).toBe(false)
    expect(isValidIdentity('discord', '1234567890123456789012')).toBe(false) // 22
  })
  it('rejects the wildcard, empty, and separator/control chars', () => {
    expect(isValidIdentity('signal', '*')).toBe(false)
    expect(isValidIdentity('signal', '')).toBe(false)
    expect(isValidIdentity('signal', '+64123,+64999')).toBe(false)
    expect(isValidIdentity('telegram', '123\n456')).toBe(false)
    expect(isValidIdentity('telegram', 'KEY=val')).toBe(false)
  })
  it('rejects non-strings and unsupported platforms', () => {
    expect(isValidIdentity('signal', 42 as never)).toBe(false)
    expect(isValidIdentity('whatsapp', '+64123')).toBe(false)
  })
})

describe('isSupportedSurface', () => {
  it('knows the five gateway surfaces and rejects others', () => {
    for (const p of ['signal', 'telegram', 'mattermost', 'discord', 'slack']) {
      expect(isSupportedSurface(p)).toBe(true)
    }
    expect(isSupportedSurface('whatsapp')).toBe(false)
  })
})

describe('SurfaceAdminService.listAdmins — default to allowlist (no regression)', () => {
  it('falls back to the DM allowlist when no explicit list is set', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111,aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\n')
    const list = svc.listAdmins('h_sentinel', 'signal')
    expect(list.source).toBe('allowlist')
    expect(list.admins).toEqual(['+64111', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'])
    expect(list.allowAllDm).toBe(false)
  })

  it('reports allowAllDm and yields ZERO admins for a wildcard allowlist', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=*\n')
    const list = svc.listAdmins('h_sentinel', 'signal')
    expect(list.admins).toEqual([])
    expect(list.allowAllDm).toBe(true)
  })

  it('returns the explicit list (source: explicit) once one is stored', () => {
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { signal: ['+64777'] } },
    ])
    const list = svc.listAdmins('h_sentinel', 'signal')
    expect(list.source).toBe('explicit')
    expect(list.admins).toEqual(['+64777'])
  })

  it('finds the explicit list when called with the bare agent slug', () => {
    // Agents call with HERMES_AGENT_NAME (e.g. "scout-alpha"), not "h_scout_alpha".
    // Before id normalization the overlay lookup missed every explicit list for
    // agent-side calls and silently fell back to the allowlist bootstrap.
    storage.write('harnesses.json', [
      { id: 'h_scout_alpha', surfaceAdmins: { signal: ['+64777'] } },
    ])
    const list = svc.listAdmins('scout-alpha', 'signal')
    expect(list.source).toBe('explicit')
    expect(list.admins).toEqual(['+64777'])
  })

  it('a slug-keyed write lands on the h_ overlay, not a ghost entry', () => {
    // Writes must normalize like reads: before this, a setAdmins under a bare
    // slug created a NEW {id: 'scout-alpha'} overlay invisible to every
    // normalized read — the read/write drift class the registry exists to kill.
    writeAgentEnv('scout-alpha', 'SIGNAL_ALLOWED_USERS=+64111\n')
    storage.write('harnesses.json', [{ id: 'h_scout_alpha' }])
    const res = svc.setAdmins('scout-alpha', 'signal', ['+64111'], '+64111')
    expect(res.ok).toBe(true)
    const overlays = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(overlays).toHaveLength(1)
    expect(overlays[0].id).toBe('h_scout_alpha')
    expect(overlays[0].surfaceAdmins?.signal).toEqual(['+64111'])
  })

  it('resolves the personal agent .env at ~/.hermes', () => {
    writeAgentEnv('personal', 'TELEGRAM_ALLOWED_USERS=555\n')
    expect(svc.listAdmins('h_personal', 'telegram').admins).toEqual(['555'])
  })
})

describe('SurfaceAdminService.isAdmin — fail closed', () => {
  it('is true for a user in the bootstrap allowlist', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111,+64222\n')
    expect(svc.isAdmin('h_sentinel', 'signal', '+64222')).toBe(true)
  })

  it('is false for a user not in the allowlist', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    expect(svc.isAdmin('h_sentinel', 'signal', '+64999')).toBe(false)
  })

  it('is false when the allowlist is a wildcard (allow-all DM ≠ everyone admin)', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=*\n')
    expect(svc.isAdmin('h_sentinel', 'signal', '+64999')).toBe(false)
  })

  it('is false for unknown agent, empty userId, and unsupported platform', () => {
    expect(svc.isAdmin('h_ghost', 'signal', '+64111')).toBe(false)
    expect(svc.isAdmin('h_sentinel', 'signal', '')).toBe(false)
    expect(svc.isAdmin('h_sentinel', 'whatsapp', '+64111')).toBe(false)
  })

  it('honors an explicit list over the allowlist', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { signal: ['+64222'] } },
    ])
    // +64111 was a bootstrap admin but the explicit list replaces it.
    expect(svc.isAdmin('h_sentinel', 'signal', '+64111')).toBe(false)
    expect(svc.isAdmin('h_sentinel', 'signal', '+64222')).toBe(true)
  })
})

describe('SurfaceAdminService.setAdmins — authz + validation', () => {
  it('lets a bootstrap admin set the explicit list, and persists it', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const res = svc.setAdmins('h_sentinel', 'signal', ['+64222', '+64333'], '+64111', { who: 'Rowan' })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.admins).toEqual(['+64222', '+64333'])
    const stored = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(stored.find((h) => h.id === 'h_sentinel')?.surfaceAdmins?.signal).toEqual(['+64222', '+64333'])
    // Named for the signed-in person; the chat id they acted as is a detail.
    expect(audit.append).toHaveBeenCalledWith({
      who: 'Rowan', what: 'surface-admins:set:signal', target: 'h_sentinel', meta: { count: 2, actor: '+64111' },
    })
  })

  it('names the change `system` when no signed-in person is given', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    svc.setAdmins('h_sentinel', 'signal', ['+64222'], '+64111')
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ who: 'system', meta: { count: 1, actor: '+64111' } }))
  })

  it('rejects a non-admin actor with 403 (no self-escalation) and does not write', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const res = svc.setAdmins('h_sentinel', 'signal', ['+64999'], '+64999')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.status).toBe(403)
    expect(storage.read('harnesses.json', [])).toEqual([])
    expect(audit.append).not.toHaveBeenCalled()
  })

  it('rejects malformed identities with 400', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const res = svc.setAdmins('h_sentinel', 'signal', ['+64222', 'not,valid'], '+64111')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.status).toBe(400)
  })

  it('rejects a non-array body and a missing actor with 400', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    expect(svc.setAdmins('h_sentinel', 'signal', 'nope' as never, '+64111')).toMatchObject({ ok: false, status: 400 })
    expect(svc.setAdmins('h_sentinel', 'signal', ['+64222'], '')).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects an unsupported platform with 400', () => {
    expect(svc.setAdmins('h_sentinel', 'whatsapp', ['+64222'], '+64111')).toMatchObject({ ok: false, status: 400 })
  })

  it('dedupes identities before persisting', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const res = svc.setAdmins('h_sentinel', 'signal', ['+64222', '+64222'], '+64111')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.admins).toEqual(['+64222'])
  })

  it('an actor promoted into the explicit list can then manage it', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    // Bootstrap admin adds +64222.
    svc.setAdmins('h_sentinel', 'signal', ['+64111', '+64222'], '+64111')
    // Now +64222 (in the explicit list) can mutate; +64111 still can too.
    const res = svc.setAdmins('h_sentinel', 'signal', ['+64222'], '+64222')
    expect(res.ok).toBe(true)
    // And the former bootstrap admin, now removed, can no longer mutate.
    const res2 = svc.setAdmins('h_sentinel', 'signal', ['+64111'], '+64111')
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.status).toBe(403)
  })
})

describe('SurfaceAdminService.syncFromAllowlist — store convergence', () => {
  it('is a no-op when no explicit list exists (bootstrap default already tracks the env)', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\n')
    svc.syncFromAllowlist('h_sentinel', 'telegram', ['111', '222'])
    expect(storage.read('harnesses.json', [])).toEqual([])
    expect(audit.append).not.toHaveBeenCalled()
  })

  it('replaces a stale explicit list with the new allowlist', () => {
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { telegram: ['999'] } },
    ])
    svc.syncFromAllowlist('h_sentinel', 'telegram', ['111', '222'])
    const stored = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(stored.find((h) => h.id === 'h_sentinel')?.surfaceAdmins?.telegram).toEqual(['111', '222'])
    // The policy plane now answers from the converged list.
    expect(svc.isAdmin('h_sentinel', 'telegram', '222')).toBe(true)
    expect(svc.isAdmin('h_sentinel', 'telegram', '999')).toBe(false)
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'surface-admins:sync:telegram', target: 'h_sentinel' }),
    )
  })

  it('drops invalid entries (raw @handles, wildcards) and dedupes — never stores an unresolved handle', () => {
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { telegram: ['999'] } },
    ])
    svc.syncFromAllowlist('h_sentinel', 'telegram', ['@operator', '111', '*', '111'])
    const stored = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(stored.find((h) => h.id === 'h_sentinel')?.surfaceAdmins?.telegram).toEqual(['111'])
  })

  it('does not touch other platforms on the same overlay', () => {
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { telegram: ['999'], signal: ['+64111'] } },
    ])
    svc.syncFromAllowlist('h_sentinel', 'telegram', ['111'])
    const stored = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(stored.find((h) => h.id === 'h_sentinel')?.surfaceAdmins?.signal).toEqual(['+64111'])
  })

  it('ignores unsupported platforms', () => {
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { telegram: ['999'] } },
    ])
    svc.syncFromAllowlist('h_sentinel', 'whatsapp', ['111'])
    const stored = storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])
    expect(stored.find((h) => h.id === 'h_sentinel')?.surfaceAdmins?.telegram).toEqual(['999'])
  })
})

describe('SurfaceAdminService.approveGroupInvite — policy × admin matrix', () => {
  function agentEnvContent(harnessName: string): string {
    return fs.readFileSync(path.join(home, `.hermes-${harnessName}`, '.env'), 'utf-8')
  }

  it('approves and appends when policy is unset (approved-only default) and the adder is an admin', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=\n')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')
    expect(res).toEqual({ ok: true, approved: true, updated: true, harnessId: 'h_sentinel' })
    expect(agentEnvContent('sentinel')).toContain('TELEGRAM_GROUP_ALLOWED_CHATS=-100777')
    expect(svc.isGroupAllowed('h_sentinel', 'telegram', '-100777')).toBe(true)
    // No sign-in on this path: the entry says an agent did it, and keeps the
    // id the agent reported as a detail.
    expect(audit.append).toHaveBeenCalledWith({
      who: 'agent', what: 'surface-groups:approve:telegram', target: 'h_sentinel', meta: { groupId: '-100777', addedBy: '111' },
    })
  })

  it('never lets the reported id become the audit name, even with every invite allowed', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_GROUP_INVITE_POLICY=allow-all\nTELEGRAM_GROUP_ALLOWED_CHATS=\n')
    svc.approveGroupInvite('h_sentinel', 'telegram', '-100778', 'operator')
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ who: 'agent', meta: { groupId: '-100778', addedBy: 'operator' } }))
  })

  it('rejects (approved: false, no write) when the adder is not an admin', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=g1\n')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '222')
    expect(res).toMatchObject({ ok: true, approved: false })
    if (res.ok && !res.approved) expect(res.reason).toContain('not an admin')
    expect(agentEnvContent('sentinel')).not.toContain('-100777')
  })

  it('approves for a non-admin when policy is allow-all, and appends', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_INVITE_POLICY=allow-all\n')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '222')
    expect(res).toEqual({ ok: true, approved: true, updated: true, harnessId: 'h_sentinel' })
    expect(agentEnvContent('sentinel')).toContain('TELEGRAM_GROUP_ALLOWED_CHATS=-100777')
  })

  it('rejects a non-admin under an explicit approved-only policy', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_INVITE_POLICY=approved-only\n')
    expect(svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '222')).toMatchObject({
      ok: true,
      approved: false,
    })
  })

  it('honors the explicit admin overlay for the admin check', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\n')
    storage.write('harnesses.json', [
      { id: 'h_sentinel', surfaceAdmins: { telegram: ['222'] } },
    ])
    expect(svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')).toMatchObject({ approved: false })
    expect(svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '222')).toMatchObject({ approved: true })
  })

  it('is a no-write approval when the allowlist is the * wildcard', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=*\n')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')
    expect(res).toEqual({ ok: true, approved: true, updated: false, harnessId: 'h_sentinel' })
    expect(agentEnvContent('sentinel')).toContain('TELEGRAM_GROUP_ALLOWED_CHATS=*')
  })

  it('is a no-write approval when the group is already listed', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=-100777\n')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')
    expect(res).toEqual({ ok: true, approved: true, updated: false, harnessId: 'h_sentinel' })
  })

  it('appends without clobbering existing groups', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=-100111\n')
    svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')
    expect(agentEnvContent('sentinel')).toContain('TELEGRAM_GROUP_ALLOWED_CHATS=-100111,-100777')
  })

  it('rejects structurally invalid group ids with 400 (env injection guard)', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\n')
    // '$'/backtick: String.replace replacement patterns ("x$`" splices the
    // preceding file content — incl. the bot token line — into the allowlist).
    for (const bad of ['*', '', 'g1,g2', 'g1\nKEY=val', 'a b', 'g#1', "g'1", 'x$`', 'x$&', 'g$1', 'g`id`']) {
      expect(svc.approveGroupInvite('h_sentinel', 'telegram', bad, '111')).toMatchObject({ ok: false, status: 400 })
    }
  })

  it('inserts the allowlist value literally even if a replacement-pattern char reached the write', () => {
    // Belt-and-braces for the replacer-function fix: token line must survive
    // verbatim and the value may not splice file content.
    writeAgentEnv(
      'sentinel',
      'TELEGRAM_BOT_TOKEN=secretAAA\nTELEGRAM_GROUP_ALLOWED_CHATS=-100111\nTELEGRAM_ALLOWED_USERS=111\n',
    )
    svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '111')
    const content = agentEnvContent('sentinel')
    expect(content).toContain('TELEGRAM_BOT_TOKEN=secretAAA\n')
    expect(content).toContain('TELEGRAM_GROUP_ALLOWED_CHATS=-100111,-100777')
    expect(content.match(/TELEGRAM_BOT_TOKEN=/g)).toHaveLength(1)
  })

  it('rejects an oversized addedByUserId with 400 (audit-log spam guard)', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\n')
    expect(
      svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '9'.repeat(129)),
    ).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects a missing addedByUserId and an unsupported platform with 400', () => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\n')
    expect(svc.approveGroupInvite('h_sentinel', 'telegram', '-100777', '')).toMatchObject({ ok: false, status: 400 })
    expect(svc.approveGroupInvite('h_sentinel', 'whatsapp', '-100777', '111')).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects when the agent .env does not exist', () => {
    expect(svc.approveGroupInvite('h_ghost', 'telegram', '-100777', '111')).toMatchObject({ ok: false, status: 400 })
  })

  it('works for signal too (shared invite-policy plumbing)', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\nSIGNAL_GROUP_INVITE_POLICY=approved-only\n')
    const res = svc.approveGroupInvite('h_sentinel', 'signal', 'group.abc', '+64111')
    expect(res).toMatchObject({ ok: true, approved: true, updated: true })
    expect(agentEnvContent('sentinel')).toContain('SIGNAL_GROUP_ALLOWED_USERS=group.abc')
  })
})

describe('SurfaceAdminService.isGroupAllowed', () => {
  it('is true for a listed group and for a wildcard', () => {
    writeAgentEnv('sentinel', 'SIGNAL_GROUP_ALLOWED_USERS=g1,g2\n')
    expect(svc.isGroupAllowed('h_sentinel', 'signal', 'g2')).toBe(true)
    writeAgentEnv('wild', 'TELEGRAM_GROUP_ALLOWED_CHATS=*\n')
    expect(svc.isGroupAllowed('h_wild', 'telegram', '-100')).toBe(true)
  })
  it('fails closed for unlisted group, unknown agent, unsupported platform', () => {
    writeAgentEnv('sentinel', 'SIGNAL_GROUP_ALLOWED_USERS=g1\n')
    expect(svc.isGroupAllowed('h_sentinel', 'signal', 'gX')).toBe(false)
    expect(svc.isGroupAllowed('h_ghost', 'signal', 'g1')).toBe(false)
    expect(svc.isGroupAllowed('h_sentinel', 'whatsapp', 'g1')).toBe(false)
  })
})

// Every harness id shape seen on a live host (ls ~/.hermes-* + docker ps), the
// bare slug the policy plugin sends, and a Letta id from deploy-route tests.
const REAL_IDS = [
  'h_personal', 'h_ember', 'h_public_bot', 'h_grey_duck', 'h_site_admin',
  'h_scout_alpha', 'h_swarm_map', 'scout-alpha', 'public-bot', 'h_letta_server',
  'h_letta_agent-xyz', 'h_letta_agent-3f2b9c1e-8d4a-4b6f-9e2a-1c7d5e8f0a12',
]
const TRAVERSAL_IDS = [
  'x/../.hermes-badger', '../.hermes-badger', '..', '.', '', 'h_a/b', 'h_a\\b',
  'h_a.b', '_h', '-h', 'h_a\n', 'h_a b', 'h_%2e%2e', 'h_' + 'a'.repeat(200),
]

describe('isValidHarnessId', () => {
  it('accepts every real harness id shape', () => {
    for (const id of REAL_IDS) expect(isValidHarnessId(id), id).toBe(true)
  })
  it('rejects path traversal and non-path-safe ids', () => {
    for (const id of TRAVERSAL_IDS) expect(isValidHarnessId(id), JSON.stringify(id)).toBe(false)
    expect(isValidHarnessId(undefined)).toBe(false)
    expect(isValidHarnessId(42)).toBe(false)
  })
  it('agentDataDir throws instead of resolving outside ~/.hermes-*', () => {
    expect(() => agentDataDir('x/../.hermes-badger')).toThrow('Invalid harness id')
    expect(agentDataDir('h_personal')).toBe(path.join(home, '.hermes'))
    expect(agentDataDir('h_grey_duck')).toBe(path.join(home, '.hermes-grey-duck'))
  })
})

describe('sanitizeGroupId', () => {
  it('trims and keeps real group ids (incl. base64 "=" padding)', () => {
    expect(sanitizeGroupId(' -100777 ')).toBe('-100777')
    expect(sanitizeGroupId('group.abc+/==')).toBe('group.abc+/==')
  })
  it('rejects newline, list separators, replacement patterns and wildcard', () => {
    for (const bad of ['g1\nEVIL=1', 'g\r1', 'a,b', '$&', 'a`b', '#c', '*', '', '9'.repeat(129), null, 7]) {
      expect(sanitizeGroupId(bad), JSON.stringify(bad)).toBeNull()
    }
  })
})

describe('traversal ids on the agent-callable paths', () => {
  it('approveGroupInvite 400s and isGroupAllowed fails closed for a traversal id', () => {
    // A real agent .env one level up from the would-be traversal target.
    writeAgentEnv('badger', 'TELEGRAM_GROUP_ALLOWED_CHATS=*\nTELEGRAM_GROUP_INVITE_POLICY=allow-all\n')
    fs.mkdirSync(path.join(home, '.hermes-x'), { recursive: true })
    const evil = 'x/../.hermes-badger'
    expect(svc.isGroupAllowed(evil, 'telegram', '-100')).toBe(false)
    expect(svc.approveGroupInvite(evil, 'telegram', '-100', '111')).toMatchObject({
      ok: false, status: 400, error: 'Invalid harness id',
    })
    expect(svc.isAdmin(evil, 'telegram', '111')).toBe(false)
  })
})

describe('Discord DM list follows the admins', () => {
  const A = '100000000000000001'
  const B = '100000000000000002'
  const envPath = () => path.join(home, '.hermes-sentinel', '.env')
  const dmLines = () => fs.readFileSync(envPath(), 'utf-8').match(/^DISCORD_DM_ALLOWED_USERS=.*$/gm)

  const withEnv = (allow: string, dm: string) =>
    writeAgentEnv('sentinel', `DISCORD_BOT_TOKEN=t\nDISCORD_ALLOWED_USERS=${allow}\nDISCORD_DM_ALLOWED_USERS=${dm}\nOTHER=keep\n`)
  const warningOf = (r: unknown) => (r as { dmEnvWarning?: string }).dmEnvWarning

  it('follows a change when the DM list equalled the previous admins, and flags a recreate', () => {
    withEnv(`${A},${B}`, A)
    expect(svc.setAdmins('h_sentinel', 'discord', [A], A)).toEqual({ ok: true, harnessId: 'h_sentinel', admins: [A] })
    expect(svc.setAdmins('h_sentinel', 'discord', [A, B], A)).toEqual({ ok: true, harnessId: 'h_sentinel', admins: [A, B], dmEnvUpdated: true })
    expect(dmLines()).toEqual([`DISCORD_DM_ALLOWED_USERS=${A},${B}`])
    expect(fs.readFileSync(envPath(), 'utf-8')).toContain('OTHER=keep')
  })

  it('closes DMs when the admins are cleared', () => {
    withEnv(A, A)
    svc.setAdmins('h_sentinel', 'discord', [A], A)
    svc.setAdmins('h_sentinel', 'discord', [], A)
    expect(dmLines()).toEqual(['DISCORD_DM_ALLOWED_USERS='])
  })

  it('a chosen first admin list opens a closed agent for those admins', () => {
    withEnv(`${A},${B}`, '')
    expect(svc.setAdmins('h_sentinel', 'discord', [A], A)).toEqual({ ok: true, harnessId: 'h_sentinel', admins: [A], dmEnvUpdated: true })
    expect(dmLines()).toEqual([`DISCORD_DM_ALLOWED_USERS=${A}`])
  })

  it('sending GET admins back on a closed agent does not open DMs to the allowlist or recreate', () => {
    withEnv(`${A},${B}`, '')
    const { admins } = svc.listAdmins('h_sentinel', 'discord')
    const r = svc.setAdmins('h_sentinel', 'discord', admins, A)
    expect((r as { dmEnvUpdated?: true }).dmEnvUpdated).toBeUndefined()
    expect(warningOf(r)).toMatch(/matches the allowlist/)
    expect(dmLines()).toEqual(['DISCORD_DM_ALLOWED_USERS='])
  })

  it('saving the same admins does not widen a hand-set list or recreate: it says so', () => {
    withEnv(`${A},${B}`, A)
    const r = svc.setAdmins('h_sentinel', 'discord', [A, B], A)
    expect(r).toMatchObject({ ok: true, admins: [A, B] })
    expect((r as { dmEnvUpdated?: true }).dmEnvUpdated).toBeUndefined()
    expect(warningOf(r)).toMatch(/left unchanged/)
    expect(dmLines()).toEqual([`DISCORD_DM_ALLOWED_USERS=${A}`])
  })

  it('a first admin list does not drop someone from a hand-set list', () => {
    withEnv(`${A},${B}`, `${A},${B}`)
    const r = svc.setAdmins('h_sentinel', 'discord', [A], A)
    expect(warningOf(r)).toMatch(/left unchanged/)
    expect(dmLines()).toEqual([`DISCORD_DM_ALLOWED_USERS=${A},${B}`])
    expect((r as { dmEnvUpdated?: true }).dmEnvUpdated).toBeUndefined()
  })

  it('does not rewrite the file or warn when nothing changes', () => {
    withEnv(A, A)
    expect(svc.setAdmins('h_sentinel', 'discord', [A], A)).toEqual({ ok: true, harnessId: 'h_sentinel', admins: [A] })
  })

  it('leaves a deliberate * alone and says so', () => {
    withEnv(A, '*')
    const r = svc.setAdmins('h_sentinel', 'discord', [A], A)
    expect(warningOf(r)).toMatch(/left unchanged/)
    expect(dmLines()).toEqual(['DISCORD_DM_ALLOWED_USERS=*'])
  })

  it('warns when a listed admin is not on the allowlist, because the runtime will refuse them', () => {
    withEnv(A, '')
    const r = svc.setAdmins('h_sentinel', 'discord', [A, B], A)
    expect(r).toMatchObject({ ok: true, admins: [A, B], dmEnvUpdated: true })
    expect(warningOf(r)).toContain('DISCORD_ALLOWED_USERS')
    expect(warningOf(r)).toContain(B)
    expect(warningOf(r)).not.toContain(A)
  })

  it('gives no such warning when every listed admin is on the allowlist', () => {
    withEnv(`${A},${B}`, '')
    expect(warningOf(svc.setAdmins('h_sentinel', 'discord', [A], A))).toBeUndefined()
  })

  it('writes nothing for an agent with no Discord token', () => {
    writeAgentEnv('sentinel', `DISCORD_ALLOWED_USERS=${A}\n`)
    expect(svc.setAdmins('h_sentinel', 'discord', [A], A)).toEqual({ ok: true, harnessId: 'h_sentinel', admins: [A] })
    expect(dmLines()).toBeNull()
  })

  it('reports a failed .env write rather than hiding it, and keeps the admin change', () => {
    withEnv(`${A},${B}`, '')
    const realWrite = fs.writeFileSync
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p) === envPath()) throw new Error('read-only')
      return (realWrite as (...a: unknown[]) => void)(p, ...rest)
    }) as never)
    const r = svc.setAdmins('h_sentinel', 'discord', [A], A)
    expect(r).toMatchObject({ ok: true, admins: [A] })
    expect(warningOf(r)).toMatch(/not updated/)
    expect((r as { dmEnvUpdated?: true }).dmEnvUpdated).toBeUndefined()
    expect(svc.listAdmins('h_sentinel', 'discord').admins).toEqual([A])
  })

  it('other surfaces never touch the .env on an admin change, so Signal users are not evicted', () => {
    const before = 'SIGNAL_ACCOUNT=+15550000000\nSIGNAL_ALLOWED_USERS=+15550001111,+15550002222\n'
    writeAgentEnv('sentinel', before)
    expect(svc.setAdmins('h_sentinel', 'signal', ['+15550001111'], '+15550001111'))
      .toEqual({ ok: true, harnessId: 'h_sentinel', admins: ['+15550001111'] })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(before)
  })
})

describe('Signal deny value', () => {
  it('is not an admin: the bootstrap set is empty and fails closed', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=0\n')
    expect(svc.listAdmins('h_sentinel', 'signal')).toMatchObject({ admins: [], source: 'allowlist', allowAllDm: false })
    expect(svc.isAdmin('h_sentinel', 'signal', '0')).toBe(false)
  })
})

describe('SurfaceAdminService — one id, one agent', () => {
  const OWNER = '111111111111111111'
  const OTHER = '222222222222222222'
  const ENV = `DISCORD_BOT_TOKEN=x\nDISCORD_ALLOWED_USERS=${OWNER},${OTHER}\nDISCORD_DM_ALLOWED_USERS=${OWNER}\nDISCORD_ALLOWED_CHANNELS=c1\n`
  const ROWS = [{ id: 'h_foo_bar', name: 'foo-bar', surfaceAdmins: { discord: [OWNER] } }]
  const envPath = () => path.join(home, '.hermes-foo-bar', '.env')
  const rows = () => storage.read<Array<{ id: string }>>('harnesses.json', [])
  const untouched = (label: string) => {
    expect(rows(), label).toEqual(ROWS)
    expect(fs.readFileSync(envPath(), 'utf-8'), label).toBe(ENV)
    expect(audit.append, label).not.toHaveBeenCalled()
    expect(directory.updateConfig, label).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    writeAgentEnv('foo-bar', ENV)
    storage.write('harnesses.json', ROWS)
  })

  // Ids that are neither the stored id nor the agent's slug. The first three
  // are spellings agentDataDir() maps to the stored agent's own data dir (the
  // upper-case ones on a case-insensitive filesystem); the rest are near
  // misses that map elsewhere.
  const SAME_DIR = ['h_foo-bar', 'h_FOO_BAR', 'FOO-BAR']
  const OTHER_IDS = [...SAME_DIR, 'h_h_foo_bar', 'h_foo_bar_', 'h_foo', 'bar']

  it('the stored id and the slug both reach the stored admin list', () => {
    for (const id of ['h_foo_bar', 'foo-bar', 'foo_bar']) {
      expect(svc.listAdmins(id, 'discord'), id).toMatchObject({ source: 'explicit', admins: [OWNER] })
      expect(svc.isAdmin(id, 'discord', OWNER), id).toBe(true)
      expect(svc.isAdmin(id, 'discord', OTHER), id).toBe(false)
    }
  })

  it('no other id reads the agent: no admins, not an admin, no group allowed', () => {
    for (const id of OTHER_IDS) {
      expect(svc.listAdmins(id, 'discord'), id).toEqual({ platform: 'discord', admins: [], source: 'allowlist', allowAllDm: false })
      expect(svc.isAdmin(id, 'discord', OWNER), id).toBe(false)
      expect(svc.isAdmin(id, 'discord', OTHER), id).toBe(false)
      expect(svc.isGroupAllowed(id, 'discord', 'c1'), id).toBe(false)
    }
    expect(svc.isGroupAllowed('h_foo_bar', 'discord', 'c1')).toBe(true)
    expect(svc.isGroupAllowed('foo-bar', 'discord', 'c1')).toBe(true)
  })

  it('setAdmins under any other id changes nothing, whoever the actor is', () => {
    for (const id of OTHER_IDS) {
      for (const actor of [OTHER, OWNER]) {
        const res = svc.setAdmins(id, 'discord', [OTHER], actor)
        expect(res.ok, `${id} as ${actor}`).toBe(false)
        untouched(`${id} as ${actor}`)
      }
    }
    for (const id of SAME_DIR) {
      expect(svc.setAdmins(id, 'discord', [OTHER], OTHER), id).toMatchObject({ ok: false, status: 404 })
    }
  })

  it('setAdmins by someone outside the stored list is refused under the id and the slug', () => {
    for (const id of ['h_foo_bar', 'foo-bar', 'foo_bar']) {
      expect(svc.setAdmins(id, 'discord', [OTHER], OTHER), id).toMatchObject({ ok: false, status: 403 })
      untouched(id)
    }
  })

  it('approveGroupInvite under any other id approves nothing and writes nothing', () => {
    for (const id of OTHER_IDS) {
      for (const actor of [OTHER, OWNER]) {
        const res = svc.approveGroupInvite(id, 'discord', 'c2', actor)
        expect(res.ok, `${id} as ${actor}`).toBe(false)
        untouched(`${id} as ${actor}`)
      }
    }
    for (const id of SAME_DIR) {
      expect(svc.approveGroupInvite(id, 'discord', 'c2', OWNER), id).toMatchObject({ ok: false, status: 404 })
    }
    // The stored id still works, and only for a stored admin.
    expect(svc.approveGroupInvite('h_foo_bar', 'discord', 'c2', OTHER)).toMatchObject({ ok: true, approved: false })
    untouched('stored id, not an admin')
    expect(svc.approveGroupInvite('foo-bar', 'discord', 'c2', OWNER))
      .toEqual({ ok: true, approved: true, updated: true, harnessId: 'h_foo_bar' })
  })

  it('syncFromAllowlist under any other id changes nothing', () => {
    for (const id of OTHER_IDS) {
      svc.syncFromAllowlist(id, 'discord', [OTHER])
      untouched(id)
    }
    svc.syncFromAllowlist('foo-bar', 'discord', [OTHER])
    expect(rows()).toEqual([{ ...ROWS[0], surfaceAdmins: { discord: [OTHER] } }])
  })

  it('a slug write updates the stored row and reports the stored id', () => {
    const res = svc.setAdmins('foo-bar', 'discord', [OWNER, OTHER], OWNER)
    expect(res).toMatchObject({ ok: true, harnessId: 'h_foo_bar', admins: [OWNER, OTHER] })
    expect(rows()).toEqual([{ ...ROWS[0], surfaceAdmins: { discord: [OWNER, OTHER] } }])
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ target: 'h_foo_bar' }))
  })

  it('a second stored row spelled differently for the same data dir is never used', () => {
    const extra = { id: 'h_foo-bar', surfaceAdmins: { discord: [OTHER] } }
    storage.write('harnesses.json', [...ROWS, extra])
    expect(svc.isAdmin('h_foo-bar', 'discord', OTHER)).toBe(false)
    expect(svc.listAdmins('h_foo-bar', 'discord').admins).toEqual([])
    expect(svc.setAdmins('h_foo-bar', 'discord', [OTHER], OTHER)).toMatchObject({ ok: false, status: 404 })
    expect(svc.approveGroupInvite('h_foo-bar', 'discord', 'c2', OTHER)).toMatchObject({ ok: false, status: 404 })
    expect(rows()).toEqual([...ROWS, extra])
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
    // …and it does not get in the stored agent's way.
    expect(svc.isAdmin('h_foo_bar', 'discord', OWNER)).toBe(true)
    expect(svc.isAdmin('foo-bar', 'discord', OTHER)).toBe(false)
  })

  it('an id-shaped row with no other row on its data dir still answers (Letta-style ids)', () => {
    storage.write('harnesses.json', [{ id: 'h_letta_agent-xyz', surfaceAdmins: { discord: [OWNER] } }])
    expect(svc.isAdmin('h_letta_agent-xyz', 'discord', OWNER)).toBe(true)
    expect(svc.isAdmin('h_letta_agent_xyz', 'discord', OWNER)).toBe(false)
  })
})

describe('SurfaceAdminService.setAdmins — an agent with no stored row', () => {
  const stored = () => storage.read<Array<{ id: string; surfaceAdmins?: Record<string, string[]> }>>('harnesses.json', [])

  it('saves through the harness directory when the app lists the agent', () => {
    writeAgentEnv('scout-alpha', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const res = svc.setAdmins('scout-alpha', 'signal', ['+64222'], '+64111')
    expect(res).toMatchObject({ ok: true, harnessId: 'h_scout_alpha' })
    expect(directory.updateConfig).toHaveBeenCalledWith('h_scout_alpha', { surfaceAdmins: { signal: ['+64222'] } })
    expect(stored().map((h) => h.id)).toEqual(['h_scout_alpha'])
    expect(svc.isAdmin('scout-alpha', 'signal', '+64222')).toBe(true)
  })

  it('refuses an id the app does not list, and stores nothing', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    listed.clear() // a .env on disk, but no agent by that id
    for (const id of ['h_sentinel', 'sentinel', 'h_never_existed']) {
      const res = svc.setAdmins(id, 'signal', ['+64111'], '+64111')
      expect(res.ok, id).toBe(false)
      expect(stored(), id).toEqual([])
    }
    expect(svc.setAdmins('h_sentinel', 'signal', ['+64111'], '+64111')).toMatchObject({ ok: false, status: 404 })
    expect(directory.updateConfig).not.toHaveBeenCalled()
    expect(audit.append).not.toHaveBeenCalled()
  })

  it('refuses when no harness directory is wired, and stores nothing', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const bare = new SurfaceAdminService(storage, audit as never)
    expect(bare.setAdmins('h_sentinel', 'signal', ['+64111'], '+64111')).toMatchObject({ ok: false, status: 404 })
    expect(stored()).toEqual([])
  })

  it('checks the actor before asking the harness directory', () => {
    writeAgentEnv('sentinel', 'SIGNAL_ALLOWED_USERS=+64111\n')
    const get = vi.spyOn(directory, 'get')
    expect(svc.setAdmins('h_sentinel', 'signal', ['+64999'], '+64999')).toMatchObject({ ok: false, status: 403 })
    expect(get).not.toHaveBeenCalled()
    expect(stored()).toEqual([])
  })

  it('rejects an id that is not a well-formed harness id', () => {
    for (const id of ['x/../.hermes-sentinel', '', 'h_a.b']) {
      expect(svc.setAdmins(id, 'signal', ['+64111'], '+64111'), id).toMatchObject({ ok: false, status: 404 })
      expect(svc.listAdmins(id, 'signal').admins, id).toEqual([])
    }
  })
})

// The shapes of agent on a running fleet, each called the way the policy
// plugin calls: with HERMES_AGENT_NAME (the lowercase directory slug) or, from
// the dashboard, with the stored id. When HERMES_AGENT_NAME is unset the
// plugin makes no request at all (swarm_map_policy `_harness_id()` returns
// None and it answers locally), so there is no third spelling to resolve.
describe('SurfaceAdminService — every kind of agent on a fleet still resolves', () => {
  const ADMIN = '111'
  const GROUP = '-100777'
  const ENV = `TELEGRAM_ALLOWED_USERS=${ADMIN}\nTELEGRAM_GROUP_ALLOWED_CHATS=-100111\n`
  const envOf = (dir: string) => fs.readFileSync(path.join(home, dir, '.env'), 'utf-8')

  function expectWorks(id: string, storedId: string, dir: string) {
    expect(svc.listAdmins(id, 'telegram').admins, id).toEqual([ADMIN])
    expect(svc.isAdmin(id, 'telegram', ADMIN), id).toBe(true)
    expect(svc.isAdmin(id, 'telegram', '999'), id).toBe(false)
    expect(svc.isGroupAllowed(id, 'telegram', '-100111'), id).toBe(true)
    expect(svc.approveGroupInvite(id, 'telegram', GROUP, '999'), id).toMatchObject({ ok: true, approved: false })
    expect(svc.approveGroupInvite(id, 'telegram', GROUP, ADMIN), id)
      .toEqual({ ok: true, approved: true, updated: true, harnessId: storedId })
    expect(envOf(dir), id).toContain(`TELEGRAM_GROUP_ALLOWED_CHATS=-100111,${GROUP}`)
    expect(svc.isGroupAllowed(id, 'telegram', GROUP), id).toBe(true)
  }

  it.each([
    ['wren', 'h_wren'],
    ['h_wren', 'h_wren'],
    ['site-admin', 'h_site_admin'],
    ['h_site_admin', 'h_site_admin'],
  ])('a stored row with a name: %s', (id, storedId) => {
    const name = storedId.replace(/^h_/, '').replace(/_/g, '-')
    writeAgentEnv(name, ENV)
    storage.write('harnesses.json', [{ id: storedId, name }])
    expectWorks(id, storedId, `.hermes-${name}`)
  })

  it.each([
    ['personal', 'h_personal', '.hermes'],
    ['h_personal', 'h_personal', '.hermes'],
    ['ledger', 'h_ledger', '.hermes-ledger'],
    ['h_ledger', 'h_ledger', '.hermes-ledger'],
  ])('a stored row whose name is null: %s', (id, storedId, dir) => {
    writeAgentEnv(storedId.replace(/^h_/, ''), ENV)
    storage.write('harnesses.json', [{ id: storedId, name: null }])
    expectWorks(id, storedId, dir)
  })

  it.each([
    ['grey-duck', 'h_grey_duck'],
    ['h_grey_duck', 'h_grey_duck'],
    ['scout-alpha', 'h_scout_alpha'],
    ['egregore', 'h_egregore'],
  ])('a running agent with no stored row: %s', (id, storedId) => {
    const name = storedId.replace(/^h_/, '').replace(/_/g, '-')
    writeAgentEnv(name, ENV)
    // Other agents have rows; this one does not.
    storage.write('harnesses.json', [{ id: 'h_wren', name: 'wren' }, { id: 'h_personal', name: null }])
    expectWorks(id, storedId, `.hermes-${name}`)
    expect(storage.read<Array<{ id: string }>>('harnesses.json', []).map((h) => h.id)).toEqual(['h_wren', 'h_personal'])
  })

  it('an explicit admin list on a null-name row is found by the slug', () => {
    writeAgentEnv('ember', ENV)
    storage.write('harnesses.json', [{ id: 'h_ember', name: null, surfaceAdmins: { telegram: ['222'] } }])
    expect(svc.listAdmins('ember', 'telegram')).toMatchObject({ source: 'explicit', admins: ['222'] })
    expect(svc.isAdmin('ember', 'telegram', '222')).toBe(true)
    expect(svc.isAdmin('ember', 'telegram', ADMIN)).toBe(false)
  })
})

describe('SurfaceAdminService.approveGroupInvite — a directory with no agent', () => {
  const ENV = 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_INVITE_POLICY=allow-all\n'
  const envPath = () => path.join(home, '.hermes-leftover', '.env')

  beforeEach(() => {
    writeAgentEnv('leftover', ENV)
    listed.clear() // the directory is there, but the app lists no such agent
  })

  it('answers 404 and leaves the .env alone, for an admin and under allow-all', () => {
    for (const id of ['h_leftover', 'leftover']) {
      for (const actor of ['111', '999']) {
        expect(svc.approveGroupInvite(id, 'telegram', '-100777', actor), `${id} ${actor}`)
          .toMatchObject({ ok: false, status: 404 })
      }
    }
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
    expect(audit.append).not.toHaveBeenCalled()
  })

  it('answers 404 when no harness directory is wired', () => {
    const bare = new SurfaceAdminService(storage, audit as never)
    expect(bare.approveGroupInvite('h_leftover', 'telegram', '-100777', '111')).toMatchObject({ ok: false, status: 404 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('does not ask the harness directory for someone the policy turns away', () => {
    fs.writeFileSync(envPath(), 'TELEGRAM_ALLOWED_USERS=111\n')
    const get = vi.spyOn(directory, 'get')
    expect(svc.approveGroupInvite('h_leftover', 'telegram', '-100777', '999')).toMatchObject({ ok: true, approved: false })
    expect(get).not.toHaveBeenCalled()
  })

  it('does not ask the harness directory for an agent that has a stored row', () => {
    storage.write('harnesses.json', [{ id: 'h_leftover', name: 'leftover' }])
    const get = vi.spyOn(directory, 'get')
    expect(svc.approveGroupInvite('leftover', 'telegram', '-100777', '999')).toMatchObject({ ok: true, approved: true, updated: true })
    expect(get).not.toHaveBeenCalled()
  })
})

describe('with a damaged harnesses.json', () => {
  beforeEach(() => {
    writeAgentEnv('sentinel', 'TELEGRAM_ALLOWED_USERS=111\nTELEGRAM_GROUP_ALLOWED_CHATS=-100777\n')
    fs.writeFileSync(path.join(dataDir, 'harnesses.json'), '[{"id": "h_sentin')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('an agent keeps its groups: the answer is in its own .env', () => {
    expect(svc.isGroupAllowed('h_sentinel', 'telegram', '-100777')).toBe(true)
    expect(svc.isGroupAllowed('sentinel', 'telegram', '-100777')).toBe(true)
    expect(svc.isGroupAllowed('h_sentinel', 'telegram', '-100999')).toBe(false)
  })

  it('nobody reads as an admin, since the admin lists cannot be read', () => {
    expect(svc.isAdmin('h_sentinel', 'telegram', '111')).toBe(false)
  })

  it('a group invite is turned down with the reason, and the .env is not written', () => {
    const envPath = path.join(home, '.hermes-sentinel', '.env')
    const before = fs.readFileSync(envPath, 'utf-8')
    const res = svc.approveGroupInvite('h_sentinel', 'telegram', '-100888', '111')
    expect(res).toMatchObject({ ok: true, approved: false })
    expect((res as { reason: string }).reason).toMatch(/cannot be read/)
    expect(fs.readFileSync(envPath, 'utf-8')).toBe(before)
  })

  it('an id with no agent .env behind it is still a 400, as on a readable store', () => {
    expect(svc.approveGroupInvite('h_nobody', 'telegram', '-100888', '111')).toEqual({ ok: false, status: 400, error: 'Agent .env not found' })
  })

  it('leaves the damaged file as it is', () => {
    svc.isGroupAllowed('h_sentinel', 'telegram', '-100777')
    svc.approveGroupInvite('h_sentinel', 'telegram', '-100888', '111')
    expect(fs.readFileSync(path.join(dataDir, 'harnesses.json'), 'utf-8')).toBe('[{"id": "h_sentin')
  })
})
