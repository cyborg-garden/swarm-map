// @vitest-environment node
//
// What an agent on Colibri keeps between runs: the grant and its key in two
// secret files, the cursor in the state folder, and the two commands that get
// and end the grant. The only servers here are ones this file starts on
// 127.0.0.1, on ports the system picks, and stops. Every file is in a folder
// made for the test and removed after.
import { spawnSync } from 'node:child_process'
import { chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toRoom } from '../../../core/normalise.ts'
import { consentClientId, consentScope, unnamedScopeClientId } from '../../../door/connectors/colibri-consent.ts'
import { MEMBER, type ColibriCursor } from '../../../door/connectors/colibri.ts'
import { createSanitizer } from '../../../door/sanitizer.ts'
import { answerJson, browse, FAKE_AGENT, FAKE_ROOM, startConsentServer, type ConsentServer } from '../../../door/testing/fake-consent-server.ts'
import { consentCommand, createCursorStore, cursorFile, DPOP_FILE_ENV, GRANT_FILE_ENV, lockGrant, openGrantStore, readDpopKey, revokeCommand, storedClientId, storedGrantProblem, writeNew } from '../colibri.ts'
import { secretFileProblem, secretFolderProblem } from '../secrets.ts'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..', '..')
const OLD = 'GRANT-FAKE-OLD-0001'
const NEW = 'GRANT-FAKE-NEW-0002'
// A made-up key of the right shape. No grant is bound to it.
const FAKE_JWK = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43), d: 'd'.repeat(43) })

let dir = ''
let env: Record<string, string> = {}
const worlds: ConsentServer[] = []
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-grant-'))
  env = { [GRANT_FILE_ENV]: path.join(dir, 'grant'), [DPOP_FILE_ENV]: path.join(dir, 'dpop.jwk') }
})
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close()
  rmSync(dir, { recursive: true, force: true })
})
const put = (name: string, text: string, mode = 0o600): void => { writeFileSync(env[name], text, { mode }); chmodSync(env[name], mode) }
const stored = (): void => { put(GRANT_FILE_ENV, `${OLD}\n`); put(DPOP_FILE_ENV, `${FAKE_JWK}\n`) }
const modeOf = (file: string): number => statSync(file).mode & 0o777
const lockFile = (): string => `${env[GRANT_FILE_ENV]}.lock`
const thrown = async (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('it went through') }, (e: Error) => e)
/** The pid of a process that has ended. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid

describe('the Colibri grant store', () => {
  it('reads the grant, and puts a new one in its place in a file only this user can read, leaving the key file alone', () => {
    stored()
    const keyBefore = statSync(env[DPOP_FILE_ENV])
    const store = openGrantStore({ env, repoRoot: REPO })
    try {
      expect(store.read()).toBe(OLD)
      store.rotate(NEW)
      expect(store.read()).toBe(NEW)
      expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${NEW}\n`)
      expect([modeOf(env[GRANT_FILE_ENV]), modeOf(lockFile())]).toEqual([0o600, 0o600])
      expect(secretFileProblem(GRANT_FILE_ENV, env, REPO)).toBeUndefined()
      // The key is written once, at consent: a rotation neither rewrites nor touches it.
      const keyAfter = statSync(env[DPOP_FILE_ENV])
      expect([readFileSync(env[DPOP_FILE_ENV], 'utf8'), keyAfter.mtimeMs, keyAfter.ino]).toEqual([`${FAKE_JWK}\n`, keyBefore.mtimeMs, keyBefore.ino])
      // Nothing is left beside the two files but the lock.
      expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant', 'grant.lock'])
    } finally { store.close() }
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
  })

  it('will not open a grant file others can read, one that is missing, or one inside the repo', () => {
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(`${GRANT_FILE_ENV} points at a file that is not there`)
    put(GRANT_FILE_ENV, `${OLD}\n`, 0o644)
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(`${GRANT_FILE_ENV} points at a file others can read. Run: chmod 600 on it`)
    expect(() => openGrantStore({ env: {}, repoRoot: REPO })).toThrow(`${GRANT_FILE_ENV} is not set`)
    chmodSync(env[GRANT_FILE_ENV], 0o600)
    expect(() => openGrantStore({ env, repoRoot: dir })).toThrow(`${GRANT_FILE_ENV} points inside the repo. Keep the secret outside it`)
    // None of those took the lock.
    expect(existsSync(lockFile())).toBe(false)
  })

  it('stores nothing that is not one secret on one line, and keeps the old grant', () => {
    stored()
    const store = openGrantStore({ env, repoRoot: REPO })
    try {
      for (const bad of ['', 'short', 'two\nlines-of-grant', 'a grant with spaces']) expect(() => store.rotate(bad)).toThrow('colibri: the new grant is not one secret on one line, and was not stored')
      expect(store.read()).toBe(OLD)
    } finally { store.close() }
  })

  it('a crash between the temp file and the rename leaves the old grant whole, and the next start clears up after it', () => {
    stored()
    // A process that is killed at the moment it would move the new grant into place.
    const script = `
      import fs from 'node:fs'
      const real = fs.renameSync
      fs.renameSync = (from, to) => {
        if (String(to) === process.env.${GRANT_FILE_ENV}) { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0) }
        return real(from, to)
      }
      const { openGrantStore } = await import(process.env.STORE_MODULE)
      openGrantStore({ env: process.env, repoRoot: process.env.REPO_DIR }).rotate('${NEW}')
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env, STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts'), REPO_DIR: REPO } as unknown as NodeJS.ProcessEnv,
    })
    expect([child.signal, child.stderr]).toEqual(['SIGKILL', ''])
    // The old grant is whole. The new one sits in a temp file beside it, and the dead process's lock is still there.
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
    const left = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    expect(left.length).toBe(1)
    expect(readFileSync(path.join(dir, left[0]), 'utf8')).toBe(`${NEW}\n`)
    expect(modeOf(path.join(dir, left[0]))).toBe(0o600)
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${child.pid}\n`)

    const lines: string[] = []
    const store = openGrantStore({ env, repoRoot: REPO, log: (l) => lines.push(l) })
    try {
      expect(store.read()).toBe(OLD)
      expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant', 'grant.lock'])
      expect(lines).toEqual(['colibri: removed 1 unfinished write(s) of the grant file; the grant in the file is the one in use'])
    } finally { store.close() }
  })

  it('a write that fails leaves the old grant and no temp file', () => {
    stored()
    const store = openGrantStore({ env, repoRoot: REPO })
    try {
      // The folder cannot be written to, so the temp file cannot be made.
      chmodSync(dir, 0o500)
      expect(() => store.rotate(NEW)).toThrow()
      chmodSync(dir, 0o700)
      expect(store.read()).toBe(OLD)
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally { chmodSync(dir, 0o700); store.close() }
  })

  it('is refused to a second process while a live one holds the lock, and says which', () => {
    stored()
    // The process that runs these tests is alive, and is not this one.
    writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(`the Colibri grant is in use by another process (pid ${process.ppid}). A grant is good for one sign-in, so two processes cannot share it.`)
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.ppid}\n`)
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
  })

  it('is refused to a second holder in the same process, and free again once the first lets go', () => {
    stored()
    const first = openGrantStore({ env, repoRoot: REPO })
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\n`)
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow('the Colibri grant is already in use by this process')
    first.close()
    expect(existsSync(lockFile())).toBe(false)
    openGrantStore({ env, repoRoot: REPO }).close()
  })

  it('takes over a lock left by a process that is gone', () => {
    stored()
    // A process that has ended, and an earlier process that had this one's number.
    for (const leftBehind of [`${deadPid()}\n`, `${deadPid()}`, `${process.pid}\n`]) {
      writeFileSync(lockFile(), leftBehind, { mode: 0o600 })
      const store = openGrantStore({ env, repoRoot: REPO })
      expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\n`)
      expect(modeOf(lockFile())).toBe(0o600)
      store.close()
      expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
    }
  })

  it('takes a lock that is empty or names no process to be held, and says how to clear it by hand', () => {
    stored()
    // An empty lock is what a holder between making its lock and writing its pid would look like.
    for (const unreadable of ['', '\n', 'not a pid\n', '0\n', '-1\n', '12 34\n', `${deadPid()} and more\n`]) {
      writeFileSync(lockFile(), unreadable, { mode: 0o600 })
      expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(`the lock beside the Colibri grant does not name a process, so it cannot be told whether one is using the grant. If no agent is running, remove ${lockFile()} and run this again`)
      expect(readFileSync(lockFile(), 'utf8')).toBe(unreadable)
    }
    // A link where the lock should be is not followed, and is not taken over.
    rmSync(lockFile())
    writeFileSync(path.join(dir, 'elsewhere'), `${deadPid()}\n`)
    symlinkSync(path.join(dir, 'elsewhere'), lockFile())
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow('the lock beside the Colibri grant does not name a process')
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('makes its lock whole: there is no moment at which the lock is there without a pid in it', () => {
    stored()
    // The lock is made by linking a finished file to its name. Every look at it while it is being made sees the pid or nothing.
    const script = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const seen = []
      const look = () => { try { seen.push(fs.readFileSync(process.env.LOCK_FILE, 'utf8')) } catch { seen.push(null) } }
      for (const name of ['openSync', 'writeSync', 'fsyncSync', 'closeSync', 'linkSync', 'unlinkSync']) {
        const real = fs[name]
        fs[name] = (...args) => { look(); const r = real(...args); look(); return r }
      }
      syncBuiltinESMExports()
      const { lockGrant } = await import(process.env.STORE_MODULE)
      lockGrant(process.env.${GRANT_FILE_ENV})
      console.log(JSON.stringify([...new Set(seen)]))
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env, LOCK_FILE: lockFile(), STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts') } as unknown as NodeJS.ProcessEnv,
    })
    expect(child.stderr).toBe('')
    expect(JSON.parse(child.stdout)).toEqual([null, `${child.pid}\n`])
  })

  it('looks at its lock again once it has it: a lock that another process took in that moment is not used', () => {
    stored()
    writeFileSync(lockFile(), `${deadPid()}\n`, { mode: 0o600 })
    // Another process puts its own pid in the lock the moment this one has cleared the stale lock and made its own.
    const script = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const real = fs.linkSync
      fs.linkSync = (from, to) => { real(from, to); if (String(to) === process.env.LOCK_FILE) fs.writeFileSync(to, process.ppid + '\\n') }
      syncBuiltinESMExports()
      const { openGrantStore } = await import(process.env.STORE_MODULE)
      try { openGrantStore({ env: process.env, repoRoot: process.env.REPO_DIR }); console.log('opened') } catch (err) { console.log(err.message) }
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env, LOCK_FILE: lockFile(), STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts'), REPO_DIR: REPO } as unknown as NodeJS.ProcessEnv,
    })
    expect([child.stderr, child.stdout.trim()]).toEqual(['', 'the lock beside the Colibri grant is no longer this process\'s: another process has taken the grant. This one does not use it'])
    // The other process's lock is left as it is.
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\n`)
  })

  it('does not hand the grant out to be used once its lock is another process\'s', () => {
    stored()
    const store = openGrantStore({ env, repoRoot: REPO })
    expect(store.read()).toBe(OLD)
    writeFileSync(lockFile(), `${process.ppid}\n`)
    expect(() => store.read()).toThrow('the lock beside the Colibri grant is no longer this process\'s: another process has taken the grant. This one does not use it')
    rmSync(lockFile())
    expect(() => store.read()).toThrow('the lock beside the Colibri grant is no longer this process\'s')
    // Letting go leaves the other process's lock alone.
    writeFileSync(lockFile(), `${process.ppid}\n`)
    store.close()
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.ppid}\n`)
  })

  it('leaves a stale lock to the one process that is clearing it', () => {
    stored()
    const stale = `${deadPid()}\n`
    writeFileSync(lockFile(), stale, { mode: 0o600 })
    writeFileSync(`${lockFile()}.takeover`, `${process.ppid}\n`, { mode: 0o600 })
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(`another process is clearing a lock left beside the Colibri grant. Run this again; if it says the same and no agent is running, remove ${lockFile()}.takeover`)
    expect([readFileSync(lockFile(), 'utf8'), readFileSync(`${lockFile()}.takeover`, 'utf8')]).toEqual([stale, `${process.ppid}\n`])
  })

  it('writes through no link left at a name it might use', () => {
    stored()
    const victim = path.join(dir, 'victim')
    writeFileSync(victim, 'untouched')
    // The names an earlier way of writing would have used: the pid makes them guessable.
    symlinkSync(victim, `${lockFile()}.${process.pid}.tmp`)
    symlinkSync(victim, `${cursorFile(dir)}.${process.pid}.tmp`)
    writeFileSync(lockFile(), `${deadPid()}\n`, { mode: 0o600 })
    const store = openGrantStore({ env, repoRoot: REPO })
    store.rotate(NEW)
    store.close()
    createCursorStore(dir).save({ space: FAKE_ROOM, revs: {}, known: [], reactions: [] })
    expect(readFileSync(victim, 'utf8')).toBe('untouched')
    expect(statSync(cursorFile(dir)).isFile()).toBe(true)
  })

  it('will not keep a secret in a folder that others can write to', async () => {
    stored()
    for (const mode of [0o770, 0o707, 0o777, 0o720]) {
      chmodSync(dir, mode)
      const message = `${GRANT_FILE_ENV} points into a folder others can write to. Keep the file in a folder of your own. Run: chmod 700 on the folder`
      expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(message)
      for (const run of [() => consentCommand({ colibri: { space: FAKE_ROOM, did: FAKE_AGENT }, env, repoRoot: REPO, say: () => {}, replace: true }), () => revokeCommand({ colibri: { space: FAKE_ROOM, did: FAKE_AGENT }, env, repoRoot: REPO, say: () => {} }), () => revokeCommand({ colibri: { space: FAKE_ROOM, did: FAKE_AGENT }, env, repoRoot: REPO, say: () => {}, local: true })]) {
        expect((await thrown(run())).message).toBe(message)
      }
    }
    chmodSync(dir, 0o700)
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
    // A folder others can only read is fine.
    chmodSync(dir, 0o755)
    openGrantStore({ env, repoRoot: REPO }).close()
    chmodSync(dir, 0o700)
  })

  it('will not keep a secret in a folder owned by someone else', () => {
    if (typeof process.getuid !== 'function' || process.getuid() === 0) return
    // A folder of the system's own: nobody else can write to it, and it is not this user's. Nothing is written there.
    const elsewhere = { [GRANT_FILE_ENV]: '/usr/grant-fake' }
    expect(secretFolderProblem(GRANT_FILE_ENV, elsewhere)).toBe(`${GRANT_FILE_ENV} points into a folder owned by someone else`)
    expect(() => openGrantStore({ env: elsewhere, repoRoot: REPO })).toThrow(`${GRANT_FILE_ENV} points into a folder owned by someone else`)
  })

  it('will not keep a secret in a folder that is reached through a link, however the path is written', async () => {
    stored()
    const link = path.join(os.tmpdir(), `smlab-colibri-link-${process.pid}`)
    symlinkSync(dir, link)
    try {
      const linked = `${GRANT_FILE_ENV} points into a folder that is a link or not a folder. Point it into the folder itself`
      const dotted = `${GRANT_FILE_ENV} must name the file plainly, with no ., .. or doubled / in the path`
      mkdirSync(path.join(dir, 'own'), { mode: 0o700 })
      symlinkSync(dir, path.join(dir, 'own', 'link'))
      // `own/link/../grant` is written beside the link's target, which `own` says nothing about.
      for (const [written, message] of [[path.join(link, 'grant'), linked], [`${link}//grant`, dotted], [`${link}/./grant`, dotted], [`${link}/x/../grant`, dotted], [`${dir}/own/link/../grant`, dotted], [`${dir}/./grant`, dotted]]) {
        const through = { ...env, [GRANT_FILE_ENV]: written }
        expect([written, secretFolderProblem(GRANT_FILE_ENV, through)]).toEqual([written, message])
        expect(() => openGrantStore({ env: through, repoRoot: REPO })).toThrow(message)
        expect((await thrown(revokeCommand({ colibri: { space: FAKE_ROOM, did: FAKE_AGENT }, env: through, repoRoot: REPO, say: () => {}, local: true }))).message).toBe(message)
      }
      expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant', 'own'])
      // The folder itself, named plainly, is taken.
      expect(secretFolderProblem(GRANT_FILE_ENV, env)).toBeUndefined()
    } finally { rmSync(link) }
  })

  it('makes every temp file new and follows no link to make it', () => {
    stored()
    // Every file opened to be written, with the flags it was opened with.
    const script = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const opened = []
      const real = fs.openSync
      const writes = (flags) => typeof flags === 'string' ? flags !== 'r' : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0
      fs.openSync = (file, flags, ...rest) => { if (writes(flags)) opened.push([String(file), flags]); return real(file, flags, ...rest) }
      syncBuiltinESMExports()
      const { openGrantStore, createCursorStore } = await import(process.env.STORE_MODULE)
      const store = openGrantStore({ env: process.env, repoRoot: process.env.REPO_DIR })
      store.rotate('${NEW}')
      store.close()
      createCursorStore(process.env.STATE_DIR).save({ space: 'at:space/x', revs: {}, known: [], reactions: [] })
      console.log(JSON.stringify(opened))
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env, STATE_DIR: dir, STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts'), REPO_DIR: REPO } as unknown as NodeJS.ProcessEnv,
    })
    expect(child.stderr).toBe('')
    const opened = JSON.parse(child.stdout) as [string, number | string][]
    const { O_CREAT, O_EXCL, O_NOFOLLOW } = fsConstants
    // The lock's text, the grant and the cursor: three temp files, and nothing else is opened to be written.
    expect(opened.map(([file]) => path.basename(file).replace(/[0-9a-f]{12,16}/, 'RANDOM')).sort()).toEqual(['.grant.RANDOM.tmp', 'colibri-cursor.json.RANDOM.tmp', 'grant.lock.RANDOM.tmp'])
    for (const [file, flags] of opened) {
      // 'wx' is O_CREAT | O_EXCL, and O_EXCL fails on a link rather than following it.
      const made = flags === 'wx' ? O_CREAT | O_EXCL | O_NOFOLLOW : flags
      expect([file, typeof made === 'number' && (made & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL)]).toEqual([file, true])
      if (flags !== 'wx') expect([file, ((flags as number) & O_NOFOLLOW) === O_NOFOLLOW]).toEqual([file, true])
    }
    // A file, or a link to one, already at the name is not written through.
    const victim = path.join(dir, 'victim')
    writeFileSync(victim, 'untouched')
    symlinkSync(victim, path.join(dir, 'a-link'))
    expect(() => writeNew(path.join(dir, 'a-link'), 'x')).toThrow(/EEXIST/)
    expect(() => writeNew(victim, 'x')).toThrow(/EEXIST/)
    expect(readFileSync(victim, 'utf8')).toBe('untouched')
  })

  it('looks at a stale lock a second time before clearing it: one that a live process took meanwhile is kept', () => {
    stored()
    writeFileSync(lockFile(), `${deadPid()}\n`, { mode: 0o600 })
    // A live process takes the stale lock's place the moment this one has the right to clear it.
    const script = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const real = fs.linkSync
      fs.linkSync = (from, to) => { real(from, to); if (String(to) === process.env.LOCK_FILE + '.takeover') fs.writeFileSync(process.env.LOCK_FILE, process.ppid + '\\n') }
      syncBuiltinESMExports()
      const { openGrantStore } = await import(process.env.STORE_MODULE)
      try { openGrantStore({ env: process.env, repoRoot: process.env.REPO_DIR }); console.log('opened') } catch (err) { console.log(err.message) }
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env, LOCK_FILE: lockFile(), STORE_MODULE: path.resolve(import.meta.dirname, '..', 'colibri.ts'), REPO_DIR: REPO } as unknown as NodeJS.ProcessEnv,
    })
    expect([child.stderr, child.stdout.trim()]).toEqual(['', `the Colibri grant is in use by another process (pid ${process.pid}). A grant is good for one sign-in, so two processes cannot share it. Stop that one first; if it is not an agent, remove ${lockFile()}`])
    // The live process's lock is left, and the right to clear is given up.
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant', 'grant.lock'])
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\n`)
  })

  it('clears up what a crash left of a lock being made: its own number\'s and a dead process\'s, never a live one\'s', () => {
    stored()
    const tmp = (name: string, pid: number | string): string => { const f = `${lockFile()}.${name}.tmp`; writeFileSync(f, `${pid}\n`, { mode: 0o600 }); return path.basename(f) }
    const own = tmp('aaaaaaaaaaaaaaaa', process.pid)
    const dead = tmp('bbbbbbbbbbbbbbbb', deadPid())
    const live = tmp('cccccccccccccccc', process.ppid)
    const odd = tmp('dddddddddddddddd', 'not a pid')
    const lock = lockGrant(env[GRANT_FILE_ENV])
    try {
      const left = readdirSync(dir)
      expect([left.includes(own), left.includes(dead), left.includes(live), left.includes(odd)]).toEqual([false, false, true, true])
    } finally { lock.release() }
  })

  it('lets go only of a lock that is its own', () => {
    stored()
    const lock = lockGrant(env[GRANT_FILE_ENV])
    writeFileSync(lockFile(), `${process.ppid}\n`)
    lock.release()
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.ppid}\n`)
  })

  it('a rotated grant is redacted from every log line from then on', () => {
    stored()
    const sanitizer = createSanitizer()
    const ctx = { posture: 'team' as const, room: toRoom('r-general') }
    const lines: string[] = []
    const log = (line: string): void => { lines.push(sanitizer.run('outbound', line, ctx).text) }
    const store = openGrantStore({ env, repoRoot: REPO, hold: (s) => sanitizer.hold(s), log })
    const third = 'GRANT-FAKE-THIRD-0003'
    try {
      // Before the store has seen it, the sanitizer does not know the grant.
      expect(sanitizer.run('outbound', NEW, ctx).text).toBe(NEW)
      log(`signing in with ${store.read()}`)
      store.rotate(NEW)
      log(`the server sent ${NEW} in place of ${OLD}`)
      // A grant that could not be stored is a secret all the same.
      chmodSync(dir, 0o500)
      expect(() => store.rotate(third)).toThrow()
      chmodSync(dir, 0o700)
      log(`could not store ${third}`)
    } finally { chmodSync(dir, 0o700); store.close() }
    expect(lines).toEqual([
      'signing in with [redacted:held-secret]',
      'colibri: the grant was replaced by the one the last sign-in brought',
      'the server sent [redacted:held-secret] in place of [redacted:held-secret]',
      'could not store [redacted:held-secret]',
    ])
    for (const secret of [OLD, NEW, third]) expect(lines.join('\n')).not.toContain(secret)
  })

  it('reads the key the grant is bound to, and takes nothing else for one', () => {
    stored()
    expect(readDpopKey(env, REPO)).toMatchObject({ kty: 'EC', crv: 'P-256' })
    for (const bad of ['not-json-at-all', JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) }), JSON.stringify({ kty: 'RSA', d: 'd'.repeat(43) })]) {
      put(DPOP_FILE_ENV, `${bad}\n`)
      const err = (() => { try { readDpopKey(env, REPO); return new Error('it was read') } catch (e) { return e as Error } })()
      expect(err.message).toBe(`${DPOP_FILE_ENV} points at a file that does not hold a P-256 key`)
    }
  })
})

describe('the Colibri cursor store', () => {
  const cursor: ColibriCursor = { v: 3, space: FAKE_ROOM, revs: { [FAKE_AGENT]: '3lbz' }, known: [[`${FAKE_ROOM}/${FAKE_AGENT}/social.colibri.beta.message/3lby`, 'bafy-made-up']], reactions: [], seenAt: 1 }

  it('a missing file is no cursor, with one line that says so', () => {
    const lines: string[] = []
    expect(createCursorStore(dir, (l) => lines.push(l)).load()).toBeUndefined()
    expect(lines).toEqual(['colibri: no cursor is stored; starting as on a first connect'])
  })

  it('a file that is not a cursor is no cursor, with one line that says so, and is replaced by the next save', () => {
    for (const corrupt of ['', '{"space":', 'null', '[]', '{"space":"x"}', JSON.stringify({ ...cursor, known: 'none' })]) {
      writeFileSync(cursorFile(dir), corrupt)
      const lines: string[] = []
      const store = createCursorStore(dir, (l) => lines.push(l))
      expect(store.load()).toBeUndefined()
      expect(lines).toEqual(['colibri: the stored cursor could not be read; starting as on a first connect'])
      store.save(cursor)
      expect(store.load()).toEqual(cursor)
    }
  })

  it('hands back what was saved, written beside the file and moved into place', () => {
    const lines: string[] = []
    const store = createCursorStore(dir, (l) => lines.push(l))
    store.save(cursor)
    expect(store.load()).toEqual(cursor)
    store.save({ ...cursor, seenAt: 2 })
    expect(createCursorStore(dir).load()).toEqual({ ...cursor, seenAt: 2 })
    expect(readdirSync(dir)).toEqual(['colibri-cursor.json'])
    expect(modeOf(cursorFile(dir))).toBe(0o600)
    expect(lines).toEqual([])
  })
})

describe('the consent and revoke commands', () => {
  async function world(): Promise<ConsentServer> { const w = await startConsentServer(); worlds.push(w); return w }
  /** The command against `w`, where the person says yes the moment the address is shown. */
  const command = (w: ConsentServer, said: string[] = [], over?: Record<string, string | null>) => ({
    colibri: { space: FAKE_ROOM, did: FAKE_AGENT, plcUrl: w.base }, env, repoRoot: REPO, net: { allowLoopbackHttp: true, waitMs: 2000 },
    say: (line: string): void => {
      said.push(line)
      if (line.trim().startsWith(`${w.base}/oauth/authorize`)) void browse(w.approve(line.trim(), over)).catch(() => {})
    },
  })
  const noFiles = (): void => { expect(readdirSync(dir)).toEqual([]) }

  it('consent stores the grant and its key, each on one line in a file only this user can read', async () => {
    const w = await world()
    const said: string[] = []
    await consentCommand(command(w, said))
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[0]}\n`)
    expect([modeOf(env[GRANT_FILE_ENV]), modeOf(env[DPOP_FILE_ENV])]).toEqual([0o600, 0o600])
    expect([secretFileProblem(GRANT_FILE_ENV, env, REPO), secretFileProblem(DPOP_FILE_ENV, env, REPO)]).toEqual([undefined, undefined])
    expect(readDpopKey(env, REPO)).toMatchObject({ kty: 'EC', crv: 'P-256' })
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
    expect(w.pushed[0]).toMatchObject({ scope: consentScope(FAKE_ROOM), client_id: consentClientId(FAKE_ROOM) })
    // What is said names the two files by their variables, and holds no secret.
    expect(said[said.length - 1]).toBe(`The grant is stored (${GRANT_FILE_ENV}), and the key it is bound to (${DPOP_FILE_ENV}). The agent signs in with them at its next start.`)
    for (const secret of [w.issued[0], String(readDpopKey(env, REPO).d)]) expect(said.join('\n')).not.toContain(secret)
    // The stored grant and key are the ones a later revoke ends it with.
    await revokeCommand(command(w))
    expect(w.revoked).toEqual(w.issued)
  })

  it('consent --paste reads the address the browser was sent back to, and stores the same', async () => {
    const w = await world()
    let back = ''
    const said: string[] = []
    await consentCommand({ ...command(w), say: (line) => { said.push(line); if (line.trim().startsWith(`${w.base}/oauth/authorize`)) back = w.approve(line.trim()) }, paste: async () => back })
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[0]}\n`)
    expect(said.join('\n')).toContain('Paste that whole address here.')
  })

  it('consent writes nothing, and ends what was issued, when the answer is for another account or wider than the room', async () => {
    for (const [tokenAnswer, why] of [
      [{ sub: 'did:plc:alcealcealcealcealcealce' }, 'consent was given by another account than the agent\'s'],
      [{ scope: `${consentScope(FAKE_ROOM)} transition:generic` }, 'the session reaches beyond its room'],
    ] as [Record<string, unknown>, string][]) {
      const w = await world()
      w.tokenAnswer = tokenAnswer
      expect((await thrown(consentCommand(command(w)))).message).toBe(`colibri consent: ${why}. What was issued has been ended at the server`)
      expect(w.issued.length).toBe(1)
      expect(w.revoked).toEqual(w.issued)
      noFiles()
    }
  })

  it('consent writes nothing when the answer is from another server, to another request, or never comes', async () => {
    const w = await world()
    expect((await thrown(consentCommand(command(w, [], { iss: 'https://other.example.com' })))).message).toBe('colibri consent: the answer does not come from the sign-in server of this account (its issuer does not match). Its code was not used')
    expect([w.issued, w.count('/oauth/token')]).toEqual([[], 0])
    noFiles()
    // An answer to another request, pasted in.
    let back = ''
    const pasted = await thrown(consentCommand({ ...command(w), say: (line) => { if (line.trim().startsWith(`${w.base}/oauth/authorize`)) back = w.approve(line.trim(), { state: 'someone-elses-state' }) }, paste: async () => back }))
    expect(pasted.message).toBe('colibri consent: the answer is not to this request (its state does not match). Its code was not used')
    expect([w.issued, w.count('/oauth/token')]).toEqual([[], 0])
    noFiles()
    const err = await thrown(consentCommand({ ...command(w), say: () => {}, net: { allowLoopbackHttp: true, waitMs: 40 } }))
    expect(err.message).toBe('colibri consent: no answer came back in time. Nothing was issued')
    noFiles()
    const elsewhere = await world()
    w.metadata = { pushed_authorization_request_endpoint: `${elsewhere.base}/oauth/par` }
    expect((await thrown(consentCommand(command(w)))).message).toBe('colibri http: the sign-in server names a place to ask for consent that is not its own')
    expect(elsewhere.seen).toEqual([])
    noFiles()
  })

  it('consent ends a grant it cannot store', async () => {
    const w = await world()
    // The key file's place is taken by a folder, so the write fails after the grant is issued.
    const said: string[] = []
    const base = command(w, said)
    const err = await thrown(consentCommand({ ...base, say: (line) => { if (line.trim().startsWith(`${w.base}/oauth/authorize`)) chmodSync(dir, 0o500); base.say(line) } }))
    chmodSync(dir, 0o700)
    expect(err.message).toMatch(/^the grant could not be stored \(.*\)\. It has been ended at the server$/)
    expect(err.message).not.toContain(w.issued[0])
    expect(w.revoked).toEqual(w.issued)
    expect(readdirSync(dir).filter((name) => !name.endsWith('.lock'))).toEqual([])
  })

  it('consent refuses to overwrite a stored grant, and asks the server nothing', async () => {
    const w = await world()
    stored()
    expect((await thrown(consentCommand(command(w)))).message).toBe(`a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`)
    expect(w.seen).toEqual([])
    expect([readFileSync(env[GRANT_FILE_ENV], 'utf8'), readFileSync(env[DPOP_FILE_ENV], 'utf8')]).toEqual([`${OLD}\n`, `${FAKE_JWK}\n`])
    expect(existsSync(lockFile())).toBe(false)
  })

  it('consent --replace ends the stored grant at the server first, then stores the new grant and a new key', async () => {
    const w = await world()
    await consentCommand(command(w))
    const [firstGrant, firstKey] = [readFileSync(env[GRANT_FILE_ENV], 'utf8').trim(), readFileSync(env[DPOP_FILE_ENV], 'utf8')]
    const said: string[] = []
    await consentCommand({ ...command(w, said), replace: true })
    expect(w.revoked).toEqual([firstGrant])
    // The old grant was ended before anything was asked for the new one.
    const order = w.seen.map((s) => s.url).filter((u) => u === '/oauth/revoke' || u === '/oauth/par')
    expect(order).toEqual(['/oauth/par', '/oauth/revoke', '/oauth/par'])
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[1]}\n`)
    expect(readFileSync(env[DPOP_FILE_ENV], 'utf8')).not.toBe(firstKey)
    expect([modeOf(env[GRANT_FILE_ENV]), modeOf(env[DPOP_FILE_ENV])]).toEqual([0o600, 0o600])
    expect(said[0]).toBe('The stored grant is ended at the server, and its file is removed.')
  })

  it('consent --replace changes nothing when the stored grant cannot be ended', async () => {
    const w = await world()
    await consentCommand(command(w))
    const before = [readFileSync(env[GRANT_FILE_ENV], 'utf8'), readFileSync(env[DPOP_FILE_ENV], 'utf8')]
    w.routes.push(['/oauth/revoke', (_, res) => answerJson(res, 503, {})])
    const err = await thrown(consentCommand({ ...command(w), replace: true }))
    expect(err.message).toBe('the stored grant could not be ended at the server (colibri http: the grant was not ended (status 503)). Nothing was changed')
    expect([readFileSync(env[GRANT_FILE_ENV], 'utf8'), readFileSync(env[DPOP_FILE_ENV], 'utf8')]).toEqual(before)
    expect(w.count('/oauth/par')).toBe(1)
  })

  it('consent and revoke are refused while another process holds the grant', async () => {
    const w = await world()
    await consentCommand(command(w))
    writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
    const seen = w.seen.length
    for (const run of [() => consentCommand({ ...command(w), replace: true }), () => revokeCommand(command(w))]) {
      expect((await thrown(run())).message).toMatch(new RegExp(`^the Colibri grant is in use by another process \\(pid ${process.ppid}\\)`))
    }
    expect(w.seen.length).toBe(seen)
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[0]}\n`)
  })

  it('consent says where a secret file cannot be kept, before it asks anything', async () => {
    const w = await world()
    const cases: [Record<string, string | undefined>, string][] = [
      [{ ...env, [GRANT_FILE_ENV]: undefined }, `${GRANT_FILE_ENV} is not set. Point it at the file to keep the secret in`],
      [{ ...env, [DPOP_FILE_ENV]: 'dpop.jwk' }, `${DPOP_FILE_ENV} must be an absolute path`],
      [{ ...env, [GRANT_FILE_ENV]: path.join(REPO, 'grant') }, `${GRANT_FILE_ENV} points inside the repo. Keep the secret outside it`],
      [{ ...env, [GRANT_FILE_ENV]: path.join(dir, 'missing', 'grant') }, `${GRANT_FILE_ENV} points into a folder that is not there`],
      [{ ...env, [DPOP_FILE_ENV]: env[GRANT_FILE_ENV] }, `${GRANT_FILE_ENV} and ${DPOP_FILE_ENV} name the same file. Each secret has its own`],
    ]
    for (const [bad, message] of cases) expect((await thrown(consentCommand({ ...command(w), env: bad }))).message).toBe(message)
    expect(w.seen).toEqual([])
    noFiles()
  })

  it('revoke ends the grant at the server and removes its file', async () => {
    const w = await world()
    await consentCommand(command(w))
    const said: string[] = []
    await revokeCommand(command(w, said))
    expect(w.revoked).toEqual(w.issued)
    expect(readdirSync(dir)).toEqual(['dpop.jwk'])
    expect(said).toEqual([`The grant is ended at the server, and its file is removed (${GRANT_FILE_ENV}). The key file is left; a new consent writes a new key.`])
    // With no grant stored there is nothing to end, and a new consent needs no --replace.
    expect((await thrown(revokeCommand(command(w)))).message).toBe(`${GRANT_FILE_ENV} points at a file that is not there`)
    await consentCommand(command(w))
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[1]}\n`)
  })

  it('revoke leaves the grant file, and says so, when the server cannot be reached or does not confirm', async () => {
    const w = await world()
    await consentCommand(command(w))
    const grant = readFileSync(env[GRANT_FILE_ENV], 'utf8')
    w.routes.push(['/oauth/revoke', (_, res) => answerJson(res, 500, {})])
    const refused = await thrown(revokeCommand(command(w)))
    expect(refused.message).toBe('the server did not confirm that the grant is ended (colibri http: the grant was not ended (status 500)). The grant file is left in place')
    await w.close()
    const down = await thrown(revokeCommand(command(w)))
    expect(down.message).toBe('the server did not confirm that the grant is ended (colibri http: the server of an account could not be found). The grant file is left in place')
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(grant)
    expect(existsSync(lockFile())).toBe(false)
    for (const err of [refused, down]) expect(err.message).not.toContain(grant.trim())
  })
})

describe('the commands, when what is stored cannot be used', () => {
  async function world(): Promise<ConsentServer> { const w = await startConsentServer(); worlds.push(w); return w }
  const command = (w: ConsentServer, said: string[] = []) => ({
    colibri: { space: FAKE_ROOM, did: FAKE_AGENT, plcUrl: w.base }, env, repoRoot: REPO, net: { allowLoopbackHttp: true, waitMs: 2000 },
    say: (line: string): void => {
      said.push(line)
      if (line.trim().startsWith(`${w.base}/oauth/authorize`)) void browse(w.approve(line.trim())).catch(() => {})
    },
  })
  const NO_KEY = `the stored grant cannot be ended at the server from here: ${DPOP_FILE_ENV} points at a file that does not hold a P-256 key, and a request to end a grant is made with that key. End it from the account's own settings (remove this app's access), then run revoke --local to remove the local files`

  it('consent stores no grant that is not one secret on one line, and ends it', async () => {
    for (const odd of ['GRANT FAKE WITH SPACES', 'GRANT-FAKE\nSECOND-LINE', 'short']) {
      const w = await world()
      w.tokenAnswer = { refresh_token: odd }
      const err = await thrown(consentCommand(command(w)))
      expect(err.message).toBe('the grant could not be stored (the grant is not one secret on one line). It has been ended at the server')
      expect(w.revoked).toEqual([odd])
      expect(readdirSync(dir)).toEqual([])
    }
  })

  it('revoke with a key file that cannot be read says the server was not asked, leaves the files, and names revoke --local', async () => {
    const w = await world()
    await consentCommand(command(w))
    const grant = readFileSync(env[GRANT_FILE_ENV], 'utf8')
    put(DPOP_FILE_ENV, 'not-a-key-at-all\n')
    expect((await thrown(revokeCommand(command(w)))).message).toBe(`${NO_KEY}. The grant file is left in place`)
    rmSync(env[DPOP_FILE_ENV])
    expect((await thrown(revokeCommand(command(w)))).message).toBe(`${NO_KEY.replace('does not hold a P-256 key', 'is not there')}. The grant file is left in place`)
    expect([readFileSync(env[GRANT_FILE_ENV], 'utf8'), w.revoked, existsSync(lockFile())]).toEqual([grant, [], false])
  })

  it('consent --replace with a key file that cannot be read changes nothing, and names revoke --local', async () => {
    const w = await world()
    await consentCommand(command(w))
    const grant = readFileSync(env[GRANT_FILE_ENV], 'utf8')
    put(DPOP_FILE_ENV, 'not-a-key-at-all\n')
    expect((await thrown(consentCommand({ ...command(w), replace: true }))).message).toBe(`${NO_KEY}. Nothing was changed`)
    expect([readFileSync(env[GRANT_FILE_ENV], 'utf8'), readFileSync(env[DPOP_FILE_ENV], 'utf8'), w.revoked, w.count('/oauth/par')]).toEqual([grant, 'not-a-key-at-all\n', [], 1])
  })

  it('revoke --local removes the grant file and the key file, asks the server nothing, and says the grant was not ended', async () => {
    const w = await world()
    await consentCommand(command(w))
    put(DPOP_FILE_ENV, 'not-a-key-at-all\n')
    const seen = w.seen.length
    const said: string[] = []
    await revokeCommand({ ...command(w, said), local: true })
    expect(readdirSync(dir)).toEqual([])
    expect([w.seen.length, w.revoked]).toEqual([seen, []])
    expect(said).toEqual(['Removed from this machine: the grant file and the key file. The grant was NOT ended at the server: if it was not ended before, end it from the account\'s own settings (remove this app\'s access).'])
    // With the files gone a new consent goes through, and there is nothing more to remove.
    expect((await thrown(revokeCommand({ ...command(w), local: true }))).message).toBe('neither the grant file nor the key file is there. Nothing was removed')
    await consentCommand(command(w))
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[1]}\n`)
    // It is refused, like the rest, while another process holds the grant.
    writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
    expect((await thrown(revokeCommand({ ...command(w), local: true }))).message).toMatch(/^the Colibri grant is in use by another process/)
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant', 'grant.lock'])
  })

  it('revoke --local says in plain words when both variables name one file, or one names a folder, and removes nothing', async () => {
    const w = await world()
    await consentCommand(command(w))
    const one = { ...command(w), env: { ...env, [DPOP_FILE_ENV]: env[GRANT_FILE_ENV] }, local: true }
    expect((await thrown(revokeCommand(one))).message).toBe(`${GRANT_FILE_ENV} and ${DPOP_FILE_ENV} name the same file. Each secret has its own. Nothing was removed`)
    mkdirSync(path.join(dir, 'a-folder'))
    for (const name of [GRANT_FILE_ENV, DPOP_FILE_ENV]) {
      const folder = { ...command(w), env: { ...env, [name]: path.join(dir, 'a-folder') }, local: true }
      expect((await thrown(revokeCommand(folder))).message).toBe(`${name} points at a folder, not a file. Nothing was removed`)
    }
    expect(readdirSync(dir).sort()).toEqual(['a-folder', 'dpop.jwk', 'grant'])
  })

  it('a grant file that does not hold one grant says what clears it: the account\'s settings, then revoke --local', async () => {
    const w = await world()
    await consentCommand(command(w))
    put(GRANT_FILE_ENV, 'two words\n')
    const pointer = `${GRANT_FILE_ENV} points at a file that does not hold one secret on one line, so the grant in it can be neither used nor ended from here. End it from the account's own settings (remove this app's access), then run revoke --local to remove the local files, and consent again`
    expect((await thrown(revokeCommand(command(w)))).message).toBe(pointer)
    expect((await thrown(consentCommand({ ...command(w), replace: true }))).message).toBe(`${pointer}. Nothing was changed`)
    expect(() => openGrantStore({ env, repoRoot: REPO })).toThrow(pointer)
    expect([w.revoked, existsSync(lockFile())]).toEqual([[], false])
  })

  it('the key file names the client the grant was issued to, and the grant is ended under that name', async () => {
    const w = await world()
    await consentCommand(command(w))
    expect(storedClientId(env, REPO, FAKE_ROOM)).toBe(consentClientId(FAKE_ROOM))
    expect(storedGrantProblem(env, REPO, FAKE_ROOM)).toBeUndefined()
    // The key itself is handed on without the name.
    expect(Object.keys(readDpopKey(env, REPO)).sort()).toEqual(['crv', 'd', 'kty', 'x', 'y'])
    // A grant for another room is not one this config signs in with.
    expect(storedGrantProblem(env, REPO, FAKE_ROOM.replace('/garden', '/greenhouse'))).toMatch(/Run consent --replace to end it and get a new one$/)

    // A key file that names no client holds a grant for the room with no action named: refused for a start, and ended under that name.
    const { client_id: _named, ...bare } = JSON.parse(readFileSync(env[DPOP_FILE_ENV], 'utf8')) as Record<string, string>
    void _named
    put(DPOP_FILE_ENV, `${JSON.stringify(bare)}\n`)
    expect(storedClientId(env, REPO, FAKE_ROOM)).toBe(unnamedScopeClientId(FAKE_ROOM))
    expect(unnamedScopeClientId(FAKE_ROOM)).not.toBe(consentClientId(FAKE_ROOM))
    expect(decodeURIComponent(unnamedScopeClientId(FAKE_ROOM))).not.toMatch(/action=(create|delete|update)/)
    // That name carries the members space with no collection named.
    expect(decodeURIComponent(unnamedScopeClientId(FAKE_ROOM))).toMatch(/community\.members\?authority=[^&]+&skey=self&action=read$/)
    expect(storedGrantProblem(env, REPO, FAKE_ROOM)).toBe('the stored Colibri grant was given for something other than this config asks for: another room, more in the room than the agent does (to read it, and to make and remove its own messages and reactions), or more of the members space than its member records. It is not used. Run consent --replace to end it and get a new one')
    await consentCommand({ ...command(w), replace: true })
    const ended = w.seen.filter((r) => r.url === '/oauth/revoke').map((r) => new URLSearchParams(r.body).get('client_id'))
    expect(ended).toEqual([unnamedScopeClientId(FAKE_ROOM)])
    // The new grant is under the name this config makes, and a revoke ends it under that one.
    expect(storedGrantProblem(env, REPO, FAKE_ROOM)).toBeUndefined()
    await revokeCommand(command(w))
    expect(w.seen.filter((r) => r.url === '/oauth/revoke').map((r) => new URLSearchParams(r.body).get('client_id'))[1]).toBe(consentClientId(FAKE_ROOM))
  })

  it('a key file that names the client of a members space with no collection named holds a grant this config does not sign in with, and it is ended under that name', async () => {
    const w = await world()
    await consentCommand(command(w))
    // The client's name carries the scope, so one that names no collection in the members space is another client.
    const unnamed = consentClientId(FAKE_ROOM).replace(encodeURIComponent(`&collection=${MEMBER}&action=read`), encodeURIComponent('&action=read'))
    expect(decodeURIComponent(unnamed)).toMatch(/community\.members\?authority=[^&]+&skey=self&action=read$/)
    const key = JSON.parse(readFileSync(env[DPOP_FILE_ENV], 'utf8')) as Record<string, string>
    put(DPOP_FILE_ENV, `${JSON.stringify({ ...key, client_id: unnamed })}\n`)
    expect(storedClientId(env, REPO, FAKE_ROOM)).toBe(unnamed)
    expect(storedGrantProblem(env, REPO, FAKE_ROOM)).toMatch(/^the stored Colibri grant was given for something other than this config asks for.* Run consent --replace to end it and get a new one$/)
    await consentCommand({ ...command(w), replace: true })
    expect(w.seen.filter((r) => r.url === '/oauth/revoke').map((r) => new URLSearchParams(r.body).get('client_id'))).toEqual([unnamed])
    expect(storedGrantProblem(env, REPO, FAKE_ROOM)).toBeUndefined()
  })
})

describe('the command line, with a Colibri grant in place', () => {
  const cli = path.resolve(import.meta.dirname, '..', 'cli.ts')
  const example = path.resolve(import.meta.dirname, '..', 'config.colibri.example.json')
  const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_NO_WARNINGS: '1', ...extra } as unknown as NodeJS.ProcessEnv, timeout: 30_000 })

  it('start refuses a grant whose key file names no client, points to consent --replace, and leaves both files as they are', () => {
    stored()
    const r = run(['start', '--config', example], env)
    expect(r.status).toBe(1)
    expect(r.stderr.trim()).toBe('start: the stored Colibri grant was given for something other than this config asks for: another room, more in the room than the agent does (to read it, and to make and remove its own messages and reactions), or more of the members space than its member records. It is not used. Run consent --replace to end it and get a new one code=old-client')
    expect(r.stdout).toBe('')
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
  })

  it('start refuses a grant whose key file names the client of a members space with no collection named, with the same word', () => {
    stored()
    const room = (JSON.parse(readFileSync(example, 'utf8')) as { colibri: { space: string } }).colibri.space
    const unnamed = consentClientId(room).replace(encodeURIComponent(`&collection=${MEMBER}&action=read`), encodeURIComponent('&action=read'))
    expect(unnamed).not.toBe(consentClientId(room))
    put(DPOP_FILE_ENV, `${JSON.stringify({ ...JSON.parse(FAKE_JWK), client_id: unnamed })}\n`)
    const r = run(['start', '--config', example], env)
    expect([r.status, r.stdout]).toEqual([1, ''])
    expect(r.stderr.trim()).toMatch(/^start: the stored Colibri grant was given for something other than this config asks for.* code=old-client$/)
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
  })

  it('consent and revoke say plainly what is missing, and are only for a Colibri config', () => {
    const none = run(['consent', '--config', example])
    expect([none.status, none.stdout, none.stderr.trim()]).toEqual([1, '', `consent: ${GRANT_FILE_ENV} is not set. Point it at the file to keep the secret in`])
    const gone = run(['revoke', '--config', example], env)
    expect([gone.status, gone.stdout, gone.stderr.trim()]).toEqual([1, '', `revoke: ${GRANT_FILE_ENV} points at a file that is not there`])
    stored()
    const kept = run(['consent', '--config', example], env)
    expect([kept.status, kept.stdout, kept.stderr.trim()]).toEqual([1, '', `consent: a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`])
    const onDiscord = path.join(dir, 'discord.json')
    writeFileSync(onDiscord, JSON.stringify({
      agentId: 'pi-lab', discord: { guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] },
      budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }))
    const discord = run(['consent', '--config', onDiscord], env)
    expect([discord.status, discord.stderr.trim()]).toEqual([1, 'consent: this config is not for a Colibri channel'])
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
  })
})
