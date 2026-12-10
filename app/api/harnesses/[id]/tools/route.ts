import { NextResponse } from 'next/server'
import { requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/tools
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
