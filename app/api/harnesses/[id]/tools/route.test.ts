// @vitest-environment node
/**
 * /api/harnesses/:id/tools is read-only: an agent's tools are set in its own
 * config.yaml, so there is no handler that stores a tools list.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/services', () => ({
  services: { harness: { get: vi.fn(), updateConfig: vi.fn() } },
}))

import * as route from './route'
import { services } from '@/lib/services'

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const request = () => new Request('http://localhost/api/harnesses/h_test/tools')

describe('Harness tools API', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the tools list of the harness', async () => {
    vi.mocked(services.harness.get).mockReturnValue({ id: 'h_test', name: 'test-agent', tools: ['t_a'] } as never)
    const res = await route.GET(request(), params('h_test'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ tools: ['t_a'] })
    expect(services.harness.updateConfig).not.toHaveBeenCalled()
  })

  it('404s on unknown harness', async () => {
    vi.mocked(services.harness.get).mockReturnValue(undefined as never)
    expect((await route.GET(request(), params('h_missing'))).status).toBe(404)
  })

  it('exports no PUT, POST, PATCH or DELETE handler', () => {
    expect(Object.keys(route).filter((k) => k !== 'GET')).toEqual([])
  })
})
