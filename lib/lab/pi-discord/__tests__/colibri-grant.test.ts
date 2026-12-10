// @vitest-environment node
//
// What an agent on Colibri keeps between runs: the grant and its key in two
// secret files, the cursor in the state folder, and the two commands that get
// and end the grant. The only servers here are ones this file starts on
// 127.0.0.1, on ports the system picks, and stops. Every file is in a folder
// made for the test and removed after.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toRoom } from '../../../core/normalise.ts'
import { consentClientId, consentScope } from '../../../door/connectors/colibri-consent.ts'
import type { ColibriCursor } from '../../../door/connectors/colibri.ts'
import { createSanitizer } from '../../../door/sanitizer.ts'
import { answerJson, browse, FAKE_AGENT, FAKE_ROOM, startConsentServer, type ConsentServer } from '../../../door/testing/fake-consent-server.ts'
import { consentCommand, createCursorStore, cursorFile, DPOP_FILE_ENV, GRANT_FILE_ENV, lockGrant, openGrantStore, readDpopKey, revokeCommand } from '../colibri.ts'
import { secretFileProblem } from '../secrets.ts'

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

  it('takes over a lock left by a process that is gone, or one that names no process', () => {
    stored()
    for (const leftBehind of [`${deadPid()}\n`, '', 'not a pid\n', `${process.pid}\n`]) {
      writeFileSync(lockFile(), leftBehind, { mode: 0o600 })
      const store = openGrantStore({ env, repoRoot: REPO })
      expect(readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\n`)
      expect(modeOf(lockFile())).toBe(0o600)
      store.close()
      expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
    }
  })

  it('lets go only of a lock that is its own', () => {
    stored()
    const release = lockGrant(env[GRANT_FILE_ENV])
    writeFileSync(lockFile(), `${process.ppid}\n`)
    release()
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
    // What is said names the two files by their variables, says that starting is not there yet, and holds no secret.
    expect(said[said.length - 1]).toBe(`The grant is stored (${GRANT_FILE_ENV}), and the key it is bound to (${DPOP_FILE_ENV}). Starting an agent on Colibri is not available yet.`)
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

  it('consent writes nothing when the answer is to another request, from another server, or never comes', async () => {
    for (const [over, message] of [
      [{ state: 'someone-elses-state' }, 'colibri consent: the answer is not to this request (its state does not match). Its code was not used'],
      [{ iss: 'https://other.example.com' }, 'colibri consent: the answer does not come from the sign-in server of this account (its issuer does not match). Its code was not used'],
    ] as [Record<string, string>, string][]) {
      const w = await world()
      expect((await thrown(consentCommand(command(w, [], over)))).message).toBe(message)
      expect([w.issued, w.count('/oauth/token')]).toEqual([[], 0])
      noFiles()
    }
    const w = await world()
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

describe('the command line, with a Colibri grant in place', () => {
  const cli = path.resolve(import.meta.dirname, '..', 'cli.ts')
  const example = path.resolve(import.meta.dirname, '..', 'config.colibri.example.json')
  const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_NO_WARNINGS: '1', ...extra } as unknown as NodeJS.ProcessEnv, timeout: 30_000 })

  it('start still refuses a Colibri config, and leaves both files as they are', () => {
    stored()
    const r = run(['start', '--config', example], env)
    expect(r.status).toBe(1)
    expect(r.stderr.trim()).toBe('start: starting an agent on Colibri is not available yet')
    expect(r.stdout).toBe('')
    expect(readdirSync(dir).sort()).toEqual(['dpop.jwk', 'grant'])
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
