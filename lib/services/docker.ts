import { execFile, execFileSync, spawn } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { removeTree } from '@/lib/safe-remove'
import type { RestartMode } from '@/lib/types'
import type { DockerHostInfo } from './state-volume'
import { invalidateFleetDrift } from './fleet-drift-cache'
import { ensureUserInitFilesForCompose } from './harness-compose'

const execFileAsync = promisify(execFile)

// SECURITY: every subprocess in this file is invoked via execFile/execFileSync/spawn with
// an argv ARRAY and no shell. Never reintroduce a string command run through
// /bin/sh (execSync, `sh -c`, exec) — settings-derived values (composeFile,
// image, hermesDir, service) reach these calls and a shell would make any
// metacharacter in them an injection point (findings F1–F5, 2026-07 review).

/**
 * Docker's health state for a container that has a healthcheck. A container
 * without one has none, and is described by its state alone.
 */
export type ContainerHealth = 'healthy' | 'starting' | 'unhealthy'

/** The health field of `docker compose ps` / `docker inspect`, when there is one. */
function healthField(value: unknown): { health?: ContainerHealth } {
  return value === 'healthy' || value === 'starting' || value === 'unhealthy' ? { health: value } : {}
}

type ContainerInfo = {
  name: string
  service: string
  state: string
  health?: ContainerHealth
}

export type ComposeProject = {
  name: string
  status: string
  configFiles: string[]
}

export type ContainerDetails = {
  name: string
  service: string
  state: string
  status: string
  health?: ContainerHealth
  ports: Array<{ published: number; target: number }>
  startedAt?: string
  composeFile?: string
  project?: string
}

export type ContainerStats = {
  cpu: number
  memMiB: number
}

/** Limit on each engine probe in hostInfo(); past it the engine is "unknown". */
export const HOST_INFO_TIMEOUT_MS = 5000

/**
 * How long one answer to a discovery read (isAvailable, listComposeProjects,
 * inspectContainers, listContainers) is shared before Docker is asked again.
 */
export const READ_SNAPSHOT_TTL_MS = 2000

/**
 * The oldest discovery answer a reader is ever given. Between the TTL and
 * this age a reader gets the held answer at once while a background refresh
 * replaces it; past this age the reader asks Docker itself.
 */
export const READ_SNAPSHOT_MAX_STALE_MS = 10_000

/**
 * The oldest container stats a reader is ever given. At this age a reader
 * asks Docker itself.
 */
export const STATS_MAX_STALE_MS = 60_000

/** Limit on one `docker stats` read; past it the read has failed. */
export const STATS_READ_TIMEOUT_MS = 15_000

/** How many `docker` processes one background refresh runs at a time. */
export const READ_REFRESH_CONCURRENCY = 4

/**
 * One discovery read: the `docker` argv, its time limit, how its output
 * becomes the answer, and the answer a failed read gives. The blocking read
 * and the background read both run from this one description, so they give
 * the same answer for the same output.
 */
type DockerRead<T> = {
  args: string[]
  timeoutMs: number
  parse: (stdout: string) => T
  failed: () => T
}

function readSync<T>(read: DockerRead<T>): T {
  try {
    return read.parse(execFileSync('docker', read.args, { stdio: 'pipe', timeout: read.timeoutMs }).toString())
  } catch {
    return read.failed()
  }
}

/**
 * The same read without blocking the event loop. Never rejects: a failure is
 * the read's `failed` answer, as in readSync. The child, its pipes and the
 * time-limit timer are all unref'd, so a read in flight never holds the
 * process open.
 *
 * The read is over at its time limit whatever the child does, as readSync
 * is: the child is signalled, its pipes are closed on this side, and the
 * answer is `failed`. execFile's own callback waits for the pipes to close,
 * and a process the child started can hold them open long after the child
 * is gone.
 */
async function readAsync<T>(read: DockerRead<T>): Promise<T> {
  try {
    return read.parse(await execAsync('docker', read.args, read.timeoutMs))
  } catch {
    return read.failed()
  }
}

/**
 * Run `file` with an argv array (no shell) without blocking the event loop,
 * and resolve with its stdout. The asynchronous counterpart of
 * `execFileSync(file, args, { stdio: 'pipe', timeout: timeoutMs })`: stdin
 * is closed at once, and a non-zero exit rejects with execFile's error
 * ("Command failed: <cmd>\n<stderr>"), with the output as `stdout` and
 * `stderr` on it, as execFileSync's error has.
 *
 * The call is over at `timeoutMs` whatever the child does: the child is
 * signalled, its pipes are closed on this side, and the promise rejects
 * with an ETIMEDOUT error. execFile's own callback waits for the pipes to
 * close, and a process the child started can hold them open long after the
 * child is gone. The child, its pipes and the timer are unref'd, so a call
 * in flight never holds the process open.
 */
export function execAsync(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const limit: { timer?: ReturnType<typeof setTimeout> } = {}
    let done = false
    const child = execFile(file, args, { encoding: 'utf8' }, (err, out, errOut) => {
      done = true
      clearTimeout(limit.timer)
      // execFile's error carries neither stream; execFileSync's did.
      if (err) reject(Object.assign(err, { stdout: out, stderr: errOut }))
      else resolve(out)
    })
    child.unref()
    for (const pipe of [child.stdout, child.stderr]) {
      (pipe as { unref?: () => void } | null)?.unref?.()
    }
    // execFileSync gives the child an empty stdin; execFile leaves it open.
    ;(child.stdin as { end?: () => void } | null | undefined)?.end?.()
    if (done) return
    limit.timer = setTimeout(() => {
      done = true
      reject(Object.assign(
        new Error(`Command timed out after ${Math.round(timeoutMs / 1000)} s: ${[file, ...args].join(' ')}`),
        { code: 'ETIMEDOUT', killed: true },
      ))
      try {
        child.kill()
        for (const pipe of [child.stdout, child.stderr]) {
          (pipe as { destroy?: () => void } | null)?.destroy?.()
        }
      } catch {
        // The call is already over; a child that cannot be signalled changes nothing.
      }
    }, timeoutMs)
    limit.timer.unref()
  })
}

/** The build-source sync in progress for each checkout (by real path); see syncBuildSource. */
const buildSourceSyncs = new Map<string, Promise<void>>()

/** Wait `ms` without blocking the event loop. */
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const availableRead: DockerRead<boolean> = {
  args: ['version'],
  timeoutMs: 5000,
  parse: () => true,
  failed: () => false,
}

const composeProjectsRead: DockerRead<ComposeProject[]> = {
  args: ['compose', 'ls', '--format', 'json'],
  timeoutMs: 10000,
  parse: (output) => {
    const parsed = JSON.parse(output)
    const items = Array.isArray(parsed) ? parsed : [parsed]
    return items.map((p: Record<string, string>) => ({
      name: p.Name,
      status: p.Status,
      configFiles: p.ConfigFiles ? p.ConfigFiles.split(',').map((f) => f.trim()) : [],
    }))
  },
  failed: () => [],
}

function containersRead(composeFile: string): DockerRead<ContainerInfo[]> {
  return {
    args: ['compose', '-f', composeFile, 'ps', '--format', 'json'],
    timeoutMs: 10000,
    parse: (output) => {
      const parsed = JSON.parse(output)
      const items = Array.isArray(parsed) ? parsed : [parsed]

      return items.map((c: Record<string, string>) => ({
        name: c.Name,
        service: c.Service,
        state: c.State,
        ...healthField(c.Health),
      }))
    },
    failed: () => [],
  }
}

function projectContainersRead(projectName: string): DockerRead<ContainerDetails[]> {
  return {
    args: ['compose', '-p', projectName, 'ps', '--format', 'json'],
    timeoutMs: 10000,
    parse: (output) => {
      // docker compose ps outputs one JSON object per line (not a JSON array)
      const lines = output.trim().split('\n').filter((l) => l.trim())
      const items = lines.map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      }).filter(Boolean)

      return items.map((c: Record<string, unknown>) => {
        const publishers = (c.Publishers as Array<Record<string, number>> | null) ?? []
        const ports = publishers
          .filter((p) => p.PublishedPort > 0)
          .map((p) => ({ published: p.PublishedPort, target: p.TargetPort }))

        // Extract config files from Labels if available
        const labels = c.Labels as string | null
        let composeFile: string | undefined
        let project: string | undefined
        if (labels) {
          const cfMatch = labels.match(/com\.docker\.compose\.project\.config_files=([^,]+)/)
          if (cfMatch) composeFile = cfMatch[1]
          const projMatch = labels.match(/com\.docker\.compose\.project=([^,]+)/)
          if (projMatch) project = projMatch[1]
        }

        return {
          name: c.Name as string,
          service: c.Service as string,
          state: c.State as string,
          status: c.Status as string,
          ...healthField(c.Health),
          ports,
          composeFile,
          project,
        }
      })
    },
    failed: () => [],
  }
}

const statsRead: DockerRead<Record<string, ContainerStats>> = {
  args: ['stats', '--no-stream', '--format', '{{json .}}'],
  timeoutMs: STATS_READ_TIMEOUT_MS,
  parse: (output) => {
    const result: Record<string, ContainerStats> = {}
    for (const line of output.trim().split('\n').filter((l) => l.trim())) {
      try {
        const parsed = JSON.parse(line)
        const name: string = parsed.Name ?? ''
        const cpuStr: string = parsed.CPUPerc ?? '0%'
        const memStr: string = parsed.MemUsage ?? '0MiB / 0GiB'

        const cpu = parseFloat(cpuStr.replace('%', '')) || 0
        const memMatch = memStr.match(/^([\d.]+)(\w+)/)
        let memMiB = 0
        if (memMatch) {
          const val = parseFloat(memMatch[1])
          const unit = memMatch[2].toUpperCase()
          if (unit === 'GIB') memMiB = val * 1024
          else if (unit === 'MIB') memMiB = val
          else if (unit === 'KIB') memMiB = val / 1024
          else memMiB = val
        }

        result[name] = { cpu, memMiB: Math.round(memMiB) }
      } catch {
        // skip unparseable lines
      }
    }
    return result
  },
  failed: () => ({}),
}

type InspectedState = { running: boolean; status: string; restartCount: number; startedAt: string; health?: ContainerHealth }

// NOTE: RestartCount is a TOP-LEVEL field in `docker inspect`, not under .State.
// `{{.State.RestartCount}}` errors the whole template → the call throws → the
// state is null → /api/harnesses/:id/health reports every agent unhealthy.
function inspectStateArgs(service: string): string[] {
  return ['inspect', service, '--format', '{{.State.Running}}|{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}']
}

function parseInspectedState(stdout: string): InspectedState {
  const [running, status, rc, startedAt, health] = stdout.trim().split('|')
  return { running: running === 'true', status: status || 'unknown', restartCount: parseInt(rc, 10) || 0, startedAt: startedAt || '', ...healthField(health) }
}

type SnapshotEntry = {
  /** When the read that gave `data` returned. */
  ts: number
  /** When a reader last asked for this answer. */
  lastRead: number
  data: unknown
  read: DockerRead<unknown>
}

export class DockerService {
  // Short-lived snapshot of the reads harness discovery makes. One discovery
  // is several `docker` calls, and a single page load or settings save runs
  // discovery many times over; inside the TTL they all share one answer per
  // call. Failures are kept too, so a dead daemon is not re-probed on every
  // call.
  //
  // What a reader gets depends on the age of the held answer:
  //   - none held (first read, or after invalidateReads()), or one held for
  //     READ_SNAPSHOT_MAX_STALE_MS or longer: the reader runs the blocking
  //     read itself and gets a new answer.
  //   - younger than READ_SNAPSHOT_TTL_MS: the held answer.
  //   - in between: the held answer at once, and a background refresh starts.
  //     The refresh re-reads every answer still in use without blocking the
  //     event loop, READ_REFRESH_CONCURRENCY processes at a time, and swaps
  //     the new answers in together when the last one returns. One refresh
  //     runs at a time.
  //
  // Freshness: every method of this class that changes container state calls
  // invalidateReads() on entry and again on the way out, thrown or not, and
  // each detached restart step calls it when it exits. Code that runs a
  // state-changing `docker` command itself must call invalidateReads() too.
  // invalidateReads() also retires a refresh in flight: its answers describe
  // Docker before the change and are thrown away.
  //
  // A change made by another process is seen late by at most
  // READ_SNAPSHOT_MAX_STALE_MS plus the time one read takes. A reader that
  // polls every P ms sees it about max(TTL, P) late: the poll after the
  // change starts the refresh and the one after that reads its result. An
  // answer is stamped when its read returns. An answer stamped later than the
  // current clock reading (the system clock was set back) is not reused.
  //
  // Held per instance, so two DockerService objects never share an answer.
  private readSnapshot = new Map<string, SnapshotEntry>()
  /** Goes up on every invalidateReads(); a refresh started under an older value writes nothing. */
  private readGeneration = 0
  private refreshing = false

  private snapshotRead<T>(key: string, read: DockerRead<T>): T {
    const hit = this.readSnapshot.get(key)
    if (hit) {
      const now = Date.now()
      const age = now - hit.ts
      if (age >= 0 && age < READ_SNAPSHOT_MAX_STALE_MS) {
        hit.lastRead = now
        if (age >= READ_SNAPSHOT_TTL_MS) this.refreshInBackground()
        return structuredClone(hit.data) as T
      }
    }
    const data = readSync(read)
    const ts = Date.now()
    this.readSnapshot.set(key, { ts, lastRead: ts, data, read })
    // Callers get their own copy: changing a returned row never changes what
    // the next caller is given.
    return structuredClone(data)
  }

  private refreshInBackground(): void {
    if (this.refreshing) return
    this.refreshing = true
    // refreshReads() cannot reject by construction; the catch keeps a defect
    // in it from ever becoming an unhandled rejection.
    void this.refreshReads().catch(() => {}).then(() => {
      this.refreshing = false
    })
  }

  private async refreshReads(): Promise<void> {
    const generation = this.readGeneration
    const started = Date.now()
    const targets: Array<[string, SnapshotEntry]> = []
    for (const [key, entry] of this.readSnapshot) {
      // An answer nobody has asked for in READ_SNAPSHOT_MAX_STALE_MS is past
      // the age any reader would be given, so it is dropped, not re-read.
      const idle = started - entry.lastRead
      if (idle >= 0 && idle < READ_SNAPSHOT_MAX_STALE_MS) targets.push([key, entry])
      else this.readSnapshot.delete(key)
    }

    const answers: Array<{ ts: number; data: unknown } | undefined> = new Array(targets.length)
    let next = 0
    const worker = async () => {
      while (next < targets.length && generation === this.readGeneration) {
        const i = next++
        const data = await readAsync(targets[i][1].read)
        answers[i] = { ts: Date.now(), data }
      }
    }
    await Promise.all(Array.from({ length: Math.min(READ_REFRESH_CONCURRENCY, targets.length) }, worker))

    if (generation !== this.readGeneration) return
    targets.forEach(([key, entry], i) => {
      const answer = answers[i]
      // A reader that passed the age limit meanwhile has put its own, newer
      // answer here: that one stays.
      if (!answer || this.readSnapshot.get(key) !== entry) return
      this.readSnapshot.set(key, { ts: answer.ts, lastRead: entry.lastRead, data: answer.data, read: entry.read })
    })
  }

  /**
   * Drop the snapshot of discovery reads, so the next one asks Docker.
   * Call it after anything that changes container state outside this class.
   */
  invalidateReads(): void {
    this.readGeneration++
    this.readSnapshot.clear()
    // Whatever changed container state may have changed what an agent runs.
    invalidateFleetDrift()
  }

  /** Run a state-changing step with the read snapshot dropped before and after it, thrown or not. */
  private async mutating<T>(step: () => T | Promise<T>): Promise<T> {
    this.invalidateReads()
    try {
      return await step()
    } finally {
      this.invalidateReads()
    }
  }

  isAvailable(): boolean {
    return this.snapshotRead('isAvailable', availableRead)
  }

  /**
   * What the Docker engine behind the `docker` CLI is: its operating system,
   * kernel, host name and endpoint, the active context's name, and whether this process
   * is itself in a container. Read by the state-volume decision
   * (state-volume.ts), which needs to know whether the engine runs in a VM.
   * Null when any of it cannot be read; the caller treats that as "unknown".
   *
   * With DOCKER_HOST set, that is the endpoint (the CLI gives it precedence
   * over any context) and the context is not asked at all, so the probe never
   * blocks twice. Otherwise the endpoint and name come from the active
   * context. Only a CLI that has no `context` command leaves them empty: such
   * a CLI can only be using its built-in local socket. Any other failure of
   * that call (a timeout on a slow remote context, a broken context store)
   * leaves the endpoint unknown, and the answer is null rather than a guess
   * that it is local.
   */
  hostInfo(): DockerHostInfo | null {
    let info: { OperatingSystem?: unknown; KernelVersion?: unknown; OSType?: unknown; Name?: unknown }
    try {
      const out = execFileSync('docker', ['info', '--format', '{{json .}}'], { stdio: 'pipe', timeout: HOST_INFO_TIMEOUT_MS }).toString()
      info = JSON.parse(out)
    } catch {
      return null
    }
    if (typeof info !== 'object' || info === null) return null
    let endpoint = process.env.DOCKER_HOST ?? ''
    let contextName = ''
    if (!endpoint) {
      try {
        const out = execFileSync(
          'docker',
          ['context', 'inspect', '--format', '{{.Name}} {{.Endpoints.docker.Host}}'],
          { stdio: 'pipe', timeout: HOST_INFO_TIMEOUT_MS },
        ).toString().trim()
        const sep = out.indexOf(' ')
        contextName = sep < 0 ? out : out.slice(0, sep)
        endpoint = sep < 0 ? '' : out.slice(sep + 1).trim()
      } catch (err) {
        const e = err as { message?: unknown; stderr?: unknown } | undefined
        const text = `${typeof e?.message === 'string' ? e.message : ''}\n${e?.stderr ? String(e.stderr) : ''}`
        if (!/unknown command|is not a docker command/i.test(text)) return null
      }
    }
    let containerised = false
    try {
      containerised = fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')
    } catch {
      return null
    }
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')
    return {
      operatingSystem: str(info.OperatingSystem),
      kernelVersion: str(info.KernelVersion),
      osType: str(info.OSType),
      endpoint,
      name: str(info.Name),
      contextName,
      containerised,
    }
  }

  listContainers(composeFile: string): ContainerInfo[] {
    return this.snapshotRead(`listContainers\0${composeFile}`, containersRead(composeFile))
  }

  listComposeProjects(): ComposeProject[] {
    return this.snapshotRead('listComposeProjects', composeProjectsRead)
  }

  inspectContainers(projectName: string): ContainerDetails[] {
    return this.snapshotRead(`inspectContainers\0${projectName}`, projectContainersRead(projectName))
  }

  // CPU and memory for every running container, from one `docker stats`.
  // The numbers are for display only, and the call is slow (about two
  // seconds for a small fleet), so a reader that polls never waits for it:
  // while numbers are held, the read runs in the background, without
  // blocking the event loop.
  //
  // `docker stats` fans out one API request per container inside the VM; with
  // the dashboard polling /api/harnesses every 5s per open tab, uncached
  // calls hammered dockerd hard enough to wedge the container engine's VM
  // (Docker Desktop; fleet outage 2026-08-20 → 2026-08-24). So Docker is
  // asked at most once per STATS_CACHE_TTL_MS, and one read runs at a time.
  // A failed read is held for the TTL like any other, as an empty answer: a
  // dead daemon is not re-probed on every poll.
  //
  // What a reader gets depends on the age of the held numbers:
  //   - younger than STATS_CACHE_TTL_MS: the held numbers.
  //   - between that and STATS_MAX_STALE_MS: the held numbers at once, and a
  //     background read starts.
  //   - none held (the first call of the process), or STATS_MAX_STALE_MS old
  //     or older: the reader runs the blocking read itself and gets new
  //     numbers. The agent page fetches an agent once and shows what it got,
  //     and discovery reports a container with no numbers as 0% and 0 MiB,
  //     so an answer of "none yet" would stay on screen as real zeros. If a
  //     background read is in flight at that moment the reader gets no
  //     numbers instead: a second `docker stats` never runs beside the first,
  //     and the engine is already slow to answer.
  //
  // Each read replaces the whole answer, so a container that has stopped or
  // been removed is gone from it at the next read; until then discovery
  // attaches numbers to running containers only. invalidateReads() leaves the
  // numbers alone: nothing acts on them, and re-reading on every state
  // change would take away the rate limit above.
  //
  // Age of what is shown: a reader that polls every P ms sees numbers at most
  // about STATS_CACHE_TTL_MS + P old while reads succeed, and never numbers
  // as old as STATS_MAX_STALE_MS. A read that hangs is over at its
  // STATS_READ_TIMEOUT_MS limit and leaves the empty answer.
  private statsCache: { ts: number; data: Record<string, ContainerStats> } | null = null
  private statsRefreshing = false
  private static readonly STATS_CACHE_TTL_MS = 10_000

  /** Stats for every running container, by container name. See statsCache for when this blocks. */
  getAllContainerStats(): Record<string, ContainerStats> {
    const held = this.statsCache
    const age = held ? Date.now() - held.ts : -1
    if (held && age >= 0 && age < STATS_MAX_STALE_MS) {
      if (age >= DockerService.STATS_CACHE_TTL_MS) this.refreshStatsInBackground()
      return held.data
    }
    if (this.statsRefreshing) return {}
    const data = readSync(statsRead)
    this.statsCache = { ts: Date.now(), data }
    return data
  }

  private refreshStatsInBackground(): void {
    if (this.statsRefreshing) return
    this.statsRefreshing = true
    // readAsync() cannot reject by construction; the catch keeps a defect in
    // it from ever becoming an unhandled rejection.
    void readAsync(statsRead)
      .then((data) => {
        this.statsCache = { ts: Date.now(), data }
      })
      .catch(() => {})
      .then(() => {
        this.statsRefreshing = false
      })
  }

  /**
   * Bring a local build-source checkout up to the code it's SUPPOSED to build
   * before a `--build` reads it. Without this, a rebuild silently ships
   * whatever happens to be checked out — which already burned us once when a
   * checkout sat 1 commit behind main and a rebuild shipped stale code.
   *
   * Behavior (fail loud over ship stale):
   *   - not a git repo            → throw
   *   - dirty working tree        → throw (don't stash/discard someone's WIP)
   *   - no upstream tracking ref  → throw
   *   - can't fast-forward        → throw (diverged / detached — needs a human)
   *   - otherwise                 → fetch + `merge --ff-only @{u}`
   *
   * Returns the ref it synced to and the commit it will build from, for logging.
   *
   * `commit` is the short sha (human-facing, used in log lines). `commitFull`
   * is the same commit unabbreviated — it is stamped into the image via the
   * HERMES_GIT_SHA build-arg (see restart()) so a RUNNING container can be
   * asked what code it was built from. A short sha is not enough there:
   * provenance is compared against `git rev-parse HEAD` in the build source and
   * counted with `rev-list`, and an abbreviation can become ambiguous as the
   * repo grows.
   */
  syncBuildSource(sourceDir: string): Promise<{ branch: string; commit: string; commitFull: string; upstream: string }> {
    // Two rebuilds can share one checkout (the global hermesDir). Their git
    // steps would otherwise run at once, and the second's fetch or merge
    // fails on the first's lock. One sync per checkout at a time.
    let key: string
    try {
      key = fs.realpathSync(sourceDir)
    } catch {
      key = path.resolve(sourceDir)
    }
    const before = buildSourceSyncs.get(key) ?? Promise.resolve()
    const run = before.then(() => this.runSyncBuildSource(sourceDir))
    const settled = run.then(() => {}, () => {})
    buildSourceSyncs.set(key, settled)
    void settled.then(() => {
      if (buildSourceSyncs.get(key) === settled) buildSourceSyncs.delete(key)
    })
    return run
  }

  private async runSyncBuildSource(sourceDir: string): Promise<{ branch: string; commit: string; commitFull: string; upstream: string }> {
    const git = async (args: string[]) =>
      (await execAsync('git', ['-C', sourceDir, ...args], 120000)).trim()

    // Must be a git work tree.
    try {
      if (await git(['rev-parse', '--is-inside-work-tree']) !== 'true') {
        throw new Error('not a git work tree')
      }
    } catch (err) {
      throw new Error(
        `rebuild: build source ${sourceDir} is not a git repo — refusing to build (would ship un-synced code). ${err instanceof Error ? err.message : ''}`,
      )
    }

    // Refuse to build over uncommitted local changes — could ship un-pushed
    // edits, and a stash here could silently drop someone's WIP.
    const dirty = await git(['status', '--porcelain'])
    if (dirty) {
      throw new Error(
        `rebuild: build source ${sourceDir} has uncommitted changes — refusing to build (would ship un-synced code). Commit/stash/clean it, then rebuild.`,
      )
    }

    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
    if (branch === 'HEAD') {
      throw new Error(
        `rebuild: build source ${sourceDir} is in detached HEAD — refusing to build. Check out the intended branch, then rebuild.`,
      )
    }

    // Resolve the configured upstream tracking ref (e.g. origin/main).
    let upstream: string
    try {
      upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    } catch {
      throw new Error(
        `rebuild: build source ${sourceDir} (branch ${branch}) has no upstream tracking branch — refusing to build. Set one with \`git branch --set-upstream-to\`, then rebuild.`,
      )
    }

    // Fetch then fast-forward only. A non-ff (diverged history) fails loud.
    await git(['fetch'])
    try {
      await git(['merge', '--ff-only', upstream])
    } catch {
      throw new Error(
        `rebuild: build source ${sourceDir} (branch ${branch}) cannot fast-forward to ${upstream} — local history has diverged. Refusing to build. Reconcile manually, then rebuild.`,
      )
    }

    const commitFull = await git(['rev-parse', 'HEAD'])
    const commit = await git(['rev-parse', '--short', 'HEAD'])
    return { branch, commit, commitFull, upstream }
  }

  restart(composeFile: string, service: string, mode: RestartMode, projectName?: string, buildSource?: string | null): Promise<void> {
    return this.mutating(() => this.runRestart(composeFile, service, mode, projectName, buildSource))
  }

  private async runRestart(composeFile: string, service: string, mode: RestartMode, projectName?: string, buildSource?: string | null): Promise<void> {
    const projArgs = projectName ? ['-p', projectName] : []

    // A compose file with the user-init service bind-mounts two files, which
    // have to exist before any container starts (ensureUserInitFiles). True
    // when one was missing and has been put back empty: user-init then has to
    // run before the agent, which only `up` makes it do.
    const userFilesWereMissing = ensureUserInitFilesForCompose(composeFile)

    // For modes that run `--build`, sync the local source to the code it's
    // supposed to build FIRST. Throws (fail loud) rather than shipping stale.
    //
    // PROVENANCE (drift visibility): the resolved commit is also passed through
    // to the build as HERMES_GIT_SHA. hermes-agent-mt's Dockerfile already
    // declares `ARG HERMES_GIT_SHA` and writes it to /opt/hermes/.hermes_build_sha,
    // but nothing here ever supplied the arg — so the file did not exist in ANY
    // running container and no running agent could say what code it was built
    // from. That is why 11 agents ran four-day-old code carrying the
    // tool-result-deletion bug for days with nothing anywhere saying "behind".
    // Without this arg lib/services/drift.ts can only ever report
    // `unknown-no-provenance`.
    const buildArgs: string[] = []
    if ((mode === 'rebuild' || mode === 'purge') && buildSource) {
      const synced = await this.syncBuildSource(buildSource)
      buildArgs.push('--build-arg', `HERMES_GIT_SHA=${synced.commitFull}`)
      // eslint-disable-next-line no-console
      console.log(
        `[rebuild] ${service}: building ${buildSource} @ ${synced.branch} ${synced.commit} (synced to ${synced.upstream})`,
      )
    }

    // A detached step changes container state after restart() has returned,
    // so each one drops the read snapshot when it exits.
    const detach = (args: string[]) => {
      const child = spawn('docker', args, { stdio: 'ignore', detached: true })
      child.on('exit', () => this.invalidateReads())
      child.unref()
      return child
    }

    // Fire-and-forget SEQUENCE: each step spawns only after the previous one
    // exits 0 (chained on the exit event — no shell, argv arrays throughout).
    // A failed step stops the chain: fail-stop beats fail-race.
    const chainDetached = (steps: string[][]) => {
      const runFrom = (i: number) => {
        const child = spawn('docker', steps[i], { stdio: 'ignore', detached: true })
        child.on('exit', (code) => {
          this.invalidateReads()
          if (code === 0 && i + 1 < steps.length) runFrom(i + 1)
        })
        child.unref()
      }
      runFrom(0)
    }

    // DATA SAFETY (#204 PR2): every mode that recreates MUST stop the service
    // synchronously-in-sequence BEFORE `up`. `up -d --force-recreate <svc>`
    // converges dependencies first: the one-shot state-init service (DB
    // migration / post-import self-heal) runs to completion while the OLD
    // container is still running — copying live WAL-mode SQLite files under an
    // active writer, then deleting the originals: the exact torn-copy
    // corruption class #204 exists to eliminate. Stopping first changes
    // nothing semantically (recreate destroys the container anyway) and makes
    // the init copy race-free. Do NOT "optimize" the stop away.
    const stopArgs = ['compose', ...projArgs, '-f', composeFile, 'stop', service]
    const upArgs = ['compose', ...projArgs, '-f', composeFile, 'up', '-d', '--force-recreate', service]

    switch (mode) {
      case 'quick': {
        // Plain restart: never (re)creates containers, so state-init does not
        // run — no stop needed. The one exception: user-init has to run again.
        if (userFilesWereMissing) chainDetached([stopArgs, upArgs])
        else detach(['compose', ...projArgs, '-f', composeFile, 'restart', service])
        break
      }
      case 'recreate': {
        // Recreate the container WITHOUT rebuilding the image — the correct
        // primitive for env_file changes (e.g. rotated API keys), which a plain
        // `restart` would not reload. Fast; no image build. Stop-first: see
        // the data-safety note above.
        chainDetached([stopArgs, upArgs])
        break
      }
      case 'rebuild': {
        // Build FIRST (cached), stop only after the build succeeds — the agent
        // keeps running during the build and the stop→up window stays small.
        // Fire-and-forget: Docker builds can exceed any reasonable timeout.
        chainDetached([
          ['compose', ...projArgs, '-f', composeFile, 'build', ...buildArgs, service],
          stopArgs,
          upArgs,
        ])
        break
      }
      case 'purge': {
        // Same as rebuild but --no-cache. Build → stop → up, each chained on
        // the previous step's clean exit.
        chainDetached([
          ['compose', ...projArgs, '-f', composeFile, 'build', '--no-cache', ...buildArgs, service],
          stopArgs,
          upArgs,
        ])
        break
      }
    }
  }

  async start(composeFile: string, service: string): Promise<void> {
    ensureUserInitFilesForCompose(composeFile)
    await this.mutating(() => execAsync('docker', ['compose', '-f', composeFile, 'up', '-d', service], 60000))
  }

  /**
   * Start a project's services if they are not running, NEVER recreating a
   * container that already exists (`up -d --no-recreate`). Used for the shared
   * VPN's gluetun: recreating it would leave every agent joined to its network
   * namespace without networking until each agent is recreated too.
   */
  async upNoRecreate(composeFile: string, projectName: string): Promise<void> {
    await this.mutating(() => execAsync('docker', ['compose', '-p', projectName, '-f', composeFile, 'up', '-d', '--no-recreate'], 120000))
  }

  /**
   * Wait (polling, without blocking the event loop) until a container reports Docker health
   * "healthy". False on timeout, or as soon as it is neither running nor
   * starting. Used before moving an agent into a VPN group's namespace, so an
   * agent is never recreated into a gluetun that has no working tunnel.
   */
  async waitHealthy(container: string, timeoutMs: number = 90000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    let notRunningSince: number | null = null
    while (Date.now() < deadline) {
      let out = ''
      try {
        out = (await execAsync('docker', ['inspect', container, '--format',
          '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.Running}}'], 10000)).trim()
      } catch {
        out = ''
      }
      const [health, running] = out.split('|')
      if (health === 'healthy' && running === 'true') return true
      // No container, or an image without a healthcheck: "healthy" can never
      // come, so do not burn the whole timeout.
      if (out === '' || health === 'none') return false
      // Not running past gluetun's start window = crash-looping (bad key).
      if (running !== 'true') {
        notRunningSince ??= Date.now()
        if (Date.now() - notRunningSince > 20000) return false
      } else {
        notRunningSince = null
      }
      await pause(2000)
    }
    return false
  }

  /**
   * Throw unless `compose` (text) validates with `docker compose config -q`.
   * Written to a temp file; `projectDir` makes relative paths resolve as they
   * will from the real location. Callers must not echo the error to clients:
   * compose can quote env_file lines in it.
   */
  validateCompose(compose: string, projectDir: string): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-compose-check-'))
    const tmp = path.join(dir, 'docker-compose.yml')
    try {
      fs.writeFileSync(tmp, compose, { mode: 0o600 })
      execFileSync('docker', ['compose', '--project-directory', projectDir, '-f', tmp, 'config', '-q'], {
        stdio: 'pipe',
        timeout: 30000,
      })
    } finally {
      removeTree(dir, { within: os.tmpdir() })
    }
  }

  async stop(composeFile: string, service: string, projectName?: string): Promise<void> {
    const projArgs = projectName ? ['-p', projectName] : []
    await this.mutating(() => execAsync('docker', ['compose', ...projArgs, '-f', composeFile, 'stop', service], 30000))
  }

  /**
   * Stop AND REMOVE a project's containers (networks too; volumes are NOT
   * touched — never pass -v here). Used by harness delete: `docker volume rm`
   * refuses while any container (even an exited one, e.g. state-init-<name>)
   * still references the volume, so delete must `down` rather than `stop`.
   */
  async down(composeFile: string, projectName?: string): Promise<void> {
    const projArgs = projectName ? ['-p', projectName] : []
    await this.mutating(() => execAsync('docker', ['compose', ...projArgs, '-f', composeFile, 'down'], 60000))
  }

  /** Remove a named volume. Rejects on failure (incl. "no such volume"). */
  async removeVolume(name: string): Promise<void> {
    await this.mutating(() => execAsync('docker', ['volume', 'rm', name], 30000))
  }

  /**
   * Run a one-shot throwaway container (docker run --rm) with the given
   * mounts, executing a /bin/sh script. Used by duplicate to cold-copy DB
   * files out of a STOPPED source's state volume (no writer → plain cp is
   * consistent). Argv array, no host shell.
   */
  async runOneShot(image: string, mounts: string[], shellScript: string, timeoutMs = 120000): Promise<void> {
    const volArgs = mounts.flatMap((m) => ['-v', m])
    await this.mutating(() => execAsync(
      'docker',
      ['run', '--rm', ...volArgs, '--entrypoint', '/bin/sh', image, '-c', shellScript],
      timeoutMs,
    ))
  }

  pullImage(image: string): Promise<{ ok: boolean; error?: string }> {
    return this.mutating(async () => {
      try {
        await execAsync('docker', ['pull', image], 300000)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Pull failed' }
      }
    })
  }

  /**
   * Wait up to `timeoutMs` for a just-started agent's gateway to answer, and
   * say where it got to. A container with a healthcheck is judged by Docker's
   * health, which comes from inside the container, where the gateway listens.
   * A container without one (an agent built from source or run from another
   * image, or a compose file written before the healthcheck existed) is asked
   * at `hostUrl`, through its published port, as before. A container that is missing or not running at the end of the
   * wait is 'stopped'. Polls without blocking the event loop.
   */
  async waitAgentHealth(container: string, hostUrl: string, timeoutMs: number = 30000): Promise<ContainerHealth | 'stopped'> {
    const deadline = Date.now() + timeoutMs
    let last: ContainerHealth | 'stopped' = 'starting'
    while (Date.now() < deadline) {
      const state = await this.inspectStateAsync(container)
      if (state?.running && state.health) {
        if (state.health !== 'starting') return state.health
        last = 'starting'
      } else if (state?.running) {
        try {
          await execAsync('curl', ['-sf', hostUrl], 5000)
          return 'healthy'
        } catch {
          last = 'starting'
        }
      } else {
        // Missing or stopped: it may still come up within the wait.
        last = 'stopped'
      }
      await pause(2000)
    }
    return last
  }

  /**
   * Low-level container state for canary checks after a recreate. Returns null
   * if the container doesn't exist (e.g. mid-recreate or never started).
   */
  inspectState(service: string): InspectedState | null {
    try {
      return parseInspectedState(execFileSync('docker', inspectStateArgs(service), { stdio: 'pipe', timeout: 5000 }).toString())
    } catch {
      return null
    }
  }

  /** inspectState without blocking the event loop. */
  private async inspectStateAsync(service: string): Promise<InspectedState | null> {
    try {
      return parseInspectedState(await execAsync('docker', inspectStateArgs(service), 5000))
    } catch {
      return null
    }
  }

  /**
   * Start and create times of several containers in one `docker inspect`.
   * A container that does not exist is left out; docker still prints the rest.
   */
  containerTimes(names: string[]): Record<string, { startedAt: string; createdAt: string }> {
    if (names.length === 0) return {}
    let out = ''
    try {
      out = execFileSync(
        'docker',
        ['inspect', '--format', '{{.Name}}|{{.State.StartedAt}}|{{.Created}}', '--', ...names],
        { stdio: 'pipe', timeout: 5000 },
      ).toString()
    } catch (err) {
      out = (err as { stdout?: Buffer | string }).stdout?.toString() ?? ''
    }
    const times: Record<string, { startedAt: string; createdAt: string }> = {}
    for (const line of out.split('\n')) {
      const [name, startedAt, createdAt] = line.trim().split('|')
      if (name && createdAt !== undefined) times[name.replace(/^\//, '')] = { startedAt, createdAt }
    }
    return times
  }

  /**
   * Run a command inside a running container (docker exec) and return stdout.
   *
   * ASYNC on purpose: the callers are the DB snapshot exporter and the
   * integrity transport for volume-migrated DBs — a multi-hundred-MB SQLite
   * backup/quick_check must not block the single pm2 fork's event loop the way
   * synchronous better-sqlite3 access did (issue #204: one agent's 287MB DB
   * blocked ~3.2s per check).
   *
   * argv array + no shell, per the security header at the top of this file.
   */
  async execInContainer(container: string, argv: string[], timeoutMs = 60000): Promise<string> {
    const { stdout } = await execFileAsync('docker', ['exec', container, ...argv], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout.toString()
  }

  /**
   * Filesystem changes made to a running container's writable layer since its
   * image was built (`docker diff`), as raw `<A|C|D> <path>` lines.
   *
   * Used by drift detection to spot a HOT-PATCHED container: someone
   * `docker cp`-ing a fixed file into a running agent makes it behave correctly
   * right up until the next `--force-recreate`, which silently reverts it. This
   * really happened here. A container with modified code under /opt/hermes has
   * no trustworthy provenance — the baked-in build SHA no longer describes what
   * it is actually running.
   *
   * ASYNC for the same reason as execInContainer: `docker diff` walks the
   * container's layer and must not block the single pm2 fork's event loop when
   * the whole fleet is swept. Returns [] on any failure (container gone,
   * daemon down) — callers treat "can't tell" as unknown, never as clean.
   */
  async diffContainer(container: string, timeoutMs = 15000): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync('docker', ['diff', container], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      })
      return stdout.toString().split('\n').filter((l) => l.trim() !== '')
    } catch {
      return []
    }
  }

  getLogs(composeFile: string, service: string, lines: number = 50): string {
    try {
      return execFileSync(
        'docker',
        ['compose', '-f', composeFile, 'logs', `--tail=${lines}`, service],
        { stdio: 'pipe', timeout: 10000 }
      ).toString()
    } catch {
      return ''
    }
  }
}
