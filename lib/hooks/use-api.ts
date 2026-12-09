'use client'

import { useState, useEffect, useCallback, useRef } from 'react'

/**
 * What a failed request says: the `error` the route put in its JSON body when
 * there is one (it names what to repair), otherwise the status line.
 */
export async function failureMessage(res: Response): Promise<string> {
  const status = `${res.status} ${res.statusText}`.trim()
  try {
    const body: unknown = await res.json()
    const error = (body as { error?: unknown } | null)?.error
    if (typeof error === 'string' && error.trim()) return `${status}: ${error}`
  } catch {}
  return status
}

/**
 * Fetch `url`, and again every `refreshInterval` ms when one is given.
 *
 * The timer is polite to a slow server and to a tab nobody is looking at: a
 * tick is skipped while a request is still out, and while the page is hidden.
 * A request that has been out for STALLED_MS no longer holds the timer back,
 * so one that never comes back cannot stop the page refreshing. A page that
 * becomes visible again refreshes at once if an interval has passed since it
 * last asked. `refetch()` called by the page (after an action) always runs.
 */
export const STALLED_MS = 30_000

export function useApi<T>(url: string, refreshInterval?: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const inFlight = useRef(0)
  const lastAsked = useRef(0)

  const refetch = useCallback(async () => {
    inFlight.current++
    lastAsked.current = Date.now()
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error(await failureMessage(res))
      const json = await res.json()
      setData(json)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Fetch failed')
    } finally {
      inFlight.current--
      setLoading(false)
    }
  }, [url])

  useEffect(() => {
    refetch()
    if (!refreshInterval) return
    const hidden = () => typeof document !== 'undefined' && document.hidden
    const waiting = () => inFlight.current > 0 && Date.now() - lastAsked.current < Math.max(STALLED_MS, refreshInterval)
    const id = setInterval(() => {
      if (waiting() || hidden()) return
      refetch()
    }, refreshInterval)
    const onVisible = () => {
      if (hidden() || waiting()) return
      if (Date.now() - lastAsked.current >= refreshInterval) refetch()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refetch, refreshInterval])

  return { data, error, loading, refetch }
}
