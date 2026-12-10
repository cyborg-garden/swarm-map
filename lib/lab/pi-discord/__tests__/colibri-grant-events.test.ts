// @vitest-environment node
//
// `consent` and `revoke` for a program: a word for each way they fail, and the
// events `--json-lines` prints. The only servers here are ones this file
// starts on 127.0.0.1, on ports the system picks, and stops. Every grant, key,
// code and account is made up, and every file is in a folder made for the test.
//
// The launcher's command line takes no sign-in server on this machine, so the
// runs that reach the consent page go through lib/door/testing/grant-child.ts:
// the same code, as a process of its own, with that one allowance made.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONSENT_FAILURES, consentFailureOf, consentScope, type ConsentFailure } from '../../../door/connectors/colibri-consent.ts'
import { answerJson, browse, FAKE_AGENT, FAKE_ROOM, startConsentServer, type ConsentServer } from '../../../door/testing/fake-consent-server.ts'
import { consentCommand, consentEvents, DPOP_FILE_ENV, GRANT_FILE_ENV, REVOKE_FAILURES, revokeCommand, revokeEvents, revokeFailureOf, type GrantEvent, type RevokeFailure } from '../colibri.ts'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..', '..')
const CLI = path.resolve(import.meta.dirname, '..', 'cli.ts')
const CHILD = path.resolve(REPO, 'lib', 'door', 'testing', 'grant-child.ts')
const OLD = 'GRANT-FAKE-OLD-0001'
const FAKE_JWK = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43), d: 'd'.repeat(43) })

let dir = ''
let env: Record<string, string> = {}
const worlds: ConsentServer[] = []
const children: ChildProcess[] = []
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-events-'))
  env = { [GRANT_FILE_ENV]: path.join(dir, 'grant'), [DPOP_FILE_ENV]: path.join(dir, 'dpop.jwk') }
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  for (const w of worlds.splice(0)) await w.close()
  chmodSync(dir, 0o700)
  rmSync(dir, { recursive: true, force: true })
})
async function world(): Promise<ConsentServer> { const w = await startConsentServer(); worlds.push(w); return w }
const put = (name: string, text: string): void => { writeFileSync(env[name], text, { mode: 0o600 }) }
const stored = (): void => { put(GRANT_FILE_ENV, `${OLD}\n`); put(DPOP_FILE_ENV, `${FAKE_JWK}\n`) }
const lockFile = (): string => `${env[GRANT_FILE_ENV]}.lock`
const thrown = async (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('it went through') }, (e: Error) => e)
const portOpen = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})
/** The command against `w`, where the person says yes the moment the address is shown. `over` changes what the browser is sent back with. */
const command = (w: ConsentServer, over?: Record<string, string | null>) => ({
  colibri: { space: FAKE_ROOM, did: FAKE_AGENT, plcUrl: w.base }, env, repoRoot: REPO, net: { allowLoopbackHttp: true, waitMs: 2000 },
  say: (line: string): void => { if (line.trim().startsWith(`${w.base}/oauth/authorize`)) void browse(w.approve(line.trim(), over)).catch(() => {}) },
})
const wordOf = async (p: Promise<unknown>): Promise<ConsentFailure> => consentFailureOf(await thrown(p))

describe('a word for each way consent leaves no grant', () => {
  it('denied: the person said no at the consent page', async () => {
    const w = await world()
    expect(await wordOf(consentCommand(command(w, { code: null, error: 'access_denied' })))).toBe('denied')
  })

  it('wrong-account: consent was given signed in as another account than the bot\'s', async () => {
    const w = await world()
    w.tokenAnswer = { sub: 'did:plc:alcealcealcealcealcealce' }
    expect(await wordOf(consentCommand(command(w)))).toBe('wrong-account')
    expect(w.revoked).toEqual(w.issued)
  })

  it('scope: the grant came back for more than was asked, or for less', async () => {
    for (const scope of [`${consentScope(FAKE_ROOM)} transition:generic`, consentScope(FAKE_ROOM).replace('&action=create', '')]) {
      const w = await world()
      w.tokenAnswer = { scope }
      expect(await wordOf(consentCommand(command(w)))).toBe('scope')
      expect(w.revoked).toEqual(w.issued)
    }
  })

  it('answer-mismatch: the answer names another server, or is to another request', async () => {
    const w = await world()
    expect(await wordOf(consentCommand(command(w, { iss: 'https://other.example.com' })))).toBe('answer-mismatch')
    let back = ''
    const pasted = consentCommand({ ...command(w), say: (line) => { if (line.trim().startsWith(`${w.base}/oauth/authorize`)) back = w.approve(line.trim(), { state: 'someone-elses-state' }) }, paste: async () => back })
    expect(await wordOf(pasted)).toBe('answer-mismatch')
    expect(w.issued).toEqual([])
  })

  it('timed-out: no answer came back in time', async () => {
    const w = await world()
    expect(await wordOf(consentCommand({ ...command(w), say: () => {}, net: { allowLoopbackHttp: true, waitMs: 40 } }))).toBe('timed-out')
  })

  it('listener: the listener on 127.0.0.1 could not be opened, and nothing was asked of the consent page', async () => {
    const w = await world()
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EADDRNOTAVAIL'), { code: 'EADDRNOTAVAIL' })))
      return this
    })
    const err = await thrown(consentCommand(command(w)))
    expect([consentFailureOf(err), err.message]).toEqual(['listener', 'colibri consent: the listener on 127.0.0.1 could not be opened, so no answer could be taken. Nothing was asked'])
    expect(w.count('/oauth/par')).toBe(0)
  })

  it('locked: another process holds the grant', async () => {
    const w = await world()
    writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
    expect(await wordOf(consentCommand(command(w)))).toBe('locked')
    expect(w.seen).toEqual([])
  })

  it('server-refused: the server did not take the request, did not take the code, or cannot end a grant', async () => {
    const par = await world()
    par.routes.push(['/oauth/par', (_, res) => answerJson(res, 400, { error: 'invalid_request' })])
    expect(await wordOf(consentCommand(command(par)))).toBe('server-refused')
    const token = await world()
    token.routes.push(['/oauth/token', (_, res) => answerJson(res, 400, { error: 'invalid_grant' })])
    expect(await wordOf(consentCommand(command(token)))).toBe('server-refused')
    const noEnd = await world()
    noEnd.metadata = { revocation_endpoint: undefined }
    expect(await wordOf(consentCommand(command(noEnd)))).toBe('server-refused')
  })

  it('server-not-found: the account\'s server cannot be found, or does not say who it is', async () => {
    const w = await world()
    const gone = { ...command(w) }
    await w.close()
    expect(await wordOf(consentCommand(gone))).toBe('server-not-found')
    const liar = await world()
    liar.metadata = { issuer: 'https://other.example.com' }
    expect(await wordOf(consentCommand(command(liar)))).toBe('server-not-found')
  })

  it('already-stored, secret-files and not-stored: what is on this machine stands in the way', async () => {
    const w = await world()
    expect(await wordOf(consentCommand({ ...command(w), env: { ...env, [GRANT_FILE_ENV]: path.join(REPO, 'grant') } }))).toBe('secret-files')
    expect(await wordOf(consentCommand({ ...command(w), env: { ...env, [DPOP_FILE_ENV]: env[GRANT_FILE_ENV] } }))).toBe('secret-files')
    // The folder stops taking writes once the address is shown, so the grant is issued and cannot be stored.
    const base = command(w)
    expect(await wordOf(consentCommand({ ...base, say: (line) => { if (line.trim().startsWith(`${w.base}/oauth/authorize`)) chmodSync(dir, 0o500); base.say(line) } }))).toBe('not-stored')
    chmodSync(dir, 0o700)
    expect(w.revoked).toEqual(w.issued)
    rmSync(lockFile(), { force: true })
    stored()
    expect(await wordOf(consentCommand(command(w)))).toBe('already-stored')
  })

  it('stored-unusable and not-ended: a stored grant that was to be replaced could not be', async () => {
    const w = await world()
    put(GRANT_FILE_ENV, `${OLD}\n`)
    put(DPOP_FILE_ENV, 'not a key\n')
    expect(await wordOf(consentCommand({ ...command(w), replace: true }))).toBe('stored-unusable')
    put(DPOP_FILE_ENV, `${FAKE_JWK}\n`)
    w.routes.push(['/oauth/revoke', (_, res) => answerJson(res, 503, {})])
    expect(await wordOf(consentCommand({ ...command(w), replace: true }))).toBe('not-ended')
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
  })

  it('interrupted: told to stop while it waits, it closes its listener, lets go of the lock and leaves nothing behind', async () => {
    const w = await world()
    const stop = new AbortController()
    let port = 0
    const waiting = consentCommand({ ...command(w), signal: stop.signal, say: (line) => {
      const m = /on this machine\.$/.test(line) ? /127\.0\.0\.1:(\d+)/.exec(line) : null
      if (m) { port = Number(m[1]); setTimeout(() => stop.abort(), 20) }
    } })
    const err = await thrown(waiting)
    expect([consentFailureOf(err), err.message]).toEqual(['interrupted', 'colibri consent: stopped before an answer came back. Nothing was issued'])
    expect(port).toBeGreaterThan(0)
    expect(await portOpen(port)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(w.issued).toEqual([])
    // Told to stop before it began, it asks the consent page nothing.
    const before = w.count('/oauth/par')
    const gone = new AbortController()
    gone.abort()
    expect(await wordOf(consentCommand({ ...command(w), signal: gone.signal }))).toBe('interrupted')
    expect(w.count('/oauth/par')).toBe(before)
  })

  it('failed: anything that carries no word of its own', () => {
    expect(consentFailureOf(new Error('something else'))).toBe('failed')
    expect(consentFailureOf(undefined)).toBe('failed')
  })

  it('every word is one a test above produced', () => {
    // Held by hand to the tests above: a new word needs a test that makes the command give it.
    expect([...CONSENT_FAILURES].sort()).toEqual(['already-stored', 'answer-mismatch', 'denied', 'failed', 'interrupted', 'listener', 'locked', 'not-ended', 'not-stored', 'scope', 'secret-files', 'server-not-found', 'server-refused', 'stored-unusable', 'timed-out', 'wrong-account'])
  })
})

describe('a word for each way revoke ends nothing', () => {
  const wordOfRevoke = async (p: Promise<unknown>): Promise<RevokeFailure> => revokeFailureOf(await thrown(p))

  it('no-grant, grant-unreadable, key-unreadable, secret-files, locked, not-confirmed, nothing-stored', async () => {
    const w = await world()
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('no-grant')
    expect(await wordOfRevoke(revokeCommand({ ...command(w), local: true }))).toBe('nothing-stored')
    put(GRANT_FILE_ENV, 'two lines\nof text\n')
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('grant-unreadable')
    put(GRANT_FILE_ENV, `${OLD}\n`)
    chmodSync(env[GRANT_FILE_ENV], 0o644)
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('secret-files')
    chmodSync(env[GRANT_FILE_ENV], 0o600)
    put(DPOP_FILE_ENV, 'not a key\n')
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('key-unreadable')
    put(DPOP_FILE_ENV, `${FAKE_JWK}\n`)
    writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('locked')
    expect(await wordOfRevoke(revokeCommand({ ...command(w), local: true }))).toBe('locked')
    rmSync(lockFile())
    w.routes.push(['/oauth/revoke', (_, res) => answerJson(res, 500, {})])
    expect(await wordOfRevoke(revokeCommand(command(w)))).toBe('not-confirmed')
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${OLD}\n`)
    expect(revokeFailureOf(new Error('something else'))).toBe('failed')
    expect([...REVOKE_FAILURES].sort()).toEqual(['failed', 'grant-unreadable', 'key-unreadable', 'locked', 'no-grant', 'not-confirmed', 'nothing-stored', 'secret-files'])
  })
})

describe('the commands, said as events', () => {
  it('consent gives the address of the consent page, then stored, and no event holds a secret', async () => {
    const w = await world()
    const events: GrantEvent[] = []
    const { say: _say, ...o } = command(w)
    void _say
    const ok = await consentEvents({ ...o, emit: (e) => { events.push(e); if (e.event === 'url') void browse(w.approve(e.url)).catch(() => {}) } })
    expect(ok).toBe(true)
    expect(events.map((e) => e.event)).toEqual(['url', 'stored'])
    // The address is the server's consent page, with the client's name and the reference of the pushed request: nothing else.
    const url = new URL((events[0] as { url: string }).url)
    expect(url.origin + url.pathname).toBe(`${w.base}/oauth/authorize`)
    expect([...url.searchParams.keys()].sort()).toEqual(['client_id', 'request_uri'])
    expect(url.searchParams.get('client_id')).toBe(w.pushed[0].client_id)
    expect(url.searchParams.get('request_uri')).toMatch(/^urn:ietf:params:oauth:request_uri:/)
    const text = JSON.stringify(events)
    for (const secret of [w.issued[0], w.pushed[0].state, w.pushed[0].code_challenge, 'CODE-', String(JSON.parse(readFileSync(env[DPOP_FILE_ENV], 'utf8')).d)]) expect(text).not.toContain(secret)
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[0]}\n`)
  })

  it('a consent that fails gives failed with its word, and its sentence only to whoever reads along', async () => {
    const w = await world()
    w.tokenAnswer = { sub: 'did:plc:alcealcealcealcealcealce' }
    const events: GrantEvent[] = []
    const said: string[] = []
    const { say: _say, ...o } = command(w)
    void _say
    const ok = await consentEvents({ ...o, said: (l) => said.push(l), emit: (e) => { events.push(e); if (e.event === 'url') void browse(w.approve(e.url)).catch(() => {}) } })
    expect(ok).toBe(false)
    expect(events.slice(1)).toEqual([{ event: 'failed', code: 'wrong-account' }])
    expect(said).toEqual(['colibri consent: consent was given by another account than the agent\'s. What was issued has been ended at the server'])
    expect(readdirSync(dir)).toEqual([])
  })

  it('revoke gives revoked, and with local gives cleared; one that fails gives its word', async () => {
    const w = await world()
    const { say: _say, ...o } = command(w)
    void _say
    const run = async (local?: boolean): Promise<GrantEvent[]> => { const events: GrantEvent[] = []; await revokeEvents({ ...o, local, emit: (e) => events.push(e) }); return events }
    expect(await run()).toEqual([{ event: 'failed', code: 'no-grant' }])
    await consentCommand(command(w))
    expect(await run()).toEqual([{ event: 'revoked' }])
    expect(w.revoked).toEqual(w.issued)
    expect(await run(true)).toEqual([{ event: 'cleared' }])
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('the commands as a process of their own, with --json-lines', () => {
  const configFile = (): string => {
    const file = path.join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({
      agentId: 'pi-lab', colibri: { space: FAKE_ROOM, did: FAKE_AGENT, adminDids: ['did:plc:adminadminadminadminadmi'] },
      budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example.com/v1', id: 'provider/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
    }))
    return file
  }
  const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? '', HOME: dir, NODE_NO_WARNINGS: '1', ...env, ...extra }) as unknown as NodeJS.ProcessEnv

  interface Running { child: ChildProcess; lines: string[]; err: () => string; next(n: number): Promise<void>; ended: Promise<number | null> }
  /** The stand-in child against `w`, with its input a pipe as a program that runs it would give it. */
  function start(w: ConsentServer, command: string, extra: Record<string, string> = {}, args: string[] = []): Running {
    const child = spawn(process.execPath, [CHILD, command, '--config', configFile(), ...args], { env: childEnv({ TEST_PLC_URL: w.base, ...extra }), stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    const lines: string[] = []
    let out = ''
    let err = ''
    child.stdout!.on('data', (c: Buffer) => { out += c.toString('utf8'); const parts = out.split('\n'); out = parts.pop() ?? ''; lines.push(...parts) })
    child.stderr!.on('data', (c: Buffer) => { err += c.toString('utf8') })
    const ended = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    const next = async (n: number): Promise<void> => { await expect.poll(() => lines.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(n) }
    return { child, lines, err: () => err, next, ended }
  }
  const portOf = (w: ConsentServer): number => Number(new URL(w.pushed[w.pushed.length - 1].redirect_uri).port)

  it('consent prints the address, and once the person has said yes prints stored and ends with 0: two lines, and no secret in anything it printed', async () => {
    const w = await world()
    const run = start(w, 'consent')
    await run.next(1)
    const first = JSON.parse(run.lines[0]) as { event: string; url: string }
    expect(first.event).toBe('url')
    await browse(w.approve(first.url))
    expect(await run.ended).toBe(0)
    expect(run.lines).toEqual([run.lines[0], '{"event":"stored"}'])
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8')).toBe(`${w.issued[0]}\n`)
    expect(readdirSync(dir).sort()).toEqual(['config.json', 'dpop.jwk', 'grant'])
    const printed = run.lines.join('\n') + run.err()
    for (const secret of [w.issued[0], w.pushed[0].state, w.pushed[0].code_challenge, 'CODE-', String(JSON.parse(readFileSync(env[DPOP_FILE_ENV], 'utf8')).d)]) expect(printed).not.toContain(secret)
    // The stored grant is one the same child's revoke ends.
    const end = start(w, 'revoke')
    expect(await end.ended).toBe(0)
    expect(end.lines).toEqual(['{"event":"revoked"}'])
    expect(w.revoked).toEqual(w.issued)
  })

  it.each(['SIGTERM', 'SIGINT'] as const)('%s while it waits: failed interrupted, a code other than 0, the listener closed, the lock gone and no temp file left', async (signal) => {
    const w = await world()
    const run = start(w, 'consent')
    await run.next(1)
    const port = portOf(w)
    expect(await portOpen(port)).toBe(true)
    expect(readFileSync(lockFile(), 'utf8')).toBe(`${run.child.pid}\n`)
    run.child.kill(signal)
    expect(await run.ended).toBe(1)
    expect(run.lines.slice(1)).toEqual(['{"event":"failed","code":"interrupted"}'])
    expect(await portOpen(port)).toBe(false)
    expect(readdirSync(dir)).toEqual(['config.json'])
    expect(w.issued).toEqual([])
  })

  it('when whoever ran it goes away, its input closes and it stops the same way', async () => {
    const w = await world()
    const run = start(w, 'consent')
    await run.next(1)
    run.child.stdin!.end()
    expect(await run.ended).toBe(1)
    expect(run.lines.slice(1)).toEqual(['{"event":"failed","code":"interrupted"}'])
    expect(readdirSync(dir)).toEqual(['config.json'])
  })

  it('it gives up on its own when no answer comes: failed timed-out, and nothing left behind', async () => {
    const w = await world()
    const run = start(w, 'consent', { TEST_WAIT_MS: '300' })
    expect(await run.ended).toBe(1)
    expect(run.lines.map((l) => (JSON.parse(l) as { event: string; code?: string }))).toMatchObject([{ event: 'url' }, { event: 'failed', code: 'timed-out' }])
    expect(readdirSync(dir)).toEqual(['config.json'])
  })

  it('a second consent while one waits is refused as locked, and the first goes on', async () => {
    const w = await world()
    const first = start(w, 'consent')
    await first.next(1)
    const second = start(w, 'consent')
    expect(await second.ended).toBe(1)
    expect(second.lines).toEqual(['{"event":"failed","code":"locked"}'])
    await browse(w.approve((JSON.parse(first.lines[0]) as { url: string }).url))
    expect(await first.ended).toBe(0)
  })

  describe('the launcher\'s own command line', () => {
    const run = (args: string[], extra: Record<string, string> = env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: childEnv(extra), timeout: 30_000 })

    it('consent --json-lines prints one failed event with its word on stdout, the sentence on stderr, and ends with 1', () => {
      stored()
      const kept = run(['consent', '--config', configFile(), '--json-lines'])
      expect([kept.status, kept.stdout]).toEqual([1, '{"event":"failed","code":"already-stored"}\n'])
      expect(kept.stderr.trim()).toBe(`consent: a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`)
      rmSync(env[GRANT_FILE_ENV])
      writeFileSync(lockFile(), `${process.ppid}\n`, { mode: 0o600 })
      const locked = run(['consent', '--config', configFile(), '--json-lines'])
      expect([locked.status, locked.stdout]).toEqual([1, '{"event":"failed","code":"locked"}\n'])
    })

    it('consent --json-lines takes no --paste', () => {
      const r = run(['consent', '--config', configFile(), '--json-lines', '--paste'])
      expect([r.status, r.stdout, r.stderr.trim()]).toEqual([2, '', 'consent: --json-lines takes the answer on this machine, and no --paste'])
    })

    it('revoke --json-lines says no-grant, and with --local says cleared and removes the two files', () => {
      const none = run(['revoke', '--config', configFile(), '--json-lines'])
      expect([none.status, none.stdout]).toEqual([1, '{"event":"failed","code":"no-grant"}\n'])
      stored()
      const cleared = run(['revoke', '--config', configFile(), '--json-lines', '--local'])
      expect([cleared.status, cleared.stdout, cleared.stderr]).toEqual([0, '{"event":"cleared"}\n', ''])
      expect(existsSync(env[GRANT_FILE_ENV]) || existsSync(env[DPOP_FILE_ENV])).toBe(false)
    })

    it('without --json-lines, what each command prints is what it printed before', () => {
      const none = run(['revoke', '--config', configFile()])
      expect([none.status, none.stdout, none.stderr.trim()]).toEqual([1, '', `revoke: ${GRANT_FILE_ENV} points at a file that is not there`])
      stored()
      const kept = run(['consent', '--config', configFile()])
      expect([kept.status, kept.stdout, kept.stderr.trim()]).toEqual([1, '', `consent: a grant is already stored (${GRANT_FILE_ENV}). Run revoke to end it, or consent --replace to end it and get a new one`])
      const cleared = run(['revoke', '--config', configFile(), '--local'])
      expect([cleared.status, cleared.stderr]).toEqual([0, ''])
      expect(cleared.stdout).toBe('Removed from this machine: the grant file and the key file. The grant was NOT ended at the server: if it was not ended before, end it from the account\'s own settings (remove this app\'s access).\n')
    })
  })
})
