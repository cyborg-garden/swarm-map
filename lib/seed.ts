import { Storage } from './services/storage'
import path from 'path'
import os from 'os'

const DATA_DIR = process.env.DATA_DIR
  ? process.env.DATA_DIR.replace('~', os.homedir())
  : path.join(os.homedir(), '.hermes-swarm-map')

const storage = new Storage(DATA_DIR)

// Default to pulling the published hermes-agent-mt image. hermesDir is only a
// hint for the opt-in local-build toggle; point it at hermes-agent-mt (not the
// retired hermes-swarm path) so it's correct if a dev enables local build.
storage.write('settings.json', {
  hermesDir: path.join(os.homedir(), 'Documents/GitHub/hermes-agent-mt'),
  dataDir: DATA_DIR,
  theme: 'light',
  composeFiles: [],
  onboarded: true,
  defaultImage: 'ghcr.io/cyborg-garden/hermes-agent-mt:latest',
  useLocalBuild: false,
})

// Harnesses are discovered live from Docker; harnesses.json only stores
// user-configured overlays (tier, platform, channel, etc.) that attach to a
// discovered container by id. Seed it empty so a fresh install shows a clean
// empty dashboard instead of 8 placeholder "bots" the user never created
// (which also read as orphan overlays with no live container behind them).
storage.write('harnesses.json', [])

// Tools, keys, surfaces, memory-scopes are discovered live — no seed data needed.
// tools.json, keys.json, surfaces.json, memory-scopes.json = user override stores only.

console.log(`Seed data written to ${DATA_DIR}`)
