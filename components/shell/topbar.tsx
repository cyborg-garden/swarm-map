'use client'

import { useState, useEffect } from 'react'
import { useTheme } from 'next-themes'
import { Button } from '@/components/ui/button'
import { Sun, Moon, LogOut } from 'lucide-react'
import { toast } from 'sonner'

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

  async function signOut() {
    // The cookie is cleared either way. A refusal means sessions on other
    // devices are still open, so say that before leaving the page.
    const res = await fetch('/api/auth/logout', { method: 'POST' }).catch(() => null)
    if (res && !res.ok) {
      const body = await res.json().catch(() => null)
      toast.error(body?.error ?? 'Signed out of this browser. Sessions elsewhere could not be ended.', { duration: 6000 })
      setTimeout(() => { window.location.href = '/login' }, 6000)
      return
    }
    window.location.href = '/login'
  }

  return (
    <header className="flex items-center justify-end h-14 px-4 md:px-6 border-b border-[var(--border)] bg-[var(--surface)]">
      <div className="flex items-center gap-2">
        {who && (
          <>
            <span className="text-sm text-muted-foreground">{who}</span>
            <Button variant="ghost" size="icon" onClick={signOut} className="h-8 w-8" aria-label="Sign out" title="Sign out">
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
