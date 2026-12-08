// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useApi } from '../use-api'

type Pending = { resolve: (body: unknown) => void }
let pending: Pending[] = []
let hidden = false
const fetchMock = vi.fn()

const answer = async (body: unknown = { ok: true }) => {
  const next = pending.shift()
  if (!next) throw new Error('no request is out')
  await act(async () => {
    next.resolve(body)
    await Promise.resolve()
  })
}
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const setHidden = async (value: boolean) => {
  hidden = value
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
}

beforeEach(() => {
  vi.useFakeTimers()
  pending = []
  hidden = false
  fetchMock.mockReset()
  fetchMock.mockImplementation(
    () => new Promise((resolve) => {
      pending.push({ resolve: (body) => resolve({ ok: true, status: 200, statusText: 'OK', json: async () => body }) })
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useApi polling', () => {
  it('asks once on mount and again on every interval while answers come back', async () => {
    renderHook(() => useApi('/api/x', 5000))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await answer()
    await tick(5000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await answer()
    await tick(5000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not stack requests while one is still out', async () => {
    renderHook(() => useApi('/api/x', 5000))
    await tick(20000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await answer()
    await tick(5000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('stops asking while the page is hidden, and asks at once when it shows again', async () => {
    renderHook(() => useApi('/api/x', 5000))
    await answer()
    await setHidden(true)
    await tick(30000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await setHidden(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a refetch the page asks for runs even while a request is out or the page is hidden', async () => {
    const { result } = renderHook(() => useApi('/api/x', 5000))
    await act(async () => { void result.current.refetch() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await setHidden(true)
    await act(async () => { void result.current.refetch() })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps polling after a request fails', async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('down')))
    const { result } = renderHook(() => useApi('/api/x', 5000))
    await tick(0)
    expect(result.current.error).toBe('down')
    await tick(5000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('without an interval asks once and ignores visibility', async () => {
    renderHook(() => useApi('/api/x'))
    await answer()
    await setHidden(true)
    await setHidden(false)
    await tick(60000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops for good when the page goes away', async () => {
    const { unmount } = renderHook(() => useApi('/api/x', 5000))
    await answer()
    unmount()
    await tick(30000)
    await setHidden(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
