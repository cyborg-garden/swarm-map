// @vitest-environment node
/**
 * lib/safe-remove.ts: the only recursive delete in lib/ and app/. Dangerous
 * paths are checked with checkRemovable, which deletes nothing, so this file
 * stays harmless when the guard is broken. removeTree is only ever called on
 * paths inside this file's own tmpDir.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { checkRemovable, emptyDir, isProtectedPath, removeTree, UnsafeRemoveError } from '../safe-remove'

let tmp: string
let home: string
let root: string

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safe-remove-')))
  home = path.join(tmp, 'home')
  root = path.join(tmp, 'root')
  fs.mkdirSync(home)
  fs.mkdirSync(root)
  vi.spyOn(os, 'homedir').mockReturnValue(home)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const refused = (target: string, allowed: Parameters<typeof checkRemovable>[1]) =>
  expect(() => checkRemovable(target, allowed)).toThrow(UnsafeRemoveError)

describe('never the disk root or a home folder', () => {
  it('marks / , the home folder and its parents as protected', () => {
    expect(isProtectedPath('/')).toBe(true)
    expect(isProtectedPath(home)).toBe(true)
    expect(isProtectedPath(path.dirname(home))).toBe(true)
    expect(isProtectedPath(path.join(home, '.hermes-x'))).toBe(false)
  })

  it('refuses them whatever root is allowed', () => {
    for (const target of ['/', home, path.dirname(home), tmp]) {
      refused(target, { within: '/' })
      refused(target, { within: root })
      refused(target, { agentDataDir: home })
    }
  })

  it('refuses the real home too, when HOME names another folder', () => {
    const real = os.userInfo().homedir
    expect(isProtectedPath(real)).toBe(true)
    refused(real, { within: path.dirname(real) })
  })

  it('refuses / and a home folder as the allowed root', () => {
    refused('/x', { within: '/' })
    refused(path.join(home, 'x'), { within: home })
  })
})

describe('{ within: root }', () => {
  it('refuses root itself, anything outside it, and relative paths', () => {
    refused(root, { within: root })
    refused('/c.yml', { within: root })
    refused('/x', { within: root })
    refused(path.join(root, '..', 'elsewhere'), { within: root })
    refused('relative/dir', { within: root })
    refused('', { within: root })
  })

  it('refuses a target that is a symlink, and one whose real path is outside root', () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(path.join(outside, 'sub'), { recursive: true })
    fs.symlinkSync(outside, path.join(root, 'link'))
    refused(path.join(root, 'link'), { within: root })
    refused(path.join(root, 'link', 'sub'), { within: root })
    expect(fs.existsSync(path.join(outside, 'sub'))).toBe(true)
  })

  it('deletes a folder inside root and answers false for one that is not there', () => {
    const dir = path.join(root, 'a', 'b')
    fs.mkdirSync(dir, { recursive: true })
    expect(removeTree(path.join(root, 'a'), { within: root })).toBe(true)
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    expect(removeTree(path.join(root, 'gone'), { within: root })).toBe(false)
    expect(fs.existsSync(root)).toBe(true)
  })

  it('emptyDir clears a folder and keeps it', () => {
    fs.mkdirSync(path.join(root, 'x'))
    fs.writeFileSync(path.join(root, 'y'), '')
    emptyDir(root)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('emptyDir of a folder that is a symlink removes only the link, not what it points at', () => {
    const victim = path.join(tmp, 'victim')
    fs.mkdirSync(path.join(victim, 'keep'), { recursive: true })
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'x')
    const planted = path.join(root, '.swarm-door')
    fs.symlinkSync(victim, planted)
    emptyDir(planted)
    expect(fs.readdirSync(victim).sort()).toEqual(['keep', 'keep.txt'])
    expect(fs.lstatSync(planted).isSymbolicLink()).toBe(false)
    expect(fs.readdirSync(planted)).toEqual([])
  })

  it('emptyDir unlinks a symlink inside the folder without following it, and carries on', () => {
    const victim = path.join(tmp, 'victim2')
    fs.mkdirSync(path.join(victim, 'keep'), { recursive: true })
    fs.symlinkSync(victim, path.join(root, 'a-link'))
    fs.symlinkSync('/', path.join(root, 'b-root-link'))
    fs.mkdirSync(path.join(root, 'c-real'))
    emptyDir(root)
    expect(fs.readdirSync(root)).toEqual([])
    expect(fs.existsSync(path.join(victim, 'keep'))).toBe(true)
  })
})

describe('{ agentDataDir: home }', () => {
  it('deletes ~/.hermes-<name>', () => {
    const dir = path.join(home, '.hermes-foo')
    fs.mkdirSync(dir)
    expect(removeTree(dir, { agentDataDir: home })).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('refuses ~/.hermes, Swarm Map\'s own folder, nested and other folders', () => {
    for (const target of [
      path.join(home, '.hermes'),
      path.join(home, '.hermes-swarm-map'),
      path.join(home, '.hermes-foo', 'sub'),
      path.join(home, 'Documents'),
      path.join(home, '.hermes-'),
      path.join(home, '.hermes-..'),
      path.join(tmp, '.hermes-foo'),
    ]) refused(target, { agentDataDir: home })
  })

  it('refuses ~/.hermes-<name> when it is a symlink', () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(home, '.hermes-foo'))
    refused(path.join(home, '.hermes-foo'), { agentDataDir: home })
    expect(fs.existsSync(outside)).toBe(true)
  })
})
