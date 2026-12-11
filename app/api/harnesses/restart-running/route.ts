import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { actorName } from '@/lib/auth/identity'

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  const result = await services.harness.restartRunning({ force: body?.force === true, who: actorName(request) })
  return NextResponse.json(result)
}
