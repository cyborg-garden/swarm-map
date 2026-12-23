import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import SettingsPage from './page'

vi.mock('@/components/auth/dashboard-access', () => ({ DashboardAccess: () => null }))
vi.mock('@/components/fleet/model-auto-update-controls', () => ({
  ModelAutoUpdateControls: () => null,
  useModelAutoUpdate: () => ({}),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

afterEach(() => vi.unstubAllGlobals())

it('saves a numeric fleet limit and clears it through the settings API', async () => {
  let stored: number | undefined = 90
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/surfaces/signal') return Response.json({ healthy: false })
    if (url !== '/api/settings') throw new Error(`Unexpected request: ${url}`)
    if (options?.method === 'PUT') {
      const patch = JSON.parse(String(options.body))
      writes.push(patch)
      stored = patch.defaultMaxTurns ?? undefined
    }
    return Response.json({ defaultMaxTurns: stored })
  }))

  render(<SettingsPage />)
  const input = await screen.findByRole('spinbutton', { name: 'Max turns for new agents' })
  const save = screen.getByRole('button', { name: 'Save' })
  expect(input).toHaveValue(90)
  expect(save).toBeDisabled()

  for (const invalid of ['0', '501', '1.5']) {
    fireEvent.change(input, { target: { value: invalid } })
    expect(save).toBeDisabled()
  }
  expect(writes).toEqual([])

  fireEvent.change(input, { target: { value: '120' } })
  fireEvent.click(save)
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  expect(input).toHaveValue(120)

  fireEvent.change(input, { target: { value: '' } })
  fireEvent.click(save)
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
  expect(input).toHaveAttribute('placeholder', '60')
  expect(input).toHaveValue(null)
  expect(writes).toEqual([{ defaultMaxTurns: 120 }, { defaultMaxTurns: null }])
})
