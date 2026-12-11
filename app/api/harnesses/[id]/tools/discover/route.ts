import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/tools/discover
 *
 * Reads the agent's config.yaml and skills folder and returns the tools they
 * give it, leaving out what the config turns off. `discovered` holds the full
 * tool rows, `discoveredIds` their ids, and `currentTools` the list held in
 * the harness record.
 *
 * The read is a line reader, so the answer also says what it could not cover:
 * `configRead` is false when the agent has no readable config.yaml,
 * `unreadKeys` names the keys written in a form the reader does not
 * understand, and `disabledToolsets` is `agent.disabled_toolsets` as listed.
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
  const read = services.tools.readAgent(harness.name)

  return NextResponse.json({
    discovered: read.tools,
    discoveredIds: read.tools.map((t) => t.id),
    currentTools: harness.tools,
    configRead: read.configRead,
    unreadKeys: read.unreadKeys,
    disabledToolsets: read.disabledToolsets,
  })
}
