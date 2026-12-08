import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { invalidHarnessId, refuseDoorAgent, requireHarness } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'

// GET  /api/harnesses/:id/image  → version status (current / pinned / latest / updateAvailable)
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  // A door agent has none of this: its id is refused here, before anything is read.
  const invalid = invalidHarnessId(id) ?? refuseDoorAgent(id)
  if (invalid) return invalid
  try {
    return NextResponse.json(await services.harness.imageStatus(id))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'image status failed'
    return NextResponse.json({ error: msg }, { status: /not found/i.test(msg) ? 404 : 500 })
  }
}

// PUT /api/harnesses/:id/image  { imageRef }  → pin + recreate
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const { refusal } = requireHarness(id)
  if (refusal) return refusal
  const body = await request.json().catch(() => ({}))
  const ref = typeof body?.imageRef === 'string' ? body.imageRef.trim() : ''
  if (!ref) return NextResponse.json({ error: 'imageRef is required' }, { status: 400 })
  try {
    return NextResponse.json(await services.harness.setAgentImage(id, ref, undefined, { who: actorName(request) }))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'image update failed'
    return NextResponse.json({ error: msg }, { status: /not found/i.test(msg) ? 404 : 500 })
  }
}
