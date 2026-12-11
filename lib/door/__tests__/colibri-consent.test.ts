// @vitest-environment node
//
// Getting the Colibri grant by a person's consent: what is asked for, where,
// how the answer comes back, and what is checked before a grant is handed on.
// The only servers here are ones this file starts on 127.0.0.1, on ports the
// system picks, and stops.
import { createHash, createPublicKey, verify } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consentClientId, consentScope, grantScopeProblem, membersSpaceOf, obtainConsent, type ConsentOptions } from '../connectors/colibri-consent.ts'
import { oauthEndpoints, httpSend } from '../connectors/colibri-http.ts'
import { MEMBER, MESSAGE, REACTION, scopeProblem } from '../connectors/colibri.ts'
import { answerJson, browse, FAKE_AGENT, FAKE_ORG, FAKE_ROOM, startConsentServer, type ConsentServer } from '../testing/fake-consent-server.ts'

const worlds: ConsentServer[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })
async function world(): Promise<ConsentServer> { const w = await startConsentServer(); worlds.push(w); return w }
const part = (jwt: string, i: number): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString())
const thrown = async (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('it went through') }, (e: Error) => e)
const portOpen = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})

/** A consent against `w`, where the person says yes the moment the address is shown. `over` changes what the browser is sent back with. */
function consent(w: ConsentServer, o: Partial<ConsentOptions> & { over?: Record<string, string | null>; pages?: { status: number; text: string }[]; shown?: string[] } = {}): Promise<Awaited<ReturnType<typeof obtainConsent>>> {
  const { over, pages, shown, ...rest } = o
  return obtainConsent({
    did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true,
    show: (url) => { shown?.push(url); void browse(w.approve(url, over)).then((page) => pages?.push(page)) },
    ...rest,
  })
}

describe('Colibri consent: what is asked for', () => {
  it('asks for exactly one room: to read it and to make and remove its messages and reactions, never to change one, and read access to the member records of the members space', () => {
    expect(consentScope(FAKE_ROOM)).toBe(`atproto space:social.colibri.beta.channel.text?authority=${FAKE_ORG}&skey=garden&collection=social.colibri.beta.message&collection=social.colibri.beta.reaction&action=read&action=create&action=delete space:social.colibri.beta.community.members?authority=${FAKE_ORG}&skey=self&collection=social.colibri.beta.member&action=read`)
    expect(consentScope(FAKE_ROOM)).not.toMatch(/action=update/)
    // It is the scope the connector itself takes for this room, and for no other.
    expect(scopeProblem(consentScope(FAKE_ROOM), FAKE_ROOM, [membersSpaceOf(FAKE_ROOM)])).toBeUndefined()
    expect(scopeProblem(consentScope(FAKE_ROOM), FAKE_ROOM.replace('/garden', '/greenhouse'), [membersSpaceOf(FAKE_ROOM)])).toBe('the session reaches a room other than its own')
    expect(consentScope(FAKE_ROOM)).not.toMatch(/manage/)
  })

  it('refuses a room whose name could add a part to the scope', () => {
    for (const key of ['garden&manage=1', 'garden&action=manage', 'a%26b', 'a+b', 'a=b', 'a?b', 'a#b']) {
      expect(() => consentScope(`at:space/${FAKE_ORG}/social.colibri.beta.channel.text/${key}`)).toThrow('colibri consent: the room is named with a character a scope cannot carry')
    }
    expect(() => consentScope('not a space')).toThrow('colibri consent: the room is not a channel space')
  })

  it('names the client by the room alone, as a loopback client, so the same name can be built again later', () => {
    const id = new URL(consentClientId(FAKE_ROOM))
    expect(id.origin + id.pathname).toBe('http://localhost/')
    expect(Object.fromEntries(id.searchParams)).toEqual({ redirect_uri: 'http://127.0.0.1/callback', scope: consentScope(FAKE_ROOM) })
    expect(consentClientId(FAKE_ROOM)).toBe(consentClientId(FAKE_ROOM))
  })
})

describe('Colibri consent: finding the sign-in server', () => {
  it('finds the pushed-request and consent-page addresses under the same same-origin rule as the token endpoint', async () => {
    const w = await world()
    const get = (url: string, o: { maxBytes: number }): ReturnType<typeof httpSend> => httpSend(url, { method: 'GET', allowLoopbackHttp: true, ...o })
    expect(await oauthEndpoints(w.base, get)).toEqual({ issuer: w.base, token: `${w.base}/oauth/token`, revocation: `${w.base}/oauth/revoke`, pushed: `${w.base}/oauth/par`, authorization: `${w.base}/oauth/authorize` })
    for (const name of ['pushed_authorization_request_endpoint', 'authorization_endpoint']) {
      w.metadata = { [name]: 'https://collector.example.com/x' }
      await expect(oauthEndpoints(w.base, get)).rejects.toThrow('colibri http: the sign-in server names a place to ask for consent that is not its own')
    }
  })

  it('asks nothing of a server that names any endpoint on another origin, and sends that origin nothing', async () => {
    const elsewhere = await world()
    const cases: [string, string, string][] = [
      ['pushed_authorization_request_endpoint', '/oauth/par', 'colibri http: the sign-in server names a place to ask for consent that is not its own'],
      ['authorization_endpoint', '/oauth/authorize', 'colibri http: the sign-in server names a place to ask for consent that is not its own'],
      ['token_endpoint', '/oauth/token', 'colibri http: the sign-in server does not say where to sign in'],
      ['revocation_endpoint', '/oauth/revoke', 'colibri http: the sign-in server names a place to end grants that is not its own'],
    ]
    for (const [name, path, message] of cases) {
      const w = await world()
      w.metadata = { [name]: `${elsewhere.base}${path}` }
      const shown: string[] = []
      expect((await thrown(consent(w, { shown }))).message).toBe(message)
      expect([shown, w.count('/oauth/'), w.issued]).toEqual([[], 0, []])
    }
    expect(elsewhere.seen).toEqual([])
  })

  it('asks for no grant where the server has no way to end one, or does not say where to ask', async () => {
    const w = await world()
    w.metadata = { revocation_endpoint: undefined }
    expect((await thrown(consent(w))).message).toBe('colibri consent: the sign-in server has no way to end a grant, so none is asked for')
    w.metadata = { pushed_authorization_request_endpoint: undefined }
    expect((await thrown(consent(w))).message).toBe('colibri consent: the sign-in server does not say where to ask for consent')
    w.routes.push([`/${FAKE_AGENT}`, (_, res) => answerJson(res, 404, {})])
    expect((await thrown(consent(w))).message).toBe('colibri consent: the server of the agent account could not be found')
    expect(w.count('/oauth/')).toBe(0)
  })

  it('refuses a sign-in server on this machine unless the tests-only allowance is on, and a process with a proxy', async () => {
    const w = await world()
    expect((await thrown(consent(w, { allowLoopbackHttp: false }))).message).toBe('colibri consent: the server of the agent account could not be found')
    expect(w.seen).toEqual([])
    expect((await thrown(consent(w, { env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.com' } }))).message).toMatch(/^colibri http: a proxy is set for this process/)
    expect(w.seen).toEqual([])
  })
})

describe('Colibri consent: the answer comes back to a listener on this machine', () => {
  it('pushes the request with PKCE and a key proof, shows the consent page, trades the code and hands on a checked grant', async () => {
    const w = await world()
    const shown: string[] = []
    const pages: { status: number; text: string }[] = []
    const got = await consent(w, { shown, pages })
    expect(got).toMatchObject({ grant: w.issued[0], scope: consentScope(FAKE_ROOM), clientId: consentClientId(FAKE_ROOM) })
    expect(w.revoked).toEqual([])

    // What was pushed: this client, this scope, a challenge, and a redirect to 127.0.0.1 on the listener's own port.
    const asked = w.pushed[0]
    expect(asked).toMatchObject({ client_id: consentClientId(FAKE_ROOM), response_type: 'code', response_mode: 'query', scope: consentScope(FAKE_ROOM), code_challenge_method: 'S256', login_hint: FAKE_AGENT })
    expect(asked.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(asked.state.length).toBeGreaterThanOrEqual(20)
    // The page a person opens is the server's own, and carries only the client and the request's handle.
    const page = new URL(shown[0])
    expect(page.origin + page.pathname).toBe(`${w.base}/oauth/authorize`)
    expect([...page.searchParams.keys()]).toEqual(['client_id', 'request_uri'])

    // The code went to the token endpoint with the verifier of the challenge, under a proof by the key that is handed back.
    const trade = w.seen.find((s) => s.url === '/oauth/token') as ConsentServer['seen'][number]
    const form = Object.fromEntries(new URLSearchParams(trade.body))
    expect(form).toMatchObject({ grant_type: 'authorization_code', client_id: consentClientId(FAKE_ROOM), redirect_uri: asked.redirect_uri })
    expect(createHash('sha256').update(form.code_verifier).digest('base64url')).toBe(asked.code_challenge)
    const proof = String(trade.headers.dpop)
    expect(part(proof, 1)).toMatchObject({ htm: 'POST', htu: `${w.base}/oauth/token` })
    expect(got.dpopKey).toMatchObject({ kty: 'EC', crv: 'P-256' })
    expect(typeof got.dpopKey.d).toBe('string')
    const { d: _d, ...publicHalf } = got.dpopKey
    void _d
    expect(part(proof, 0).jwk).toEqual({ kty: 'EC', crv: 'P-256', x: publicHalf.x, y: publicHalf.y })
    const [h, p, sig] = proof.split('.')
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: publicHalf, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true)
    expect(String(w.pushed.length)).toBe('1')
  })

  it('answers the expected path once with a plain page that carries nothing of the answer, and nothing else at all', async () => {
    const w = await world()
    const pages: { status: number; text: string }[] = []
    let port = 0
    // The code is traded only after the browser has come back a second time, so the listener is still up then.
    let visited: () => void = () => {}
    w.tokenGate = new Promise((resolve) => { visited = resolve })
    const got = await obtainConsent({
      did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true,
      show: (url, how) => {
        const back = w.approve(url)
        port = Number(new URL(how.redirectUri).port)
        void (async () => {
          pages.push(await browse(`http://127.0.0.1:${port}/favicon.ico`))
          pages.push(await browse(`http://127.0.0.1:${port}/`))
          pages.push(await browse(back))
          pages.push(await browse(back))
          pages.push(await browse(back.replace('CODE-', 'OTHER-')))
          visited()
        })()
      },
    })
    const page = '<!doctype html><meta charset="utf-8"><title>Swarm Map</title><p>You can close this tab and go back to the terminal.</p>'
    expect(pages).toEqual([{ status: 404, text: '' }, { status: 404, text: '' }, { status: 200, text: page }, { status: 404, text: '' }, { status: 404, text: '' }])
    // The first answer is the one that was used.
    expect(got.grant).toBe(w.issued[0])
    expect(w.count('/oauth/token')).toBe(1)
    // The listener is closed once the grant is in hand.
    expect(await portOpen(port)).toBe(false)
  })

  it('turns away an answer with another request\'s state, or none, and keeps waiting: the real answer after it is still taken', async () => {
    const w = await world()
    const pages: { status: number; text: string }[] = []
    const got = await obtainConsent({
      did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true,
      show: (url) => {
        void (async () => {
          // Something else on this machine gets to the listener first, three times.
          pages.push(await browse(w.approve(url, { state: 'someone-elses-state' })))
          pages.push(await browse(w.approve(url, { state: null })))
          pages.push(await browse(w.approve(url, { state: '' })))
          pages.push(await browse(w.approve(url)))
        })()
      },
    })
    expect(pages.map((p) => [p.status, p.text === ''])).toEqual([[400, true], [400, true], [400, true], [200, false]])
    expect(got.grant).toBe(w.issued[0])
    expect(w.count('/oauth/token')).toBe(1)
  })

  it('an answer with another state alone never ends the wait early: it runs out its time, and nothing is traded', async () => {
    const w = await world()
    const pages: { status: number; text: string }[] = []
    const err = await thrown(obtainConsent({
      did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, waitMs: 150,
      show: (url) => { void browse(w.approve(url, { state: 'someone-elses-state' })).then((p) => pages.push(p)) },
    }))
    expect(err.message).toBe('colibri consent: no answer came back in time. Nothing was issued')
    expect(pages).toEqual([{ status: 400, text: '' }])
    expect([w.count('/oauth/token'), w.issued]).toEqual([0, []])
  })

  it('takes the answer by GET only: any other method gets nothing and does not use the listener up', async () => {
    const w = await world()
    const statuses: number[] = []
    const send = (method: string, url: string): Promise<number> => new Promise((resolve, reject) => {
      const req = http.request(url, { method }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
      req.on('error', reject)
      req.end()
    })
    const got = await obtainConsent({
      did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true,
      show: (url) => {
        const back = w.approve(url)
        void (async () => {
          for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) statuses.push(await send(method, back))
          statuses.push(await send('GET', back))
        })()
      },
    })
    expect(statuses).toEqual([404, 404, 404, 404, 404, 200])
    expect(got.grant).toBe(w.issued[0])
  })

  it('listens on 127.0.0.1 and on no other address of this machine', async () => {
    const w = await world()
    const listen = vi.spyOn(net.Server.prototype, 'listen')
    try {
      await consent(w)
      // One listener was opened for the answer, on a port the system picks, on this machine's own address.
      expect(listen.mock.calls.map((args) => args.slice(0, 2))).toEqual([[0, '127.0.0.1']])
    } finally { listen.mockRestore() }
  })

  it('sends the pushed request once more with the nonce a server asks for', async () => {
    const w = await world()
    let n = 0
    w.routes.push(['/oauth/par', (req, res) => {
      n++
      if (part(String(req.headers.dpop), 1).nonce !== 'nonce-7') return answerJson(res, 400, { error: 'use_dpop_nonce' }, { 'dpop-nonce': 'nonce-7' })
      answerJson(res, 400, { error: 'invalid_request', error_description: 'no' })
    }])
    expect((await thrown(consent(w))).message).toBe('colibri consent: the sign-in server did not take the request (status 400 invalid_request)')
    expect(n).toBe(2)
  })

  it('gives up when no answer comes back in time, and closes its listener', async () => {
    const w = await world()
    let port = 0
    const err = await thrown(obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, waitMs: 40, show: (_, how) => { port = Number(new URL(how.redirectUri).port) } }))
    expect(err.message).toBe('colibri consent: no answer came back in time. Nothing was issued')
    expect(port).toBeGreaterThan(0)
    expect(await portOpen(port)).toBe(false)
    expect([w.count('/oauth/token'), w.issued]).toEqual([0, []])
  })

  it('closes its listener when the request is not taken, and when the answer is refused', async () => {
    const w = await world()
    let port = 0
    const show = (url: string, how: { redirectUri: string }): void => { port = Number(new URL(how.redirectUri).port); void browse(w.approve(url, { iss: 'https://other.example.com' })) }
    await thrown(obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, show }))
    expect(await portOpen(port)).toBe(false)
    // A request the server turns away: the listener was opened for it, on the port in the redirect, and is closed.
    w.routes.push(['/oauth/par', (_, res) => answerJson(res, 500, {})])
    const before = w.seen.length
    await thrown(consent(w))
    const turnedAway = Number(new URL(Object.fromEntries(new URLSearchParams(w.seen[w.seen.length - 1].body)).redirect_uri).port)
    expect(w.seen.length).toBeGreaterThan(before)
    expect(await portOpen(turnedAway)).toBe(false)
  })
})

describe('Colibri consent: the answer is pasted in', () => {
  it('takes the address the browser was sent back to from the operator, and opens no listener', async () => {
    const w = await world()
    let back = ''
    const got = await obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, show: (url) => { back = w.approve(url) }, paste: async () => `  ${back}\n` })
    expect(w.pushed[0].redirect_uri).toBe('http://127.0.0.1/callback')
    expect(got.grant).toBe(w.issued[0])
    // The answer may sit after a # where the server puts it there.
    let again = ''
    const second = await obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, show: (url) => { again = w.approve(url) }, paste: async () => again.replace('?', '#') })
    expect(second.grant).toBe(w.issued[1])
  })

  it('refuses text that is not that address, and stops waiting for it in time', async () => {
    const w = await world()
    const paste = (text: string) => thrown(obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, show: () => {}, paste: async () => text }))
    expect((await paste('yes')).message).toBe('colibri consent: what was pasted is not an address')
    expect((await paste('https://collector.example.com/callback?code=CODE-1')).message).toBe('colibri consent: what was pasted is not the address the browser was sent back to (http://127.0.0.1/callback?...)')
    let gaveUp = false
    const err = await thrown(obtainConsent({
      did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, waitMs: 40, show: () => {},
      paste: (signal) => new Promise(() => { signal.addEventListener('abort', () => { gaveUp = true }) }),
    }))
    expect([err.message, gaveUp]).toEqual(['colibri consent: no answer came back in time. Nothing was issued', true])
    expect(w.count('/oauth/token')).toBe(0)
  })
})

describe('Colibri consent: what is checked before a grant is handed on', () => {
  it('uses no code from an answer that names another server, or none', async () => {
    const message = 'colibri consent: the answer does not come from the sign-in server of this account (its issuer does not match). Its code was not used'
    for (const over of [{ iss: 'https://other.example.com' }, { iss: null }]) {
      const w = await world()
      expect((await thrown(consent(w, { over }))).message).toBe(message)
      // Nothing was traded, so nothing was issued and there is nothing to end.
      expect([w.count('/oauth/token'), w.issued, w.revoked]).toEqual([0, [], []])
    }
  })

  it('uses no code from a pasted answer to another request', async () => {
    for (const over of [{ state: 'someone-elses-state' }, { state: null }]) {
      const w = await world()
      let back = ''
      const err = await thrown(obtainConsent({ did: FAKE_AGENT, space: FAKE_ROOM, plcUrl: w.base, allowLoopbackHttp: true, show: (url) => { back = w.approve(url, over) }, paste: async () => back }))
      expect(err.message).toBe('colibri consent: the answer is not to this request (its state does not match). Its code was not used')
      expect([w.count('/oauth/token'), w.issued, w.revoked]).toEqual([0, [], []])
    }
  })

  it('says so when the person said no, and when the code is not taken', async () => {
    const w = await world()
    expect((await thrown(consent(w, { over: { code: null, error: 'access_denied' } }))).message).toBe('colibri consent: consent was not given (access_denied)')
    expect((await thrown(consent(w, { over: { code: 'CODE-made-up' } }))).message).toBe('colibri consent: the code was not taken (status 400 invalid_grant)')
    expect((await thrown(consent(w, { over: { code: null } }))).message).toBe('colibri consent: the answer carries no code')
    expect([w.issued, w.revoked]).toEqual([[], []])
  })

  const ROOM_PART = `space:social.colibri.beta.channel.text?authority=${FAKE_ORG}&skey=garden`
  const ROLES_PART = `space:social.colibri.beta.community.members?authority=${FAKE_ORG}&skey=self`
  const cols = `&collection=${MESSAGE}&collection=${REACTION}`
  const member = `&collection=${MEMBER}`
  const acts = '&action=read&action=create&action=delete'
  const both = `${cols}${acts}`
  // Each scope a server could answer with that is more than was asked, and why it is refused.
  const WIDER: [string, string][] = [
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read ${ROOM_PART.replace('garden', 'greenhouse')}${both}`, 'the session reaches a room other than its own'],
    [`${consentScope(FAKE_ROOM)} transition:generic`, 'the session reaches beyond its room'],
    [`atproto ${ROOM_PART}&manage=create${both} ${ROLES_PART}${member}&action=read`, 'the session carries a right to manage a room'],
    // No collection named in the room: a server may read that as every collection.
    [`atproto ${ROOM_PART} ${ROLES_PART}${member}&action=read`, 'the session does not name what it may write in its room'],
    [`atproto ${ROOM_PART}&action=read&action=create&action=update&action=delete ${ROLES_PART}${member}&action=read`, 'the session does not name what it may write in its room'],
    // No action named in the room: that is every action, changing a record among them.
    [`atproto ${ROOM_PART}${cols} ${ROLES_PART}${member}&action=read`, 'the session does not name the actions it may take in its room, which gives it all of them'],
    [`atproto ${ROOM_PART}${cols}&action=read&action=create&action=update&action=delete ${ROLES_PART}${member}&action=read`, 'the session may change records in its room, and the agent only makes and removes its own'],
    [`atproto ${ROOM_PART}${both}&action=read_self ${ROLES_PART}${member}&action=read`, 'the grant names an action in its room that was not asked for'],
    [`atproto ${ROOM_PART}&collection=* ${ROLES_PART}${member}&action=read`, 'the session may write more than messages and reactions in its room'],
    [`atproto ${ROOM_PART}${both}&collection=${MEMBER} ${ROLES_PART}${member}&action=read`, 'the session may write more than messages and reactions in its room'],
    [`atproto ${ROOM_PART}${both}&everything=1 ${ROLES_PART}${member}&action=read`, 'the session carries a part of a scope that is not known here'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read&depth=all`, 'the session carries a part of a scope that is not known here'],
    [`atproto ${ROOM_PART}${both}&action=purge ${ROLES_PART}${member}&action=read`, 'the session carries an action that is not known here'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read&action=create`, 'the session reaches a room other than its own'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}`, 'the session reaches a room other than its own'],
    // No collection named in the members space: a server reads that as every collection its type declares.
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}&action=read`, 'the session does not name what it may read in the members space, which gives it all of it'],
    // The members space written out with every collection of its type, as a server answers a request that named none.
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}&collection=social.colibri.beta.label${member}&collection=social.colibri.beta.role&action=read`, 'the session reaches more of the members space than its member records'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read&collection=*`, 'the session reaches more of the members space than its member records'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read&collection=${MESSAGE}`, 'the session reaches more of the members space than its member records'],
    [`atproto ${ROOM_PART}${both} ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read`, 'the grant names a part of its scope twice'],
    [`atproto ${ROOM_PART}${both} ${ROLES_PART}${member}&action=read ${ROLES_PART}${member}&action=read`, 'the grant names a part of its scope twice'],
  ]
  // Each scope with less than was asked, and what the agent could then not do.
  const LESS: [string, string][] = [
    [`atproto ${ROOM_PART}${both}`, 'the grant gives no read access to the community\'s members space, so the agent could not know who holds which role'],
    [`atproto ${ROOM_PART}&collection=${MESSAGE}${acts} ${ROLES_PART}${member}&action=read`, 'the grant does not let the agent react in its room'],
    [`atproto ${ROOM_PART}&collection=${REACTION}${acts} ${ROLES_PART}${member}&action=read`, 'the grant does not let the agent post messages in its room'],
    [`atproto ${ROOM_PART}${cols}&action=read ${ROLES_PART}${member}&action=read`, 'the session leaves out what the agent needs to do in its room (create, delete)'],
    [`atproto ${ROOM_PART}${cols}&action=read&action=create ${ROLES_PART}${member}&action=read`, 'the session leaves out what the agent needs to do in its room (delete)'],
    [`atproto ${ROOM_PART}${cols}&action=read_self&action=create&action=delete ${ROLES_PART}${member}&action=read`, 'the session leaves out what the agent needs to do in its room (read)'],
    [`atproto ${ROLES_PART}${member}&action=read`, 'the session is not pinned to its room'],
    ['atproto', 'the session is not pinned to its room'],
    ['', 'the session carries no scope'],
  ]

  it('takes the scope that was asked, as it was sent and as a server may write it out, and no other', () => {
    for (const same of [
      consentScope(FAKE_ROOM),
      // The room's actions and its parts in another order.
      `atproto ${ROLES_PART}${member}&action=read ${ROOM_PART}&action=delete&collection=${REACTION}&action=create&collection=${MESSAGE}&action=read`,
    ]) expect([same, grantScopeProblem(same, FAKE_ROOM)]).toEqual([same, undefined])
    for (const [scope, why] of [...WIDER, ...LESS]) expect([scope, grantScopeProblem(scope, FAKE_ROOM)]).toEqual([scope, why])
  })

  it('ends a grant that came back wider than the room, and hands nothing on', async () => {
    for (const [scope, why] of WIDER) {
      const w = await world()
      w.tokenAnswer = { scope }
      const err = await thrown(consent(w))
      expect([scope, err.message]).toEqual([scope, `colibri consent: ${why}. What was issued has been ended at the server`])
      expect([w.issued.length, w.revoked]).toEqual([1, w.issued])
    }
  })

  it('ends a grant that came back with less than the agent needs, and says what is missing', async () => {
    for (const [scope, why] of LESS) {
      const w = await world()
      w.tokenAnswer = { scope }
      const err = await thrown(consent(w))
      expect([scope, err.message]).toEqual([scope, `colibri consent: ${why}. What was issued has been ended at the server`])
      expect([w.issued.length, w.revoked]).toEqual([1, w.issued])
    }
  })

  it('takes a grant whose parts the server wrote out in another order', async () => {
    const w = await world()
    const written = `atproto ${ROLES_PART}${member}&action=read ${ROOM_PART}&action=delete&collection=${REACTION}&action=create&collection=${MESSAGE}&action=read`
    w.tokenAnswer = { scope: written }
    expect(await consent(w)).toMatchObject({ grant: w.issued[0], scope: written })
    expect(w.revoked).toEqual([])
  })

  it('ends a grant issued to another account or not bound to the key, and hands nothing on', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ sub: 'did:plc:alcealcealcealcealcealce' }, 'consent was given by another account than the agent\'s'],
      [{ sub: undefined }, 'consent was given by another account than the agent\'s'],
      [{ scope: undefined }, 'the session carries no scope'],
      [{ token_type: 'Bearer' }, 'the grant is not bound to the key'],
    ]
    for (const [tokenAnswer, why] of cases) {
      const w = await world()
      w.tokenAnswer = tokenAnswer
      const err = await thrown(consent(w))
      expect(err.message).toBe(`colibri consent: ${why}. What was issued has been ended at the server`)
      expect(w.issued.length).toBe(1)
      expect(w.revoked).toEqual(w.issued)
      // The grant is ended as the client it was issued to, under a proof by the key it is bound to.
      const end = w.seen.find((s) => s.url === '/oauth/revoke') as ConsentServer['seen'][number]
      expect(Object.fromEntries(new URLSearchParams(end.body)).client_id).toBe(consentClientId(FAKE_ROOM))
      expect(part(String(end.headers.dpop), 0).jwk).toEqual(part(String((w.seen.find((s) => s.url === '/oauth/token') as ConsentServer['seen'][number]).headers.dpop), 0).jwk)
      expect(err.message).not.toContain(w.issued[0])
    }
  })

  it('ends the session where no grant to keep came with it, and says plainly when what was issued could not be ended', async () => {
    const w = await world()
    w.tokenAnswer = { refresh_token: undefined, access_token: 'ACCESS-ONLY' }
    expect((await thrown(consent(w))).message).toBe('colibri consent: the sign-in server issued no grant to keep. What was issued has been ended at the server')
    expect(w.revoked).toEqual(['ACCESS-ONLY'])

    const down = await world()
    down.tokenAnswer = { sub: 'did:plc:alcealcealcealcealcealce' }
    down.routes.push(['/oauth/revoke', (_, res) => answerJson(res, 503, {})])
    const err = await thrown(consent(down))
    expect(err.message).toBe('colibri consent: consent was given by another account than the agent\'s. What was issued could NOT be ended at the server (colibri http: the grant was not ended (status 503)); end it from the account\'s own settings')
    expect(err.message).not.toContain(down.issued[0])
  })

  it('puts no code, grant or key in what it throws, whatever the server sends back', async () => {
    const w = await world()
    const said: string[] = []
    const echo = (status: number) => (req: ConsentServer['seen'][number], res: Parameters<typeof answerJson>[0]): void => {
      const all = `${req.url} ${JSON.stringify(req.headers)} ${req.body}`
      answerJson(res, status, { error: all, error_description: all, message: all })
    }
    for (const status of [400, 401, 500, 200]) {
      w.routes.length = 0
      w.routes.push(['/oauth/token', echo(status)])
      const err = await thrown(consent(w))
      said.push(`${err.message}\n${String(err.stack)}`)
    }
    expect(said.length).toBe(4)
    for (const line of said) {
      expect(line).not.toMatch(/CODE-\d/)
      expect(line).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.eyJ/)
      expect(line).not.toMatch(/code_verifier=/)
    }
  })
})
