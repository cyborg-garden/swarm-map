import { describe, it, expect } from 'vitest'
import { refuseRscAddress } from './open-paths'

const BASE = 'http://localhost:3000/api/harnesses/h_1/surfaces/signal/groups'

describe('refuseRscAddress', () => {
  it.each([
    `${BASE}/g_abc`,
    `${BASE}/g_abc?x=1`,
    `${BASE}/g_abc?x=.rsc`,
    `${BASE}/g%2Babc%3D`,
    `${BASE}/g_abc.rscx`,
    `${BASE}/g_abc.RSC`,
    `${BASE}/rsc`,
    `${BASE}/g_abc%2Ersc`,
    'http://x',
  ])('serves %s', (url) => {
    expect(refuseRscAddress(new Request(url))).toBeNull()
  })

  it.each([
    `${BASE}/g_abc.rsc`,
    `${BASE}/g_abc.rsc?x=1`,
    `${BASE}/g_abc.rsc?`,
    `${BASE}/g_abc.rsc.rsc`,
    `${BASE}/.rsc`,
  ])('answers 404 for %s', async (url) => {
    const res = refuseRscAddress(new Request(url, { method: 'POST' }))
    expect(res?.status).toBe(404)
    expect(await res?.json()).toEqual({ error: 'Not found' })
  })
})
