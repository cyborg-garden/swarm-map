// Looking a handle up: which account a handle such as `name.example.com` stands for.
//
// It is done the way AT Protocol says, and both ways round:
//   - The handle names its account in two places, and both are asked: the handle's own host, over
//     https at `/.well-known/atproto-did`, and the name system, in a text record under
//     `_atproto.<handle>`. One answer is enough. Two that differ are no answer.
//   - The account must name the handle back. Its DID document is read where that kind of DID is
//     read (`did:plc` at the directory, `did:web` at its own host), and it must be that account's
//     document and list `at://<handle>` under `alsoKnownAs`. A handle that only points one way is
//     refused. No app's index of accounts is asked: a handle is its owner's word, checked here.
//
// What is typed is held to the handle grammar first (colibri-typed.ts), so a look-up can only be
// aimed at a host name, on port 443, at one fixed path. Every request goes through the connector's
// guarded sender (colibri-http.ts): https only, the name looked up here and every address it has
// held to the public ones, no redirect followed, a time limit, and an answer counted as it arrives
// and cut at a few thousand bytes. Each place is asked once, and only on port 443: a `did:web`
// that names a port is not read. Only the directory, which is set by whoever runs this, is not
// held to the public-address rule.
//
// What comes back is the account id and the handle, or one word for why not. Nothing else that a
// host, a name server or the directory sent is kept or handed on.
import { Resolver as DnsResolver } from 'node:dns/promises'
import { COLIBRI_ACCOUNT } from '../../lab/pi-discord/channels.ts'
import { colibriHandle } from '../../lab/pi-discord/colibri-typed.ts'
import { didWebUrl, httpSend, refuseProxy, type HttpAnswer, type HttpAsk, type Resolver } from './colibri-http.ts'

/** Why a handle was not taken, as one word. */
export type HandleRefusal =
  /** What was typed is not a handle. Nothing was asked. */
  | 'not-a-handle'
  /** Neither the handle's host nor the name system named an account for it. */
  | 'no-account'
  /** The host and the name system named different accounts. */
  | 'two-accounts'
  /** The account's document could not be read. */
  | 'not-read'
  /** The account's document does not name the handle. */
  | 'not-named'
  /** The process sends its requests through a proxy, so the addresses that are checked would not be the ones reached. */
  | 'proxy'
export const HANDLE_REFUSALS: readonly HandleRefusal[] = ['not-a-handle', 'no-account', 'two-accounts', 'not-read', 'not-named', 'proxy']
export type HandleAnswer = { ok: true; did: string; handle: string } | { ok: false; why: HandleRefusal }

/** The text records of a name, each as its pieces. A look-up that is given up stops at the signal. */
export type TxtLookup = (name: string, signal: AbortSignal) => Promise<string[][]>

export interface HandleLookupOptions {
  /** Where `did:plc` documents are read: the one the agent's record names. Default `https://plc.directory`. */
  plcUrl?: string
  /** The longest any one request, and the question to the name system, may take. Default four seconds. */
  timeoutMs?: number
  /** How a host name is looked up. Default: the guarded sender's own, which asks the system's name servers. */
  resolve?: Resolver
  /** How text records are asked for. Default: `txtLookup()`, which asks the system's name servers. */
  txt?: TxtLookup
  /** The sender. Default: the connector's guarded one, `httpSend`. */
  send?: (url: string, ask: HttpAsk) => Promise<HttpAnswer>
  /** The process environment, read for proxy settings. Default `process.env`. */
  env?: Record<string, string | undefined>
}

/** The longest answer taken from a handle's host: an account id and a line end fit many times over. */
export const HANDLE_ANSWER_BYTES = 1000
/** The longest DID document taken. */
export const DOCUMENT_BYTES = 8000

/** Asks the system's name servers for text records, once, with a time limit of its own. */
export function txtLookup(o: { servers?: string[]; timeoutMs?: number } = {}): TxtLookup {
  return async (name, signal) => {
    const r = new DnsResolver({ timeout: o.timeoutMs ?? 2000, tries: 1 })
    if (o.servers) r.setServers(o.servers)
    const stop = (): void => r.cancel()
    if (signal.aborted) throw new Error('given up')
    signal.addEventListener('abort', stop)
    try { return await r.resolveTxt(name) } finally { signal.removeEventListener('abort', stop) }
  }
}

/** A JSON object, or undefined for anything else. */
function objectIn(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch { return undefined }
}

/**
 * The account `typed` stands for, as a handle, or why it was not taken. Never throws: whatever
 * goes wrong on the way is one of the words.
 */
export async function lookUpHandle(typed: string, o: HandleLookupOptions = {}): Promise<HandleAnswer> {
  const handle = colibriHandle(typed)
  if (handle === undefined) return { ok: false, why: 'not-a-handle' }
  try { refuseProxy(o.env ?? process.env) } catch { return { ok: false, why: 'proxy' } }
  const timeoutMs = o.timeoutMs ?? 4000
  const send = o.send ?? httpSend
  const get = (url: string, maxBytes: number, anyAddress = false): Promise<HttpAnswer> =>
    send(url, { method: 'GET', headers: { accept: 'application/json, text/plain' }, maxBytes, timeoutMs, resolve: o.resolve, ...(anyAddress ? { anyAddress } : {}) })

  /** The account the handle's own host names, or undefined. */
  const fromHost = async (): Promise<string | undefined> => {
    try {
      const res = await get(`https://${handle}/.well-known/atproto-did`, HANDLE_ANSWER_BYTES)
      const did = res.status === 200 ? res.text.trim() : ''
      return COLIBRI_ACCOUNT.test(did) ? did : undefined
    } catch { return undefined }
  }
  /** The account the name system names, or undefined: also where it names more than one. */
  const fromNames = async (): Promise<string | undefined> => {
    const gaveUp = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const records = await Promise.race([
        (o.txt ?? txtLookup({ timeoutMs }))(`_atproto.${handle}`, gaveUp.signal),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('time limit')), timeoutMs) }),
      ])
      const named = new Set<string>()
      for (const pieces of Array.isArray(records) ? records : []) {
        const record = Array.isArray(pieces) ? pieces.join('') : ''
        if (record.startsWith('did=')) named.add(record.slice(4))
      }
      const [did] = [...named]
      return named.size === 1 && COLIBRI_ACCOUNT.test(did) ? did : undefined
    } catch { return undefined } finally {
      clearTimeout(timer)
      gaveUp.abort()
    }
  }
  const [host, names] = await Promise.all([fromHost(), fromNames()])
  if (host !== undefined && names !== undefined && host !== names) return { ok: false, why: 'two-accounts' }
  const did = host ?? names
  if (did === undefined) return { ok: false, why: 'no-account' }

  // The other way round: the account's own document must name the handle.
  let res: HttpAnswer
  try {
    if (did.startsWith('did:plc:')) res = await get(`${(o.plcUrl ?? 'https://plc.directory').replace(/\/+$/, '')}/${did}`, DOCUMENT_BYTES, true)
    else {
      // A did:web may name a port. A look-up asks a host on its default port only, so one that does is not read.
      const url = /%3A/i.test(did) ? undefined : didWebUrl(did)
      if (url === undefined) return { ok: false, why: 'not-read' }
      res = await get(url, DOCUMENT_BYTES)
    }
  } catch { return { ok: false, why: 'not-read' } }
  if (res.status !== 200) return { ok: false, why: 'not-read' }
  const document = objectIn(res.text)
  const listed = document?.id === did && Array.isArray(document.alsoKnownAs) ? document.alsoKnownAs : []
  // A handle reads the same in either case. Only plain letters are compared that way.
  const named = listed.some((name) => typeof name === 'string' && /^[\x21-\x7e]+$/.test(name) && name.toLowerCase() === `at://${handle}`)
  return named ? { ok: true, did, handle } : { ok: false, why: 'not-named' }
}
