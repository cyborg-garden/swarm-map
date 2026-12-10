import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { toHarnessSlug } from '@/lib/services/harness'
import { requireHarness } from '@/lib/harness-ref'
import { actorName } from '@/lib/auth/identity'
import { idFromNewName } from '@/lib/agent-identity'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { refusal } = requireHarness(id)
  if (refusal) return refusal
  const body = await request.json().catch(() => ({}))
  const newName = body.name

  if (!newName || typeof newName !== 'string') {
    return NextResponse.json({ error: 'name is required' }, { status: 400 })
  }

  // The service creates the duplicate under the SLUGGED name (toHarnessSlug),
  // so the pre-existence check must use the slug too — checking the raw name
  // would miss e.g. "Scout" colliding with existing "scout", and the collision
  // would then surface as a misleading 404 from the service instead of a 409.
  const slug = toHarnessSlug(newName)
  if (!slug) {
    return NextResponse.json(
      { error: 'name must contain at least one letter or digit' },
      { status: 400 }
    )
  }

  // Check if name already exists before attempting duplicate
  // nameTaken compares without regard to letter case, so a legacy mixed-case
  // row is a 409 too.
  const existing = services.harness.get(idFromNewName(slug))
  if (existing || services.harness.nameTaken(slug)) {
    return NextResponse.json(
      { error: `Harness "${slug}" already exists` },
      { status: 409 }
    )
  }

  const result = await services.harness.duplicateOverlay(id, newName.trim(), { who: actorName(request) })
  if (!result) {
    return NextResponse.json({ error: 'Source harness not found' }, { status: 404 })
  }

  return NextResponse.json(result, { status: 201 })
}
