import '@testing-library/jest-dom/vitest'
import { afterAll } from 'vitest'

import fs from 'fs'
import os from 'os'
import path from 'path'

// Tests must never read or write this machine's real home directory. Agent
// folders live there (`~/.hermes`, `~/.hermes-<name>`), and on a machine that
// runs agents those are live and hold credentials. Every test file gets an
// empty scratch home: os.homedir() follows HOME (USERPROFILE on Windows), and
// so does a child process that inherits the environment. This runs before the test file
// and the modules it imports are loaded, so a module that resolves the home
// directory at import time (lib/services/data-dir.ts) sees scratch too. A
// test that stubs os.homedir or sets HOME itself still gets its own value,
// and falls back to scratch when it restores.
// vitest.global-setup.ts checks the real home after the run.
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-test-home-'))
process.env.HOME = scratchHome
process.env.USERPROFILE = scratchHome
// A worker thread keeps the home it started with whatever its env says, so a
// pool that runs tests in threads would leave them in the real home. Stop
// before any test loads.
if (os.homedir() !== scratchHome) {
  throw new Error('Tests need a scratch home directory, and os.homedir() still answers the real one. Run vitest with the forks pool.')
}
// One scratch dir per test file, removed when that file is done. (An exit
// hook would not do: vitest's workers are stopped without one.)
afterAll(() => fs.rmSync(scratchHome, { recursive: true, force: true }))

// Swarm Map's own state gets the same treatment. Several services find
// harnesses.json through DATA_DIR (lib/services/data-dir.ts). Point it at an
// empty scratch directory unless a test file has chosen its own (in
// vi.hoisted, which runs later).
if (!process.env.DATA_DIR) {
  const scratchDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-test-data-'))
  process.env.DATA_DIR = scratchDataDir
  afterAll(() => fs.rmSync(scratchDataDir, { recursive: true, force: true }))
}
