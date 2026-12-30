import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { agentDataDirForId } from '@/lib/agent-identity'
import { requireHarness } from '@/lib/harness-ref'
import { parseDotenv } from '@/lib/services/shared-vpn'
import { DiscordDiscoveryError, discoverDiscord } from '@/lib/surfaces/discord-discovery'

const headers = { 'Cache-Control': 'no-store' }

export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get('harnessId')
  const { harness, refusal } = requireHarness(id)
  if (refusal) return refusal

  // The authenticated operator can discover this agent's surfaces. Credentials
  // are read on the server, and all upstream errors are reduced to fixed messages.
  const file = path.join(agentDataDirForId(harness.id), '.env')
  let env: Record<string, string>
  try {
    env = parseDotenv(await readFile(file, 'utf-8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return NextResponse.json({ error: 'Could not read agent settings' }, { status: 500, headers })
    }
    env = {}
  }
  const token = env.DISCORD_BOT_TOKEN?.trim()
  if (!token) return NextResponse.json({ error: 'No Discord bot token configured' }, { status: 400, headers })

  const ignored = (env.DISCORD_IGNORED_CHANNELS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  try {
    return NextResponse.json(await discoverDiscord(token, ignored, request.signal), { headers })
  } catch (error) {
    if (error instanceof DiscordDiscoveryError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers })
    }
    return NextResponse.json({ error: 'Discord discovery failed' }, { status: 502, headers })
  }
}
