import type { FleetDrift } from './drift'

/**
 * How long one fleet drift sweep is shared. A sweep asks every running agent
 * for its build commit and its changed files, one after the other, and each
 * open tab asks for it every 60 seconds. The window is just under that poll
 * interval and is counted from when the sweep starts, so a tab's own next poll
 * always starts a new sweep; the polls of other tabs in between share it.
 *
 * A shared answer is up to this old when a tab receives it, and the tab shows
 * it until its next poll. So a change nothing here is told about, such as a
 * commit in the build source, reaches a badge at most the window plus one poll
 * interval after it happens (about 115 seconds), against one poll interval
 * with no sharing. Changes made through Swarm Map call invalidateFleetDrift.
 */
export const FLEET_DRIFT_TTL_MS = 55_000

let cache: { startedAt: number; key: string; data: FleetDrift } | null = null
let inflight: { key: string; id: number; promise: Promise<FleetDrift> } | null = null
let sweeps = 0
// Bumped by every invalidation, so a sweep that was already running when
// something changed is never kept as the answer.
let generation = 0

/**
 * Drop the shared sweep, so the next request runs a new one. DockerService
 * calls this wherever it drops its read snapshot: around every change to
 * container state, which includes the build-source sync a rebuild does, and
 * when each detached restart step exits.
 */
export function invalidateFleetDrift(): void {
  generation++
  cache = null
  inflight = null
}

/**
 * The fleet drift for `key`, from the shared sweep when one is fresh or under
 * way, otherwise from `compute`. `key` names the inputs a sweep read from disk;
 * an answer is only shared with requests that have the same key. A sweep that
 * throws is not kept: the next request runs it again.
 */
export function cachedFleetDrift(key: string, compute: () => Promise<FleetDrift>): Promise<FleetDrift> {
  const startedAt = Date.now()
  if (cache && cache.key === key) {
    const age = startedAt - cache.startedAt
    if (age >= 0 && age < FLEET_DRIFT_TTL_MS) return Promise.resolve(cache.data)
  }
  if (inflight && inflight.key === key) return inflight.promise

  const startedIn = generation
  const id = ++sweeps
  const promise = (async () => {
    try {
      const data = await compute()
      if (startedIn === generation && (!cache || cache.startedAt <= startedAt)) {
        cache = { startedAt, key, data }
      }
      return data
    } finally {
      if (inflight?.id === id) inflight = null
    }
  })()
  inflight = { key, id, promise }
  return promise
}
