'use client'

import { useState, useEffect, type FormEvent } from 'react'
import { useApi } from '@/lib/hooks/use-api'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { ModelAutoUpdateControls, useModelAutoUpdate } from '@/components/fleet/model-auto-update-controls'
import { DashboardAccess } from '@/components/auth/dashboard-access'
import { toast } from 'sonner'
import { Shield, Loader2 } from 'lucide-react'
import type { Settings } from '@/lib/types'
import { DEFAULT_DEPLOY_MAX_TURNS, isValidMaxTurns, MAX_MAX_TURNS, MIN_MAX_TURNS } from '@/lib/agent-turn-limits'

export default function SettingsPage() {
  const { data: settings, loading: sLoading, error: settingsError, refetch } = useApi<Settings>('/api/settings')
  const modelAutoUpdate = useModelAutoUpdate()
  const [saving, setSaving] = useState(false)
  const [maxTurnsDraft, setMaxTurnsDraft] = useState<string | null>(null)
  const maxTurnsInput = maxTurnsDraft ?? String(settings?.defaultMaxTurns ?? '')
  const maxTurns = maxTurnsInput === '' ? null : Number(maxTurnsInput)
  const maxTurnsValid = maxTurns === null || isValidMaxTurns(maxTurns)

  async function updateSetting(partial: Omit<Partial<Settings>, 'defaultMaxTurns'> & { defaultMaxTurns?: number | null }) {
    setSaving(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
      })
      if (res.ok) {
        await refetch()
        return true
      } else {
        toast.error('Failed to update setting')
      }
    } catch {
      toast.error('Failed to update setting')
    } finally {
      setSaving(false)
    }
    return false
  }

  async function saveMaxTurns(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !maxTurnsValid) return
    if (await updateSetting({ defaultMaxTurns: maxTurns })) {
      setMaxTurnsDraft(null)
      toast.success('Default max turns updated')
    }
  }

  async function toggleLocalBuild() {
    if (!settings) return
    const next = !settings.useLocalBuild
    await updateSetting({ useLocalBuild: next })
    toast.success(next ? 'Local build enabled' : 'Local build disabled')
  }

  const [bulkLocking, setBulkLocking] = useState(false)
  const [signalStatus, setSignalStatus] = useState<{
    accounts: string[]
    pinStatus: Record<string, string>
  } | null>(null)
  const [signalLoading, setSignalLoading] = useState(false)

  async function loadSignalStatus() {
    setSignalLoading(true)
    try {
      const res = await fetch('/api/surfaces/signal')
      const data = await res.json()
      if (data.healthy) {
        setSignalStatus({ accounts: data.accounts || [], pinStatus: data.pinStatus || {} })
      }
    } catch {}
    setSignalLoading(false)
  }

  async function handleBulkLock() {
    setBulkLocking(true)
    try {
      const res = await fetch('/api/surfaces/signal/pin/bulk-set', { method: 'POST' })
      const data = await res.json()
      if (data.success) {
        const count = data.locked?.length || 0
        const already = data.alreadyLocked?.length || 0
        const failed = data.failed?.length || 0
        toast.success(`Locked ${count} accounts (${already} already locked${failed ? `, ${failed} failed` : ''})`)
        loadSignalStatus()
      } else {
        toast.error(data.error || 'Bulk lock failed')
      }
    } catch {
      toast.error('Failed to set registration locks')
    }
    setBulkLocking(false)
  }

  useEffect(() => { loadSignalStatus() }, [])

  return (
    <div className="space-y-8">
      <h2 className="text-2xl font-semibold">Settings</h2>

      <div className="rounded-lg border border-[var(--border)] bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
        Per-harness settings (access policies, mention-gating, memory scope) are managed from each harness's detail page.
      </div>

      <DashboardAccess />

      {/* Runtime Info */}
      <section>
        <h3 className="text-base font-medium mb-3">Runtime Info</h3>
        {sLoading && <p className="text-muted-foreground">Loading...</p>}
        {settingsError && (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-4">
            <p className="text-sm font-semibold text-destructive">Settings could not be loaded.</p>
            <p className="text-sm text-muted-foreground">{settingsError}</p>
          </div>
        )}
        {!sLoading && settings && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 text-sm">
            <Row label="Hermes directory" value={settings.hermesDir} mono />
            <Row label="Data directory" value={settings.dataDir} mono />
            <Row label="Theme" value={settings.theme} />
          </div>
        )}
      </section>

      {/* Build Source */}
      {!sLoading && settings && (
        <section>
          <h3 className="text-base font-medium mb-3">Build Source</h3>
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 text-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium">Build from local source</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  When enabled, new agents build from <span className="font-mono">{settings.hermesDir}</span> instead of pulling <span className="font-mono">ghcr.io/cyborg-garden/hermes-agent-mt:latest</span>
                </p>
              </div>
              <Switch
                checked={!!settings.useLocalBuild}
                onCheckedChange={toggleLocalBuild}
                disabled={saving}
              />
            </div>
          </div>
        </section>
      )}

      {!sLoading && settings && (
        <section>
          <h3 className="mb-3 text-base font-medium">Deployment defaults</h3>
          <form onSubmit={saveMaxTurns} className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-sm">
            <div>
              <label htmlFor="default-max-turns" className="font-medium">Max turns for new agents</label>
              <p id="default-max-turns-help" className="mt-0.5 text-xs text-muted-foreground">
                Caps model and tool steps per response for newly deployed Hermes agents. Higher limits can make responses longer and more expensive. Clear the field and save to restore {DEFAULT_DEPLOY_MAX_TURNS}.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                id="default-max-turns"
                aria-describedby="default-max-turns-help"
                aria-invalid={!maxTurnsValid || undefined}
                className="w-28 font-mono"
                type="number"
                min={MIN_MAX_TURNS}
                max={MAX_MAX_TURNS}
                step={1}
                placeholder={String(DEFAULT_DEPLOY_MAX_TURNS)}
                value={maxTurnsInput}
                onChange={(event) => setMaxTurnsDraft(event.target.value)}
                disabled={saving}
              />
              <Button type="submit" size="sm" disabled={saving || !maxTurnsValid || maxTurns === (settings.defaultMaxTurns ?? null)}>
                Save
              </Button>
            </div>
          </form>
        </section>
      )}

      {/* Model updates — same block as the dashboard card */}
      <section>
        <h3 className="text-base font-medium mb-3">Model updates</h3>
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          {modelAutoUpdate.error && <p className="text-xs text-[var(--danger)] mb-2">Could not load policy: {modelAutoUpdate.error}</p>}
          <ModelAutoUpdateControls
            settings={modelAutoUpdate.settings}
            saving={modelAutoUpdate.saving}
            update={modelAutoUpdate.update}
            idPrefix="settings-model-auto-update"
          />
          <p className="text-xs text-muted-foreground mt-3">
            Pending successors and &ldquo;Check now&rdquo; live on the Dashboard. Per-model &ldquo;Track latest&rdquo; is on each harness&rsquo;s Models tab.
          </p>
        </div>
      </section>

      {/* Signal Security */}
      <section>
        <h3 className="text-base font-medium mb-3 flex items-center gap-2">
          <Shield className="h-4 w-4" />
          Signal Security
        </h3>
        {signalLoading && <p className="text-muted-foreground text-sm">Loading...</p>}
        {signalStatus && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Registered accounts</span>
              <span>{signalStatus.accounts.length}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Locked (PIN set)</span>
              <span className="text-[var(--success)]">
                {Object.values(signalStatus.pinStatus).filter(s => s === 'locked').length}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Unprotected</span>
              <span className={Object.values(signalStatus.pinStatus).filter(s => s === 'not-set').length > 0 ? 'text-[var(--warning)]' : ''}>
                {Object.values(signalStatus.pinStatus).filter(s => s === 'not-set').length}
              </span>
            </div>
            {Object.values(signalStatus.pinStatus).filter(s => s === 'expired').length > 0 && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Expired</span>
                <span className="text-[var(--danger)]">
                  {Object.values(signalStatus.pinStatus).filter(s => s === 'expired').length}
                </span>
              </div>
            )}
            {Object.values(signalStatus.pinStatus).some(s => s === 'not-set') && (
              <button
                onClick={handleBulkLock}
                disabled={bulkLocking}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--accent)] text-white hover:opacity-90 disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {bulkLocking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}
                Lock all unprotected accounts
              </button>
            )}
          </div>
        )}
      </section>

    </div>
  )
}

/* ── Inline sub-components ── */

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className={mono ? 'font-mono text-xs text-right' : ''}>{value}</span>
    </div>
  )
}
