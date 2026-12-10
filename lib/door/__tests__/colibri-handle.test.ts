// @vitest-environment node
//
// Looking a handle up: which account it stands for, found the two AT Protocol
// ways and held to the account's own document. The only servers here are ones
// this file starts on 127.0.0.1, on ports the system picks, and stops; the
// only name servers are fakes there too. Every name and account is made up.
import dgram from 'node:dgram'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { httpSend, type HttpAnswer, type HttpAsk, type Resolver } from '../connectors/colibri-http.ts'
import { ColibriNotSent } from '../connectors/colibri.ts'
import { DOCUMENT_BYTES, HANDLE_ANSWER_BYTES, lookUpHandle, txtLookup, type HandleLookupOptions, type TxtLookup } from '../connectors/colibri-handle.ts'

const HANDLE = 'name.example.com'
const DID = 'did:plc:agentagentagentagentagen'
const OTHER = 'did:plc:otherotherotherotherothe'
const PLC = 'https://directory.example.org'

type Hit = { method: string; url: string }
const servers: http.Server[] = []
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)) } })
async function serve(handler: http.RequestListener): Promise<{ at: string; hits: Hit[]; open: () => number }> {
  const hits: Hit[] = []
  let open = 0
  const s = http.createServer((req, res) => { hits.push({ method: req.method ?? '', url: req.url ?? '' }); handler(req, res) })
  s.on('connection', (socket) => { open++; socket.on('close', () => { open-- }) })
  servers.push(s)
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return { at: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, hits, open: () => open }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const text = (body: string, status = 200): http.RequestListener => (_req, res) => { res.writeHead(status, { 'content-type': 'text/plain' }); res.end(body) }
const json = (body: unknown, status = 200): http.RequestListener => (_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
const doc = (did: string, names: unknown = [`at://${HANDLE}`]): Record<string, unknown> => ({ id: did, alsoKnownAs: names, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.org' }] })
const noTxt: TxtLookup = async () => { throw new Error('ENOTFOUND') }
const txtOf = (...records: string[][]): TxtLookup & { asked: string[] } => {
  const asked: string[] = []
  return Object.assign(async (name: string) => { asked.push(name); return records }, { asked })
}

/**
 * The guarded sender, with the hosts a test names pointed at its servers on 127.0.0.1. A look-up
 * always asks over https and a handle has no port, so this is the one thing a test changes; the
 * limits, the counting and the refusals are the real sender's. A host it does not name goes to
 * the real sender as it is, and what that throws is kept.
 */
function via(hosts: Record<string, string>): NonNullable<HandleLookupOptions['send']> & { asked: string[]; thrown: Error[] } {
  const asked: string[] = []
  const thrown: Error[] = []
  const send = async (url: string, ask: HttpAsk): Promise<HttpAnswer> => {
    asked.push(url)
    const u = new URL(url)
    const to = hosts[u.host]
    try {
      return await (to === undefined ? httpSend(url, ask) : httpSend(`${to}${u.pathname}`, { ...ask, allowLoopbackHttp: true }))
    } catch (err) { thrown.push(err as Error); throw err }
  }
  return Object.assign(send, { asked, thrown })
}
const noProxy = { env: {} }

describe('looking a handle up: finding the account', () => {
  it('finds it over https, at the handle\'s own host, and checks it in the account\'s document at the directory', async () => {
    const host = await serve(text(`${DID}\n`))
    const plc = await serve(json(doc(DID)))
    const send = via({ [HANDLE]: host.at, 'directory.example.org': plc.at })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, txt: noTxt })).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(host.hits).toEqual([{ method: 'GET', url: '/.well-known/atproto-did' }])
    expect(plc.hits).toEqual([{ method: 'GET', url: `/${DID}` }])
    expect(send.asked).toEqual([`https://${HANDLE}/.well-known/atproto-did`, `${PLC}/${DID}`])
  })

  it('finds it in the name system, under _atproto, where the host answers nothing', async () => {
    const host = await serve(text('not here', 404))
    const plc = await serve(json(doc(DID)))
    const txt = txtOf(['v=spf1 -all'], ['did=', DID], ['something else'])
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt })).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(txt.asked).toEqual([`_atproto.${HANDLE}`])
  })

  it('takes what is typed in upper case or with an @ as the same handle, and asks for it in lower case', async () => {
    const host = await serve(text(DID))
    const plc = await serve(json(doc(DID)))
    const send = via({ [HANDLE]: host.at, 'directory.example.org': plc.at })
    expect(await lookUpHandle(' @Name.Example.COM ', { ...noProxy, plcUrl: PLC, send, txt: noTxt })).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(send.asked[0]).toBe(`https://${HANDLE}/.well-known/atproto-did`)
  })

  it('takes both ways where they name the same account', async () => {
    const host = await serve(text(DID))
    const plc = await serve(json(doc(DID)))
    expect((await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: txtOf([`did=${DID}`]) })).ok).toBe(true)
  })

  it('refuses a handle the two ways name different accounts for, and reads neither account\'s document', async () => {
    const host = await serve(text(DID))
    const plc = await serve(json(doc(DID)))
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: txtOf([`did=${OTHER}`]) })).toEqual({ ok: false, why: 'two-accounts' })
    expect(plc.hits).toEqual([])
  })

  it('takes no account from a name system that names two, and none from an answer that is not an account id', async () => {
    const plc = await serve(json(doc(DID)))
    for (const [body, records] of [
      ['nothing', [[`did=${DID}`], [`did=${OTHER}`]]], ['<html>did:plc:agentagentagentagentagen</html>', []], [`${DID} ${OTHER}`, []], ['did:plc:short', [['did=did:plc:short']]],
      ['did:key:zabc', [[`DID=${DID}`]]], [`${DID}/path`, [[` did=${DID}`]]], ['did:web:name.example.com:user:one', []], ['', [[]]],
    ] as [string, string[][]][]) {
      const host = await serve(text(body))
      expect([body, await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: txtOf(...records) })]).toEqual([body, { ok: false, why: 'no-account' }])
    }
    expect(plc.hits).toEqual([])
  })

  it('reads the document of a did:web account at that account\'s own host', async () => {
    const web = 'did:web:id.example.org'
    const host = await serve(text(web))
    const own = await serve(json(doc(web)))
    const plc = await serve(json(doc(web)))
    const send = via({ [HANDLE]: host.at, 'id.example.org': own.at, 'directory.example.org': plc.at })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, txt: noTxt })).toEqual({ ok: true, did: web, handle: HANDLE })
    expect(own.hits).toEqual([{ method: 'GET', url: '/.well-known/did.json' }])
    expect(plc.hits).toEqual([])
  })

  it('does not read a did:web account that names a port: only the default port of its host is ever asked', async () => {
    for (const web of ['did:web:id.example.org%3A8443', 'did:web:id.example.org%3A22', 'did:web:id.example.org%3A443']) {
      const host = await serve(text(web))
      const own = await serve(json(doc(web)))
      const send = via({ [HANDLE]: host.at, 'id.example.org': own.at, 'id.example.org:8443': own.at, 'id.example.org:22': own.at })
      expect([web, await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, txt: txtOf([`did=${web}`]) })]).toEqual([web, { ok: false, why: 'not-read' }])
      expect(send.asked).toEqual([`https://${HANDLE}/.well-known/atproto-did`])
      expect(own.hits).toEqual([])
    }
  })

  it('asks nothing at all for what is not a handle', async () => {
    const send = via({})
    const txt = txtOf()
    for (const typed of ['127.0.0.1', 'localhost', 'name.example.com/xrpc', 'name.example.com:8080', 'user@name.example.com', 'https://name.example.com', 'nаme.example.com', 'name.example.com.', DID, '']) {
      expect([typed, await lookUpHandle(typed, { ...noProxy, send, txt })]).toEqual([typed, { ok: false, why: 'not-a-handle' }])
    }
    expect([send.asked, txt.asked]).toEqual([[], []])
  })

  it('does not run where the process sends its requests through a proxy', async () => {
    const send = via({})
    expect(await lookUpHandle(HANDLE, { env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.org:3128' }, send, txt: noTxt })).toEqual({ ok: false, why: 'proxy' })
    expect(send.asked).toEqual([])
  })
})

describe('looking a handle up: the account must name the handle back', () => {
  const answerWith = async (document: unknown, status = 200): Promise<unknown> => {
    const host = await serve(text(DID))
    const plc = await serve(json(document, status))
    return lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: noTxt })
  }

  it('refuses where the handle finds an account whose document does not name the handle', async () => {
    for (const names of [[], undefined, null, 'at://name.example.com', {}, [null, 7]]) {
      expect([names, await answerWith({ ...doc(DID), alsoKnownAs: names })]).toEqual([names, { ok: false, why: 'not-named' }])
    }
  })

  it('refuses where the document names a different handle, however close', async () => {
    for (const name of ['at://other.example.com', `at://${HANDLE}.evil.example.org`, `at://sub.${HANDLE}`, `https://${HANDLE}`, HANDLE, `at://${HANDLE}/`, `at://${HANDLE}.`, ` at://${HANDLE}`, 'at://nаme.example.com', 'at://Kame.example.com']) {
      expect([name, await answerWith(doc(DID, [name]))]).toEqual([name, { ok: false, why: 'not-named' }])
    }
  })

  it('does not fold a letter that only looks plain into the plain one: a Kelvin sign is not a k', async () => {
    const host = await serve(text(DID))
    const plc = await serve(json(doc(DID, ['at://\u212aelvin.example.com'])))
    expect('at://\u212aelvin.example.com'.toLowerCase()).toBe('at://kelvin.example.com')
    expect(await lookUpHandle('kelvin.example.com', { ...noProxy, plcUrl: PLC, send: via({ 'kelvin.example.com': host.at, 'directory.example.org': plc.at }), txt: noTxt })).toEqual({ ok: false, why: 'not-named' })
  })

  it('refuses a document that is another account\'s, or is no document', async () => {
    for (const document of [doc(OTHER), { alsoKnownAs: [`at://${HANDLE}`] }, [doc(DID)], 'text', null]) {
      expect([document, await answerWith(document)]).toEqual([document, { ok: false, why: 'not-named' }])
    }
  })

  it('takes the handle among other names, and written in upper case', async () => {
    expect(await answerWith(doc(DID, ['at://old.example.com', `at://${HANDLE}`]))).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(await answerWith(doc(DID, ['at://Name.Example.COM']))).toEqual({ ok: true, did: DID, handle: HANDLE })
  })

  it('says the account could not be read where the directory does not answer with it', async () => {
    for (const status of [404, 410, 500, 302]) expect([status, await answerWith(doc(DID), status)]).toEqual([status, { ok: false, why: 'not-read' }])
  })
})

describe('looking a handle up: where a request may go', () => {
  const INSIDE: [string, string][] = [
    ['a private address', '10.0.0.5'], ['a private address', '192.168.1.10'], ['a private address', '172.16.0.9'], ['this machine', '127.0.0.1'], ['this machine', '::1'],
    ['a link-local address', '169.254.10.10'], ['the metadata address', '169.254.169.254'], ['a link-local address', 'fe80::1'], ['a private address', 'fd00::5'],
    ['a private address behind an IPv4-mapped one', '::ffff:10.0.0.5'], ['this network', '0.0.0.0'], ['a shared address', '100.64.0.1'],
  ]

  it.each(INSIDE)('refuses a handle whose host is at %s (%s), before anything is sent', async (_what, address) => {
    const resolve: Resolver = async () => [{ address, family: address.includes(':') ? 6 : 4 }]
    const send = via({})
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, resolve, txt: noTxt, timeoutMs: 500 })).toEqual({ ok: false, why: 'no-account' })
    expect(send.thrown).toHaveLength(1)
    expect(send.thrown[0]).toBeInstanceOf(ColibriNotSent)
    expect(send.thrown[0].message).toMatch(/refusing to send/)
  })

  it('refuses a host that has one public address and one inside', async () => {
    const resolve: Resolver = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }]
    const send = via({})
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, resolve, txt: noTxt, timeoutMs: 500 })).toEqual({ ok: false, why: 'no-account' })
    expect(send.thrown[0].message).toMatch(/refusing to send/)
  })

  it('refuses a did:web account whose own host is inside: its document is not asked for', async () => {
    const web = 'did:web:inside.example.org'
    const resolve: Resolver = async () => [{ address: '10.0.0.5', family: 4 }]
    const host = await serve(text(web))
    const send = via({ [HANDLE]: host.at })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, resolve, txt: noTxt, timeoutMs: 500 })).toEqual({ ok: false, why: 'not-read' })
    expect(send.asked).toEqual([`https://${HANDLE}/.well-known/atproto-did`, 'https://inside.example.org/.well-known/did.json'])
    expect(send.thrown[0]).toBeInstanceOf(ColibriNotSent)
  })

  it('follows no redirect: a host that points elsewhere, inside or not, is not an answer, and the place it points to is never asked', async () => {
    const inside = await serve(text(DID))
    const host = await serve((_req, res) => { res.writeHead(302, { location: `${inside.at}/.well-known/atproto-did` }); res.end(DID) })
    const plc = await serve(json(doc(DID)))
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: noTxt })).toEqual({ ok: false, why: 'no-account' })
    expect([host.hits.length, inside.hits, plc.hits]).toEqual([1, [], []])
    // The same for the account's document.
    const web = 'did:web:id.example.org'
    const named = await serve(text(web))
    const own = await serve((_req, res) => { res.writeHead(307, { location: `${inside.at}/.well-known/did.json` }); res.end(JSON.stringify(doc(web))) })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: named.at, 'id.example.org': own.at }), txt: noTxt })).toEqual({ ok: false, why: 'not-read' })
    expect([own.hits.length, inside.hits]).toEqual([1, []])
  })

  it('asks over https only, once each, with GET, and sends nothing of its own along', async () => {
    const seen: http.IncomingHttpHeaders[] = []
    const host = await serve((req, res) => { seen.push(req.headers); res.writeHead(500); res.end() })
    const send = via({ [HANDLE]: host.at })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send, txt: noTxt })).toEqual({ ok: false, why: 'no-account' })
    expect(host.hits).toEqual([{ method: 'GET', url: '/.well-known/atproto-did' }])
    expect(send.asked.every((url) => url.startsWith('https://'))).toBe(true)
    expect(Object.keys(seen[0]).sort()).toEqual(['accept', 'connection', 'host'])
  })
})

describe('looking a handle up: limits', () => {
  it('takes no answer longer than a few thousand bytes, from the host or from the directory', async () => {
    expect([HANDLE_ANSWER_BYTES, DOCUMENT_BYTES].every((n) => n <= 8000)).toBe(true)
    const big = await serve(text(`${DID}\n${' '.repeat(HANDLE_ANSWER_BYTES)}`))
    const plc = await serve(json(doc(DID)))
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: big.at, 'directory.example.org': plc.at }), txt: noTxt })).toEqual({ ok: false, why: 'no-account' })
    expect(plc.hits).toEqual([])
    const host = await serve(text(DID))
    const bigDoc = await serve(json({ ...doc(DID), padding: 'x'.repeat(DOCUMENT_BYTES) }))
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': bigDoc.at }), txt: noTxt })).toEqual({ ok: false, why: 'not-read' })
    // An answer of no declared length is cut at the same place.
    const endless = await serve((_req, res) => { res.writeHead(200); const more = setInterval(() => res.write('x'.repeat(1024)), 1); res.on('close', () => clearInterval(more)) })
    const began = Date.now()
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: endless.at, 'directory.example.org': plc.at }), txt: noTxt, timeoutMs: 3000 })).toEqual({ ok: false, why: 'no-account' })
    expect(Date.now() - began).toBeLessThan(1500)
    await sleep(20)
    expect(endless.open()).toBe(0)
  })

  it('gives up on a host, a directory and a name system that do not answer, each within its time, and leaves no socket open', async () => {
    const silent = await serve(() => { /* never answers */ })
    const plc = await serve(json(doc(DID)))
    let began = Date.now()
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: silent.at, 'directory.example.org': plc.at }), txt: noTxt, timeoutMs: 150 })).toEqual({ ok: false, why: 'no-account' })
    expect(Date.now() - began).toBeLessThan(1000)
    const host = await serve(text(DID))
    began = Date.now()
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': silent.at }), txt: noTxt, timeoutMs: 150 })).toEqual({ ok: false, why: 'not-read' })
    expect(Date.now() - began).toBeLessThan(1000)
    // A name system that never answers costs its time and no more, and what the host said still counts.
    const never: TxtLookup = () => new Promise(() => { /* never */ })
    began = Date.now()
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: never, timeoutMs: 150 })).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(Date.now() - began).toBeLessThan(1000)
    await sleep(20)
    expect(silent.open()).toBe(0)
  })

  it('a resolver that never answers costs the same time and no more', async () => {
    const resolve: Resolver = () => new Promise(() => { /* never */ })
    const began = Date.now()
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({}), resolve, txt: noTxt, timeoutMs: 150 })).toEqual({ ok: false, why: 'no-account' })
    expect(Date.now() - began).toBeLessThan(1000)
  })
})

describe('looking a handle up: what comes back', () => {
  it('is the account id and the handle, or one word: nothing else a host or a directory sent', async () => {
    const MARK = 'REMOTE-TEXT-not-for-the-page'
    const host = await serve((_req, res) => { res.writeHead(200, { 'x-note': MARK }); res.end(`${DID}\n`) })
    const plc = await serve(json({ ...doc(DID), note: MARK, verificationMethod: [{ id: MARK }] }))
    const good = await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt: txtOf([`did=${DID}`], [MARK]) })
    expect(Object.keys(good).sort()).toEqual(['did', 'handle', 'ok'])
    expect(JSON.stringify(good)).not.toContain(MARK)
    const answers: unknown[] = []
    for (const [hostBody, document, status] of [[MARK, doc(DID), 200], [DID, { error: MARK, message: MARK }, 400], [DID, doc(DID, [`at://${MARK}`]), 200], [`${DID}${MARK}`, doc(DID), 200]] as [string, unknown, number][]) {
      const h = await serve(text(hostBody))
      const p = await serve(json(document, status))
      answers.push(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: h.at, 'directory.example.org': p.at }), txt: async () => { throw new Error(MARK) } }))
    }
    expect(JSON.stringify(answers)).not.toContain(MARK)
    for (const a of answers) expect(Object.keys(a as object).sort()).toEqual(['ok', 'why'])
  })
})

describe('looking a handle up: asking the name system itself', () => {
  const sockets: dgram.Socket[] = []
  afterEach(() => { for (const s of sockets.splice(0)) s.close() })
  /** A name server on 127.0.0.1. It answers a question for text records with `records`, or not at all. */
  async function nameServer(records?: string[]): Promise<{ at: string; asked: string[] }> {
    const s = dgram.createSocket('udp4')
    sockets.push(s)
    const asked: string[] = []
    s.on('message', (q, from) => {
      let name = ''
      let i = 12
      while (q[i] !== 0) { name += `${q.subarray(i + 1, i + 1 + q[i]).toString()}.`; i += q[i] + 1 }
      asked.push(`${q.readUInt16BE(i + 1)} ${name}`)
      if (!records) return
      const head = Buffer.from(q.subarray(0, i + 5))
      head[2] = 0x81; head[3] = 0x80
      head.writeUInt16BE(records.length, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10)
      const answers = records.map((r) => Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60, 0, r.length + 1, r.length]), Buffer.from(r)]))
      s.send(Buffer.concat([head, ...answers]), from.port, from.address)
    })
    await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve))
    return { at: `127.0.0.1:${s.address().port}`, asked }
  }

  it('asks for the text records under _atproto, and the look-up takes the account from them', async () => {
    const ns = await nameServer([`did=${DID}`, 'v=spf1 -all'])
    const plc = await serve(json(doc(DID)))
    const host = await serve(text('', 404))
    const txt = txtLookup({ servers: [ns.at], timeoutMs: 300 })
    expect(await lookUpHandle(HANDLE, { ...noProxy, plcUrl: PLC, send: via({ [HANDLE]: host.at, 'directory.example.org': plc.at }), txt })).toEqual({ ok: true, did: DID, handle: HANDLE })
    expect(ns.asked).toEqual([`16 _atproto.${HANDLE}.`])
  })

  it('asks a name server that never answers once, for its own time limit, and stops at once when given up', async () => {
    const ns = await nameServer()
    const began = Date.now()
    await expect(txtLookup({ servers: [ns.at], timeoutMs: 60 })(`_atproto.${HANDLE}`, new AbortController().signal)).rejects.toThrow()
    expect(Date.now() - began).toBeLessThan(1000)
    expect(ns.asked).toHaveLength(1)
    const gone = new AbortController()
    const from = Date.now()
    const waiting = txtLookup({ servers: [ns.at], timeoutMs: 5000 })(`_atproto.${HANDLE}`, gone.signal).catch(() => 'given up')
    await sleep(20)
    gone.abort()
    expect(await waiting).toBe('given up')
    expect(Date.now() - from).toBeLessThan(500)
  })
})
