import '@testing-library/jest-dom/vitest'
import { afterAll } from 'vitest'

import fs from 'fs'
import os from 'os'
import path from 'path'

// Tests must never read or write this machine's real home directory. Agent
// folders live there (`~/.hermes`, `~/.hermes-<name>`), and on a machine that
// runs agents those are live and hold credentials. Every test file gets an
// empty scratch home: os.homedir() follows HOME (USERPROFILE on Windows), and
// so does every child process a test starts. This runs before the test file
// and the modules it imports are loaded, so a module that resolves the home
// directory at import time (lib/services/data-dir.ts) sees scratch too. A
// test that stubs os.homedir or sets HOME itself still gets its own value,
// and falls back to scratch when it restores.
// vitest.global-setup.ts checks the real home after the run.
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-test-home-'))
process.env.HOME = scratchHome
process.env.USERPROFILE = scratchHome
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
