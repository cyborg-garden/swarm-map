import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/tools/discover
 *
 * Reads the agent's config.yaml and skills directory and returns the tools
 * they give it. `discovered` holds the full tool rows, `discoveredIds` their
 * ids, and `currentTools` the list held in the harness record.
 *
 * Read-only, with no write method: an agent's tools are set in its own
 * config.yaml. The root middleware passes GET/HEAD unauthenticated (agents'
 * read hot-paths), so this handler must stay side-effect-free (issue #141).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { harness, refusal } = requireHarness(id)
  if (refusal) return refusal

  // Scan this agent by name: the fleet-wide registry only covers the default
  // agents, and this agent may not be one of them.
  const discovered = services.tools.list([harness.name])

  return NextResponse.json({
    discovered,
    discoveredIds: discovered.map((t) => t.id),
    currentTools: harness.tools,
  })
}
