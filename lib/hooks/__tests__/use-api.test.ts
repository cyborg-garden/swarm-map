import { describe, it, expect } from 'vitest'
import { failureMessage } from '../use-api'

const res = (status: number, statusText: string, json: () => Promise<unknown>) =>
  ({ status, statusText, json }) as unknown as Response

describe('failureMessage', () => {
  it('carries the error a route put in its body', async () => {
    const r = res(500, 'Internal Server Error', async () => ({ error: 'settings.json is damaged' }))
    expect(await failureMessage(r)).toBe('500 Internal Server Error: settings.json is damaged')
  })

  it.each([
    ['a body that is not JSON', async () => { throw new SyntaxError('Unexpected token <') }],
    ['a body without an error', async () => ({ harnesses: [] })],
    ['an error that is not text', async () => ({ error: { code: 1 } })],
    ['an empty body', async () => null],
  ])('falls back to the status line for %s', async (_label, json) => {
    expect(await failureMessage(res(502, 'Bad Gateway', json))).toBe('502 Bad Gateway')
  })
})
