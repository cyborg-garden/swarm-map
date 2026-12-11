/**
 * Standalone Docker Compose generation for Hermes agents.
 * Extracted from harness.ts to support VPN (WireGuard + Camofox) sidecar configuration.
 *
 * NOTE: s6-overlay handles privilege dropping internally — never set `user:` in compose.
 * Required caps: CHOWN, DAC_OVERRIDE, SETGID, SETUID (for s6), NET_BIND_SERVICE (for gateway).
 * Do NOT set read_only, no-new-privileges, or noexec tmpfs — s6 writes executables to /run.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { assertNoNewline } from '@/lib/env-helpers'
import { isIpAddress } from './config'
import { ALL_SURFACE_VARS } from '@/lib/surfaces/derive'
import type { ExtraMount } from '@/lib/types'
import { applySharedVpnToCompose } from './shared-vpn'
import { isGithubCredential } from './github-credential-check'
import { GITHUB_BROKER_CONFIG, githubBrokered } from './keys'

/**
 * Expand a leading `~` in a HOST path to this user's home directory.
 *
 * `~/.gate/intake` is the spelling every other host path in this
 * codebase accepts (harness.ts's `expandPath`), and it is what an operator
 * hand-editing `harnesses.json` will type. Docker Compose does NOT expand `~` —
 * it would bind-mount a literal relative directory named `~` — so the expansion
 * has to happen here, before the absolute-path check, and the EXPANDED value is
 * what gets rendered.
 *
 * Only a bare `~` or a leading `~/` expands. `~someone/x` is deliberately left
 * alone so it fails the absolute-path check loudly instead of turning into a
 * silently wrong `/Users/mesomeone/x`. Container paths are never expanded — the
 * home directory here is the HOST's.
 */
export function expandHostPath(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return os.homedir() + p.slice(1)
  return p
}

/**
 * Environment variable names an agent's `extraEnv` may NOT set.
 *
 * Two distinct silent-override hazards, both of which end with the container
 * running an environment that disagrees with the configuration the console
 * displays:
 *
 *   1. extraEnv is emitted AFTER the generated `environment:` block, and the
 *      later entry of a duplicate name wins. So `HOME`/`HERMES_HOME` are
 *      overridable — which re-creates exactly the EACCES "Provider
 *      authentication failed" failure the pinned values exist to prevent.
 *   2. A compose `environment:` entry outranks `env_file`. The agent's .env is
 *      where every surface credential and every admission allowlist lives (who
 *      may command this agent), so an extraEnv entry naming one of those vars
 *      silently overrides security policy that the settings page still renders
 *      from the .env.
 *
 * Refused rather than dropped: quietly ignoring a key someone wrote is its own
 * false audit trail — the config would claim something the container never did.
 */
export const RESERVED_EXTRA_ENV_NAMES: ReadonlySet<string> = new Set<string>([
  // Set by the generated `environment:` block that extraEnv is appended to.
  'HOME',
  'HERMES_HOME',
  'HERMES_UID',
  'HERMES_GID',
  // The agent's identity to HSM policy (swarm_map_policy allowlist + admin
  // lookups) and to lifecycle notifications. Overriding it lets one agent
  // impersonate another — the same hazard the duplicate path resets it for.
  'HERMES_AGENT_NAME',
  // Process-level code-execution levers: each one turns a "non-secret env var"
  // into arbitrary code running inside the agent container.
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  // Every surface credential, admission allowlist and behavior gate the surface
  // registry knows about — all delivered via env_file, all outrankable here.
  ...ALL_SURFACE_VARS,
])

type ResolvedMount = {
  hostPath: string
  containerPath: string
  mode: 'ro' | 'rw'
  note: string
}

/**
 * Validate + resolve every mount, or throw on the first bad one.
 *
 * Every value here is interpolated into a generated YAML file, so this
 * validates rather than trusts. A path containing a newline could append
 * arbitrary compose keys (another mount, a `user: root`, a `privileged: true`);
 * a path containing a colon could forge the mode field of the short syntax
 * (`/host:/container:rw` smuggled through what looks like one path). Both are
 * refused loudly — a malformed mount must fail generation, never render into
 * something that silently means more than it says.
 */
function checkMounts(mounts?: ExtraMount[]): ResolvedMount[] {
  if (mounts === undefined || mounts === null) return []
  if (!Array.isArray(mounts)) {
    throw new Error('extraMounts must be an array of { hostPath, containerPath } entries')
  }
  return mounts.map((mount, index) => {
    const where = `extraMounts[${index}]`
    if (!mount || typeof mount !== 'object') {
      throw new Error(`${where}: must be an object with hostPath and containerPath`)
    }
    // Newline check happens on the RAW value so the error names what was typed;
    // the tilde expansion follows, and everything after it sees the real path.
    const hostPath = expandHostPath(
      assertNoNewline(String(mount.hostPath ?? ''), `${where}.hostPath`))
    const containerPath = assertNoNewline(
      String(mount.containerPath ?? ''), `${where}.containerPath`)
    const mode = mount.mode ?? 'ro'
    if (!hostPath || !containerPath) {
      throw new Error(`${where}: hostPath and containerPath are both required`)
    }
    if (!hostPath.startsWith('/') || !containerPath.startsWith('/')) {
      throw new Error(
        `${where}: both paths must be absolute, got '${hostPath}' -> '${containerPath}'`)
    }
    if (hostPath.includes(':') || containerPath.includes(':')) {
      throw new Error(
        `${where}: a ':' in a path would forge the mount mode; refusing`)
    }
    if (mode !== 'ro' && mode !== 'rw') {
      throw new Error(`${where}: mode must be 'ro' or 'rw', got '${mode}'`)
    }
    const note = mount.note ? assertNoNewline(mount.note, `${where}.note`) : ''
    return { hostPath, containerPath, mode, note }
  })
}

/**
 * Validate + resolve every env entry, or throw on the first bad one. Given the agent's
 * data dir, an agent on the GitHub broker also can't take a GitHub credential here: it
 * would outrank the broker, and the .env strip and HSM's key sync never see this file.
 */
function checkEnv(env?: Record<string, string>, dataDir?: string): Array<[string, string]> {
  if (env === undefined || env === null) return []
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new Error('extraEnv must be an object of NAME: value pairs')
  }
  const onBroker = !!dataDir && (githubBrokered(dataDir) || fs.existsSync(path.join(dataDir, GITHUB_BROKER_CONFIG)))
  return Object.entries(env).flatMap(([key, value]) => {
    assertNoNewline(key, `extraEnv key '${key}'`)
    assertNoNewline(String(value), `extraEnv['${key}']`)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`extraEnv key '${key}' is not a valid environment variable name`)
    }
    if (key === 'HERMES_UID' || key === 'HERMES_GID') {
      // Swarm Map now writes these itself. An agent that already set the same
      // value keeps working (the generated line stands in for it); a different
      // value is refused with what to do, since two lines for one name would
      // leave the container's uid to whichever compose read last.
      const { uid, gid } = processUidGid()
      const generated = key === 'HERMES_UID' ? uid : gid
      if (String(value).trim() === generated) return []
      throw new Error(
        `extraEnv key '${key}' is now set by Swarm Map, to the id it runs as (${generated}), so the agent ` +
        `can write its data dir. This agent's extraEnv asks for ${JSON.stringify(String(value))} instead. ` +
        `Remove ${key} from the agent's extraEnv and save again; to run agents under another id, run Swarm Map as that user.`)
    }
    if (RESERVED_EXTRA_ENV_NAMES.has(key)) {
      throw new Error(
        `extraEnv key '${key}' is reserved — it is set by the generated compose block ` +
        `or delivered through the agent's .env (env_file), and a compose 'environment:' ` +
        `entry silently outranks both. Refusing rather than shipping a container whose ` +
        `environment disagrees with its configuration.`)
    }
    if (onBroker && isGithubCredential(key, String(value))) {
      throw new Error(
        `extraEnv key '${key}' is refused: this agent is on the GitHub token broker and holds no ` +
        `GitHub credential. Take it out of extraEnv.`)
    }
    return [[key, String(value)] as [string, string]]
  })
}

/**
 * Check an agent's `extraMounts` WITHOUT rendering. Returns the first problem
 * as a human-readable string, or null when they are renderable.
 *
 * This exists so a caller that is about to write something can refuse BEFORE
 * writing. `renderExtraMounts` throws, and the settings PUT renders the compose
 * only after the .env and the resources overlay have already landed — a throw
 * there is a 500 on top of partial state. Same rules, same messages, one
 * implementation, so the pre-check and the render can never drift.
 */
export function validateExtraMounts(mounts?: ExtraMount[]): string | null {
  try {
    checkMounts(mounts)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** `validateExtraMounts` for `extraEnv`. See its doc for why this exists. */
export function validateExtraEnv(env?: Record<string, string>, dataDir?: string): string | null {
  try {
    checkEnv(env, dataDir)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/**
 * Render an agent's extra bind mounts as compose `volumes:` entries.
 *
 * Returns lines already indented to 6 spaces, ready to append inside a service
 * `volumes:` block, or '' when there are none. Throws on anything malformed —
 * see `checkMounts` for what "malformed" means and why it fails loudly.
 */
export function renderExtraMounts(mounts?: ExtraMount[]): string {
  return checkMounts(mounts)
    .map(({ hostPath, containerPath, mode, note }) =>
      `${note ? `      # ${note}\n` : ''}      - ${hostPath}:${containerPath}:${mode}\n`)
    .join('')
}

/**
 * Render extra environment variables as compose `environment:` list entries,
 * indented to 6 spaces. Same injection posture as the mounts: a newline in a
 * key or value could append arbitrary compose keys. Reserved names are refused
 * — see RESERVED_EXTRA_ENV_NAMES.
 */
export function renderExtraEnv(env?: Record<string, string>, dataDir?: string): string {
  return checkEnv(env, dataDir)
    .map(([key, value]) => `      - ${key}=${value}\n`)
    .join('')
}

/** Debian package names: what HERMES_EXTRA_APT_PACKAGES' own check accepts. */
const APT_PACKAGE_NAME = /^[a-z0-9][a-z0-9.+-]*$/
const MAX_EXTRA_APT_PACKAGES = 64

/** Validate an agent's `extraAptPackages`, or throw on the first bad entry. */
function checkAptPackages(pkgs?: string[]): string[] {
  if (pkgs === undefined || pkgs === null) return []
  if (!Array.isArray(pkgs)) {
    throw new Error('extraAptPackages must be an array of Debian package names')
  }
  if (pkgs.length > MAX_EXTRA_APT_PACKAGES) {
    throw new Error(`extraAptPackages: at most ${MAX_EXTRA_APT_PACKAGES} packages`)
  }
  return pkgs.map((pkg, index) => {
    const name = String(pkg ?? '')
    // Rendered into a YAML scalar AND shell-split by the Dockerfile's apt
    // step, so anything beyond a plain package name (a leading '-' that apt
    // would read as an option, a space, a quote, a newline) is refused.
    if (!APT_PACKAGE_NAME.test(name)) {
      throw new Error(`extraAptPackages[${index}]: '${name}' is not a valid Debian package name`)
    }
    return name
  })
}

/** `validateExtraMounts` for `extraAptPackages`. */
export function validateExtraAptPackages(pkgs?: string[]): string | null {
  try {
    checkAptPackages(pkgs)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/**
 * Render the hermes service's build source with the agent's extra apt
 * packages as the HERMES_EXTRA_APT_PACKAGES build arg (hermes-agent-mt's
 * Dockerfile installs them in a layer after the shared dependency layers).
 * A registry image cannot carry per-agent packages, so asking for them on an
 * image-mode agent fails loudly instead of rendering a compose that silently
 * lacks them.
 */
export function renderHermesSourceBlock(
  resolved: { image: string } | { build: string },
  pkgs?: string[],
): string {
  const names = checkAptPackages(pkgs)
  if ('image' in resolved) {
    if (names.length) {
      throw new Error(
        'extraAptPackages needs a local build (useLocalBuild); a registry image cannot carry per-agent packages')
    }
    return `    image: ${resolved.image}`
  }
  const base = `    build:\n      context: ${resolved.build}\n      dockerfile: Dockerfile`
  return names.length
    ? `${base}\n      args:\n        HERMES_EXTRA_APT_PACKAGES: "${names.join(' ')}"`
    : base
}

export interface ComposeOptions {
  imageOrBuild?: { image: string } | { build: string }
  defaultImage?: string
  vpnEnabled?: boolean
  camofoxImage?: string
  /**
   * Host interface to bind the human-facing VNC port to. The VNC port (noVNC,
   * container 6080) is used ONLY by a human during CAPTCHA escalation — the
   * agent never connects to it — so binding it to loopback by default keeps it
   * off the LAN/tailnet/internet. Set to a Tailscale IP/hostname to allow remote
   * human escalation. Defaults to '127.0.0.1'.
   */
  vncBindHost?: string
  /**
   * Host interface to bind the Camofox control port (container 9377,
   * `port + 1000`) to. This port is UNAUTHENTICATED remote browser control — a
   * bigger exposure than VNC — and the agent reaches Camofox in-namespace
   * (localhost) rather than via this host publish, so binding it to loopback by
   * default keeps it off the LAN/tailnet/internet while host-local tooling still
   * works. Set to a Tailscale IP/hostname only if remote control is needed.
   * Defaults to '127.0.0.1'.
   */
  controlBindHost?: string
  /**
   * Host interface to publish the agent API port on. Defaults to
   * AGENT_API_BIND_HOST (loopback); empty counts as unset. Set to another
   * address of the host (e.g. a Tailscale IP) to reach the agent API from
   * other machines. Comes from settings.apiBindHost, like the two above.
   */
  apiBindHost?: string
  /**
   * Bundle an optional ollama sidecar that runs a tiny model on CPU, so a
   * brand-new agent can use a local model with zero host setup. OFF by default —
   * host-GPU ollama via host.docker.internal:11434 stays the default and is
   * unaffected. When enabled, an `ollama-<name>` service is emitted that pulls
   * and serves `qwen2.5:0.5b` on boot, and the hermes service waits for it to be
   * healthy. CPU-only (no GPU device reservations).
   *
   * NOTE: reachability differs by variant. Plain: http://ollama-<name>:11434.
   * VPN: http://localhost:11434 (shares the wireguard namespace). Whatever writes
   * OLLAMA_BASE_URL must match the variant.
   */
  bundledOllama?: boolean
  /** Image for the bundled ollama sidecar. Defaults to 'ollama/ollama'. */
  ollamaImage?: string
  /**
   * Per-harness memory limit rendered into the hermes service's
   * `deploy.resources.limits.memory`. Docker-compose memory string (e.g. '2G',
   * '6G', '512M'). Defaults to '2G' when omitted. Memory-heavy harnesses (e.g.
   * Matilde MEG runs) OOM-kill under the default — raise this to fit the job.
   */
  memory?: string
  /**
   * Per-harness CPU limit rendered into the hermes service's
   * `deploy.resources.limits.cpus`. Docker-compose cpu string (e.g. '2.0',
   * '4.0'). Defaults to '2.0' when omitted.
   */
  cpus?: string
  /**
   * Mount the agent's SQLite state DBs on a Docker named volume
   * (`hermes-state-<name>:/state`) wired through symlinks created by a
   * one-shot state-init service. This is the VirtioFS torn-write escape hatch
   * (#204 PR2, docs/runbooks/db-named-volume-migration.md): it moves the DBs
   * onto native ext4 inside the VM, leaving dangling symlinks at the mount
   * paths.
   *
   * On a native Linux bind mount there is no VirtioFS, so the layout is
   * unnecessary there and is left off (#273).
   *
   * Callers pass the result of resolveUseStateVolume (state-volume.ts), which
   * picks per agent: kept for an agent already on the volume, else the
   * settings.useStateVolume override, else on for a VM-backed or unknown
   * Docker engine and off for native Linux. Only an explicit `false` turns
   * it off: left out or null, the layout is ON, so a call site that forgets
   * to decide gets the layout that cannot tear a database. The explicit per-harness migrate-db route is independent of
   * this option.
   */
  useStateVolume?: boolean | null
  /**
   * Extra host→container bind mounts for the hermes service, beyond the data
   * dir and state volume. Persisted on the harness so they survive every
   * regeneration — the whole point (see Harness.extraMounts). Defaults to 'ro'
   * per mount; 'rw' has to be asked for.
   */
  extraMounts?: ExtraMount[]
  /**
   * Extra env vars rendered into the hermes service's `environment:` block.
   * Non-secret only — secrets belong in the agent's .env (env_file).
   */
  extraEnv?: Record<string, string>
  /**
   * Extra Debian packages baked into this agent's image only, via the
   * HERMES_EXTRA_APT_PACKAGES build arg on the hermes service.
   */
  extraAptPackages?: string[]
  /**
   * Join this VPN group's gluetun container's network namespace (see
   * lib/services/shared-vpn.ts). Rendered by applying the same transform the
   * settings toggle applies to an existing file, so a regeneration and a toggle
   * can never disagree — and a regeneration never drops the VPN. Mutually
   * exclusive with the per-agent wireguard `vpnEnabled` and with `bundledOllama`.
   */
  sharedVpn?: string | null
}

/** Model the bundled ollama sidecar pulls and serves on boot (tiny, CPU-friendly). */
export const BUNDLED_OLLAMA_MODEL = 'qwen2.5:0.5b'

/**
 * SQLite DB files migrated off the VirtioFS bind mount onto a named Docker
 * volume (#204 PR2). Each has -wal/-shm siblings handled alongside it.
 */
export const MIGRATED_DB_FILES = ['state.db', 'response_store.db', 'kanban.db'] as const

/** Named Docker volume holding an agent's migrated SQLite DBs. */
export function stateVolumeName(agentName: string): string {
  return `hermes-state-${agentName}`
}

/**
 * Top-level `volumes:` trailer declaring the state volume. The explicit `name:`
 * pins the real volume name — without it compose prefixes the project name
 * (the compose file's parent dir), so the same agent would get different
 * volume names depending on where its compose lives, breaking rollback/exec
 * tooling that addresses `hermes-state-<name>`.
 */
export function stateVolumeBlock(agentName: string): string {
  return `
volumes:
  ${stateVolumeName(agentName)}:
    name: ${stateVolumeName(agentName)}
`
}

/**
 * The migration/self-heal shell script the state-init service runs, as plain
 * POSIX sh (unescaped — `stateInitService` compose-escapes `$` on embed).
 * STATE_INIT_DATA / STATE_INIT_STATE env overrides exist ONLY so tests can run
 * the real script against temp dirs; in-container neither is set and the
 * defaults (/opt/data, /state) apply.
 *
 * Script properties (see stateInitService for the service-level contract):
 *   - Regular file at a DB path WINS (first migration, or a `hermes import`
 *     replaced the symlink): copied to the volume over any volume copy, then
 *     re-symlinked.
 *   - Crash-safe ordering: copy all siblings to *.tmp on the volume → rename
 *     (atomic within the volume) → only then delete bind copies, db FIRST so an
 *     interrupted run re-migrates from the intact source instead of stranding
 *     a db without its WAL.
 *   - Fresh harness: symlink is created dangling — SQLite's open(O_CREAT)
 *     follows it and creates the DB on the volume. No empty files are
 *     pre-created (that would defeat the regular-file-wins test forever after).
 *   - Only the .db names are symlinked: SQLite derives -wal/-shm paths from the
 *     RESOLVED path (symlinks followed since SQLite 3.20), so siblings land on
 *     the volume automatically; stale bind-mount siblings are removed.
 */
export const STATE_INIT_SCRIPT = `set -eu
DATA="\${STATE_INIT_DATA:-/opt/data}"
STATE="\${STATE_INIT_STATE:-/state}"
# /state must be owned by the uid s6 drops the gateway to, or SQLite can't create
# -wal/-shm. Not /opt/data's owner: on macOS VirtioFS that isn't the gateway's
# uid. Resolve it like the image's stage2: HERMES_UID/PUID (extraEnv, else the
# agent .env — read, never sourced), else the image's hermes user.
envf() { sed -n "s/^\\(export \\)\\{0,1\\}$1=[\\"']\\{0,1\\}\\([0-9]*\\).*/\\2/p" "$DATA/.env" 2>/dev/null | tail -n 1; }
uid="\${HERMES_UID:-$(envf HERMES_UID)}"; uid="\${uid:-\${PUID:-$(envf PUID)}}"
gid="\${HERMES_GID:-$(envf HERMES_GID)}"; gid="\${gid:-\${PGID:-$(envf PGID)}}"
# Same range as stage2 (1-65534): outside it stage2 does not remap, so the
# gateway keeps the image's hermes user and /state must go to that user too.
valid() { case "$1" in ''|*[!0-9]*|??????*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65534 ]; }
valid "$uid" || uid="$(id -u hermes 2>/dev/null || echo 10000)"
valid "$gid" || gid="$(id -g hermes 2>/dev/null || echo 10000)"
for db in ${MIGRATED_DB_FILES.join(' ')}; do
  src="$DATA/$db"; dst="$STATE/$db"
  if [ -f "$src" ] && [ ! -L "$src" ]; then
    # Regular file on the bind mount = authoritative (first migration, or a
    # hermes import un-migrated us). It WINS over volume copies.
    for suf in "" -wal -shm; do
      if [ -f "$src$suf" ] && [ ! -L "$src$suf" ]; then
        cp -p "$src$suf" "$dst$suf.tmp"
      else
        rm -f "$dst$suf.tmp"
      fi
    done
    sync
    for suf in "" -wal -shm; do
      if [ -f "$dst$suf.tmp" ]; then mv -f "$dst$suf.tmp" "$dst$suf"; else rm -f "$dst$suf"; fi
    done
    # Delete bind copies: db FIRST so an interrupted run re-migrates from
    # source instead of stranding a db without its WAL.
    rm -f "$src"
    rm -f "$src-wal" "$src-shm"
  fi
  # Idempotent repoint. Dangling on a fresh harness is correct: SQLite O_CREAT
  # follows the link and creates the file on the volume.
  ln -sfn "$dst" "$src"
  # GUARD: a NON-EMPTY regular -wal next to an already-migrated (symlinked) db
  # should be impossible — SQLite >= 3.20 derives -wal from the RESOLVED path,
  # so siblings land on the volume. If one exists anyway (symlink-derivation
  # assumption violated, or a partial restore), it may hold committed
  # transactions: deleting it would be silent data loss. Fail loudly instead —
  # the depends_on gate keeps the agent down until a human looks.
  if [ -f "$src-wal" ] && [ ! -L "$src-wal" ] && [ -s "$src-wal" ]; then
    echo "state-init: REFUSING to delete non-empty $src-wal beside migrated $db (possible un-checkpointed WAL) — manual intervention required" >&2
    exit 1
  fi
  # Orphan siblings on the bind mount are never read (SQLite resolves the
  # symlink and keeps aux files next to the real db) — remove them. (-shm is a
  # shared-memory index, never authoritative data; empty -wal carries nothing.)
  for suf in -wal -shm; do
    if [ -e "$src$suf" ] || [ -L "$src$suf" ]; then rm -f "$src$suf"; fi
  done
done
# Give /state and everything in it to the gateway's uid. This runs after the
# migration loop because cp -p copies each DB with the bind mount's (wrong)
# owner, and it is recursive so those DBs and their -wal/-shm files are fixed too.
chown -R "$uid:$gid" "$STATE" || echo "state-init: WARNING: could not chown $STATE to $uid:$gid" >&2
echo "state-init: migration/symlinks OK ($STATE owned by $uid:$gid)"
`

/**
 * One-shot init service that migrates the agent's SQLite DBs from the VirtioFS
 * bind mount (/opt/data) onto the named volume (/state) and leaves symlinks
 * behind (#204 PR2). The hermes service depends_on it with
 * `service_completed_successfully`, so the DBs are always off VirtioFS before
 * the writer starts.
 *
 * Runs STATE_INIT_SCRIPT (see its doc for migration semantics).
 *
 * Reuses the hermes service's own image/build source (`sourceBlock`) — by
 * construction already pulled/built, and guaranteed to carry /bin/sh. The
 * entrypoint override bypasses s6 (`/init` never runs), so the script runs as
 * root, which the chown/moves need. NOTE the service/container name must NOT
 * start with `hermes-` — discovery (pickContainerAdapter) would claim
 * it as a phantom agent.
 *
 * All shell `$` are escaped as `$$` on embed — docker compose interpolates `$`
 * in compose files, and an unescaped shell variable would be substituted (as
 * empty, with a warning) at compose parse time, not at run time.
 *
 * `extraEnvLines` (the hermes service's rendered extraEnv) contributes only its
 * uid-remap entries, so /state is chowned to the uid the gateway will run as.
 */
export function stateInitService(
  agentName: string,
  agentDataDir: string,
  sourceBlock: string,
  extraEnvLines = '',
): string {
  const vol = stateVolumeName(agentName)
  const remap = extraEnvLines.split('\n').filter((l) => /^ +- (HERMES_UID|HERMES_GID|PUID|PGID)=/.test(l))
  const envBlock = remap.length ? `    environment:\n${remap.join('\n')}\n` : ''
  const embedded = STATE_INIT_SCRIPT
    .replace(/\$/g, '$$$$') // '$' → '$$' (compose interpolation escape)
    .split('\n')
    .map((l) => (l ? '        ' + l : l)) // 8-space indent under the `- |` scalar
    .join('\n')
    .trimEnd()
  return `  state-init-${agentName}:
${sourceBlock}
    container_name: state-init-${agentName}
    restart: "no"
${envBlock}    entrypoint:
      - /bin/sh
      - -c
      - |
${embedded}
    volumes:
      - ${agentDataDir}:/opt/data
      - ${vol}:/state
`
}

/** The user database files the user-init service writes for the agent container. */
export const USER_INIT_FILES = ['passwd', 'group'] as const

/** Capabilities the user-init service keeps; see userInitService. */
export const USER_INIT_CAPS = ['DAC_OVERRIDE'] as const

/**
 * The script the user-init service runs, as plain POSIX sh (unescaped —
 * `userInitService` compose-escapes `$` on embed). Its two directories are
 * fixed in the script, so nothing in the environment can point it elsewhere.
 *
 * It moves the image's `hermes` user onto HERMES_UID/HERMES_GID in this
 * container's own writable filesystem, then copies the resulting passwd and
 * group files out. The ids are accepted on the image boot hook's terms: only
 * in 1-65534, and a failing groupmod is not fatal.
 *
 * Each file is written in place and only when its content differs. In place,
 * because the agent container bind-mounts the file itself: a replaced file
 * would leave a running agent on the old one. Only on change, because the
 * service runs again on every `docker compose up`, also beside a running agent.
 */
export const USER_INIT_SCRIPT = `set -eu
ETC=/etc
OUT=/out
valid() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65534 ]; }
uid="\${HERMES_UID:-}"
gid="\${HERMES_GID:-}"
if valid "$uid" && [ "$uid" != "$(id -u hermes)" ]; then
  usermod -u "$uid" hermes
fi
if valid "$gid" && [ "$gid" != "$(id -g hermes)" ]; then
  groupmod -o -g "$gid" hermes || echo "user-init: WARNING: could not change the hermes group to $gid" >&2
fi
for f in ${USER_INIT_FILES.join(' ')}; do
  if [ ! -f "$OUT/$f" ] || [ -L "$OUT/$f" ]; then
    echo "user-init: $OUT/$f is not a regular file" >&2
    exit 1
  fi
  cmp -s "$ETC/$f" "$OUT/$f" || cat "$ETC/$f" > "$OUT/$f"
done
echo "user-init: hermes is $(id -u hermes):$(id -g hermes)"
`

/**
 * The image the user-init service runs: the one the hermes service runs.
 *
 * With an `image:` source that is the same line. With a `build:` source the
 * hermes service builds an image that compose names `<project>-<service>`;
 * user-init names that image and never builds or pulls one of its own, so a
 * rebuild of the hermes service alone is also what user-init runs next.
 */
function userInitSource(agentName: string, sourceBlock: string): string {
  if (/^ {4}image:\s/.test(sourceBlock)) return sourceBlock
  return `    image: \${COMPOSE_PROJECT_NAME}-hermes-${agentName}\n    pull_policy: never`
}

/**
 * One-shot service that prepares the agent container's user database on a
 * native Linux engine.
 *
 * The agent's data dir is a bind mount, and on a native engine its ownership
 * is real: the agent must run as the uid that owns it. The image does that by
 * moving its `hermes` user onto HERMES_UID/HERMES_GID with usermod at boot,
 * which rewrites /etc/passwd. generateAgentCompose gives the agent a read-only
 * root filesystem, where that rewrite cannot happen. So this service does it
 * instead, in its own writable filesystem, and writes the two resulting files
 * into `userInitDir` on the host. The agent container mounts them read-only
 * over /etc/passwd and /etc/group (`userInitMounts`), finds its user already
 * on the right uid, and skips the usermod step. Its root filesystem stays
 * read-only and nothing in /etc becomes writable.
 *
 * It runs the image the hermes service runs (`userInitSource`), before every
 * start of the agent (`depends_on` with `service_completed_successfully`), so
 * the files come from that image in every restart mode.
 *
 * The service gets `uid` and `gid` in its own `environment:` and nothing else
 * of the agent's: no env_file, no data dir, no network. generateAgentCompose
 * writes the same two values into the hermes service's `environment:`, where
 * they outrank the agent's .env, so the compose file is the one place both
 * services read them from. /opt/data, the user's home, is an empty tmpfs:
 * usermod re-owns what it finds there, and the image declares it a volume.
 *
 * It keeps one capability, DAC_OVERRIDE: the two files belong to the Swarm Map
 * user and root writes them in place. Its root filesystem has to stay
 * writable, because usermod rewrites /etc.
 *
 * `userInitDir` must already hold both files (`ensureUserInitFiles`): Docker
 * creates a missing bind-mount source as a directory. It belongs outside the
 * agent's data dir, so the agent cannot write the files that name its user.
 *
 * As with state-init, the service name must not start with `hermes-`, and all
 * shell `$` of the script are escaped as `$$` on embed.
 */
export function userInitService(
  agentName: string,
  sourceBlock: string,
  userInitDir: string,
  uid: string,
  gid: string,
): string {
  const embedded = USER_INIT_SCRIPT
    .replace(/\$/g, '$$$$') // '$' → '$$' (compose interpolation escape)
    .split('\n')
    .map((l) => (l ? '        ' + l : l)) // 8-space indent under the `- |` scalar
    .join('\n')
    .trimEnd()
  return `  user-init-${agentName}:
${userInitSource(agentName, sourceBlock)}
    container_name: user-init-${agentName}
    restart: "no"
    network_mode: none
    cap_drop:
      - ALL
    cap_add:
${USER_INIT_CAPS.map((c) => `      - ${c}\n`).join('')}    security_opt:
      - no-new-privileges:true
    environment:
${userInitEnvLines(uid, gid)}    entrypoint:
      - /bin/sh
      - -c
      - |
${embedded}
    tmpfs:
      - /opt/data
    volumes:
      - ${assertUserInitDir(userInitDir)}:/out
`
}

/** The HERMES_UID/HERMES_GID `environment:` entries both services get. */
export function userInitEnvLines(uid: string, gid: string): string {
  for (const [name, v] of [['uid', uid], ['gid', gid]]) {
    if (!/^[0-9]{1,5}$/.test(v)) throw new Error(`user-init: ${name} must be a number, got ${JSON.stringify(v)}`)
  }
  return `      - HERMES_UID=${uid}\n      - HERMES_GID=${gid}\n`
}

/** The hermes service's read-only mounts of the files user-init writes. */
export function userInitMounts(userInitDir: string): string {
  const dir = assertUserInitDir(userInitDir)
  return USER_INIT_FILES.map((f) => `      - ${dir}/${f}:/etc/${f}:ro\n`).join('')
}

/** `userInitDir` is rendered as a mount source: one absolute path, no `:` and no newline. */
function assertUserInitDir(userInitDir: string): string {
  if (typeof userInitDir !== 'string' || !path.isAbsolute(userInitDir) || /[\r\n:]/.test(userInitDir)) {
    throw new Error(`userInitDir must be an absolute path without ':' or a newline, got ${JSON.stringify(userInitDir)}`)
  }
  return userInitDir
}

/**
 * Create `userInitDir` and an empty file for each of USER_INIT_FILES, so both
 * exist before `docker compose up` (see userInitService). A file that is
 * already there is left as it is: it holds what the last run wrote. Returns
 * true when a file is empty or had to be created, which means the user-init
 * service has yet to fill it.
 */
export function ensureUserInitFiles(userInitDir: string): boolean {
  fs.mkdirSync(assertUserInitDir(userInitDir), { recursive: true })
  let unfilled = false
  for (const f of USER_INIT_FILES) {
    const p = path.join(userInitDir, f)
    let st: fs.Stats | null = null
    try {
      st = fs.lstatSync(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    if (st && !st.isFile()) throw new Error(`${p} is not a regular file`)
    if (!st) {
      fs.writeFileSync(p, '', { mode: 0o644, flag: 'wx' })
      // The mode above is cut by the process umask; set it exactly.
      fs.chmodSync(p, 0o644)
      unfilled = true
    } else if (st.size === 0) {
      unfilled = true
    }
  }
  return unfilled
}

/**
 * The user-init directory a compose file mounts its two user files from, or
 * null when it has no such mounts. A line match on what userInitMounts writes,
 * and only in a file that has a user-init service: a compose file that mounts
 * its own passwd and group some other way is not this one's to manage.
 */
export function composeUserInitDir(compose: string): string | null {
  if (!/^ {2}user-init-[a-z0-9-]+:$/m.test(compose)) return null
  const dirs = USER_INIT_FILES.map((f) =>
    compose.match(new RegExp(`^ {6}- (/[^\\n:]*)/${f}:/etc/${f}:ro$`, 'm'))?.[1] ?? null)
  return dirs[0] !== null && dirs.every((d) => d === dirs[0]) ? dirs[0] : null
}

/**
 * Make sure the user files a compose file mounts exist, before any command
 * that starts its containers. A restore or a cleanup can leave them missing,
 * and Docker would then create directories in their place. Returns true when a
 * file was missing or empty: the agent then needs the user-init service to run,
 * which a plain restart of its container does not do. A compose file that
 * cannot be read, or has no user-init mounts, is left alone.
 */
export function ensureUserInitFilesForCompose(composeFile: string): boolean {
  let compose: string
  try {
    compose = fs.readFileSync(composeFile, 'utf-8')
  } catch {
    return false
  }
  const dir = composeUserInitDir(compose)
  return dir !== null && ensureUserInitFiles(dir)
}

/**
 * Default image for the Camofox sidecar in the VPN variant.
 *
 * This is the upstream third-party image (github.com/jo-inc/camofox-browser) —
 * public on GHCR and anonymously pullable. Pinned by tag AND digest so the
 * default can never silently drift or vanish: the previous default
 * (`ghcr.io/nimblecoai/camofox:latest`) never existed under any namespace, so
 * every VPN-enabled agent got a compose that failed only at `docker compose up`
 * (issue #192). Digest verified against ghcr.io on 2026-08-04 (tags `1.13.0`
 * and `latest` both resolved to this digest). Bumping the version means
 * re-verifying the new tag's digest and updating both here.
 */
export const DEFAULT_CAMOFOX_IMAGE =
  'ghcr.io/jo-inc/camofox-browser:1.13.0@sha256:64b30ffdbbc4ae0e28200a66dfbd6f55ac4188229eb34ef769afcf7be40faa6e'

/**
 * The uid/gid to run the agent runtime as: the Swarm Map process's own.
 * hermes-agent-mt's s6-overlay stage2 hook remaps its baked 10000 `hermes`
 * user to HERMES_UID/HERMES_GID via usermod/groupmod when they are set (its
 * own compose documents `HERMES_UID=$(id -u) HERMES_GID=$(id -g)`), which is
 * what keeps files created in-container readable/writable on a Linux bind
 * mount. On platforms without process uids (Windows) fall back to the image's
 * baked 10000, which hermes also defaults to.
 */
export function processUidGid(): { uid: string; gid: string } {
  // The image's stage2 only remaps to 1-65534. Outside that range (root, or a
  // directory-service uid above 65534) it keeps the baked user, so say 10000
  // here rather than write a value the container will not run as.
  const pick = (get?: () => number): string => {
    const n = typeof get === 'function' ? get() : NaN
    return Number.isInteger(n) && n >= 1 && n <= 65534 ? String(n) : '10000'
  }
  return { uid: pick(process.getuid), gid: pick(process.getgid) }
}

/**
 * The HERMES_UID/HERMES_GID lines the hermes service gets, handed to the
 * state-init service too, so /state is chowned to the uid stage2 remaps the
 * gateway to rather than to the image's baked default.
 */
function remapEnvLines(uid: string, gid: string): string {
  return `      - HERMES_UID=${uid}\n      - HERMES_GID=${gid}\n`
}

export function generateStandaloneCompose(
  agentName: string,
  port: number,
  agentDataDir: string,
  options?: ComposeOptions,
): string {
  const { imageOrBuild, defaultImage, vpnEnabled, camofoxImage, vncBindHost, controlBindHost, apiBindHost, bundledOllama, ollamaImage, memory, cpus, extraMounts, extraEnv, extraAptPackages, sharedVpn, useStateVolume } = options ?? {}
  const { uid, gid } = processUidGid()
  const resolved = imageOrBuild ?? { image: defaultImage || `${PUBLISHED_AGENT_IMAGE}:latest` }
  const healthcheck = agentHealthcheckLines(resolved)
  const sourceBlock = 'image' in resolved
    ? `    image: ${resolved.image}`
    : `    build:\n      context: ${resolved.build}\n      dockerfile: Dockerfile`

  // Rendered (and validated) once, before either variant, so a malformed mount
  // fails generation identically in VPN and plain mode.
  const mountLines = renderExtraMounts(extraMounts)
  const envLines = renderExtraEnv(extraEnv, agentDataDir)
  // The state-init service keeps the plain source: it only runs a shell
  // script, so it has no use for the extra packages.
  const hermesSourceBlock = renderHermesSourceBlock(resolved, extraAptPackages)

  if (sharedVpn !== undefined && sharedVpn !== null) {
    assertSharedVpnCompatible({ vpnEnabled, bundledOllama })
    return applySharedVpnToCompose(
      generatePlainCompose(agentName, port, agentDataDir, sourceBlock, bundledOllama, ollamaImage, memory, cpus, mountLines, envLines, hermesSourceBlock, apiBindHost, useStateVolume, uid, gid, healthcheck),
      agentName, port, sharedVpn)
  }

  if (vpnEnabled) {
    return generateVpnCompose(agentName, port, agentDataDir, sourceBlock, camofoxImage, vncBindHost, controlBindHost, bundledOllama, ollamaImage, memory, cpus, mountLines, envLines, hermesSourceBlock, apiBindHost, useStateVolume, uid, gid, healthcheck)
  }

  return generatePlainCompose(agentName, port, agentDataDir, sourceBlock, bundledOllama, ollamaImage, memory, cpus, mountLines, envLines, hermesSourceBlock, apiBindHost, useStateVolume, uid, gid, healthcheck)
}

/**
 * Refuse option combinations the shared VPN cannot honor. Shared by both
 * generators so they fail identically.
 */
export function assertSharedVpnCompatible(opts: { vpnEnabled?: boolean; bundledOllama?: boolean }): void {
  if (opts.vpnEnabled) {
    throw new Error('sharedVpn and the per-agent wireguard VPN (vpnEnabled) are mutually exclusive')
  }
  if (opts.bundledOllama) {
    throw new Error('sharedVpn cannot be combined with a bundled ollama sidecar: the agent reaches it by ' +
      'service name on its own network, which the shared VPN namespace cannot resolve')
  }
}

/**
 * Host address the agent's API port is published on. Loopback: the port is
 * reachable from the host itself and from nowhere else on the network.
 *
 * Everything that calls the agent API runs on the host. The dashboard's
 * post-deploy health check curls http://localhost:<port>/health, and the docs'
 * own examples are `curl http://localhost:<port>/...`. Agents do not call each
 * other's API port, and chat platforms connect outbound. Published without a
 * host address, the port listened on every interface of the host instead.
 *
 * Written long-form (`host_ip:`), the same way as the VNC and control ports.
 * A compose file already on disk keeps whatever it has; only a newly generated
 * or regenerated file gets this.
 *
 * This is the default. settings.apiBindHost (ComposeOptions.apiBindHost)
 * replaces it for an install that wants agent APIs reachable on another
 * address of the host; every place that writes a compose file passes it.
 */
export const AGENT_API_BIND_HOST = '127.0.0.1'

/**
 * The address a generator writes as the API port's `host_ip`: the configured
 * one when it is an IP address, else loopback. Settings validation already
 * refuses anything else, but a settings file can be edited by hand or predate
 * that check, and a value docker refuses would turn a regenerate into a compose
 * file that no longer starts. Unset, empty and malformed all mean loopback,
 * never "every interface". Both generators call this.
 *
 * Callers write the result as a QUOTED YAML string (`host_ip: "<address>"`).
 * An IPv6 address may end in a colon (`::`, `fe80::`, `2001:db8::`), and
 * unquoted that reads as a mapping key: "mapping values are not allowed in
 * this context". An IP address holds no quote or backslash, so plain double
 * quotes are enough.
 */
export function resolveApiBindHost(configured?: string): string {
  return isIpAddress(configured) ? configured : AGENT_API_BIND_HOST
}

/**
 * Most processes and threads the agent container may hold at once. Without one, a runaway loop that keeps spawning — a fork
 * bomb, by accident or not — fills the host's process table and takes every
 * other container on the machine down with it; the memory limit does not stop
 * that soon enough.
 *
 * The number counts threads as well as processes. An agent is a Python gateway
 * under s6 that starts shells and subprocesses and sometimes a headless
 * browser, which alone can hold a few hundred threads. The sealed lab cell
 * (lib/lab/pi-discord/cell.ts, conformance/docker/compose.ts) runs one small
 * Node process and is capped at 256. 2048 is eight times that: several times
 * what a busy agent holds, so normal work never reaches it, and far below the
 * tens of thousands a host allows, so a runaway stops while the host still has
 * room. Both compose generators use this one value.
 */
export const AGENT_PIDS_LIMIT = 2048

/**
 * The hermes service's Docker healthcheck (4-space indented), the same in
 * every generated variant that gets one (see agentRunsGatewayApi).
 *
 * The container can keep running after the gateway inside it has stopped, so
 * container state alone does not say whether an agent works. The image has no
 * HEALTHCHECK of its own. This one asks the gateway's unauthenticated /health
 * from inside the container, where it listens: the image binds the API server
 * to loopback by default (API_SERVER_HOST), so the host-published port reaches
 * nothing and a check from the host cannot tell a live gateway from a dead
 * one. The port is the one the gateway reads from its environment
 * (API_SERVER_PORT, default 8642); `$$` is a literal `$` for compose, expanded
 * by the shell in the container. On the shared VPN the check runs in the
 * group's namespace and reaches the agent's own pinned port.
 *
 * The first boot installs dependencies and can take minutes, so failures in
 * the start period do not count: a booting agent is "starting", and turns
 * "healthy" at the first answer. After that, three missed checks in a row
 * make it "unhealthy".
 */
export const AGENT_HEALTHCHECK = `    healthcheck:
      test: ["CMD-SHELL", "curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:$\${API_SERVER_PORT:-8642}/health"]
      interval: 15s
      timeout: 10s
      retries: 3
      start_period: 10m`

/** The repository of the published agent image. */
export const PUBLISHED_AGENT_IMAGE = 'ghcr.io/cyborg-garden/hermes-agent-mt'

/**
 * Whether an agent from this source is known to run the gateway's API server,
 * and so gets AGENT_HEALTHCHECK. The API server starts only with an
 * API_SERVER_KEY; Swarm Map writes none, and the published image's boot hook
 * generates one on every first boot. An image from any other source (a
 * `build:` checkout, a locally built image, another repository) may lack that
 * hook, and its check would never pass, so it gets no healthcheck and is
 * judged by container state. Exact repository match, any tag or digest.
 */
export function agentRunsGatewayApi(source: { image: string } | { build: string }): boolean {
  if (!('image' in source)) return false
  let ref = source.image
  const at = ref.indexOf('@')
  if (at >= 0) ref = ref.slice(0, at)
  const colon = ref.indexOf(':', ref.lastIndexOf('/') + 1)
  if (colon >= 0) ref = ref.slice(0, colon)
  return ref === PUBLISHED_AGENT_IMAGE
}

/** AGENT_HEALTHCHECK and its newline for a source that gets it, else nothing. */
export function agentHealthcheckLines(source: { image: string } | { build: string }): string {
  return agentRunsGatewayApi(source) ? `${AGENT_HEALTHCHECK}\n` : ''
}

/**
 * Render the hermes service's `deploy.resources.limits` block (4-space
 * indented): memory, cpus and the process-count limit.
 *
 * The pid limit is written as `deploy.resources.limits.pids`, NOT as a
 * service-level `pids_limit`. `docker compose` refuses a service that has a
 * `deploy.resources.limits` block and a `pids_limit` beside it ("can't set
 * distinct values on 'pids_limit' and 'deploy.resources.limits.pids'"): it
 * reads the absent `pids` as 0. Compose applies `limits.pids` to a plain
 * container the same way it applies `limits.memory`.
 */
function resourcesBlock(memory?: string, cpus?: string): string {
  return `    deploy:
      resources:
        limits:
          memory: ${memory ?? '2G'}
          cpus: '${cpus ?? '2.0'}'
          pids: ${AGENT_PIDS_LIMIT}`
}

/**
 * Render the bundled ollama sidecar service block. CPU-only: no GPU device
 * reservations. Pulls and serves a tiny model on boot via a shell entrypoint
 * (serve in background → wait for ready → pull → wait on serve), and exposes a
 * healthcheck so the hermes service can depend_on it being healthy.
 *
 * `networkBlock` is the network attachment lines (already indented to 4 spaces),
 * empty for the plain default network or the wireguard service-network line for
 * the VPN variant — mirrors how camofox is wired in each variant.
 */
export function ollamaSidecar(
  agentName: string,
  agentDataDir: string,
  ollamaImage: string | undefined,
  networkBlock: string,
): string {
  return `  ollama-${agentName}:
    image: ${ollamaImage || 'ollama/ollama'}
    container_name: ollama-${agentName}
    restart: unless-stopped
${networkBlock}    entrypoint:
      - /bin/sh
      - -c
      - |
        ollama serve &
        until ollama list >/dev/null 2>&1; do sleep 1; done
        ollama pull ${BUNDLED_OLLAMA_MODEL}
        wait
    volumes:
      - ${agentDataDir}/.ollama:/root/.ollama
    healthcheck:
      test: ["CMD-SHELL", "ollama list >/dev/null 2>&1 || wget -qO- http://localhost:11434/api/tags >/dev/null 2>&1"]
      interval: 10s
      timeout: 5s
      retries: 30
      start_period: 60s
`
}

function generatePlainCompose(
  agentName: string,
  port: number,
  agentDataDir: string,
  sourceBlock: string,
  bundledOllama?: boolean,
  ollamaImage?: string,
  memory?: string,
  cpus?: string,
  extraMountLines: string = '',
  extraEnvLines: string = '',
  hermesSourceBlock: string = sourceBlock,
  apiBindHost?: string,
  stateVolumeOption?: boolean | null,
  uid = '10000',
  gid = '10000',
  healthcheck = '',
): string {
  // Only an explicit false turns the layout off; undefined and null are ON.
  const useStateVolume = stateVolumeOption !== false
  // Sidecars share the default (named) network, so the hermes service reaches
  // ollama at http://ollama-<name>:11434 — no network_mode needed.
  const ollamaBlock = bundledOllama
    ? ollamaSidecar(agentName, agentDataDir, ollamaImage, '')
    : ''
  // The state-init/named-volume layout (#204 PR2) exists to escape macOS
  // VirtioFS torn writes. Where there is no such layer it is unnecessary.
  // Callers decide per agent (resolveUseStateVolume); see
  // ComposeOptions.useStateVolume.
  const initBlock = useStateVolume ? stateInitService(agentName, agentDataDir, sourceBlock, remapEnvLines(uid, gid) + extraEnvLines) : ''
  // depends_on in map form so the conditional entries merge (compose can't mix
  // list + map forms). With no sidecar or init service to gate, the whole key
  // is omitted rather than emitted empty.
  const hermesDepends = (bundledOllama || useStateVolume)
    ? `    depends_on:\n` +
      (bundledOllama ? `      ollama-${agentName}:\n        condition: service_healthy\n` : '') +
      (useStateVolume ? `      state-init-${agentName}:\n        condition: service_completed_successfully\n` : '')
    : ''

  return `# Generated by hermes-swarm-map — agent: ${agentName}
services:
${initBlock}${ollamaBlock}  hermes-${agentName}:
${hermesSourceBlock}
    container_name: hermes-${agentName}
    restart: unless-stopped
${hermesDepends}    extra_hosts:
      - "host.docker.internal:host-gateway"
    env_file:
      - ${agentDataDir}/.env
    environment:
      # The gateway runs as a non-root user; without HOME it falls back to /root
      # (mode 700) and home-relative credential probes (~/.claude/.credentials.json)
      # raise EACCES → "Provider authentication failed". Pin HOME to the mounted
      # data dir so every agent works regardless of image-level ENV.
      - HOME=/opt/data
      - HERMES_HOME=/opt/data
      # hermes-agent-mt's stage2 hook remaps its baked 10000 hermes user to
      # HERMES_UID/HERMES_GID via usermod/groupmod. Without them a Linux bind
      # mount owned by anyone else is unwritable to the gateway (crash-loop,
      # 'SessionStore SQLite handle unavailable' while the container stays Up).
      - HERMES_UID=${uid}
      - HERMES_GID=${gid}
${extraEnvLines}    ports:
      - host_ip: "${resolveApiBindHost(apiBindHost)}"
        published: ${port}
        target: 8642
    volumes:
      - ${agentDataDir}:/opt/data
${useStateVolume ? `      - ${stateVolumeName(agentName)}:/state
` : ''}${extraMountLines}    command: gateway
${healthcheck}    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_OVERRIDE
      - NET_BIND_SERVICE
      - SETGID
      - SETUID
${resourcesBlock(memory, cpus)}

networks:
  default:
    name: hermes-${agentName}
${useStateVolume ? stateVolumeBlock(agentName) : ''}`
}

function generateVpnCompose(
  agentName: string,
  port: number,
  agentDataDir: string,
  sourceBlock: string,
  camofoxImage?: string,
  vncBindHost: string = '127.0.0.1',
  controlBindHost: string = '127.0.0.1',
  bundledOllama?: boolean,
  ollamaImage?: string,
  memory?: string,
  cpus?: string,
  extraMountLines: string = '',
  extraEnvLines: string = '',
  hermesSourceBlock: string = sourceBlock,
  apiBindHost?: string,
  stateVolumeOption?: boolean | null,
  uid = '10000',
  gid = '10000',
  healthcheck = '',
): string {
  // Only an explicit false turns the layout off; undefined and null are ON.
  const useStateVolume = stateVolumeOption !== false
  const camofoxPort = port + 1000
  const vncPort = port + 2000

  // Sidecars share the wireguard network namespace (same as camofox), so the
  // hermes service reaches ollama on localhost:11434 inside that namespace.
  // CAVEAT for callers: in VPN mode the bundled ollama is reachable at
  // http://localhost:11434 — NOT http://ollama-<name>:11434. Any env-writer
  // pairing VPN + bundledOllama must set OLLAMA_BASE_URL accordingly. The plain
  // variant (and the create-new deploy path) use the service-name URL. There is
  // currently no VPN+bundled env-writer, so this is a guard against future drift.
  const ollamaNetworkBlock = `    network_mode: "service:wireguard"\n    depends_on:\n      - wireguard\n`
  const ollamaBlock = bundledOllama
    ? '\n' + ollamaSidecar(agentName, agentDataDir, ollamaImage, ollamaNetworkBlock)
    : ''
  // The state-init gate is conditional on the STATE volume being used; map
  // form so the wireguard/ollama/init entries merge (compose can't mix list +
  // map forms; `- wireguard` can't coexist with the init condition entry).
  const hermesDepends =
    `    depends_on:\n      wireguard:\n        condition: service_started\n` +
    (bundledOllama ? `      ollama-${agentName}:\n        condition: service_healthy\n` : '') +
    (useStateVolume ? `      state-init-${agentName}:\n        condition: service_completed_successfully\n` : '')
  // Init runs on the default network (no wireguard namespace) — it only touches
  // the two mounts and must not depend on VPN bring-up.
  const initBlock = useStateVolume ? stateInitService(agentName, agentDataDir, sourceBlock, remapEnvLines(uid, gid) + extraEnvLines) : ''

  return `# Generated by hermes-swarm-map — agent: ${agentName} (VPN mode)
services:
${initBlock}  wireguard:
    image: lscr.io/linuxserver/wireguard:latest
    container_name: wireguard-${agentName}
    restart: unless-stopped
    cap_add:
      - NET_ADMIN
      - SYS_MODULE
    sysctls:
      - net.ipv4.conf.all.src_valid_mark=1
    volumes:
      - ${agentDataDir}/wg-config:/config
    ports:
      # Agent API: host-local callers only by default (see AGENT_API_BIND_HOST).
      - host_ip: "${resolveApiBindHost(apiBindHost)}"
        published: ${port}
        target: 8642
      # Camofox control port (9377) is UNAUTHENTICATED remote browser control. The
      # agent reaches Camofox in-namespace (localhost), so this host publish is for
      # host-local tooling only — bind to loopback by default to keep it off the
      # LAN/tailnet. Set controlBindHost to a Tailscale address for remote control.
      - host_ip: ${controlBindHost}
        published: ${camofoxPort}
        target: 9377
      # VNC is human-only (CAPTCHA escalation); bind to loopback by default so it
      # is not exposed on the LAN/tailnet. Set vncBindHost to a Tailscale address
      # to allow remote human escalation.
      - host_ip: ${vncBindHost}
        published: ${vncPort}
        target: 6080

  camofox:
    image: ${camofoxImage || DEFAULT_CAMOFOX_IMAGE}
    container_name: camofox-${agentName}
    restart: unless-stopped
    network_mode: "service:wireguard"
    depends_on:
      - wireguard
    environment:
      - CAMOFOX_PORT=9377
      - ENABLE_VNC=true
      - VNC_BIND=0.0.0.0
      - VNC_RESOLUTION=1280x720
      # Human-in-the-loop flows (VNC checkout/login handoff) generate no API
      # activity, and the camofox server's 5-minute default reaps the browser
      # mid-payment. One hour keeps sessions alive across a human handoff.
      - BROWSER_IDLE_TIMEOUT_MS=3600000
    volumes:
      - ${agentDataDir}/.camofox:/data
${ollamaBlock}
  hermes-${agentName}:
${hermesSourceBlock}
    container_name: hermes-${agentName}
    restart: unless-stopped
    network_mode: "service:wireguard"
${hermesDepends}    extra_hosts:
      - "host.docker.internal:host-gateway"
    env_file:
      - ${agentDataDir}/.env
    environment:
      # See generatePlainCompose: pin HOME so non-root credential probes don't
      # hit /root and fail with EACCES ("Provider authentication failed").
      - HOME=/opt/data
      - HERMES_HOME=/opt/data
      # See generatePlainCompose: remap the hermes user to the host owner so
      # Linux bind mounts stay writable.
      - HERMES_UID=${uid}
      - HERMES_GID=${gid}
${extraEnvLines}    volumes:
      - ${agentDataDir}:/opt/data
${useStateVolume ? `      - ${stateVolumeName(agentName)}:/state
` : ''}${extraMountLines}    command: gateway
${healthcheck}    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_OVERRIDE
      - NET_BIND_SERVICE
      - SETGID
      - SETUID
${resourcesBlock(memory, cpus)}

networks:
  default:
    name: hermes-${agentName}
${useStateVolume ? stateVolumeBlock(agentName) : ''}`
}

/**
 * Surgically replace the hermes service's source block (`image:` line or
 * `build:` block) with `image: <ref>`, leaving everything else — including any
 * wireguard/camofox sidecar images in the VPN variant — untouched. Relies on
 * generateStandaloneCompose always emitting the source block as the FIRST line
 * inside the `hermes-<name>:` service. Used by the image-update (CD) path.
 */
export function setComposeImage(compose: string, image: string): string {
  // A newline here would let the ref inject arbitrary YAML keys under the hermes
  // service (e.g. `privileged: true` + a `/:/host` bind) → host-root breakout (F8).
  assertNoNewline(image, 'image ref')
  const lines = compose.split('\n')
  const svcIdx = lines.findIndex((l) => /^  hermes-[\w.-]+:\s*$/.test(l))
  if (svcIdx < 0 || svcIdx + 1 >= lines.length) {
    throw new Error('setComposeImage: no hermes-<name> service found in compose')
  }
  setServiceSource(lines, svcIdx, image)
  syncAgentHealthcheck(lines, svcIdx, { image })
  // The state-init service reuses the hermes source block by construction
  // (#204 PR2) — rewrite it too so a CD image pin doesn't leave the init
  // container on a stale (possibly garbage-collected) ref. Optional: pre-PR2
  // composes have no init service.
  const initIdx = lines.findIndex((l) => /^  state-init-[\w.-]+:\s*$/.test(l))
  if (initIdx >= 0 && initIdx + 1 < lines.length) {
    setServiceSource(lines, initIdx, image)
  }
  // The user-init service copies its user files out of the image, so it has
  // to be on the image the agent runs.
  const userInitIdx = lines.findIndex((l) => /^  user-init-[\w.-]+:\s*$/.test(l))
  if (userInitIdx >= 0 && userInitIdx + 1 < lines.length) {
    setServiceSource(lines, userInitIdx, image)
    // Beside a build source user-init is told never to pull (userInitSource);
    // a registry image has to be pulled like the agent's.
    if (/^ {4}pull_policy: never\s*$/.test(lines[userInitIdx + 2] ?? '')) lines.splice(userInitIdx + 2, 1)
  }
  return lines.join('\n')
}

/**
 * Add or remove AGENT_HEALTHCHECK on the hermes service (key at `svcIdx`) so
 * it matches what `source` gets from the generators. Only that exact block is
 * removed, and one is added only after `command: gateway` where the service
 * has no healthcheck of its own, so a hand-written check is left alone and a
 * repeat call changes nothing.
 */
function syncAgentHealthcheck(lines: string[], svcIdx: number, source: { image: string } | { build: string }): void {
  let end = svcIdx + 1
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++
  const block = AGENT_HEALTHCHECK.split('\n')
  const at = lines.findIndex((_l, i) => i > svcIdx && i < end && lines.slice(i, i + block.length).join('\n') === AGENT_HEALTHCHECK)
  const wanted = agentRunsGatewayApi(source)
  if (!wanted) {
    if (at >= 0) lines.splice(at, block.length)
    return
  }
  // Ours already there, or one written by hand: leave it.
  if (lines.slice(svcIdx + 1, end).some((l) => /^ {4}healthcheck:/.test(l))) return
  const command = lines.findIndex((l, i) => i > svcIdx && i < end && /^ {4}command: gateway\s*$/.test(l))
  if (command >= 0) lines.splice(command + 1, 0, ...block)
}

/** Replace the source block (first line under a service key) with `image: <ref>`. */
function setServiceSource(lines: string[], svcIdx: number, image: string): void {
  const srcIdx = svcIdx + 1
  if (/^ {4}image:\s/.test(lines[srcIdx])) {
    lines[srcIdx] = `    image: ${image}`
    return
  }
  if (/^ {4}build:\s*$/.test(lines[srcIdx])) {
    let end = srcIdx + 1
    // Consume every line nested under build: — any indent deeper than the
    // 4-space service-key level (context:, dockerfile:, args:, 8-space list
    // items, …). Stops at the next 4-space sibling key or a blank line.
    while (end < lines.length && /^ {5,}\S/.test(lines[end])) end++
    lines.splice(srcIdx, end - srcIdx, `    image: ${image}`)
    return
  }
  throw new Error(`setComposeImage: unexpected source block under service "${lines[svcIdx].trim()}": "${lines[srcIdx]}"`)
}

/**
 * Deploy-born compose detection (#204 PR2). generateAgentCompose adds
 * hardening (read_only/tmpfs) and google-MCP wiring that the STANDALONE
 * generator knows nothing about — regenerating such a file via the standalone
 * template silently strips those extras. Callers that regenerate must refuse
 * when this returns true.
 */
export function isDeployBornCompose(compose: string): boolean {
  return (
    /^ {4}read_only: true$/m.test(compose) ||
    compose.includes('google-multiplayer-mcp') ||
    compose.includes('/opt/google/tokens')
  )
}

/**
 * Surgically add the named-volume DB migration wiring (#204 PR2) to an
 * EXISTING compose file, without regenerating it — the only safe way to
 * migrate a live harness, since regeneration via the wrong-lineage generator
 * silently strips extras (deploy-born hardening, google-MCP mounts, VPN
 * sidecars). Inserts:
 *   1. the one-shot state-init service (before the hermes service),
 *   2. `- hermes-state-<name>:/state` in the hermes service's volumes,
 *   3. a `state-init-<name>: condition: service_completed_successfully`
 *      depends_on entry (converting any list-form deps to map form — compose
 *      cannot mix forms),
 *   4. the top-level `volumes:` declaration with a pinned name.
 *
 * Idempotent: returns the input unchanged when the volume wiring is already
 * present. Throws (REFUSES — callers must never fall back to a generator) when
 * an insertion anchor can't be found, e.g. a hand-edited file.
 */
export function addStateMigrationToCompose(
  compose: string,
  agentName: string,
  agentDataDir: string,
): string {
  const vol = stateVolumeName(agentName)
  if (compose.includes(`${vol}:`)) return compose // already migrated

  const refuse = (why: string): never => {
    throw new Error(`migrate-db: cannot transform compose (${why}) — refusing to regenerate; edit the file manually`)
  }

  if (/^volumes:/m.test(compose)) refuse('existing top-level volumes: block')

  const lines = compose.split('\n')
  const svcHeader = `  hermes-${agentName}:`
  const svcIdx = lines.findIndex((l) => l.trimEnd() === svcHeader)
  if (svcIdx < 0) refuse(`no "${svcHeader.trim()}" service found`)

  // Source block for the init service = the hermes service's own image/build.
  const srcIdx = svcIdx + 1
  let sourceBlock: string
  if (/^ {4}image:\s/.test(lines[srcIdx] ?? '')) {
    sourceBlock = lines[srcIdx]
  } else if (/^ {4}build:\s*/.test(lines[srcIdx] ?? '')) {
    let end = srcIdx + 1
    while (end < lines.length && /^ {5,}\S/.test(lines[end])) end++
    sourceBlock = lines.slice(srcIdx, end).join('\n')
  } else {
    return refuse('hermes service does not start with an image:/build: source block')
  }

  // End of the hermes service block: first subsequent line that is non-empty
  // and indented less than 4 spaces (sibling service or top-level key).
  let blockEnd = srcIdx
  while (blockEnd < lines.length && (lines[blockEnd] === '' || /^ {4,}/.test(lines[blockEnd]) || lines[blockEnd].trim() === '')) {
    blockEnd++
  }

  const inBlock = (re: RegExp): number => {
    for (let i = svcIdx + 1; i < blockEnd; i++) if (re.test(lines[i])) return i
    return -1
  }

  // 3. depends_on — merge or insert (do this before other splices so indices
  // stay simple; everything below operates inside the block).
  const initDepends = [
    `      state-init-${agentName}:`,
    '        condition: service_completed_successfully',
  ]
  const depIdx = inBlock(/^ {4}depends_on:\s*$/)
  if (depIdx >= 0) {
    let end = depIdx + 1
    const converted: string[] = []
    while (end < blockEnd && /^ {5,}\S/.test(lines[end])) {
      const listItem = lines[end].match(/^ {6}- (\S+)\s*$/)
      if (listItem) {
        // list form → map form (compose can't mix forms with the init entry)
        converted.push(`      ${listItem[1]}:`, '        condition: service_started')
      } else {
        converted.push(lines[end])
      }
      end++
    }
    const replacement = [...converted, ...initDepends]
    lines.splice(depIdx + 1, end - (depIdx + 1), ...replacement)
    blockEnd += replacement.length - (end - (depIdx + 1))
  } else {
    lines.splice(srcIdx + (sourceBlock.split('\n').length), 0, '    depends_on:', ...initDepends)
    blockEnd += 1 + initDepends.length
  }

  // 2. hermes volumes entry. The service must already mount the data dir.
  const volIdx = inBlock(/^ {4}volumes:\s*$/)
  if (volIdx < 0) refuse('hermes service has no volumes: key')
  let volEnd = volIdx + 1
  while (volEnd < blockEnd && /^ {6}- /.test(lines[volEnd])) volEnd++
  if (volEnd === volIdx + 1) refuse('hermes volumes: list has no entries')
  lines.splice(volEnd, 0, `      - ${vol}:/state`)

  // 1. init service, inserted as a sibling right before the hermes service.
  const initLines = stateInitService(agentName, agentDataDir, sourceBlock).split('\n')
  if (initLines[initLines.length - 1] === '') initLines.pop()
  lines.splice(svcIdx, 0, ...initLines)

  // 4. top-level volumes declaration at the end (stateVolumeBlock leads with
  // a blank-line separator, matching the generators' trailer shape).
  let out = lines.join('\n')
  if (!out.endsWith('\n')) out += '\n'
  return out + stateVolumeBlock(agentName)
}

/** Read the hermes service's image ref from a compose string, or null if it's a build: block (local). */
export function readComposeImage(compose: string): string | null {
  const lines = compose.split('\n')
  const svcIdx = lines.findIndex((l) => /^  hermes-[\w.-]+:\s*$/.test(l))
  if (svcIdx < 0 || svcIdx + 1 >= lines.length) return null
  const m = lines[svcIdx + 1].match(/^ {4}image:\s+(\S+)/)
  return m ? m[1] : null
}

/**
 * Read the hermes service's build-context directory from a compose string, or
 * null if it runs from a prebuilt `image:` (no local build).
 *
 * Handles both forms emitted/seen in the wild:
 *   - long form:  `    build:\n      context: /path`
 *   - shorthand:  `    build: /path`
 *
 * This is the actual filesystem source a `--build` reads from, so it's the
 * authoritative thing to git-sync before a rebuild.
 */
export function readComposeBuildContext(compose: string): string | null {
  const lines = compose.split('\n')
  const svcIdx = lines.findIndex((l) => /^  hermes-[\w.-]+:\s*$/.test(l))
  if (svcIdx < 0 || svcIdx + 1 >= lines.length) return null
  const srcLine = lines[svcIdx + 1]

  // Shorthand: `    build: /path`
  const shorthand = srcLine.match(/^ {4}build:\s+(\S.*)$/)
  if (shorthand) return shorthand[1].trim()

  // Long form: `    build:` then a nested `      context: /path`
  if (/^ {4}build:\s*$/.test(srcLine)) {
    for (let i = svcIdx + 2; i < lines.length && /^ {5,}\S/.test(lines[i]); i++) {
      const ctx = lines[i].match(/^ {6,}context:\s+(\S.*)$/)
      if (ctx) return ctx[1].trim()
    }
  }
  return null
}
