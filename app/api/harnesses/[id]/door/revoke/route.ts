import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { doorErrorResponse, requireDoorAgent } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'
import { refuseForeignRequest } from '@/lib/auth/own-page'
import { CLEARED_NOT_ENDED } from '@/lib/services/door-colibri'

/**
 * Sign the bot of a door agent on Colibri out (docs/lab/dashboard-slice.md).
 *
 *   POST {}               the launcher's `revoke`: the stored sign-in is ended
 *                         at the bot account's server, then its file removed.
 *   POST { local: true }  the launcher's `revoke --local`: the two files are
 *                         removed from this machine and the server is asked
 *                         nothing. Only when the body says exactly that.
 *
 * A sign-out that fails answers 409 with the launcher's word, what to do next,
 * and whether clearing the files here is the next step. Taken only from a
 * Swarm Map page (lib/auth/own-page.ts), and refused while the door runs. With
 * Colibri switched off it answers 409.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: raw } = await params
  const { id, refusal } = requireDoorAgent(raw)
  if (refusal) return refusal
  const foreign = refuseForeignRequest(request)
  if (foreign) return foreign
  const body = await request.json().catch(() => ({}))
  try {
    const who = actorName(request)
    const out = body.local === true ? await services.doorAgents.revokeLocal(id, { who }) : await services.doorAgents.revoke(id, { who })
    if (out.outcome === 'failed') return NextResponse.json({ error: out.guidance, ...out }, { status: 409 })
    return NextResponse.json(out.outcome === 'cleared' ? { ...out, note: CLEARED_NOT_ENDED } : out)
  } catch (err) {
    return doorErrorResponse(err)
  }
}
