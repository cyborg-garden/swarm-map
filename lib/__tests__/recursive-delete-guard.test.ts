// @vitest-environment node
/**
 * Two walls against another `rm -rf /` (11 Dec 2026):
 *
 *  1. The code in lib/ and app/ deletes a folder tree only through
 *     lib/safe-remove.ts. This scan fails on a new recursive rm, rmSync or
 *     rmdir anywhere else (tests excepted).
 *  2. vitest.delete-guard.ts refuses, in every test worker, a recursive delete
 *     outside the temp folder and this checkout. Checked here on a path that
 *     does not exist, so a broken guard still deletes nothing.
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import { rmSync as namedRmSync } from 'node:fs'
import { rm as promisesRm } from 'node:fs/promises'
import path from 'path'
import { randomBytes } from 'crypto'
import { testDeleteProblem } from '../../vitest.delete-guard'

const ROOT = path.resolve(__dirname, '../..')
const HELPER = 'lib/safe-remove.ts'
const SCANNED = /^(app|lib)\/.*\.(ts|tsx|js|mjs|cjs)$/
const TEST = /(^|\/)__tests__\/|\.test\.(ts|tsx|mjs|cjs|js)$/
const DELETE_CALL = /\b(rmSync|rmdirSync|rmdir|rm)\s*\(/
const RECURSIVE = /recursive\s*:\s*true/

function recursiveDeletes(file: string, text: string): string[] {
  const lines = text.split('\n')
  return lines.flatMap((line, i) => {
    if (!DELETE_CALL.test(line)) return []
    const span = `${line}\n${lines[i + 1] ?? ''}`
    return RECURSIVE.test(span) ? [`${file}:${i + 1}: ${line.trim().slice(0, 120)}`] : []
  })
}

function repoFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\0').filter(Boolean).filter((f) => fs.lstatSync(path.join(ROOT, f), { throwIfNoEntry: false })?.isFile() === true)
}

describe('recursive deletes in lib/ and app/ go through lib/safe-remove.ts', () => {
  const files = repoFiles().filter((f) => SCANNED.test(f) && !TEST.test(f))

  it('the scan sees the code it is meant to scan', () => {
    expect(files.length).toBeGreaterThan(200)
    for (const known of [HELPER, 'lib/services/harness.ts', 'lib/door/memory.ts', 'app/api/setup/deploy/route.ts']) expect(files).toContain(known)
  })

  it('the pattern catches a raw recursive delete', () => {
    expect(recursiveDeletes('x.ts', "fs.rmSync(path.dirname(f), { recursive: true, force: true })")).toHaveLength(1)
    expect(recursiveDeletes('x.ts', "await rm(dir, {\n  recursive: true })")).toHaveLength(1)
    expect(recursiveDeletes('x.ts', "fs.rmSync(file, { force: true })")).toHaveLength(0)
  })

  it('no file but the helper deletes recursively', () => {
    const hits = files.filter((f) => f !== HELPER).flatMap((f) => recursiveDeletes(f, fs.readFileSync(path.join(ROOT, f), 'utf-8')))
    expect(hits, 'use removeTree from lib/safe-remove.ts').toEqual([])
  })
})

describe('vitest.delete-guard.ts', () => {
  // At the top of the disk and never created: with the guard off, rm fails with ENOENT instead.
  const nowhere = path.join(path.parse(ROOT).root, `swarm-map-delete-guard-${randomBytes(6).toString('hex')}`)
  const refused = /vitest\.delete-guard\.ts/

  it('refuses a recursive delete outside the temp folder and this checkout', async () => {
    expect(() => fs.rmSync(nowhere, { recursive: true })).toThrow(refused)
    expect(() => namedRmSync(nowhere, { recursive: true })).toThrow(refused)
    await expect(promisesRm(nowhere, { recursive: true })).rejects.toThrow(refused)
    await expect(fs.promises.rm(nowhere, { recursive: true })).rejects.toThrow(refused)
  })

  it('answers without deleting: the checkout itself and its .git are refused, a folder inside it is not', () => {
    expect(testDeleteProblem(ROOT)).toMatch(refused)
    expect(testDeleteProblem(path.join(ROOT, '.git'))).toMatch(refused)
    expect(testDeleteProblem(path.join(ROOT, '.git', 'objects'))).toMatch(refused)
    expect(testDeleteProblem('/')).toMatch(refused)
    expect(testDeleteProblem(path.join(ROOT, 'lib', 'some-scratch'))).toBeUndefined()
  })
})
