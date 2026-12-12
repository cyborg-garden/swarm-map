// @vitest-environment node
//
// Sweep: the steps that can take seconds to minutes (image pull, compose
// up / build / stop / down, volume removal, one-shot containers, the
// build-source git sync, the health waits) never run a blocking child
// process. A blocking call there holds the single Node event loop, and every
// other request waits until it returns. docker-event-loop.test.ts proves the
// behaviour; this keeps a new blocking call out of those methods.
//
// A pattern match over method bodies, not a proof: a blocking call reached
// through a helper defined elsewhere is not seen.
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

const ROOT = path.resolve(__dirname, '../../..')
const BLOCKING = /\b(execSync|execFileSync|spawnSync|readSync)\s*\(|\bthis\.inspectState\s*\(/

/** The body of the class method `name` in `source`, braces matched. */
function methodBody(source: string, name: string): string {
  const head = new RegExp(`^  (?:private |protected |public )?(?:async )?${name}\\s*[(<]`, 'm').exec(source)
  if (!head) throw new Error(`method ${name} not found`)
  // The body opens with the first " {" that ends a line after the parameter
  // list's closing ")"; a "{" in a return type follows "<" or ": ".
  let i = source.indexOf('(', head.index)
  for (let parens = 0; i < source.length; i++) {
    if (source[i] === '(') parens++
    else if (source[i] === ')' && --parens === 0) break
  }
  const open = source.indexOf(' {\n', i) + 1
  let depth = 0
  for (let j = open; j < source.length; j++) {
    if (source[j] === '{') depth++
    else if (source[j] === '}' && --depth === 0) return source.slice(open, j + 1)
  }
  throw new Error(`method ${name}: unbalanced braces`)
}

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')

describe('no blocking child process on the long Docker paths', () => {
  const docker = read('lib/services/docker.ts')
  const DOCKER_METHODS = [
    'syncBuildSource', 'runSyncBuildSource', 'restart', 'runRestart', 'start', 'upNoRecreate', 'waitHealthy',
    'stop', 'down', 'removeVolume', 'runOneShot', 'pullImage', 'waitAgentHealth', 'mutating',
  ]
  it.each(DOCKER_METHODS)('DockerService.%s', (name) => {
    expect(methodBody(docker, name)).not.toMatch(BLOCKING)
  })

  const harness = read('lib/services/harness.ts')
  it.each(['restart', 'start', 'stop', 'remove', 'restartRunning', 'setAgentImage'])('HarnessService.%s', (name) => {
    expect(methodBody(harness, name)).not.toMatch(/\b(execSync|execFileSync|spawnSync)\s*\(/)
  })

  it('the deploy route imports no blocking child-process call', () => {
    const route = read('app/api/setup/deploy/route.ts')
    expect(route).not.toMatch(/\b(execSync|execFileSync|spawnSync)\b/)
  })

  it('control: the sweep reads whole method bodies', () => {
    expect(methodBody(harness, 'restart')).toContain('markRestarting(')
    expect(methodBody(harness, 'remove')).toContain('removeVolume(')
    expect(methodBody(docker, 'waitAgentHealth')).toContain('inspectStateAsync(')
  })

  it('control: the sweep sees a blocking call in a method that has one', () => {
    expect(methodBody(docker, 'inspectState')).toMatch(BLOCKING)
    expect(methodBody(docker, 'validateCompose')).toMatch(BLOCKING)
  })
})
