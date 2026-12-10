import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { doorErrorResponse, requireDoorAgent } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'
import { refuseForeignRequest } from '@/lib/auth/own-page'

/**
 * Signing in as the bot of a door agent on Colibri (docs/lab/dashboard-slice.md).
 *
 *   POST    start a sign-in. The launcher's `consent` is run as a child, and
 *           the answer holds the address of the consent page, to open in a
 *           browser on this machine, signed in as the bot account.
 *   GET     how the sign-in stands: waiting, stored, failed, cancelled or
 *           timed-out, with a word and what to do next where it failed.
 *   DELETE  cancel a sign-in that is under way.
 *
 * The child takes the browser's answer and writes the grant and its key. None
 * of that passes through here: an answer holds words, and the address while
 * the sign-in waits. POST and DELETE are taken only from a Swarm Map page
 * (lib/auth/own-page.ts). With Colibri switched off, all three answer 409.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: raw } = await params
  const { id, refusal } = requireDoorAgent(raw)
  if (refusal) return refusal
  try {
    return NextResponse.json(services.doorAgents.consentState(id))
  } catch (err) {
    return doorErrorResponse(err)
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: raw } = await params
  const { id, refusal } = requireDoorAgent(raw)
  if (refusal) return refusal
  const foreign = refuseForeignRequest(request)
  if (foreign) return foreign
  try {
    return NextResponse.json(await services.doorAgents.consentStart(id, { who: actorName(request) }), { status: 202 })
  } catch (err) {
    return doorErrorResponse(err)
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: raw } = await params
  const { id, refusal } = requireDoorAgent(raw)
  if (refusal) return refusal
  const foreign = refuseForeignRequest(request)
  if (foreign) return foreign
  try {
    return NextResponse.json(await services.doorAgents.consentCancel(id, { who: actorName(request) }))
  } catch (err) {
    return doorErrorResponse(err)
  }
}
