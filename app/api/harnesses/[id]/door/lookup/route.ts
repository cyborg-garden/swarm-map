import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { doorErrorResponse, requireDoorAgent } from '@/lib/harness-ref'
import { actorId } from '@/lib/auth/identity'
import { refuseForeignRequest } from '@/lib/auth/own-page'

/**
 * Looking a handle up, for the page of a door agent on Colibri
 * (docs/lab/colibri.md, "Handles").
 *
 *   POST  { handle }  →  { account, handle }
 *
 * The page sends what was typed for the bot account or for someone who can
 * approve; the answer is the account id and the handle as it was checked, or a
 * refusal in one sentence. The look-up is made here, on the server, through
 * the connector's guarded sender, and a handle is taken only where the account
 * names it back. Nothing else that was read on the way is in an answer, and
 * nothing is saved.
 *
 * It is taken only from a Swarm Map page (lib/auth/own-page.ts), and each
 * signed-in person may make only so many in a row (429), counted by the
 * account's id as the session gate gives it. With Colibri switched
 * off, and for an agent on Discord, it answers 409.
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
  const body = await request.json().catch(() => null) as { handle?: unknown } | null
  try {
    return NextResponse.json(await services.doorAgents.colibriLookUp(id, body?.handle, { actorId: actorId(request) }))
  } catch (err) {
    return doorErrorResponse(err)
  }
}
