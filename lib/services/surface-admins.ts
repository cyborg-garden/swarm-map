import fs from 'fs'
import path from 'path'
import os from 'os'
import type { Harness } from '@/lib/types'
import { StoreCorruptError, type ReadOptions, type Storage } from './storage'
import { AGENT_ACTOR, SYSTEM_ACTOR, type ActorOpts, type AuditService } from './audit'
import { SURFACE_SLUGS as REGISTRY_SLUGS, isSurfaceSlug, surfaceSpec } from '@/lib/surfaces/registry'
import { DISCORD_DM_USERS_VAR, SIGNAL_DENY_ALL_USERS, discordDmAfterAdminSet, discordDmRefusedWarning, setEnvLine } from '@/lib/surfaces/dm-allowlist'
import { hasDiscordSurface, readEnvValue } from './discord-thread-gate'
import { unsupportedRowReason } from './runtime-adapter'
import {
  USERS_VARS as DERIVED_USERS_VARS,
  GROUPS_VARS as DERIVED_GROUPS_VARS,
  GROUP_INVITE_POLICY_VARS as DERIVED_GROUP_INVITE_POLICY_VARS,
} from '@/lib/surfaces/derive'

const HARNESSES_FILE = 'harnesses.json'
const UNKNOWN_AGENT = 'Unknown agent'

// Per-platform DM-allowlist env var. This is the BOOTSTRAP admin set: when a
// surface has no explicit admin list, its admins default to whoever is in the
// DM allowlist (the "_is_approval_admin" / approved-user convention). Keeping
// this as the default is what guarantees no regression — an agent with no role
// config behaves exactly as it did before this store existed.
// All derived from the surface registry (lib/surfaces). These used to be three
// hand-maintained maps; GROUP_INVITE_POLICY_VARS in particular carried a "must
// stay in step with the settings route" comment because it was a second copy.
const ALLOWED_USERS_VARS = DERIVED_USERS_VARS
const GROUP_ALLOWED_VARS = DERIVED_GROUPS_VARS
const GROUP_INVITE_POLICY_VARS = DERIVED_GROUP_INVITE_POLICY_VARS

export const SUPPORTED_SURFACES: string[] = [...REGISTRY_SLUGS]

export function isSupportedSurface(platform: string): boolean {
  return isSurfaceSlug(platform)
}

// Harness ids reach these paths straight from URL segments, some on routes
// agents call without the operator cookie. Real ids are `h_<name>` (e.g.
// h_personal, h_research_bot), bare agent slugs (`scout-alpha`, sent by the
// policy plugin), or Letta ids (`h_letta_agent-<uuid>`). All are ASCII
// letters, digits, '_' and '-'. Anything else ('/', '.', '%', whitespace) is
// rejected so an id like `x/../.hermes-other` can never leave ~/.hermes-*.
const HARNESS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export function isValidHarnessId(raw: unknown): raw is string {
  return typeof raw === 'string' && HARNESS_ID_RE.test(raw)
}

// The id HarnessService gives an agent named `name` (discover / createOverlay).
function idFromName(name: string): string {
  return `h_${name.replace(/-/g, '_')}`
}

function isBuiltFromName(id: string): boolean {
  return id.startsWith('h_') && id === idFromName(id.slice(2))
}

// Structural guard for a group/chat id before it is written into an agent
// .env: no whitespace/control chars (line injection), no comma (list
// separator), no comment/quote chars, no '$'/backtick (String.replace
// replacement patterns + shell expansion). '=' is deliberately allowed —
// Signal group IDs are base64 ('=' padding), and only the FIRST '=' on a line
// splits key from value. Returns the trimmed id, or null when invalid.
export function sanitizeGroupId(raw: unknown): string | null {
  const group = typeof raw === 'string' ? raw.trim() : ''
  if (!group || group.length > 128 || group === '*' || /[\s,;#'"$`]/.test(group)) return null
  return group
}

// Resolve an agent's data dir from its harness id — same convention the settings
// and policy routes use (hermes-personal lives at ~/.hermes, others at
// ~/.hermes-<name>). Throws on an id that fails isValidHarnessId.
export function agentDataDir(harnessId: string): string {
  if (!isValidHarnessId(harnessId)) throw new Error('Invalid harness id')
  const name = harnessId.replace(/^h_/, '').replace(/_/g, '-')
  if (name === 'personal') return path.join(os.homedir(), '.hermes')
  return path.join(os.homedir(), `.hermes-${name}`)
}

// Validate a native identity key before it enters the store. This is auth
// surface: reject anything that could break comma-list matching, inject into
// storage, or smuggle control characters. We do NOT accept '*' as an admin
// identity — a wildcard admin is never a legitimate explicit entry.
export function isValidIdentity(platform: string, raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const id = raw.trim()
  if (!id || id.length > 128) return false
  // Structural: no separators/whitespace/control chars that would corrupt the
  // stored list or the exact-match compare the plugin performs.
  if (/[\s,;=\n\r\t]/.test(id)) return false
  if (id === '*') return false
  // Shape check: the CANONICAL native-id pattern from the surface registry
  // (registry.identity.nativePattern) — this used to be a hand-maintained
  // per-platform switch whose Discord bound had drifted loose (5–25 digits vs
  // the canonical 15–21; drift D8, now unified). An unknown platform has no
  // spec and is invalid — fail-closed, exactly like the old switch default.
  return surfaceSpec(platform)?.identity.nativePattern.test(id) ?? false
}

function parseEnvFile(envPath: string): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const content = fs.readFileSync(envPath, 'utf-8')
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq === -1) continue
      const key = line.slice(0, eq).trim()
      const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      if (key) result[key] = value
    }
  } catch {}
  return result
}

function parseCommaList(value: string | undefined): string[] {
  if (!value) return []
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

export type AdminSource = 'explicit' | 'allowlist'

// The slice of HarnessService this store needs: the app's own lookup of an
// agent by id, and its own way of saving a field on one.
export type HarnessDirectory = {
  get(id: string): Harness | undefined
  updateConfig(id: string, partial: Partial<Harness>): Harness | undefined
}

// What a caller-supplied id resolved to. `row` is the stored harnesses.json
// entry; `id` is the id every later read and write uses.
type Target = { id: string; row?: Partial<Harness> }

export type AdminList = {
  platform: string
  admins: string[]
  source: AdminSource
  // True when the DM allowlist is a wildcard ('*'). A wildcard means "anyone may
  // DM me", NOT "everyone is an admin" — so it yields ZERO default admins
  // (fail-closed). Surfaced so the UI can explain why the admin set is empty.
  allowAllDm: boolean
}

/**
 * Per-harness, per-surface admin/role store — the policy plane the
 * swarm_map_policy plugin already queries but that had no server side (its
 * GET .../admins/{user_id} route 404'd, failing is_admin closed for everyone).
 *
 * Explicit admin lists live on the harness overlay (harnesses.json) so they are
 * HSM-side policy served live — no container recreate. When a surface has no
 * explicit list, admins default to that surface's DM allowlist read from the
 * agent .env (no regression).
 *
 * Security posture:
 * - isAdmin fails closed: unknown user / unreadable store / unsupported surface
 *   / wildcard allowlist → NOT admin.
 * - Mutations are transport-gated: root proxy.ts (PR #139) requires a
 *   valid operator-session cookie on every PUT/POST/PATCH/DELETE, and agent
 *   containers cannot obtain that cookie. That is the security boundary.
 * - setAdmins additionally checks `actor` against the CURRENT admin set
 *   (explicit, or bootstrap = DM allowlist). This is defense-in-depth plus
 *   semantic authz — it records/verifies WHICH surface identity performed the
 *   change and still blocks self-escalation if the transport gate is ever
 *   disabled (kill-switch) — and identities are validated before they enter
 *   the store.
 */
export class SurfaceAdminService {
  constructor(
    private storage: Storage,
    private audit?: AuditService,
    private harnesses?: HarnessDirectory,
  ) {}

  // Read the raw persisted overlays directly (NOT via HarnessService.list(),
  // which shells out to Docker discovery — far too heavy for the per-message
  // is-admin hot path).
  private readOverlays(opts: ReadOptions = {}): Partial<Harness>[] {
    return this.storage.read<Partial<Harness>[]>(HARNESSES_FILE, [], opts)
  }

  // Resolve a caller-supplied id to ONE agent, or to nothing.
  //
  // Two spellings name an agent: its id (`h_scout_alpha`, what the dashboard
  // sends) and its bare slug (`scout-alpha`, what the policy plugin sends as
  // HERMES_AGENT_NAME). A slug becomes the id by the rule that builds an id
  // from a name everywhere else (idFromName); an id is taken as written.
  //
  // agentDataDir() accepts several spellings for one directory. Three rules
  // keep it to one agent per directory here:
  //   - a stored row whose id is not in the built-from-a-name form answers
  //     only when no other stored row shares its data dir;
  //   - a stored row whose runtime tag has no adapter answers to nothing;
  //   - an id with no stored row resolves (to itself, admins from its own
  //     .env — an agent Docker discovers has no row until something is saved
  //     on it) only when no built-from-a-name row owns its data dir.
  // Everything else resolves to nothing; callers treat that as "no such agent".
  //
  // Reads the stored rows only (never HarnessService.list(), which shells out
  // to Docker) — this runs on the per-message is-admin path.
  private resolve(idOrSlug: string, overlays: Partial<Harness>[] = this.readOverlays()): Target | undefined {
    if (!isValidHarnessId(idOrSlug)) return undefined
    const id = idOrSlug.startsWith('h_') ? idOrSlug : idFromName(idOrSlug)
    const home = agentDataDir(id).toLowerCase()
    const sharing = overlays.filter((h) => isValidHarnessId(h.id) && agentDataDir(h.id).toLowerCase() === home)

    const row = overlays.find((h) => h.id === id)
    if (row) {
      // A row whose runtime tag Swarm Map does not know is not an agent here.
      if (unsupportedRowReason(row)) return undefined
      return isBuiltFromName(id) || sharing.length === 1 ? { id, row } : undefined
    }
    return sharing.some((h) => isBuiltFromName(h.id!)) ? undefined : { id }
  }

  private explicitAdmins(target: Target, platform: string): string[] | undefined {
    const list = target.row?.surfaceAdmins?.[platform]
    return Array.isArray(list) ? list : undefined
  }

  // The bootstrap admin set: the surface's DM allowlist from the agent .env.
  private allowlistAdmins(harnessId: string, platform: string): { admins: string[]; allowAllDm: boolean } {
    const varName = ALLOWED_USERS_VARS[platform]
    if (!varName) return { admins: [], allowAllDm: false }
    const env = parseEnvFile(path.join(agentDataDir(harnessId), '.env'))
    const raw = env[varName]
    if (raw === '*') return { admins: [], allowAllDm: true }
    const admins = parseCommaList(raw)
    // Signal's "nobody" value is not a person.
    return { admins: platform === 'signal' ? admins.filter((a) => a !== SIGNAL_DENY_ALL_USERS) : admins, allowAllDm: false }
  }

  /**
   * Resolve the effective admin list for a surface: the explicit list if one is
   * set, otherwise the DM-allowlist bootstrap set.
   */
  listAdmins(harnessId: string, platform: string): AdminList {
    if (!isSupportedSurface(platform)) {
      return { platform, admins: [], source: 'allowlist', allowAllDm: false }
    }
    const target = this.resolve(harnessId)
    if (!target) return { platform, admins: [], source: 'allowlist', allowAllDm: false }
    return this.adminsOf(target, platform)
  }

  private adminsOf(target: Target, platform: string): AdminList {
    const explicit = this.explicitAdmins(target, platform)
    if (explicit !== undefined) {
      return { platform, admins: [...explicit], source: 'explicit', allowAllDm: false }
    }
    const { admins, allowAllDm } = this.allowlistAdmins(target.id, platform)
    return { platform, admins, source: 'allowlist', allowAllDm }
  }

  /**
   * Is `userId` an admin on `platform` for this harness? Fail-closed on every
   * unknown/malformed/unsupported input. A wildcard DM allowlist does NOT make
   * everyone an admin.
   */
  isAdmin(harnessId: string, platform: string, userId: string): boolean {
    if (!harnessId || !platform || !userId) return false
    if (!isSupportedSurface(platform)) return false
    const target = userId.trim()
    if (!target) return false
    try {
      return this.listAdmins(harnessId, platform).admins.includes(target)
    } catch {
      return false
    }
  }

  // isAdmin for an id that is already resolved. Fail-closed like isAdmin.
  private isAdminOf(target: Target, platform: string, userId: string): boolean {
    try {
      return this.adminsOf(target, platform).admins.includes(userId)
    } catch {
      return false
    }
  }

  /**
   * Replace the explicit admin list for a surface.
   *
   * Transport authorization happens BEFORE this code runs: the operator-cookie
   * middleware (proxy.ts, PR #139) gates every mutating /api request, so
   * only a logged-in dashboard operator can reach this at all.
   *
   * Actor check (defense-in-depth + semantic attribution): `actor` must ALREADY
   * be an admin for this surface — either in the current explicit list, or,
   * before any explicit list exists, in the DM allowlist (the bootstrap set).
   * This ties the change to a concrete surface identity for the audit log and
   * keeps self-escalation blocked even if the transport gate is disabled via
   * its kill-switch (HSM_OPERATOR_TOKEN unset).
   *
   * On Discord this also updates DISCORD_DM_ALLOWED_USERS in the agent .env, if
   * that list still matched the previous admins. The running bot only sees that
   * after a recreate, which `dmEnvUpdated` asks the route to do; `dmEnvWarning`
   * reports a list left alone or an admin the runtime will refuse. No other
   * surface's .env is touched (see lib/surfaces/dm-allowlist).
   *
   * `harnessId` is resolved to one agent first (see resolve); 404 when it names
   * none. The list is saved on that agent's stored row. An agent with no row
   * yet is saved through HarnessService, and only if HarnessService lists it.
   * The result carries the resolved id for the caller to act on.
   *
   * Returns a discriminated result rather than throwing so the route can map it
   * to the right HTTP status.
   */
  setAdmins(
    harnessId: string,
    platform: string,
    admins: unknown,
    actor: string,
    opts: ActorOpts = {},
  ):
    | { ok: true; harnessId: string; admins: string[]; dmEnvUpdated?: true; dmEnvWarning?: string }
    | { ok: false; status: 400 | 403 | 404; error: string } {
    if (!isSupportedSurface(platform)) {
      return { ok: false, status: 400, error: `Unsupported platform: ${platform}` }
    }
    if (!Array.isArray(admins)) {
      return { ok: false, status: 400, error: 'admins must be an array' }
    }
    if (typeof actor !== 'string' || !actor.trim()) {
      return { ok: false, status: 400, error: 'actor is required' }
    }
    // One read of the stored rows serves the whole call: the id is resolved,
    // the actor is checked and the list is written against the same agent.
    const overlays = this.readOverlays()
    const target = this.resolve(harnessId, overlays)
    if (!target) return { ok: false, status: 404, error: UNKNOWN_AGENT }
    // Authorize BEFORE validating the new list, so the endpoint never reveals
    // anything to an unauthorized caller.
    if (!this.isAdminOf(target, platform, actor.trim())) {
      return { ok: false, status: 403, error: 'actor is not an admin for this surface' }
    }
    // Validate + dedupe every identity.
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const entry of admins) {
      if (!isValidIdentity(platform, entry)) {
        return { ok: false, status: 400, error: `Invalid ${platform} identity: ${String(entry)}` }
      }
      const id = (entry as string).trim()
      if (!seen.has(id)) {
        seen.add(id)
        cleaned.push(id)
      }
    }

    const previousExplicit = this.explicitAdmins(target, platform)

    if (target.row) {
      // Persist onto the stored row (read-modify-write the raw array — the
      // single persisted shape; HarnessService tolerates partial overlays).
      const idx = overlays.indexOf(target.row)
      overlays[idx] = { ...target.row, surfaceAdmins: { ...(target.row.surfaceAdmins ?? {}), [platform]: cleaned } }
      this.storage.write(HARNESSES_FILE, overlays)
    } else {
      // No stored row. Only an agent the app itself lists (a discovered
      // container) may get one, and HarnessService writes it — this store
      // never adds a row of its own for an id it was handed.
      const known = this.harnesses?.get(target.id)
      if (!known) return { ok: false, status: 404, error: UNKNOWN_AGENT }
      const saved = this.harnesses!.updateConfig(known.id, { surfaceAdmins: { [platform]: cleaned } })
      if (!saved) return { ok: false, status: 404, error: UNKNOWN_AGENT }
    }

    this.audit?.append({
      // The signed-in person. `actor` is the chat id the request claimed to
      // act as: it gates the change above, and is kept here as a detail.
      who: opts.who ?? SYSTEM_ACTOR,
      what: `surface-admins:set:${platform}`,
      target: target.id,
      meta: { count: cleaned.length, actor: actor.trim() },
    })

    return {
      ok: true,
      harnessId: target.id,
      admins: cleaned,
      ...(platform === 'discord' ? this.syncDiscordDmEnv(target.id, previousExplicit, cleaned) : {}),
    }
  }

  // Never throws: the admin change has already been saved, so a failed .env write
  // is reported to the caller rather than undoing it or passing unnoticed.
  private syncDiscordDmEnv(
    harnessId: string,
    previousAdmins: string[] | undefined,
    admins: string[],
  ): { dmEnvUpdated?: true; dmEnvWarning?: string } {
    let envPath: string
    let env: string
    try {
      envPath = path.join(agentDataDir(harnessId), '.env')
      env = fs.readFileSync(envPath, 'utf-8')
    } catch {
      return {} // no .env means no surface to update
    }
    if (!hasDiscordSurface(env)) return {}
    const change = discordDmAfterAdminSet(
      readEnvValue(env, DISCORD_DM_USERS_VAR), previousAdmins, admins, readEnvValue(env, ALLOWED_USERS_VARS.discord),
    )
    if (change.action === 'left') {
      const left = change.reason === 'matches-allowlist'
        ? `Admins saved. This first list matches the allowlist, which also holds channel users, so ${DISCORD_DM_USERS_VAR} was left unchanged.`
        : `Admins saved. ${DISCORD_DM_USERS_VAR} did not match the previous admins, so it was left unchanged.`
      return { dmEnvWarning: [left, discordDmRefusedWarning(env, admins)].filter(Boolean).join(' ') }
    }
    if (change.action === 'none') {
      const refused = discordDmRefusedWarning(env, admins)
      return refused ? { dmEnvWarning: refused } : {}
    }
    const nextEnv = setEnvLine(env, DISCORD_DM_USERS_VAR, change.value)
    try {
      fs.writeFileSync(envPath, nextEnv, { mode: 0o600 })
    } catch (err) {
      console.error(`[surface-admins] could not update ${DISCORD_DM_USERS_VAR} for ${harnessId}:`, err)
      return { dmEnvWarning: `Admins saved, but ${DISCORD_DM_USERS_VAR} was not updated in the agent .env.` }
    }
    const refused = discordDmRefusedWarning(nextEnv, admins)
    return { dmEnvUpdated: true, ...(refused ? { dmEnvWarning: refused } : {}) }
  }

  /**
   * Keep the explicit admin overlay converged with the surface's DM allowlist
   * after an OPERATOR write to the ALLOWED_USERS env var (surface connect or
   * settings PUT).
   *
   * Why: the two admin stores can diverge — the overlay is HSM-side policy
   * served live, while ALLOWED_USERS is the bootstrap set. If an operator
   * rewrites the allowlist while a stale explicit overlay exists, the policy
   * plane keeps answering from the stale list. This replaces the explicit list
   * with the valid identities from the new allowlist — but ONLY when an
   * explicit list already exists. With no explicit list, listAdmins already
   * reads the allowlist live (bootstrap default), so there is nothing to sync
   * and writing one would change the setAdmins bootstrap-actor semantics.
   *
   * No actor check: this is not a surface-identity mutation — it runs inside
   * operator-transport-gated routes (proxy.ts) as a side effect of the env
   * write the operator just made. Invalid entries (wildcards, unresolved
   * @handles) are dropped, never stored.
   */
  syncFromAllowlist(harnessId: string, platform: string, allowlist: string[], opts: ActorOpts = {}): void {
    if (!isSupportedSurface(platform)) return
    const overlays = this.readOverlays()
    const target = this.resolve(harnessId, overlays)
    const idx = target?.row ? overlays.indexOf(target.row) : -1
    const existing = idx !== -1 ? overlays[idx].surfaceAdmins?.[platform] : undefined
    if (!target || !Array.isArray(existing)) return // no explicit list → bootstrap default already tracks the env

    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const entry of allowlist) {
      if (!isValidIdentity(platform, entry)) continue
      const id = entry.trim()
      if (!seen.has(id)) {
        seen.add(id)
        cleaned.push(id)
      }
    }

    overlays[idx] = {
      ...overlays[idx],
      surfaceAdmins: { ...overlays[idx].surfaceAdmins, [platform]: cleaned },
    }
    this.storage.write(HARNESSES_FILE, overlays)

    this.audit?.append({
      who: opts.who ?? SYSTEM_ACTOR,
      what: `surface-admins:sync:${platform}`,
      target: target.id,
      meta: { count: cleaned.length },
    })
  }

  /**
   * Is `groupId` allowed on `platform` for this harness? Mirrors the existing
   * /policy?action=group-check logic, exposed at the REST path the plugin's
   * is_group_allowed() calls. Fail-closed; wildcard '*' means all groups.
   */
  isGroupAllowed(harnessId: string, platform: string, groupId: string): boolean {
    if (!harnessId || !platform || !groupId) return false
    const varName = GROUP_ALLOWED_VARS[platform]
    if (!varName) return false
    try {
      // The answer is in the agent's .env. The stored rows only settle which
      // agent an id names, so a damaged harnesses.json reads as no rows here
      // and the agent keeps its groups.
      const target = this.resolve(harnessId, this.readOverlays({ ifDamaged: 'default' }))
      if (!target) return false
      const env = parseEnvFile(path.join(agentDataDir(target.id), '.env'))
      const raw = env[varName]
      if (raw === '*') return true
      return parseCommaList(raw).includes(groupId.trim())
    } catch {
      return false
    }
  }

  /**
   * Group-invite enforcement for the swarm_map_policy plugin: the agent was
   * just added to `groupId` by `addedByUserId` — approve or reject the invite.
   *
   * - Policy 'allow-all': anyone may add the agent → approved; the group is
   *   appended to the allowlist so the agent actually responds there.
   * - Policy 'approved-only' (or unset — the secure default): approved only
   *   when `addedByUserId` is an admin (isAdmin, fail-closed), in which case
   *   the group is appended to the allowlist.
   * - A '*' allowlist or an already-listed group approves without a write
   *   (updated: false — no container recreate needed).
   * - 404 when `harnessId` names no agent: it resolves to nothing (see
   *   resolve), or it has no stored row and HarnessService does not list it.
   *
   * `groupId` is structurally validated before it touches the .env (same
   * injection guard rationale as isValidIdentity — a comma/newline in the value
   * would corrupt the allowlist or inject env lines).
   *
   * The caller (route) recreates the container when `updated` is true, matching
   * every other env-writing route.
   */
  approveGroupInvite(
    harnessId: string,
    platform: string,
    groupId: string,
    addedByUserId: string,
  ):
    | { ok: true; approved: true; updated: boolean; harnessId: string }
    | { ok: true; approved: false; reason: string }
    | { ok: false; status: 400 | 404; error: string } {
    const varName = GROUP_ALLOWED_VARS[platform]
    if (!varName) {
      return { ok: false, status: 400, error: `Unsupported platform: ${platform}` }
    }
    if (!isValidHarnessId(harnessId)) {
      return { ok: false, status: 400, error: 'Invalid harness id' }
    }
    // Structural guard before the value touches the .env (see sanitizeGroupId).
    const group = sanitizeGroupId(groupId)
    if (!group) {
      return { ok: false, status: 400, error: 'Invalid group id' }
    }
    const actor = typeof addedByUserId === 'string' ? addedByUserId.trim() : ''
    if (!actor || actor.length > 128) {
      return { ok: false, status: 400, error: 'addedByUserId is required (max 128 chars)' }
    }

    // The stored rows say who is an admin and whether the id names an agent
    // the app lists. When they cannot be read the invite is turned down, with
    // the reason, and nothing is written.
    let unreadable: StoreCorruptError | undefined
    let target: Target | undefined
    try {
      target = this.resolve(harnessId)
    } catch (err) {
      if (!(err instanceof StoreCorruptError)) throw err
      unreadable = err
      target = this.resolve(harnessId, [])
    }
    if (!target) return { ok: false, status: 404, error: UNKNOWN_AGENT }

    const envPath = path.join(agentDataDir(target.id), '.env')
    if (!fs.existsSync(envPath)) {
      return { ok: false, status: 400, error: 'Agent .env not found' }
    }
    if (unreadable) {
      console.error(`[surface-admins] group invite turned down: ${unreadable.message}`)
      return { ok: true, approved: false, reason: 'the stored agent list cannot be read' }
    }
    const env = parseEnvFile(envPath)

    // Unset defaults to approved-only — the secure default everywhere else.
    const policyVar = GROUP_INVITE_POLICY_VARS[platform]
    const policy = policyVar ? env[policyVar] : undefined
    if (policy !== 'allow-all' && !this.isAdminOf(target, platform, actor)) {
      return {
        ok: true,
        approved: false,
        reason: 'group invite policy is approved-only and the inviting user is not an admin',
      }
    }

    // An id with no stored row must be an agent the app itself lists (a
    // discovered container), the same rule setAdmins applies. Asked only once
    // the invite has passed the policy above, because the lookup runs Docker
    // discovery and this route is called without the operator cookie.
    if (!target.row && !this.harnesses?.get(target.id)) {
      return { ok: false, status: 404, error: UNKNOWN_AGENT }
    }

    const raw = env[varName]
    if (raw === '*' || parseCommaList(raw).includes(group)) {
      return { ok: true, approved: true, updated: false, harnessId: target.id }
    }

    // Append the group to the allowlist line (create it if absent).
    const value = [...parseCommaList(raw), group].join(',')
    let content = fs.readFileSync(envPath, 'utf-8')
    const regex = new RegExp(`^${varName}=.*$`, 'm')
    if (regex.test(content)) {
      // Replacer function: the value must be inserted literally — a bare string
      // here would expand `$&`/`` $` ``-style replacement patterns and splice
      // surrounding .env content into the line.
      content = content.replace(regex, () => `${varName}=${value}`)
    } else {
      content = content.trimEnd() + `\n${varName}=${value}\n`
    }
    fs.writeFileSync(envPath, content, { mode: 0o600 })

    this.audit?.append({
      // This path has no sign-in: an agent reports the invite. The id it
      // gives is a claim, so it is a detail and never the name of who did it.
      who: AGENT_ACTOR,
      what: `surface-groups:approve:${platform}`,
      target: target.id,
      meta: { groupId: group, addedBy: actor },
    })

    return { ok: true, approved: true, updated: true, harnessId: target.id }
  }
}
