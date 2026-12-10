// Runs once in vitest's main process, around the whole suite: proof that no
// test reached the real home directory.
//
// vitest.setup.ts gives every test file a scratch home, so an agent folder a
// test creates (`~/.hermes-<name>`) lands in scratch. This is the check on
// that: it lists the `.hermes*` entries of the real home before the first test
// and after the last, and fails the run when a new one has appeared.
//
// It reads directory entry names and modification times only. It never opens
// or lists a `.hermes*` folder: on a machine that runs agents those are live
// and hold credentials.
import fs from 'fs'
import os from 'os'
import path from 'path'

// Agent folders: `.hermes` and `.hermes-<name>`. Swarm Map's own data folder
// is not one, and a running Swarm Map may create it.
const AGENT_ENTRY = /^\.hermes(-(?!swarm-map$).+)?$/

/** The real home's `.hermes*` entries: name → modification time (ms). */
export function agentEntries(home: string): Map<string, number> {
  const found = new Map<string, number>()
  let names: string[]
  try {
    names = fs.readdirSync(home)
  } catch {
    return found
  }
  for (const name of names) {
    if (!AGENT_ENTRY.test(name)) continue
    try {
      found.set(name, fs.lstatSync(path.join(home, name)).mtimeMs)
    } catch {
      // Removed between the listing and the stat: nothing to record.
    }
  }
  return found
}

/**
 * What changed between two listings. `created` fails the run. `touched` does
 * not: a folder's modification time also moves when a running agent adds or
 * removes a file in it, which is not the suite's doing. A leak into a folder
 * that already exists is therefore not seen here; the scratch home is what
 * prevents it.
 */
export function compareAgentEntries(before: Map<string, number>, after: Map<string, number>) {
  const created = [...after.keys()].filter((name) => !before.has(name)).sort()
  const touched = [...after.keys()].filter((name) => before.has(name) && before.get(name) !== after.get(name)).sort()
  return { created, touched }
}

export default function setup() {
  // Only test workers get a scratch home, so here this is the real one.
  const realHome = os.homedir()
  // Lets a test assert that its own home is somewhere else.
  process.env.SWARM_MAP_TEST_REAL_HOME = realHome
  const before = agentEntries(realHome)

  return function teardown() {
    const { created } = compareAgentEntries(before, agentEntries(realHome))
    if (created.length > 0) {
      // vitest prints an error thrown here and still exits 0, so the exit
      // code is set by hand: a green run must mean a clean home.
      process.exitCode = 1
      throw new Error(
        `${created.map((n) => `~/${n}`).join(', ')} appeared in the real home directory during the test run. ` +
          'If no other program made it (a running Swarm Map adding an agent, say), a test did. ' +
          'Tests get a scratch home from vitest.setup.ts: find the test that left it ' +
          '(it unset HOME, or resolved the home directory some other way) and keep it in scratch.',
      )
    }
  }
}
