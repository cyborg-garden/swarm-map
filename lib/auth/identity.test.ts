import { describe, it, expect } from 'vitest'
import { actorName, applyIdentityHeaders, OPERATOR_IDENTITY } from './identity'

describe('actorName', () => {
  it('is the signed-in account name, or operator for the shared token', () => {
    const named = new Headers()
    applyIdentityHeaders(named, { id: 'acct_aaaaaaaaaaaa', name: 'Sage Ö', role: 'owner', kind: 'account' })
    expect(actorName(new Request('http://x', { headers: named }))).toBe('Sage Ö')

    const op = new Headers()
    applyIdentityHeaders(op, OPERATOR_IDENTITY)
    expect(actorName(new Request('http://x', { headers: op }))).toBe('operator')
  })

  it('is unknown when the gate attached nothing', () => {
    expect(actorName(new Request('http://x'))).toBe('unknown')
  })
})
