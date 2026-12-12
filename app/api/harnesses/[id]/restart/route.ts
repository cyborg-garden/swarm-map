import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { AgentBeingRemovedError } from '@/lib/services/harness'
import { isRestarting } from '@/lib/services/restart-tracker'
import { busyRestartMessage, busyRestartNotice } from '@/lib/services/agent-activity'
import type { RestartMode } from '@/lib/types'
import { requireHarness } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { refusal } = requireHarness(id)
  if (refusal) return refusal
  const body = await request.json().catch(() => ({}))
  const mode: RestartMode = body.mode || 'quick'

  if (isRestarting(id)) {
    return NextResponse.json(
      { error: 'Restart already in progress' },
      { status: 409 }
    )
  }

  // A restart ends whatever the agent is doing, and the agent does not resume
  // it. Refuse while it is mid-turn unless the caller sends force: true. This
  // runs before anything is written or any container is touched.
  const force = body.force === true
  const activity = services.harness.activity(id)
  if (activity.busy && activity.lastActivityAt !== null && !force) {
    const now = Date.now()
    return NextResponse.json(
      {
        error: busyRestartMessage(activity.lastActivityAt, now),
        message: busyRestartNotice(activity.lastActivityAt, now),
        busy: true,
        lastActivityAt: new Date(activity.lastActivityAt).toISOString(),
      },
      { status: 409 }
    )
  }

  try {
    if (activity.busy) await services.harness.restart(id, mode, { forced: true, who: actorName(request) })
    else await services.harness.restart(id, mode, { who: actorName(request) })
    return NextResponse.json({ ok: true, mode })
  } catch (err) {
    if (err instanceof AgentBeingRemovedError) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Restart failed' },
      { status: 500 }
    )
  }
}
