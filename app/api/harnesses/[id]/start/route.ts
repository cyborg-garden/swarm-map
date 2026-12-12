import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { AgentBeingRemovedError } from '@/lib/services/harness'
import { doorAgentId, doorErrorResponse, requireHarness } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const door = doorAgentId(id)
  if (door) {
    // A door agent is started by its launcher, after a dry run that must end ready.
    try {
      // Who started it: this page, or the supervisor that runs it, asked to.
      const started = await services.doorAgents.start(door, { who: actorName(request) })
      return NextResponse.json({ ok: true, ...started })
    } catch (err) {
      return doorErrorResponse(err)
    }
  }
  const { refusal } = requireHarness(id)
  if (refusal) return refusal
  try {
    await services.harness.start(id, { who: actorName(request) })
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof AgentBeingRemovedError) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Start failed' },
      { status: 500 }
    )
  }
}
