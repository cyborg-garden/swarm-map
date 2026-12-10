/**
 * Every path the auth gate (proxy.ts) serves without a session. The gate reads
 * only this list, so this file is the whole of what is open.
 *
 * Each path is open at its plain address only. The gate asks for a session at
 * the /_next/data/ address Next also gives a route, and refuseRscAddress below
 * covers the `.rsc` one.
 *
 * A reverse proxy in front of Swarm Map should refuse the agent paths: agents
 * call them over the private port. scripts/install-server.sh does that, and its
 * test holds its patterns to this list.
 */

// Routes that must never be gated: they run before a session exists (login),
// tear it down (logout), and neither should 401 the operator out.
const excluded = new Set<string>(['/api/auth/login', '/api/auth/logout'])

// Liveness probes that must answer before any session exists — the setup wizard
// checks Docker before the operator can log in. Returns availability/versions,
// no secrets. Gating this made the wizard read the gate's 503 as "Docker is
// missing" and tell the operator to install Docker Desktop.
const publicGet = new Set<string>(['/api/health/docker'])

// The ONLY GET paths agents read at runtime (verified against hermes-agent
// swarm_map_policy plugin). Each returns a boolean, no secret. `admins/<userId>`
// is the per-user is-admin check — distinct from the bare `admins` roster, which
// IS gated. `policy` is allowlisted defensively for older agent builds.
const agentGet: RegExp[] = [
  /^\/api\/harnesses\/[^/]+\/surfaces\/[^/]+\/groups\/[^/]+$/,  // is_group_allowed
  /^\/api\/harnesses\/[^/]+\/surfaces\/[^/]+\/admins\/[^/]+$/,  // is_platform_admin (per-user)
  /^\/api\/harnesses\/[^/]+\/policy$/,                          // agent .env policy read
]

// The ONLY POST path agents call at runtime: group-invite approval ("user X
// just added me to group Y — approved?"). The plugin cannot obtain the operator
// cookie, so this rides the same exemption as the agent reads above.
//
// TRUST MODEL: the caller self-reports addedByUserId — the server cannot verify
// who really performed the platform-side invite, so any local process could
// claim an admin's ID. What bounds the blast radius: the handler can ONLY
// append one structurally-validated groupId to that surface's group allowlist
// (never admins, tokens, or any other env var), the invite policy + admin check
// still gate it, and every approval is audit-logged with the claimed actor.
// This mirrors the trust already extended to the agent's is_admin /
// is_group_allowed reads, which the same plugin acts on.
const agentPost: RegExp[] = [
  /^\/api\/harnesses\/[^/]+\/surfaces\/[^/]+\/groups\/[^/]+$/,  // group-invite approval
]

export const OPEN_PATHS = { excluded, publicGet, agentGet, agentPost } as const

/**
 * The gate judges the path Next hands it, which has one trailing `.rsc`
 * removed. A route handler is matched on the path as it was sent. An open
 * route whose path ends in an id calls this first so the two act on the same
 * path: such a route serves no id ending in `.rsc`, and answers 404, as Next
 * does for `.rsc` on a route whose last segment is fixed.
 *
 * Returns the response to send, or null to carry on.
 */
export function refuseRscAddress(request: Request): Response | null {
  if (!new URL(request.url).pathname.endsWith('.rsc')) return null
  return Response.json({ error: 'Not found' }, { status: 404 })
}
