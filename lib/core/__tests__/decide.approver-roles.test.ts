// @vitest-environment node
//
// priv.approver-roles: a holder of a role named in `approverRoles` may answer a request to run a
// tool. The role is read from the live facts the door fetched when the answer came in, never from
// what the answer's own event carried, and a role the door could not read is no role at all.
import { describe, expect, it } from 'vitest'
import { applyPatch, loadFixturePolicy } from '../../../conformance/scenarios/load.ts'
import { decide } from '../decide.ts'
import type { Event, Facts } from '../events.ts'
import { toPrincipal, toRoom } from '../normalise.ts'
import { withHash } from '../policy/canonical.ts'

const F = 'surfaces.fake.'
const team = (patch: Record<string, unknown> = {}) => withHash(applyPatch(loadFixturePolicy('policy-team.json'), patch))
const withRoles = (roles: string[]) => team({ [F + 'approverRoles']: roles })
const answer = (approver: Parameters<typeof toPrincipal>[0]): Event =>
  ({ kind: 'approval', surface: 'fake', room: toRoom('r-general'), approver: toPrincipal(approver) })
const verdict = (policy: ReturnType<typeof team>, e: Event, facts: Facts) => {
  const d = decide(policy, e, facts)
  return `${d.verdict}/${d.rule}`
}

describe('priv.approver-roles', () => {
  it('a record that names approver roles is accepted, not refused as unbuilt', () => {
    expect(() => decide(withRoles(['role-mod']), answer('u-mod'), {})).not.toThrow()
  })

  it('a holder of a named role, by the live facts, may answer', () => {
    const d = decide(withRoles(['role-mod']), answer('u-mod'), { rolesOf: { 'u-mod': ['role-other', 'role-mod'] } })
    expect(d).toMatchObject({ verdict: 'allow', rule: 'priv.approval', privilege: 'admin' })
  })

  it('a non-admin without the role never counts', () => {
    const p = withRoles(['role-mod'])
    expect(verdict(p, answer('u-alice'), { rolesOf: { 'u-alice': ['role-staff'] } })).toBe('deny/priv.approval')
    expect(verdict(p, answer('u-alice'), { rolesOf: { 'u-alice': [] } })).toBe('deny/priv.approval')
    // Someone else holding the role does not lend it.
    expect(verdict(p, answer('u-alice'), { rolesOf: { 'u-mod': ['role-mod'] } })).toBe('deny/priv.approval')
  })

  it('fails closed: with no live facts for the account, a role the event carried does not count', () => {
    const p = withRoles(['role-mod'])
    const carried = answer({ id: 'u-mod', roles: ['role-mod'] })
    expect(verdict(p, carried, {})).toBe('deny/priv.approval')
    expect(decide(p, carried, {}).why).toMatch(/could not be read/)
    // Facts for the account that say nothing about the role: still no.
    expect(verdict(p, carried, { rolesOf: { 'u-mod': [] } })).toBe('deny/priv.approval')
  })

  it('with no approver roles named, a role holder is not an approver, as before', () => {
    expect(verdict(team(), answer('u-mod'), { rolesOf: { 'u-mod': ['role-mod', 'role-staff'] } })).toBe('deny/priv.approval')
  })

  it('a role among the admins is still not enough: only approverRoles gives a role the right', () => {
    const p = team({ [F + 'admins']: [{ kind: 'user', id: 'u-root' }, { kind: 'role', id: 'role-staff' }] })
    expect(verdict(p, answer('u-alice'), { rolesOf: { 'u-alice': ['role-staff'] } })).toBe('deny/priv.approval')
  })

  it('a bot or the agent itself never answers, whatever role it holds', () => {
    const p = withRoles(['role-mod'])
    const facts = { rolesOf: { 'b-1': ['role-mod'], 'self': ['role-mod'] } }
    expect(verdict(p, answer({ id: 'b-1', isBot: true }), facts)).toBe('deny/priv.approval')
    expect(verdict(p, answer({ id: 'self', isSelf: true }), facts)).toBe('deny/priv.approval')
  })

  it('an admin by id answers whether or not roles could be read', () => {
    expect(verdict(withRoles(['role-mod']), answer('u-root'), {})).toBe('allow/priv.approval')
  })

  it('a role list that is not a list of names is refused as an invalid record', () => {
    for (const bad of ['role-mod', [7], ['']]) {
      expect(verdict(team({ [F + 'approverRoles']: bad }), answer('u-mod'), { rolesOf: { 'u-mod': ['role-mod'] } })).toBe('deny/ctl.valid')
    }
  })

  it('a role that is a prefix or part of a held role does not match', () => {
    const p = withRoles(['role-mod'])
    expect(verdict(p, answer('u-mod'), { rolesOf: { 'u-mod': ['role-moderator', 'xrole-mod'] } })).toBe('deny/priv.approval')
  })
})
