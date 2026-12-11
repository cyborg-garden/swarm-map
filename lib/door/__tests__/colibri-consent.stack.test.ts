// @vitest-environment node
//
// Getting, using and ending a Colibri grant against real AT Protocol servers
// on this machine, and the launcher's Colibri start on that grant as far as
// a start goes without Docker: a real door, with an echo shim where the cell
// would be. Not part of the default suite: it runs only through
// `npm run colibri:stack`, and only when COLIBRI_STACK_NET names the file the
// local stack wrote. Every account, room and grant here is a throwaway, and
// the person's yes at the consent page is given over HTTP by test set-up.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectorEvent, ConnectorInbound } from '../connector.ts'
import { consentClientId, consentScope, endGrant, grantScopeProblem, membersSpaceOf, obtainConsent } from '../connectors/colibri-consent.ts'
import { createColibriHttpTransport } from '../connectors/colibri-http.ts'
import { createColibriConnector, MEMBER, MEMBERS_SPACE_TYPE, MENTION, MESSAGE, scopeProblem, type ColibriTransport } from '../connectors/colibri.ts'
import { createDoor } from '../door.ts'
import { createReceiptLog } from '../receipts.ts'
import { createSanitizer } from '../sanitizer.ts'
import { startEchoShim } from '../testing/echo-shim.ts'
import { bearer, CHANNEL_TYPE, createSpace, headlessApprove, loadStackNet, mintAccount, publishLexicons, putMembers, stackCall, writeRecord, type StackAccount, type StackNet } from '../testing/colibri-stack.ts'
import { browse } from '../testing/fake-consent-server.ts'
import { consentCommand, DPOP_FILE_ENV, GRANT_FILE_ENV, openGrantStore, readDpopKey, readSurfaceStatus, revokeCommand, storedClientId, surfaceStatusFile, type GrantStore } from '../../lab/pi-discord/colibri.ts'
import { parseConfig, policyFor, type ColibriLabConfig } from '../../lab/pi-discord/config.ts'
import { surfaceFor } from '../../lab/pi-discord/surfaces.ts'
import { secretFileProblem } from '../../lab/pi-discord/secrets.ts'

const netPath = process.env.COLIBRI_STACK_NET
const REPO = path.resolve(import.meta.dirname, '..', '..', '..')

describe.skipIf(!netPath)('Colibri consent on a real local stack', () => {
  let net: StackNet
  let org: StackAccount; let agent: StackAccount; let human: StackAccount
  let room: string
  let dir = ''
  let env: Record<string, string> = {}
  let store: GrantStore | undefined
  const said: string[] = []
  const command = () => ({ colibri: { space: room, did: agent.did, plcUrl: net.plc }, env, repoRoot: REPO, net: { allowLoopbackHttp: true, waitMs: 30_000 }, say: (line: string): void => { said.push(line) } })
  const transport = (): ColibriTransport => createColibriHttpTransport({ did: agent.did, clientId: consentClientId(room), loadDpopKey: () => readDpopKey(env, REPO), plcUrl: net.plc, allowLoopbackHttp: true })
  /** The consent page's address, once the command has printed it. */
  const shown = async (): Promise<string> => {
    for (let i = 0; i < 600; i++) {
      const line = said.find((l) => l.trim().startsWith(`${net.garden.url}/oauth/authorize`))
      if (line) return line.trim()
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('the consent page was never shown')
  }

  /**
   * The scope the server answers with is the one asked for and nothing more: the room's part as it
   * was sent, and the members space read-only, for its member records alone.
   */
  const oneRoom = (scope: string): void => {
    const [base, roomPart, membersPart, ...more] = scope.split(' ')
    const asked = consentScope(room).split(' ')
    expect([base, roomPart, more]).toEqual(['atproto', asked[1], []])
    const q = new URLSearchParams(membersPart.slice(membersPart.indexOf('?') + 1))
    expect([membersPart.slice(0, membersPart.indexOf('?')), q.getAll('authority'), q.getAll('skey'), q.getAll('collection'), q.getAll('action'), q.has('manage')]).toEqual([`space:${MEMBERS_SPACE_TYPE}`, [org.did], ['self'], [MEMBER], ['read'], false])
    expect(scopeProblem(scope, room, [membersSpaceOf(room)])).toBeUndefined()
    expect(grantScopeProblem(scope, room)).toBeUndefined()
  }

  beforeAll(async () => {
    net = loadStackNet(netPath as string)
    await publishLexicons(net, process.env.COLIBRI_STACK_LEXICON_PASSWORD ?? '', process.env.COLIBRI_STACK_LEXICONS)
    org = await mintAccount(net, 'org'); agent = await mintAccount(net, 'agent'); human = await mintAccount(net, 'human')
    const key = `3${Array.from({ length: 12 }, () => '234567abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 32)]).join('')}`
    room = await createSpace(org, CHANNEL_TYPE, key)
    const members = await createSpace(org, MEMBERS_SPACE_TYPE, 'self')
    await putMembers(org, room, [{ did: agent.did, read: true, write: true }, { did: human.did, read: true, write: true }])
    await putMembers(org, members, [{ did: agent.did, read: true, write: false }])
    dir = mkdtempSync(path.join(os.tmpdir(), 'smlab-colibri-stack-'))
    env = { [GRANT_FILE_ENV]: path.join(dir, 'grant'), [DPOP_FILE_ENV]: path.join(dir, 'dpop.jwk') }
  })
  afterAll(() => {
    store?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('consent with a pasted address stores a grant and its key for the one room', async () => {
    await consentCommand({ ...command(), paste: async () => headlessApprove(net.garden.url, agent, await shown()) })
    expect([secretFileProblem(GRANT_FILE_ENV, env, REPO), secretFileProblem(DPOP_FILE_ENV, env, REPO)]).toEqual([undefined, undefined])
    expect(said[said.length - 1]).toContain('The grant is stored')
    // The room is asked for by its three actions, and the key file names the client that follows from them.
    expect(decodeURIComponent(consentClientId(room))).toContain('&action=read&action=create&action=delete ')
    expect(storedClientId(env, REPO, room)).toBe(consentClientId(room))
  })

  it('the stored grant and key sign in, for exactly the scope that was asked, and the connector reads the room with them', async () => {
    store = openGrantStore({ env, repoRoot: REPO })
    const t = transport()
    const session = await t.refresh(store.read())
    if (!session.ok) throw new Error(`the stored grant was refused (${session.error})`)
    expect([session.sub, session.tokenType]).toEqual([agent.did, 'DPoP'])
    oneRoom(session.scope)
    store.rotate(session.refreshToken)

    const events: ConnectorEvent[] = []
    const fatal: string[] = []
    const connector = createColibriConnector({
      transport: t, space: room, did: agent.did, botRoster: [], mentionNames: [agent.handle], pollMs: 3_600_000, requestTimeoutMs: 10_000,
      onFatal: (w) => fatal.push(w), onGrantRotated: (g) => store?.rotate(g),
    })
    try {
      await connector.connect({ token: store.read() })
      connector.onEvent((e) => events.push(e))
      await connector.pollNow()
      expect((await writeRecord(human, room, MESSAGE, { text: 'said after consent', createdAt: new Date().toISOString() })).ok).toBe(true)
      await connector.pollNow()
      await connector.pollNow()
      expect(events.filter((e): e is ConnectorInbound => e.kind === 'inbound').map((e) => [e.text, e.sender.id])).toEqual([['said after consent', human.did]])
      expect([connector.status().state, fatal]).toEqual(['live', []])
    } finally { await connector.close() }
    // Each sign-in brought a new grant, and the file holds the newest.
    expect(readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()).not.toBe(session.refreshToken)
    store.close()
    store = undefined
  })

  /** The launcher's config for this room. The stack's directory is on this machine, which the parser does not take, so it is put in after. */
  const labConfig = (extra: Record<string, unknown> = {}): ColibriLabConfig => {
    const read = parseConfig({
      agentId: 'pi-lab', colibri: { space: room, did: agent.did, adminDids: [human.did], mentionNames: [agent.handle] },
      budget: { monthlyUsd: 5 }, model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 2 }, ...extra,
    }, { colibri: true })
    if (!read.config || !('colibri' in read.config)) throw new Error(read.errors.join('; '))
    return { ...read.config, colibri: { ...read.config.colibri, plcUrl: net.plc } }
  }
  const mention = (text: string): Record<string, unknown> => ({
    text: `@${agent.handle} ${text}`, createdAt: new Date().toISOString(),
    facets: [{ index: { byteStart: 0, byteEnd: Buffer.byteLength(`@${agent.handle}`) }, features: [{ $type: MENTION, did: agent.did }] }],
  })
  /** The launcher's surface for a config, on the stack: servers on this machine are allowed, and the waits are short. */
  const launch = (config: ColibriLabConfig, stateDir: string, lines: string[], sanitizer: ReturnType<typeof createSanitizer>) => surfaceFor({
    config, secrets: { discordToken: '', modelKey: 'unused-model-key' }, stateDir, env, log: (line) => lines.push(line), hold: (secret) => sanitizer.hold(secret),
    colibri: { allowLoopbackHttp: true, connector: { pollMs: 250, requestTimeoutMs: 10_000 }, guardWaitMs: 20_000, statusLookMs: 50, statusEveryMs: 200 },
  })

  /** What the agent's account has posted in the room. */
  const posted = async (): Promise<string[]> => {
    const own = await stackCall(agent.pds, 'GET', 'com.atproto.space.listRecords', { space: room, repo: agent.did }, bearer(agent))
    return ((own.body.records ?? []) as { value?: { text?: string } }[]).map((r) => String(r.value?.text))
  }

  it('an agent whose account has never posted starts, with a tool that waits for an admin: the start posts its one line, the room lists the agent, and the lock is let go at the stop', async () => {
    const stateDir = path.join(dir, 'state-first')
    mkdirSync(stateDir, { mode: 0o700 })
    const lines: string[] = []
    const sanitizer = createSanitizer()
    const config = labConfig({ tools: { enabled: ['shell'] } })
    // The admin has posted once, so the room lists the account and a yes of theirs would be heard.
    expect((await writeRecord(human, room, MESSAGE, { text: 'an admin, here before the agent', createdAt: new Date().toISOString() })).ok).toBe(true)
    expect(await posted()).toEqual([])
    const before = readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()
    const surface = launch(config, stateDir, lines, sanitizer)
    const door = await createDoor({ policy: policyFor(config), connectors: [surface.connector], creds: surface.creds, live: surface.live, receipts: createReceiptLog(), brainToken: 'cell-unused', sanitizer })
    try {
      expect(await posted()).toEqual(['pi-lab is here.'])
      expect(readSurfaceStatus(stateDir)).toMatchObject({ state: 'live', listed: true, announced: true, unheard: { mayAnswer: 0 } })
      expect(lines.filter((l) => l.includes('WARNING'))).toEqual([])
    } finally { await door.close() }
    expect(existsSync(`${env[GRANT_FILE_ENV]}.lock`)).toBe(false)
    const kept = readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()
    expect(kept).not.toBe(before)
    expect(readSurfaceStatus(stateDir)).toMatchObject({ state: 'closed' })
    for (const line of lines) for (const grant of [before, kept]) expect(line).not.toContain(grant)
  })

  it('the next start posts nothing more: the room is read, the guards are judged, a person is heard, the reply is posted in the room, and status is written', async () => {
    const stateDir = path.join(dir, 'state')
    mkdirSync(stateDir, { mode: 0o700 })
    const lines: string[] = []
    const sanitizer = createSanitizer()
    const config = labConfig()
    const before = readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()
    const surface = launch(config, stateDir, lines, sanitizer)
    const receipts = createReceiptLog()
    const brainToken = `cell-${randomBytes(8).toString('hex')}`
    const door = await createDoor({ policy: policyFor(config), connectors: [surface.connector], creds: surface.creds, live: surface.live, receipts, brainToken, sanitizer })
    const shim = await startEchoShim({ port: door.brainPort, token: brainToken })
    try {
      await door.shimConnected()
      // As the launcher does once the cell has joined the door.
      surface.agentJoined?.()
      // The room lists the agent since its first start, so nothing is posted and there is nothing to warn of.
      expect(lines.filter((l) => l.includes('WARNING'))).toEqual([])
      expect(readSurfaceStatus(stateDir)).toMatchObject({ surface: 'colibri', state: 'live', listed: true })
      expect(readSurfaceStatus(stateDir)?.announced).toBeUndefined()
      expect(await posted()).toEqual(['pi-lab is here.'])
      // The sign-in brought a new grant, which is in the file and known to the sanitizer.
      const fresh = readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()
      expect(fresh).not.toBe(before)
      expect(sanitizer.run('outbound', `grant ${fresh}`, { posture: 'team', room: { id: room, kind: 'channel' } }).text).not.toContain(fresh)

      // The admin writes to the agent. The door hears it, the agent answers, and the answer is a record in the room.
      const wrote = await writeRecord(human, room, MESSAGE, mention('are you there'))
      expect(wrote.ok).toBe(true)
      await expect.poll(() => shim.heard.map((h) => h.text), { timeout: 30_000, interval: 200 }).toEqual([`@${agent.handle} are you there`])
      await expect.poll(async () => (await posted()).sort(), { timeout: 30_000, interval: 200 }).toEqual([`echo: @${agent.handle} are you there`, 'pi-lab is here.'])
      expect(receipts.all().filter((r) => r.event.kind === 'inbound').map((r) => `${r.verdict}/${r.rule}`)).toEqual(['deliver/addr.mention'])
      // The status file follows.
      await expect.poll(() => { const s = readSurfaceStatus(stateDir); return [s?.state, s?.listed, s?.unheard?.mayAnswer] }, { timeout: 30_000, interval: 200 }).toEqual(['live', true, 0])
      expect(readFileSync(surfaceStatusFile(stateDir), 'utf8')).not.toMatch(/did:/)
    } finally {
      shim.close()
      await door.close()
    }
    // The stop let go of the lock and kept the newest grant, which the tests below sign in with and end.
    expect(existsSync(`${env[GRANT_FILE_ENV]}.lock`)).toBe(false)
    expect(readSurfaceStatus(stateDir)).toMatchObject({ state: 'closed' })
    for (const line of lines) expect(line).not.toContain(readFileSync(env[GRANT_FILE_ENV], 'utf8').trim())
  })

  it('revoke ends the grant at the server: the grant that was stored signs in no more', async () => {
    const last = readFileSync(env[GRANT_FILE_ENV], 'utf8').trim()
    await revokeCommand(command())
    expect(secretFileProblem(GRANT_FILE_ENV, env, REPO)).toBe(`${GRANT_FILE_ENV} points at a file that is not there`)
    const after = await transport().refresh(last)
    expect(after).toEqual({ ok: false, error: 'invalid_grant' })
  })

  it('consent takes the answer on its own listener, and a grant got that way can be ended', async () => {
    let page: { status: number; text: string } | undefined
    const got = await obtainConsent({
      did: agent.did, space: room, plcUrl: net.plc, allowLoopbackHttp: true, waitMs: 30_000,
      show: (url, how) => {
        void (async () => {
          const back = await headlessApprove(net.garden.url, agent, url)
          // The server sends the browser to the listener's own port, which is not part of the client's name.
          expect(back.startsWith(`${how.redirectUri}?`)).toBe(true)
          page = await browse(back)
        })()
      },
    })
    oneRoom(got.scope)
    expect(page?.status).toBe(200)
    await endGrant({ did: agent.did, clientId: got.clientId, grant: got.grant, dpopKey: got.dpopKey, plcUrl: net.plc, allowLoopbackHttp: true })
    const t = createColibriHttpTransport({ did: agent.did, clientId: got.clientId, loadDpopKey: () => got.dpopKey, plcUrl: net.plc, allowLoopbackHttp: true })
    expect(await t.refresh(got.grant)).toEqual({ ok: false, error: 'invalid_grant' })
  })
})
