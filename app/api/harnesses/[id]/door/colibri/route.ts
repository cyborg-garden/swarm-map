import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { doorErrorResponse, requireDoorAgent } from '@/lib/harness-ref'

/**
 * Everything the page of a door agent on Colibri shows: what `GET .../door`
 * holds for an agent on Discord, and beside it whether a sign-in as the bot is
 * stored, how a sign-in that was started stands, and what the door last wrote
 * down about the room.
 *
 * The grant and its key are in two files whose place Swarm Map fixes. Neither
 * the files' paths nor the launcher's command that names them is in this
 * answer: the bot is signed in and out through `.../door/consent` and
 * `.../door/revoke`. With Colibri switched off, and for an agent on Discord,
 * it answers 409.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: raw } = await params
  const { id, refusal } = requireDoorAgent(raw)
  if (refusal) return refusal
  try {
    const view = services.doorAgents.colibriView(id)
    const consent = services.doorAgents.consentState(id)
    return NextResponse.json({ ...view, colibri: { signIn: { stored: view.colibri.signIn.stored }, consent, room: view.colibri.room } })
  } catch (err) {
    return doorErrorResponse(err)
  }
}
