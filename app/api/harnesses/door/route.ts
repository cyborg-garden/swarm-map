import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { actorName } from '@/lib/auth/identity'
import { doorErrorResponse } from '@/lib/harness-ref'
import { refuseForeignRequest } from '@/lib/auth/own-page'
import { colibriEnabled } from '@/lib/services/door-colibri'

/**
 * The chat surfaces a door agent can be made on here: Discord, and Colibri
 * where SWARM_MAP_COLIBRI is 1. The form that makes an agent asks this, so
 * that what it offers is what the server will take. It changes nothing: a
 * create is checked against the switch again when it is made.
 */
export async function GET() {
  return NextResponse.json({ surfaces: colibriEnabled() ? ['discord', 'colibri'] : ['discord'] })
}

/**
 * Make a draft door agent from a name, a harness and one line about what it
 * is for. The name is checked against every stored agent before anything is
 * written. Nothing is started: the rules are
 * filled in on the agent's page, and the Discord application is made by hand
 * (docs/lab/pi-discord.md).
 *
 * With `surface: "colibri"` in the body the draft is for a Colibri channel
 * (docs/lab/colibri.md). That is taken only where SWARM_MAP_COLIBRI is 1;
 * anywhere else it is refused in one sentence. It is also taken only from a
 * Swarm Map page (lib/auth/own-page.ts). A body that names no surface makes a
 * Discord agent, as before.
 */
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  try {
    if (body.surface !== undefined) {
      // A Colibri draft comes with a folder for its sign-in files, so it is made only for a Swarm Map page.
      const foreign = body.surface === 'colibri' ? refuseForeignRequest(request) : undefined
      if (foreign) return foreign
      const made = services.doorAgents.create(body.name, body.runtime ?? 'pi', body.description ?? '', { who: actorName(request) }, body.surface as unknown)
      return NextResponse.json({ id: made.id, name: made.name, runtime: made.runtime, surface: 'colibri' in made.rules ? 'colibri' : 'discord' }, { status: 201 })
    }
    const record = services.doorAgents.create(body.name, body.runtime ?? 'pi', body.description ?? '', { who: actorName(request) })
    return NextResponse.json({ id: record.id, name: record.name, runtime: record.runtime }, { status: 201 })
  } catch (err) {
    return doorErrorResponse(err)
  }
}
