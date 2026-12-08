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

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join('/')
const routeFiles = () => sourceFiles(path.join(ROOT, 'app', 'api')).filter((f) => f.endsWith('route.ts'))

/** The text between a call's opening parenthesis (at `open`) and its match. */
function callArgs(text: string, open: number): string {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

// Service methods that write an audit entry, by the name routes reach them under.
const AUDITING_CALL = /services\.(keys|harness|doorAgents|cascades|signalPin|surfaceAdmins)\.(add|rotateValue|remove|resync|setAssignment|restart|restartRunning|start|stop|installPack|syncArtifacts|reapplyUseCaseTemplate|setAgentImage|duplicateOverlay|createOverlay|create|saveMemory|wipe|saveRules|save|edit|setPin|removePin|bulkSet|syncFromAllowlist|setAdmins|importFromDir|writeKeyToEnv)\(|assignBasePackageKeys\(/g

// The one route with no sign-in that audits: an agent reports a group invite.
const AGENT_ROUTE = 'app/api/harnesses/[id]/surfaces/[platform]/groups/[groupId]/route.ts'

describe('audit actors', () => {
  it('no source writes a fixed name as `who`, apart from the operator signing in', () => {
    const hits: string[] = []
    for (const file of [...sourceFiles(path.join(ROOT, 'app')), ...sourceFiles(path.join(ROOT, 'lib'))]) {
      fs.readFileSync(file, 'utf-8').split('\n').forEach((line, i) => {
        if (/\bwho:\s*['"`]/.test(line)) hits.push(`${rel(file)}:${i + 1}`)
      })
    }
    // The operator token signing in: there is no account to name.
    expect(hits.filter((h) => !h.startsWith('app/api/auth/login/route.ts:'))).toEqual([])
    expect(hits).toHaveLength(1)
  })

  it('every call from a route into an auditing service passes the actor', () => {
    const missing: string[] = []
    let seen = 0
    for (const file of routeFiles()) {
      const text = fs.readFileSync(file, 'utf-8')
      for (const match of text.matchAll(AUDITING_CALL)) {
        seen++
        const args = callArgs(text, match.index + match[0].length - 1)
        const line = text.slice(0, match.index).split('\n').length
        if (!/\bwho\b/.test(args)) missing.push(`${rel(file)}:${line}`)
      }
    }
    expect(missing).toEqual([])
    expect(seen).toBeGreaterThanOrEqual(50) // the pattern still finds the calls
  })

  it('a route names the signed-in person, and nothing a request can choose', () => {
    const wrong: string[] = []
    for (const file of routeFiles()) {
      if (rel(file).startsWith('app/api/auth/') || rel(file).startsWith('app/api/accounts/')) continue // lib/auth names the account itself
      fs.readFileSync(file, 'utf-8').split('\n').forEach((line, i) => {
        // `who: <expr>` and the shorthand `who,` both end up as the audit name.
        for (const m of line.matchAll(/\bwho:\s*(actorName\(request\)|[^,})\s]+)/g)) {
          const value = m[1].trim()
          const ok = rel(file) === AGENT_ROUTE ? value === 'AGENT_ACTOR' : value === 'actorName(request)' || value === 'who' || value === 'string'
          if (!ok) wrong.push(`${rel(file)}:${i + 1} ${value}`)
        }
        // Any other way of binding the name `who`: only from the signed-in identity.
        const binds = /\b(const|let|var)\s+who\b/.test(line) || /\b(const|let|var)\s*\{[^}]*\bwho\b[^}]*\}\s*=/.test(line)
        if (binds && !/const who = actorName\(request\)/.test(line) && !/searchParams/.test(line)) wrong.push(`${rel(file)}:${i + 1} ${line.trim()}`)
      })
    }
    expect(wrong).toEqual([])
  })

  it('a service never ignores the actor it was given', () => {
    const wrong: string[] = []
    for (const file of sourceFiles(path.join(ROOT, 'lib'))) {
      if (rel(file) === 'lib/services/audit.ts') continue
      fs.readFileSync(file, 'utf-8').split('\n').forEach((line, i) => {
        if (/^\s*import\b/.test(line)) return
        if (/\bSYSTEM_ACTOR\b/.test(line) && !/\b(opts|input)\.who \?\? SYSTEM_ACTOR\b/.test(line)) wrong.push(`${rel(file)}:${i + 1}`)
        // Under lib/services, `who` is the actor handed in, or the fixed name
        // of a path with no sign-in. Never another variable.
        if (!rel(file).startsWith('lib/services/')) return
        for (const m of line.matchAll(/\bwho:\s*([^,;})]+)/g)) {
          const value = m[1].trim()
          if (!/^((opts|input)\.who( \?\? SYSTEM_ACTOR)?|who|string|AGENT_ACTOR)$/.test(value)) wrong.push(`${rel(file)}:${i + 1} ${value}`)
        }
      })
    }
    expect(wrong).toEqual([])
  })
})
