import { NextResponse } from 'next/server'
import { requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/tools
 *
 * Returns the tool ids of the harness record: the list stored in its
 * harnesses.json row when the row holds one, otherwise the ids read from the
 * agent's config. For what the agent's config gives it, whatever the row
 * holds, use GET /api/harnesses/:id/tools/discover.
 *
 * Read-only. An agent's tools are set in its own config.yaml, so this route
 * has no write method.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { harness, refusal } = requireHarness(id)
  if (refusal) return refusal

  return NextResponse.json({ tools: harness.tools })
}
