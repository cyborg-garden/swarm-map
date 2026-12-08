'use client'

import { useState, useEffect, useCallback } from 'react'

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

export function useApi<T>(url: string, refreshInterval?: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const refetch = useCallback(async () => {
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error(await failureMessage(res))
      const json = await res.json()
      setData(json)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Fetch failed')
    } finally {
      setLoading(false)
    }
  }, [url])

  useEffect(() => {
    refetch()
    if (refreshInterval) {
      const id = setInterval(refetch, refreshInterval)
      return () => clearInterval(id)
    }
  }, [refetch, refreshInterval])

  return { data, error, loading, refetch }
}
