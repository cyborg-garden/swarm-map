/**
 * The home page's Running card counts every agent whose container runs,
 * and names the ones whose gateway is starting or not answering.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import DashboardPage from './page'

const AGENT = {
  id: 'h_a', name: 'a', runtime: 'hermes', status: 'running', platform: 'discord', channel: 'general',
  persona: 'An example agent', models: [], tools: [], costToday: 0, invocations: 0, cpu: 0, mem: 0, lastSeen: 0, health: { errors: 0 },
}

function serve(fleet: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const known: Record<string, unknown> = {
      '/api/harnesses': fleet, '/api/audit': [], '/api/health/docker': { available: true }, '/api/fleet/drift': { checkedAt: 0, agents: [] },
    }
    const ok = url in known
    return { ok, status: ok ? 200 : 404, statusText: '', json: async () => known[url] ?? {} }
  }))
}
afterEach(() => vi.unstubAllGlobals())

describe('the Running card', () => {
  it('counts running, starting and unhealthy agents, and names the last two', async () => {
    serve([
      AGENT,
      { ...AGENT, id: 'h_b', name: 'b', status: 'starting' },
      { ...AGENT, id: 'h_c', name: 'c', status: 'unhealthy' },
      { ...AGENT, id: 'h_d', name: 'd', status: 'stopped' },
    ])
    render(<DashboardPage />)
    expect(await screen.findByText('of 4 harnesses · 1 starting · 1 unhealthy')).toBeTruthy()
    expect(screen.getByText('Running').parentElement!.textContent).toContain('3')
  })

  it('says nothing more when every running agent is healthy', async () => {
    serve([AGENT, { ...AGENT, id: 'h_d', name: 'd', status: 'stopped' }])
    render(<DashboardPage />)
    expect(await screen.findByText('of 2 harnesses')).toBeTruthy()
  })
})
