// @vitest-environment node
//
// POST /api/harnesses/create hands the service a name, a platform, a channel,
// models and a base-package selection. It picks no tools for the new row and
// passes no `tier` on, whatever the body carries.
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  createOverlay: vi.fn(async (input: { name: string }) => ({ id: 'h_' + input.name, name: input.name })),
  toolsList: vi.fn(() => [{ id: 't_low', name: 'low', source: 'builtin', risk: 1, reviewed: true }]),
}))

vi.mock('@/lib/services', () => ({
  services: {
    harness: { createOverlay: h.createOverlay },
    keys: { list: () => [], setAssignment: vi.fn() },
    tools: { list: h.toolsList },
  },
}))

import { POST } from './route'

function create(body: Record<string, unknown>) {
  return POST(new Request('http://localhost/api/harnesses/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  h.createOverlay.mockClear()
  h.toolsList.mockClear()
})

describe('POST /api/harnesses/create', () => {
  it('passes no tools and no tier to the service', async () => {
    const res = await create({ name: 'heron', platform: 'discord', tier: 'orgpublic', tools: ['t_low'] })
    expect(res.status).toBe(201)
    expect(h.createOverlay).toHaveBeenCalledTimes(1)
    const input = h.createOverlay.mock.calls[0][0]
    expect(input).toMatchObject({ name: 'heron', platform: 'discord' })
    expect(input).not.toHaveProperty('tools')
    expect(input).not.toHaveProperty('tier')
    expect(h.toolsList).not.toHaveBeenCalled()
  })
})
