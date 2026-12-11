import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { isSupportedSurface } from '@/lib/services/surface-admins'
import { actorName } from '@/lib/auth/identity'

/**
 * GET /api/harnesses/:id/surfaces/:platform/admins
 *
 * List the effective admins for a surface. Returns the explicit admin list if
 * one is set, otherwise the DM-allowlist bootstrap set (source: 'allowlist').
 * Used by the Permissions UI.
 *
 * Auth: this roster read is gated by the operator-cookie check in proxy.ts
 * (a cookie-less request gets 401). It returns admin identities for any
 * harness id, so it is not agent-readable. Only the per-user boolean
 * `admins/:userId` path (is_platform_admin) is on the agent-read allowlist.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; platform: string }> },
) {
  const { id, platform } = await params
  if (!isSupportedSurface(platform)) {
    return NextResponse.json({ error: `Unsupported platform: ${platform}` }, { status: 400 })
  }
  const list = services.surfaceAdmins.listAdmins(id, platform)
  return NextResponse.json(list)
}

/**
 * PUT /api/harnesses/:id/surfaces/:platform/admins
 * body: { admins: string[], actor: string }
 *
 * Replace the explicit admin list for a surface.
 *
 * Auth: like every mutating /api route, this is transport-gated by the
 * operator-cookie middleware (proxy.ts, PR #139) — agent containers
 * cannot obtain the cookie, so only a logged-in operator reaches this handler.
 * On top of that, `actor` must already be an admin for the surface (explicit
 * list, or the DM allowlist before any explicit list exists). The actor check
 * is defense-in-depth + semantic attribution (which surface identity made the
 * change), and keeps self-escalation closed even with the middleware
 * kill-switch (HSM_OPERATOR_TOKEN unset) engaged.
 *
 * `:id` is the agent's id or its bare slug. 404 when it names no agent.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string; platform: string }> },
) {
  // `id` is only ever handed to the service, which resolves it to one agent
  // (or 404s); everything after that uses the id the service resolved.
  const { id, platform } = await params
  let body: { admins?: unknown; actor?: unknown }
  try {
    body = (await request.json()) as { admins?: unknown; actor?: unknown }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const actor = typeof body.actor === 'string' ? body.actor : ''
  const result = services.surfaceAdmins.setAdmins(id, platform, body.admins, actor, { who: actorName(request) })

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  // Admins are served live, but a Discord change also rewrites the DM list in
  // .env, which the running bot reads only when its container is recreated.
  let restarted: boolean | undefined
  if (result.dmEnvUpdated) {
    try {
      await services.harness.restart(result.harnessId, 'recreate', { who: actorName(request) })
      restarted = true
    } catch {
      restarted = false // no compose file yet; a later start picks up the .env
    }
  }
  return NextResponse.json({
    success: true,
    admins: result.admins,
    ...(restarted === undefined ? {} : { restarted }),
    ...(result.dmEnvWarning ? { warning: result.dmEnvWarning } : {}),
  })
}
