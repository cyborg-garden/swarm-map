'use client'

import { useState, useEffect } from 'react'
import { useTheme } from 'next-themes'
import { Button } from '@/components/ui/button'
import { Sun, Moon, LogOut } from 'lucide-react'
import { toast } from 'sonner'
import { navigate } from '@/lib/navigate'

export function Topbar() {
  const { theme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  // Who this session is. Absent until it loads, and when signed out.
  const [who, setWho] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fetch('/api/auth/me')
      .then((res) => (res.ok ? res.json() : null))
      .then((me) => { if (live && me && typeof me.name === 'string') setWho(me.name) })
      .catch(() => {})
    return () => { live = false }
  }, [])

  const [leaving, setLeaving] = useState(false)
  async function signOut() {
    // The button is disabled while this runs, so it cannot run twice.
    setLeaving(true)
    const res = await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'X-SM-Sign-Out': 'everywhere' },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (res?.ok) {
      navigate('/login')
      return
    }
    // The route's own refusal, told apart by its body: the cookie is cleared,
    // and sessions on other devices are still open. The login page says so.
    const body = res ? await res.json().catch(() => null) : null
    if (res?.status === 500 && body?.sessionsEnded === false) {
      navigate('/login?notice=sessions-open')
      return
    }
    // No answer, a timeout, or an answer that is not the route's (a proxy's
    // 502, a crash page): the cookie and the session are still live.
    setLeaving(false)
    toast.error('Could not reach the server. You are still signed in.')
  }

  return (
    <header className="flex items-center justify-end h-14 px-4 md:px-6 border-b border-[var(--border)] bg-[var(--surface)]">
      <div className="flex items-center gap-2">
        {who && (
          <>
            <span className="text-sm text-muted-foreground">{who}</span>
            <Button variant="ghost" size="icon" onClick={signOut} disabled={leaving} className="h-8 w-8" aria-label="Sign out" title="Sign out">
              <LogOut className="h-4 w-4" />
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          className="h-8 w-8"
        >
          {mounted ? (theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />) : <Moon className="h-4 w-4" />}
        </Button>
      </div>
    </header>
  )
}
