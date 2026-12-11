// @vitest-environment node
/**
 * Tests for /api/harnesses/:id/tools/discover.
 *
 * The route reads the tools an agent's own config gives it and never writes:
 * the root middleware passes GET/HEAD unauthenticated (agents' read
 * hot-paths), so a write here would be reachable without an operator session
 * (issue #141). It has no write method at all.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/services', () => ({
  services: {
    harness: { get: vi.fn(), updateConfig: vi.fn() },
    tools: { readAgent: vi.fn() },
  },
}))

import * as route from './route'
import { services } from '@/lib/services'

const { GET } = route

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) }
}

function makeRequest(query = ''): Request {
  return new Request(`http://localhost/api/harnesses/h_test/tools/discover${query}`)
}

const harness = (tools: string[]) => ({ id: 'h_test', name: 'test-agent', tools })

const toolList = [
  { id: 'tool_a', name: 'Tool A' },
  { id: 'tool_b', name: 'Tool B' },
]
const agentRead = { tools: toolList, configRead: true, unreadKeys: ['toolsets'], disabledToolsets: ['terminal'] }

describe('Tools discover API', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the tools of this agent, scanned by its name, without persisting', async () => {
    vi.mocked(services.harness.get).mockReturnValue(harness(['t_stored']) as never)
    vi.mocked(services.tools.readAgent).mockReturnValue(agentRead as never)

    const res = await GET(makeRequest(), makeParams('h_test'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(services.tools.readAgent).toHaveBeenCalledWith('test-agent')
    expect(body.discovered).toEqual(toolList)
    expect(body.discoveredIds).toEqual(['tool_a', 'tool_b'])
    expect(body.currentTools).toEqual(['t_stored'])
    expect(body).toMatchObject({ configRead: true, unreadKeys: ['toolsets'], disabledToolsets: ['terminal'] })
    expect(services.harness.updateConfig).not.toHaveBeenCalled()
  })

  it('ignores ?sync=true: never writes, never reports a sync', async () => {
    vi.mocked(services.harness.get).mockReturnValue(harness([]) as never)
    vi.mocked(services.tools.readAgent).mockReturnValue(agentRead as never)

    const res = await GET(makeRequest('?sync=true'), makeParams('h_test'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(services.harness.updateConfig).not.toHaveBeenCalled()
    expect(body.synced).toBeUndefined()
  })

  it('404s on unknown harness', async () => {
    vi.mocked(services.harness.get).mockReturnValue(undefined as never)
    const res = await GET(makeRequest(), makeParams('h_missing'))
    expect(res.status).toBe(404)
  })

  it('has no write method', () => {
    expect(Object.keys(route).filter((k) => k !== 'GET')).toEqual([])
  })
})
