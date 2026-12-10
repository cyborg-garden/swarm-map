import { NextResponse } from 'next/server'
import path from 'path'
import os from 'os'
import fs from 'fs'
import { services } from '@/lib/services'
import { DATA_DIR } from '@/lib/services/data-dir'
import { fleetDrift } from '@/lib/services/drift'
import { cachedFleetDrift } from '@/lib/services/fleet-drift-cache'

// The two store files a sweep reads its inputs from: which agents exist, and
// where a local build comes from. A save of either starts a new sweep.
const INPUT_FILES = ['harnesses.json', 'settings.json']

function inputsKey(): string {
  return INPUT_FILES.map((name) => {
    try {
      const st = fs.statSync(path.join(DATA_DIR, name))
      return `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch {
      return 'none'
    }
  }).join('|')
}

// GET /api/fleet/drift — per-agent "is this running old code?" (read-only).
//
// DETECTION ONLY. There is deliberately no POST/apply here: the 2026-08-10
// failure was that nothing said "behind", not that nothing could rebuild.
// Rebuilds stay on the existing, explicitly-invoked restart path.
//
// One sweep is shared by every request for FLEET_DRIFT_TTL_MS, and requests
// that arrive while it runs wait for the same one. The shared sweep is dropped
// when Swarm Map changes container state (start, stop, recreate, rebuild and
// its build-source sync) and when harnesses.json or settings.json is saved. A
// change made outside Swarm Map, such as a commit in the build source, is in
// the response within the TTL, and on a badge within the TTL plus that tab's
// poll interval. A sweep that throws is not kept.
export async function GET() {
  try {
    return NextResponse.json(await cachedFleetDrift(inputsKey(), sweep))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'drift check failed'
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

async function sweep() {
  const settings = services.config.getSettings()
  const dataDir = (settings?.dataDir ?? '~/.hermes-swarm-map').replace(/^~/, os.homedir())
  const composeBaseDir = path.join(dataDir, 'compose')

  return fleetDrift({
    harnesses: services.harness.list(),
    composeBaseDir,
    // Only meaningful when the install builds locally; an image-only agent
    // has no local source to compare against and reports unknown.
    fallbackHermesDir: settings?.useLocalBuild ? settings?.hermesDir ?? null : null,
    deps: { docker: services.docker },
  })
}
