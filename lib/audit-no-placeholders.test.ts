// @vitest-environment node
/**
 * The audit log must name who did a thing. 'admin' and 'api' were stand-ins
 * for a person the code did not know; nothing may write them as `who` again.
 * Real names come from actorName(request); background work says `scheduler`,
 * startup work says `system`.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

const ROOT = path.resolve(import.meta.dirname, '..')

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !full.includes(`${path.sep}__tests__${path.sep}`)) out.push(full)
  }
  return out
}

describe('audit actors', () => {
  it('no non-test source writes a placeholder as `who`', () => {
    const hits: string[] = []
    for (const file of [...sourceFiles(path.join(ROOT, 'app')), ...sourceFiles(path.join(ROOT, 'lib'))]) {
      fs.readFileSync(file, 'utf-8').split('\n').forEach((line, i) => {
        if (/who:\s*['"`](admin|api)['"`]/.test(line)) hits.push(`${path.relative(ROOT, file)}:${i + 1}`)
      })
    }
    expect(hits).toEqual([])
  })

  it('every route that calls an auditing service passes the actor on', () => {
    const calls = /services\.(keys|harness|doorAgents|cascades|signalPin)\.(add|rotateValue|remove|resync|setAssignment|restart|restartRunning|start|stop|installPack|syncArtifacts|reapplyUseCaseTemplate|setAgentImage|duplicateOverlay|createOverlay|create|saveMemory|wipe|saveRules|save|edit|setPin|removePin|bulkSet|syncFromAllowlist)\(/
    const missing: string[] = []
    for (const file of sourceFiles(path.join(ROOT, 'app', 'api')).filter((f) => f.endsWith('route.ts'))) {
      const text = fs.readFileSync(file, 'utf-8')
      if (calls.test(text) && !/actorName\(|identityFromHeaders\(/.test(text)) missing.push(path.relative(ROOT, file))
    }
    expect(missing).toEqual([])
  })
})
