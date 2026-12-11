'use client'

import { isDoorRuntime } from '@/lib/services/runtime-adapter'
import { useApi } from '@/lib/hooks/use-api'
import { HarnessCard } from '@/components/harness/harness-card'
import { DriftBanner, type DriftSummary } from '@/components/shared/drift-chip'
import { FleetAnalytics } from '@/components/fleet/fleet-analytics'
import { ModelUpdatesCard } from '@/components/fleet/model-updates-card'
import { containerUp, type Harness, type AuditEntry } from '@/lib/types'

function StatCard({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <p className="text-xs text-muted-foreground uppercase tracking-wide">{label}</p>
      <p className="text-2xl font-semibold mt-1">{value}</p>
      {sub && <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>}
    </div>
  )
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts
  const s = Math.floor(diff / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return `${h}h ago`
}

export default function DashboardPage() {
  const { data: harnesses, loading: hLoading, error: hError } = useApi<Harness[]>('/api/harnesses', 5000)
  const { data: audit, loading: aLoading, error: aError } = useApi<AuditEntry[]>('/api/audit', 5000)
  // Readiness probe (ungated): surface a dead engine on the front page instead
  // of an empty-but-silent dashboard. harness.list() swallows the Docker error.
  const { data: dockerHealth } = useApi<{ available: boolean; error?: string }>('/api/health/docker', 15000)
  // Code drift — a standing condition (nothing on this host rebuilds itself),
  // so a slow poll is plenty and the banner stays up until someone acts.
  const { data: drift } = useApi<{ checkedAt: number; agents: DriftSummary[] }>('/api/fleet/drift', 60000)
  const driftById = new Map((drift?.agents ?? []).map((a) => [a.harnessId, a]))

  // Every agent whose container runs; the ones whose gateway is starting or
  // not answering are named on the card.
  const running = harnesses?.filter((h) => containerUp(h.status)).length ?? 0
  const starting = harnesses?.filter((h) => h.status === 'starting').length ?? 0
  const unhealthy = harnesses?.filter((h) => h.status === 'unhealthy').length ?? 0
  const runningSub = [`of ${harnesses?.length ?? 0} harnesses`, starting ? `${starting} starting` : '', unhealthy ? `${unhealthy} unhealthy` : '']
    .filter(Boolean).join(' · ')
  // null cost/invocations = unknown (migrated harness awaiting its first
  // snapshot export) — sum the known values rather than treating unknown as 0.
  const invocations = harnesses?.reduce((s, h) => s + (h.invocations ?? 0), 0) ?? 0
  const errors = harnesses?.reduce((s, h) => s + (h.health?.errors ?? 0), 0) ?? 0
  const costToday = harnesses?.reduce((s, h) => s + (h.costToday ?? 0), 0) ?? 0
  // A door agent keeps a monthly ledger and no daily figure. It adds nothing to
  // the two daily totals, and the cards say so rather than pass it off as $0.
  const doorCount = harnesses?.filter((h) => isDoorRuntime(h.runtime)).length ?? 0
  const doorNote = doorCount === 0 ? undefined
    : `not counting ${doorCount} door agent${doorCount === 1 ? '' : 's'}: no daily figure is kept for ${doorCount === 1 ? 'it' : 'them'}`
  const recentAudit = audit?.slice(-10).reverse() ?? []

  return (
    <div>
      <h2 className="text-2xl font-semibold mb-6">Dashboard</h2>

      {dockerHealth && dockerHealth.available === false && (
        <div className="mb-6 rounded-xl border border-destructive/30 bg-destructive/10 p-4">
          <p className="text-sm font-semibold text-destructive">Docker is not available.</p>
          <p className="text-sm text-muted-foreground">
            {dockerHealth.error ?? 'Start Docker Desktop or OrbStack (or another Docker-compatible engine).'}{' '}
            Agents cannot be discovered or managed until the engine is reachable.
          </p>
        </div>
      )}

      {(hError || aError) && dockerHealth?.available !== false && (
        <div className="mb-6 rounded-xl border border-destructive/30 bg-destructive/10 p-4">
          <p className="text-sm font-semibold text-destructive">Some dashboard data could not be loaded.</p>
          <p className="text-sm text-muted-foreground">{hError ?? aError}</p>
        </div>
      )}

      <DriftBanner agents={drift?.agents} />

      {/* Stat cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard label="Running" value={hLoading ? '—' : running} sub={runningSub} />
        <StatCard label="Invocations today" value={hLoading ? '—' : invocations} sub={doorNote} />
        <StatCard label="Errors" value={hLoading ? '—' : errors} />
        <StatCard label="Cost today" value={hLoading ? '—' : `$${costToday.toFixed(2)}`} sub={doorNote} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Harness fleet */}
        <div className="lg:col-span-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-medium text-sm">Harness Fleet</h3>
            <span className="text-xs text-muted-foreground">{harnesses?.length ?? 0} total</span>
          </div>
          <div className="space-y-1">
            {hLoading && <p className="text-sm text-muted-foreground">Loading harnesses...</p>}
            {harnesses?.map((h) => (
              <HarnessCard key={h.id} harness={h} drift={drift && !isDoorRuntime(h.runtime) ? driftById.get(h.id) ?? null : undefined} />
            ))}
          </div>
        </div>

        {/* Activity tail */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <h3 className="font-medium text-sm mb-3">Recent Activity</h3>
          {aLoading && <p className="text-sm text-muted-foreground">Loading...</p>}
          <div className="space-y-2">
            {recentAudit.map((entry, i) => (
              <div key={i} className="text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium truncate">{entry.who}</span>
                  <span className="text-muted-foreground shrink-0 ml-2">{relativeTime(entry.ts)}</span>
                </div>
                <p className="text-muted-foreground truncate">
                  {entry.what} — {entry.target}
                </p>
              </div>
            ))}
            {!aLoading && recentAudit.length === 0 && (
              <p className="text-xs text-muted-foreground">No activity yet.</p>
            )}
          </div>
        </div>
      </div>

      {/* Fleet analytics (#206): its own cached endpoint, not the 5s harness poll. */}
      <FleetAnalytics />

      {/* Model updates: global policy + pending successors across the fleet. */}
      <ModelUpdatesCard />
    </div>
  )
}
