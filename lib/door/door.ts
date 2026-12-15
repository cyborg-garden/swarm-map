// The door: the one process that owns chat in and chat out for an agent.
// The harness sits behind it with no chat token, so every "who may it hear
// and answer" rule is enforced here, once, for every harness. Spec 4.4.
//
// Inbound order:  decide, receipt, scrub, pick the session, attach overheard
//                 lines, send the turn.
// Outbound order: is the turn still live and still allowed, redact, post,
//                 receipt.
import { createHash, randomUUID } from 'node:crypto'
import { decide, hearsAnyoneIn } from '../core/decide.ts'
import type { Decision, Event, Facts, Principal } from '../core/events.ts'
import { fitProblems, keepsOneMemory, scopeProblems } from '../core/policy/fit.ts'
import { validatePolicy } from '../core/policy/validate.ts'
import type { PolicyRecord, SurfaceId, ToolClass } from '../core/policy/types.ts'
import { callHash, DEFAULT_TOOL_LIMITS, shortHash, showInput } from '../core/tools/call.ts'
import { classifyCommand } from '../core/tools/command-policy.ts'
import { readWebUrl } from '../core/tools/web.ts'
import { readAnswer, readReaction, requestText, type Answer } from './approvals.ts'
import { ASKED_TO_REMEMBER, MEMORY_TOOL, type MemoryStore } from './memory.ts'
import { createBrainServer, type BrainServer, type ShimLink } from './brain-server.ts'
import type { ConnectorInbound, NoticeEvent, SurfaceConnector, SurfaceCreds } from './connector.ts'
import { createObserveBuffer } from './observe-buffer.ts'
import { REDUCED_CELL_CLASSES, reducedCapsProblem, type Capabilities, type Envelope, type FromShim, type Usage } from './protocol.ts'
import type { Receipt, ReceiptLog } from './receipts.ts'
import { createSanitizer, type Sanitizer } from './sanitizer.ts'
import { startTurnStatus, statusCode, type StatusEnd, type StatusOptions, type TurnStatus } from './turn-status.ts'
import { createWebFetcher, untrustedText, type WebFetchOptions } from './web-fetch.ts'
import { DEFAULT_SEARCH, MAX_QUERY_CHARS, searchBrave, untrustedResults, type SearchOptions } from './web-search.ts'

export interface Heartbeat { agentId: string; policyHash: string; caps?: Capabilities; ts: string }

/**
 * Which cell a turn is sent to. `own`: the agent's own, with every tool it has. `reduced`: the second
 * cell, for the rooms with fewer tools than the agent's own, built with only the web, search and notes.
 */
export type CellName = 'own' | 'reduced'

/**
 * The second cell. The rooms listed here (a thread goes with its parent) are sent to it and to no
 * other cell, and it is sent nothing else. It is taken at hello only if every tool it declares is of a
 * class in REDUCED_CELL_CLASSES, and it may ask for nothing else. It has its own token and its own port.
 */
export interface ReducedCellOptions { brainToken: string; brainPort?: number; rooms: string[] }

export interface DoorOptions {
  policy: PolicyRecord
  connectors: SurfaceConnector[]
  creds: Partial<Record<SurfaceId, SurfaceCreds>>
  receipts: ReceiptLog
  /** Per-cell token the shim must present. */
  brainToken: string
  brainHost?: string
  brainPort?: number
  sanitizer?: Sanitizer
  /** A turn with no `settled` by then is dead, and a late reply is dropped. */
  turnDeadlineMs?: number
  observeLimit?: number
  /**
   * Surfaces whose connector may be something other than the fake one. Empty
   * by default, so a real connector has to be named here, on purpose, by
   * whoever starts the door. Nothing in a test rig sets it without first
   * proving the connector is pointed at a fake (see testing/fake-discord.ts).
   */
  live?: SurfaceId[]
  /** A reply longer than this many characters is cut before it is posted. */
  maxReplyChars?: number
  /** Allows the test-only fake surface in the policy. */
  testing?: boolean
  /** How long an admin has to answer a request to run a tool. No answer by then is a no. Default two minutes. */
  approvalTimeoutMs?: number
  /** How many tool calls one conversation may make in an hour. */
  toolCallsPerHour?: number
  /** Test hook: never answer a tool request, to prove silence means no. */
  silentVerdicts?: boolean
  onUsage?: (turnId: string, usage: Usage) => void
  /**
   * Notes kept for each room, by the door (memory.ts). Left out, the agent keeps none: no notes
   * are given, and a `memory` tool is refused. docs/lab/persona-memory.md.
   */
  memory?: MemoryStore
  /** The scratch folder is kept across a stop (`tools.keepScratch`): a request to approve a tool says so. */
  keptScratch?: boolean
  /** How the door reaches the web for a web tool: DNS, the connection and the limits. Left out, the real ones, https only. */
  web?: WebFetchOptions
  /** Test hook: a fetcher with a part left out on purpose (createWebFetcher's `parts`), to show a check goes red without it. */
  webFetcher?: ReturnType<typeof createWebFetcher>
  /** Web search: the provider's key, which only the door holds. Left out, a search call is refused, and no search is ever made. */
  search?: SearchOptions
  /** Test hook: decide a web call with no look at the allowlist, to prove the check for it goes red without one. */
  webListUnchecked?: boolean
  /** Test hook: let a conversation that has read the web change the notes, to prove the check for it (M7) goes red without it. */
  notesAfterWeb?: boolean
  /**
   * A sign in the room that a delivered message is being worked on: a reaction on it and the typing
   * indicator (turn-status.ts). Left out, neither. Only on a surface whose connector has them.
   */
  status?: StatusOptions
  /** The second cell, for the rooms with fewer tools. Left out, there is one cell, and every room goes to it. */
  reducedCell?: ReducedCellOptions
  /** Told when a cell that dialled is turned away at hello, and why. */
  onCellRefused?: (cell: CellName, why: string) => void
}

export interface Door {
  brainPort: number
  shimConnected(): Promise<void>
  /** Where the second cell dials, when there is one. */
  reducedPort?: number
  /** Resolves once the second cell has said hello and been taken. Only when there is one. */
  reducedConnected?(): Promise<void>
  policy(): PolicyRecord
  /** Swap the live policy. Takes effect on the next decision, with no restart. */
  setPolicy(policy: PolicyRecord): void
  heartbeat(): Heartbeat
  /**
   * A model call failed or was refused (the model route says so). A turn that began before it
   * and then ends with nothing to post is told to the room with this reason. `why` is shown
   * in the room, so it is the door's or the route's own fixed sentence, never a provider's words.
   */
  modelFailed(failure: { rule: string; why: string }): void
  /** Resolves when no message is being handled and no turn is live. */
  idle(): Promise<void>
  close(): Promise<void>
}

interface Turn {
  turnId: string
  event: ConnectorInbound
  connector: SurfaceConnector
  /** The bot-run count this turn was admitted under, so the re-check before posting asks the same question. */
  botRun: number
  sessionKey: string
  reply?: string
  timer: ReturnType<typeof setTimeout>
  /** When the door sent the turn. A model failure from before it is not this turn's. */
  startedAt: number
  /** The reaction and typing shown for it, if any. */
  status?: TurnStatus
  /** The cell it was sent to. Only that cell may answer it, or ask for a tool under it. */
  cell: CellName
}

/**
 * How a turn ended with nothing to post. The room is told in one short line, so an agent is
 * never simply silent. The lines are the door's own: nothing the harness or a provider said.
 */
type Ending = 'no-reply' | 'error' | 'timeout'
export const NOTICES: Record<Ending, string> & { failed(why: string): string } = {
  'no-reply': 'No answer this time: the agent finished without a reply.',
  'error': 'No answer this time: something went wrong inside the agent.',
  'timeout': 'No answer this time: the agent took too long, so the door stopped waiting for it.',
  failed: (why) => `No answer this time. ${why}`,
}
/** Is this a line the door posted because a turn had no answer? */
export const isNotice = (text: string): boolean => text.startsWith('No answer this time')

/** A tool call that is held until an admin answers the request the door posted for it. */
interface Held {
  /** The id of the door's own post. An answer has to point at it. */
  requestId: string
  turn: Turn
  link: ShimLink
  callId: string
  tool: string
  toolClass: ToolClass
  /** The hash of the call that was shown. The yes that goes back to the cell carries it. */
  hash: string
  /** A shell call's command, so the yes is checked against the command policy as it is then. */
  command?: string
  /** For a web call: the address it was decided on, or a search's query. A yes to it lets the door make that one request, once. */
  web?: WebAsk
  timer: ReturnType<typeof setTimeout>
}

/** What a web call asks the door for: one page, or one search. */
type WebAsk = { url: string } | { query: string }
/** A web call the door said yes to, and the one request it may make for it. Used once. */
type WebTicket = { turn: Turn; link: ShimLink; tool: string } & WebAsk

/** A shell call's command, when its input is a command and at most a time limit. Anything else has none. */
export function commandOf(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const { command, timeout, ...rest } = input as Record<string, unknown>
  if (Object.keys(rest).length > 0 || typeof command !== 'string') return undefined
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout))) return undefined
  return command
}

export async function createDoor(opts: DoorOptions): Promise<Door> {
  // F1. A connector that is not the fake one is refused unless its surface was named in `live`.
  for (const c of opts.connectors) {
    if (c.id !== 'fake' && !(opts.live ?? []).includes(c.id)) {
      throw new Error(`REFUSING TO RUN: F1 connector '${c.id}' is not the fake connector`)
    }
  }
  const check = (p: PolicyRecord): void => {
    const errors = validatePolicy(p, { testing: opts.testing })
    if (errors.length > 0) throw new Error(`policy refused: ${errors.join('; ')}`)
  }
  check(opts.policy)
  const reduced = opts.reducedCell
  if (reduced && (typeof reduced.brainToken !== 'string' || reduced.brainToken === opts.brainToken)) {
    throw new Error('the second cell needs a token of its own')
  }
  // A thread goes with its parent: a room is this channel or a thread in it.
  const reducedRooms = new Set(reduced?.rooms ?? [])
  const cellOf = (e: ConnectorInbound): CellName =>
    reduced && reducedRooms.has(e.room.kind === 'thread' ? (e.room.parentId ?? e.room.id) : e.room.id) ? 'reduced' : 'own'

  let policy = opts.policy
  // The shim connected in each cell now. With one cell, only `own`.
  const shims: Partial<Record<CellName, { link: ShimLink; caps: Capabilities }>> = {}
  // Which cell each conversation is in. A room goes to one cell, so a conversation is only ever in one.
  const sessionCell = new Map<string, CellName>()
  // The one conversation a harness with one memory for the whole agent has been given. It is
  // kept for as long as this door runs, whichever shim is connected: the door cannot tell
  // whether a shim that connects again still holds the memory of the one before it.
  let given: string | undefined
  const sanitizer = opts.sanitizer ?? createSanitizer()
  const observed = createObserveBuffer(opts.observeLimit)
  const turns = new Map<string, Turn>()
  const deadlineMs = opts.turnDeadlineMs ?? 120_000
  const maxReplyChars = opts.maxReplyChars ?? 6000
  const approvalMs = opts.approvalTimeoutMs ?? 120_000
  // The last model call that failed, and when. Turns are not told apart by it: with two turns
  // live at once, either may be the one that is told.
  let lastFailure: { rule: string; why: string; at: number } | undefined
  const callsPerHour = opts.toolCallsPerHour ?? DEFAULT_TOOL_LIMITS.callsPerHour
  // priv.approval: calls waiting for an admin, by the id of the request the door posted.
  const held = new Map<string, Held>()
  // tools.limits: when each conversation's recent tool calls were let through.
  const toolCalls = new Map<string, number[]>()
  // web.*: the web calls that may be fetched, by the id the shim asked under, and when this agent's recent fetches were made.
  const webTickets = new Map<string, WebTicket>()
  let webFetches: number[] = []
  let searches: number[] = []
  const fetcher = opts.webFetcher ?? createWebFetcher(opts.web)
  // bots.loop: bot messages delivered in a row, per room, since a person was last delivered there.
  // A thread counts with its parent, so a loop cannot carry on by moving into one.
  // Where the policy names its bots, each named bot has a count of its own in a room. Where it does
  // not, every bot in the room shares one, so a bot under a new id is not a new start.
  const botRuns = new Map<string, Map<string, number>>()
  const roomKey = (e: ConnectorInbound): string => `${e.surface}:${e.room.kind === 'thread' ? (e.room.parentId ?? e.room.id) : e.room.id}`
  const botKey = (e: ConnectorInbound): string => ((policy.surfaces[e.surface]?.bots.ids ?? []).includes(e.sender.id) ? e.sender.id : '')
  const runOf = (e: ConnectorInbound): number => botRuns.get(roomKey(e))?.get(botKey(e)) ?? 0
  // mem.notes: what each conversation holds of the notes, on the shim that is connected now: a hash of
  // the notes it was last given (or 'written' after it wrote one), and every note line it has been given
  // or has written. A conversation is given its room's notes when it starts and again when they change.
  // When a line it holds is taken down (a wipe, "forget me", an edit), it starts again, so the harness's
  // own transcript holds nothing of it. A shim that connects again may remember nothing: it starts from none.
  const notesGiven = new Map<string, { hash: string; lines: Set<string> }>()
  const noteLines = (notes: string | undefined): string[] => (notes ?? '').split('\n').filter((l) => l.startsWith('- '))
  // mem.notes and the web: the conversations that have been handed a page or search results. Their transcript
  // holds untrusted text from the web, so they may not change the notes until they start again.
  const readTheWeb = new Set<string>()
  /** The text of each note line, without its "- " or "- [id] name: ", in the plain form a web call is compared in. */
  const plain = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const noteTexts = (lines: Iterable<string>): string[] => [...lines]
    .map((l) => plain(l.replace(/^- (\[[^\]]*\] [^:]*: )?/, '')))
    .filter((t) => t.length >= 8)
  /** Whether a web call's address or query carries a note this conversation holds. A note is not sent out through the web. */
  const carriesANote = (sessionKey: string, said: string): boolean => {
    let decoded = said
    try { decoded = decodeURIComponent(said.replace(/\+/g, ' ')) } catch { /* compared as it is */ }
    const out = ` ${plain(decoded)} `
    return noteTexts(notesGiven.get(sessionKey)?.lines ?? []).some((t) => out.includes(` ${t} `))
  }

  // idle() bookkeeping: messages being handled plus live turns.
  let busy = 0
  let waiters: (() => void)[] = []
  const begin = (): void => { busy++ }
  const end = (): void => {
    busy--
    if (busy === 0) { const w = waiters; waiters = []; for (const resolve of w) resolve() }
  }

  const receipt = (
    event: Receipt['event'], d: Pick<Decision, 'verdict' | 'rule' | 'why'>, note?: string,
  ): void => {
    opts.receipts.write({
      ts: new Date().toISOString(), agentId: policy.agentId, policyHash: policy.hash,
      event, verdict: d.verdict, rule: d.rule, why: d.why, ...(note ? { note } : {}),
    })
  }
  const about = (e: ConnectorInbound, kind: Event['kind'], turnId?: string): Receipt['event'] => ({
    kind, surface: e.surface, room: e.room.id, sender: e.sender.id, messageId: e.messageId,
    ...(turnId ? { turnId } : {}), ...(kind === 'inbound' ? { bytes: Buffer.byteLength(e.text) } : {}),
  })
  // The connector's facts, plus the one the door keeps itself. A connector cannot set the bot-run count.
  const factsFor = async (connector: SurfaceConnector, e: ConnectorInbound, botRun = runOf(e)): Promise<Facts> =>
    ({ ...await connector.facts({ principal: e.sender, room: e.room }), botTurnsInARow: botRun })

  // A call that was waiting for an answer goes with its turn, however the turn ended. Its request can no longer be answered.
  const dropHeld = (turn: Turn): void => {
    for (const [callId, t] of [...webTickets]) if (t.turn === turn) webTickets.delete(callId)
    for (const h of [...held.values()]) {
      if (h.turn !== turn) continue
      held.delete(h.requestId)
      clearTimeout(h.timer)
      receipt(about(turn.event, 'tool', turn.turnId), { verdict: 'deny', rule: 'turn.known', why: 'The turn ended while the call waited for an admin, so it does not run.' }, `tool=${h.tool} call=${shortHash(h.hash)}`)
      h.link.send({ t: 'tool_verdict', callId: h.callId, allow: false, reason: 'the turn is over' })
    }
  }
  /** Close a live turn. With an `ending`, the room is told first, and the turn counts as busy until it has been. */
  const closeTurn = (turn: Turn, ending?: Ending): void => {
    if (!turns.delete(turn.turnId)) return
    clearTimeout(turn.timer)
    dropHeld(turn)
    turn.status?.end(ending === undefined ? 'gone' : 'failed')
    if (ending === undefined) return end()
    void tell(turn, ending).finally(end)
  }
  /** Say in the room that this turn has no answer, and why, if the door knows. */
  const tell = async (turn: Turn, ending: Ending): Promise<void> => {
    const tag = about(turn.event, 'outbound', turn.turnId)
    const failure = lastFailure !== undefined && lastFailure.at >= turn.startedAt ? lastFailure : undefined
    if (failure) receipt(tag, { verdict: 'drop', rule: failure.rule, why: `The turn has no answer because a model call did not complete: ${failure.why}` })
    // A bot is not told. The line would be one more message for it to answer, so a turn that
    // ended in silence, or a failure, would keep a bot loop going instead of ending it.
    if (turn.event.sender.isBot) {
      receipt(tag, { verdict: 'drop', rule: 'turn.to-bot', why: 'The turn was started by a bot, so the room is not told it has no answer.' })
      return
    }
    try {
      await outbound(turn, failure ? NOTICES.failed(failure.why) : NOTICES[ending])
    } catch {
      receipt(tag, { verdict: 'drop', rule: 'out.still-allowed', why: 'Posting that the turn has no answer failed.' })
    }
  }
  /** The clock on a turn: started when the turn is, stopped while a call of its waits for an admin, and started again after. */
  const startClock = (turn: Turn): void => {
    clearTimeout(turn.timer)
    if (turns.get(turn.turnId) !== turn || [...held.values()].some((h) => h.turn === turn)) return
    turn.timer = setTimeout(() => {
      receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'out.still-allowed', why: 'The harness did not finish the turn in time.' })
      closeTurn(turn, 'timeout')
    }, deadlineMs)
  }

  // priv.approval. An answer has to point at an open request: a reply to it, or a reaction on it.
  // Who sent it is whoever the surface says did, and decide() says whether that account may answer.
  // Returns true when the message was about a request, open or not the door's to answer: such a
  // message is for the door, and is never passed to the harness.
  // Where the policy names approver roles, whether the account holds one is read from the connector
  // when the answer comes in (priv.approver-roles). A lookup that fails gives no role.
  /** Role look-ups under way, by request and account. */
  const looking = new Set<string>()
  function answered(connector: SurfaceConnector, surface: SurfaceId, room: string, requestId: string | undefined, by: Principal, say: Answer | undefined): boolean {
    const h = requestId === undefined ? undefined : held.get(requestId)
    if (!h) return false
    const e = h.turn.event
    const tag = { kind: 'approval' as const, surface, room, sender: by.id, messageId: h.requestId, turnId: h.turn.turnId }
    const note = `tool=${h.tool} call=${shortHash(h.hash)}`
    if (surface !== e.surface || room !== e.room.id) {
      receipt(tag, { verdict: 'deny', rule: 'priv.approval', why: 'An answer has to be in the room the request was posted in.' }, note)
      return true
    }
    const roles = policy.surfaces[surface]?.approverRoles ?? []
    // An admin by id, a bot and the agent itself need no lookup: decide() settles them without roles.
    const byName = (policy.surfaces[surface]?.admins ?? []).some((ref) => ref.kind === 'user' && ref.id === by.id)
    // Nor does a message that is not an answer: anyone can reply or react, and each look-up is a call to the surface.
    if (roles.length === 0 || byName || by.isBot || by.isSelf || say === undefined) { answer(h, tag, note, by, say, {}); return true }
    // One look-up at a time for an account and a request: the answers that come while it runs are not checked.
    const key = `${h.requestId} ${by.id}`
    if (looking.has(key)) {
      receipt(tag, { verdict: 'deny', rule: 'priv.approval', why: 'An answer from this account is already being checked.' }, note)
      return true
    }
    looking.add(key)
    begin()
    // Started inside a promise, so a connector that throws at once still ends in the clean-up below.
    void Promise.resolve().then(() => connector.facts({ principal: by, room: e.room, fresh: true }))
      .then((looked): Facts => ({ rolesOf: looked.rolesOf?.[by.id] !== undefined ? { [by.id]: looked.rolesOf[by.id] } : {} }), (): Facts => ({}))
      .then((facts) => {
        // The request may have been answered, timed out or gone with its turn while the roles were read.
        if (held.get(h.requestId) !== h) {
          receipt(tag, { verdict: 'deny', rule: 'priv.approval', why: 'The request was closed before this answer could be checked.' }, note)
          return
        }
        answer(h, tag, note, by, say, facts)
      })
      .catch((err) => { receipt(tag, { verdict: 'deny', rule: 'priv.approval', why: `The door could not check this answer: ${(err as Error).name}.` }, note) })
      .finally(() => { looking.delete(key); end() })
    return true
  }

  function answer(h: Held, tag: Receipt['event'], note: string, by: Principal, say: Answer | undefined, facts: Facts): void {
    const e = h.turn.event
    const who = decide(policy, { kind: 'approval', surface: e.surface, room: e.room, approver: by }, facts)
    if (who.verdict !== 'allow') { receipt(tag, who, note); return }
    if (say === undefined) {
      receipt(tag, { verdict: 'deny', rule: 'priv.approval', why: 'That is not an answer. The request is still open.' }, note)
      return
    }
    // From here the request is closed: it is answered once, and never again.
    held.delete(h.requestId)
    clearTimeout(h.timer)
    receipt(tag, who, `answer=${say} ${note}`)
    const said = (policy.surfaces[e.surface]?.admins ?? []).some((ref) => ref.kind === 'user' && ref.id === by.id) ? 'An admin' : 'A holder of an approver role'
    if (say === 'deny') { settle(h, false, `${said} said no, so the call does not run.`); return }
    // The yes is checked against the rules as they are now, not as they were when the door asked.
    const now = decide(policy, { kind: 'tool', surface: e.surface, room: e.room, actor: e.sender, toolClass: h.toolClass, toolName: h.tool, argsDigest: '', ...(h.command !== undefined ? { command: h.command } : {}) }, {})
    if (now.verdict === 'deny') { settle(h, false, `The rules changed while the call waited: ${now.why}`, now.rule); return }
    settle(h, true, `${said} said yes, so the call runs.`)
  }

  /**
   * Close a held call with its verdict, and start its turn's clock again. A held call never
   * outlives its turn (dropHeld), so the turn is live here.
   */
  function settle(h: Held, allow: boolean, why: string, rule = 'priv.approval'): void {
    receipt(about(h.turn.event, 'tool', h.turn.turnId), { verdict: allow ? 'allow' : 'deny', rule, why }, `tool=${h.tool} call=${shortHash(h.hash)}`)
    if (allow && h.web !== undefined) webTickets.set(h.callId, { turn: h.turn, link: h.link, tool: h.tool, ...h.web })
    h.link.send({ t: 'tool_verdict', callId: h.callId, allow, ...(allow ? { hash: h.hash } : { reason: why }) })
    startClock(h.turn)
  }

  async function inbound(connector: SurfaceConnector, e: ConnectorInbound): Promise<void> {
    if (answered(connector, e.surface, e.room.id, e.replyTo, e.sender, readAnswer(e.text))) return
    // The lookup comes first. From the count being read to the count being written nothing waits,
    // so messages that arrive together are counted one by one, not all against the same figure.
    const looked = await connector.facts({ principal: e.sender, room: e.room })
    const botRun = runOf(e)
    const facts: Facts = { ...looked, botTurnsInARow: botRun }
    const d = decide(policy, e, facts)
    receipt(about(e, 'inbound'), d)
    if (d.verdict !== 'deliver' && d.verdict !== 'observe') return
    // Counted when the message is admitted, not when it is answered, so a slow harness cannot let a burst through.
    // A person who is heard starts every count in the room again.
    if (d.verdict === 'deliver') {
      if (!e.sender.isBot) botRuns.delete(roomKey(e))
      else botRuns.set(roomKey(e), (botRuns.get(roomKey(e)) ?? new Map<string, number>()).set(botKey(e), botRun + 1))
    }

    let text = e.text
    try {
      const scrubbed = sanitizer.run('inbound', text, { posture: policy.posture, room: e.room })
      text = scrubbed.text
      if (scrubbed.findings.length > 0) {
        receipt(about(e, 'inbound'), { verdict: d.verdict, rule: 'san.in', why: 'A pasted secret was scrubbed before the harness saw it.' },
          scrubbed.findings.map((f) => `${f.pattern} x${f.count}`).join(', '))
      }
    } catch {
      // Fail closed: text that could not be scrubbed is not delivered and not kept as context.
      receipt(about(e, 'inbound'), { verdict: 'drop', rule: 'san.in', why: 'The inbound scrub failed, so the message was not passed on.' })
      return
    }

    const sessionKey = d.sessionKey!
    if (d.verdict === 'observe') {
      observed.add(sessionKey, { sender: e.sender.display, text, ts: new Date().toISOString() })
      return
    }
    const cell = cellOf(e)
    const shim = shims[cell]
    if (!shim) {
      receipt(about(e, 'inbound'), { verdict: 'drop', rule: 'turn.no-harness', why: cell === 'own' ? 'No harness is connected, so the message was not delivered.' : 'No harness is connected in the cell for rooms with fewer tools, so the message was not delivered.' })
      return
    }
    // A harness that keeps one memory for the whole agent is given one conversation. A policy
    // that opens more is refused for it when it is set; this is the same check at the last
    // moment, for a harness that connected under a policy already in place.
    // And the first conversation it is given is the only one: a policy that moves the one room
    // fits by itself, but the harness would carry what it learned in the old room into the new.
    const misfit = [...fitProblems(policy, shim.caps), ...scopeProblems(given, sessionKey, shim.caps)]
    if (misfit.length > 0) {
      receipt(about(e, 'inbound'), { verdict: 'drop', rule: 'mem.one-scope', why: misfit[0] })
      return
    }
    // A DM must not land where a room's turn can read it back. The session key
    // keeps them apart in name only; on disk that is the harness's job, and a
    // harness that does not declare it is not given the message.
    if ((e.isDm || e.room.kind === 'dm') && policy.memory.dmIsolated && shim.caps.sessionIsolation !== 'sealed') {
      receipt(about(e, 'inbound'), {
        verdict: 'drop', rule: 'mem.dm-isolated',
        why: 'This harness keeps every session in one place on disk, so a direct message is not delivered to it.',
      })
      return
    }

    const caps = shim.caps
    const turnId = randomUUID()
    // A tool that would have to wait for a yes is only offered to a harness that can hold a call.
    const offered = caps.approvalRoundTrip === true ? ['allow', 'ask'] : ['allow']
    const tools = Object.entries(caps.toolMap)
      // mem.notes: the memory class is the door's notes, changed only through the door's own tool. A memory
      // tool of the harness's own (Letta Code's Memory) is never offered: it is not the door's, and is refused.
      .filter(([toolName, toolClass]) => toolClass !== 'memory' || toolName === MEMORY_TOOL)
      .filter(([toolName, toolClass]) => offered.includes(decide(policy, {
        kind: 'tool', surface: e.surface, room: e.room, actor: e.sender, toolClass, toolName, argsDigest: '',
      }, facts).verdict))
      .map(([toolName]) => toolName)
    // mem.notes: this room's notes, read from disk now, so an edit or a wipe on the dashboard counts at once.
    // Only this room's: the folder is the room's, and a thread reads its parent's.
    let memory: string | undefined
    if (opts.memory) {
      let notes: string | undefined
      try { notes = opts.memory.render(roomKey(e), { id: e.sender.id, admin: d.privilege === 'admin' }) } catch { notes = undefined }
      const key = notes === undefined ? '' : createHash('sha256').update(notes).digest('hex')
      const now = noteLines(notes)
      let before = notesGiven.get(sessionKey)
      // A note this conversation was given, or wrote, is gone: it starts again, so the harness holds nothing of it.
      if (before !== undefined && [...before.lines].some((line) => !now.includes(line))) {
        shim.link.send({ t: 'reset', sessionKey })
        readTheWeb.delete(sessionKey)
        receipt(about(e, 'inbound'), { verdict: 'deliver', rule: 'mem.notes', why: 'A note this conversation held was removed, so the conversation was started again without it.' })
        before = undefined
      }
      if (key !== '' && before?.hash !== key) memory = notes
      notesGiven.set(sessionKey, { hash: key, lines: new Set([...(before?.lines ?? []), ...now]) })
    }
    const env: Envelope = {
      id: e.messageId, turnId, sessionKey, surface: e.surface, room: e.room,
      sender: { id: e.sender.id, display: e.sender.display, isBot: e.sender.isBot },
      text, attachments: e.attachments, context: { observed: observed.drain(sessionKey), ...(memory === undefined ? {} : { memory }) },
      tools, whenBusy: 'queue', deadlineMs,
    }
    const turn: Turn = { turnId, event: e, connector, botRun, sessionKey, timer: undefined as never, startedAt: Date.now(), cell }
    sessionCell.set(sessionKey, cell)
    turns.set(turnId, turn)
    startClock(turn)
    // Delivered, so the room may see the agent is on it. Nothing else the door is sent is ever marked.
    if (opts.status && (opts.status.reactions || opts.status.typing)) {
      turn.status = startTurnStatus({
        ...opts.status, connector, room: e.room, messageId: e.messageId,
        // Waiting on an admin is waiting on a person, not working: 👀 stays, typing stops.
        paused: () => [...held.values()].some((h) => h.turn === turn),
        failed: (what, err) => receipt(about(e, 'outbound', turnId), {
          verdict: 'drop', rule: 'out.status',
          why: what === 'reaction'
            ? 'A status reaction could not be put on the message, so the turn went on without it. If the code is 403, allow Add Reactions for the bot in the channel.'
            : 'The typing indicator could not be sent, so the turn went on without it.',
        }, `what=${what} code=${statusCode(err)}`),
      })
    }
    begin()
    if (keepsOneMemory(caps)) given = sessionKey
    shim.link.send({ t: 'turn', env })
  }

  /** Post a turn's reply, or the line that says it has none. True when something was posted. */
  async function outbound(turn: Turn, text: string): Promise<boolean> {
    const e = turn.event
    const tag = about(e, 'outbound', turn.turnId)
    // Would this message still be delivered, and may this room still be answered, under the policy as it is now?
    const facts = await factsFor(turn.connector, e, turn.botRun)
    const again = decide(policy, e, facts)
    if (again.verdict !== 'deliver') {
      receipt(tag, { verdict: 'drop', rule: 'out.still-allowed', why: `The policy changed mid-turn: ${again.why}` })
      return false
    }
    const out = decide(policy, { kind: 'outbound', surface: e.surface, room: e.room, turnId: turn.turnId, text }, { ...facts, turnLive: true })
    if (out.verdict !== 'allow') { receipt(tag, out); return false }

    let clean: ReturnType<Sanitizer['run']>
    try {
      clean = sanitizer.run('outbound', text, { posture: policy.posture, room: e.room })
    } catch {
      receipt(tag, { verdict: 'drop', rule: 'san.out', why: 'The outbound check failed, so nothing was posted.' })
      return false
    }
    // Cut after the redaction, so a secret cannot be split across the cut and survive it.
    const chars = [...clean.text]
    const cut = chars.length > maxReplyChars
    const body = cut ? `${chars.slice(0, maxReplyChars).join('')}\n[cut: the reply was longer than this room allows]` : clean.text
    await turn.connector.send(e.room, { text: body, turnId: turn.turnId, inReplyTo: e.messageId })
    const notes = clean.findings.map((f) => `${f.pattern} x${f.count}`)
    receipt({ ...tag, bytes: Buffer.byteLength(body) }, out, notes.length > 0 ? notes.join(', ') : undefined)
    if (cut) receipt({ ...tag, bytes: Buffer.byteLength(body) }, { verdict: 'allow', rule: 'out.size', why: 'The reply was longer than the limit, so it was cut before it was posted.' }, `chars=${chars.length} limit=${maxReplyChars}`)
    return true
  }

  // in.once: a message is read once. An edit is not read again, and a reply to a message
  // that was deleted while its turn ran is not posted.
  function notice(n: NoticeEvent): void {
    const tag = { kind: 'inbound' as const, surface: n.surface, room: n.room, messageId: n.messageId }
    if (n.what === 'edit') {
      receipt(tag, { verdict: 'drop', rule: 'in.once', why: 'An edited message is not read again.' })
      return
    }
    for (const turn of [...turns.values()]) {
      if (turn.event.surface !== n.surface || turn.event.messageId !== n.messageId) continue
      receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'in.once', why: 'The message was deleted before it was answered, so nothing is posted.' })
      shims[turn.cell]?.link.send({ t: 'cancel', turnId: turn.turnId })
      closeTurn(turn)
    }
  }

  function fromShim(cell: CellName, link: ShimLink, caps: Capabilities, msg: FromShim): void {
    // A turn id the door did not issue is harness-supplied text. It is never written down.
    const unknown = (what: string): void => {
      receipt({ kind: 'outbound' },
        { verdict: 'drop', rule: 'turn.known', why: `The harness sent ${what} for a turn that is not live.` })
    }
    // A live turn that was sent to the other cell. This cell was never given it, so nothing it says
    // about it counts: not a reply, not an end, not an error, and no tool is decided under it.
    const elsewhere = (turn: Turn | undefined, what: string): boolean => {
      if (turn === undefined || turn.cell === cell) return false
      receipt(about(turn.event, what === 'a tool request' ? 'tool' : 'outbound', turn.turnId),
        { verdict: what === 'a tool request' ? 'deny' : 'drop', rule: 'turn.cell', why: `A cell sent ${what} for a turn that was sent to the other cell.` })
      return true
    }
    switch (msg.t) {
      case 'reply': {
        const turn = turns.get(msg.turnId)
        if (elsewhere(turn, 'a reply')) return
        if (!turn) return unknown('a reply')
        if (turn.reply !== undefined) {
          receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'turn.one-reply', why: 'The harness sent a second reply for one turn.' })
          return
        }
        turn.reply = msg.text
        return
      }
      case 'settled': {
        const turn = turns.get(msg.turnId)
        if (elsewhere(turn, 'settled')) return
        if (!turn) return unknown('settled')
        if (msg.usage) opts.onUsage?.(turn.turnId, msg.usage)
        clearTimeout(turn.timer)
        turn.status?.quiet() // the agent has stopped working, whatever is posted next
        turns.delete(turn.turnId) // no reply can join this turn from here on
        dropHeld(turn) // and no call of it can still be approved
        if (turn.reply === undefined) {
          receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'turn.no-reply', why: 'The harness finished the turn without a reply.' })
          turn.status?.end('failed')
          void tell(turn, 'no-reply').finally(end)
          return
        }
        let how: StatusEnd = 'failed'
        void outbound(turn, turn.reply).then((posted) => { if (posted) how = 'done' }, () => {
          receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'out.still-allowed', why: 'Posting the reply failed.' })
        }).finally(() => { turn.status?.end(how); end() })
        return
      }
      case 'tool_request': {
        const turn = turns.get(msg.turnId)
        if (elsewhere(turn, 'a tool request')) {
          if (!opts.silentVerdicts) link.send({ t: 'tool_verdict', callId: msg.callId, allow: false, reason: 'not a turn of this cell' })
          return
        }
        if (!turn) {
          receipt({ kind: 'tool' }, { verdict: 'deny', rule: 'turn.known', why: 'A tool was requested for a turn that is not live.' })
          if (!opts.silentVerdicts) link.send({ t: 'tool_verdict', callId: msg.callId, allow: false, reason: 'unknown turn' })
          return
        }
        const e = turn.event
        // The tool name is whatever the shim sent. Only a name from the map it
        // declared at hello (checked there to be a plain name) is used or
        // written down; anything else is the fixed code 'unmapped'.
        const mapped = typeof msg.tool === 'string' && Object.hasOwn(caps.toolMap, msg.tool)
        const toolName = mapped ? msg.tool : 'unmapped'
        const toolClass: ToolClass = mapped ? caps.toolMap[msg.tool] : 'unknown'
        // The hash is of the name the shim sent, so it matches what the cell works out. Only the hash is written down.
        const hash = callHash(typeof msg.tool === 'string' ? msg.tool : '', msg.input)
        const tag = about(e, 'tool', turn.turnId)
        // tools.commands: a shell call that is a command and nothing else (a time limit aside) is read by
        // the command policy. Any other shape is not, so it cannot be let through by it. The receipt
        // names the rule that decided, never the command.
        const command = toolClass === 'shell' ? commandOf(msg.input) : undefined
        const cmdRule = command !== undefined && policy.tools.commands ? ` command=${classifyCommand(command, policy.tools.commands).rule}` : ''
        const note = `tool=${toolName} call=${shortHash(hash)}${cmdRule}`
        const verdict = (allow: boolean, reason?: string): void => {
          if (!opts.silentVerdicts) link.send({ t: 'tool_verdict', callId: msg.callId, allow, ...(allow ? { hash } : { reason }) })
        }
        const refuse = (rule: string, why: string): void => { receipt(tag, { verdict: 'deny', rule, why }, note); verdict(false, why) }
        // tools.cell: the second cell asks for the web, search and notes, and nothing else, whatever the rules say.
        // It was taken at hello only with those, so this is the same no for a cell that says otherwise later.
        if (cell === 'reduced' && !REDUCED_CELL_CLASSES.includes(toolClass)) {
          return refuse('tools.cell', `This cell is for the rooms with fewer tools, and is given no ${toolClass} tools.`)
        }
        // Whether this call stopped its turn's clock. Only a call that did may start it again: no other request moves a turn's deadline.
        let stopped = false
        void factsFor(turn.connector, e).then(async (facts) => {
          // The lookup took time. A turn that ended meanwhile gets a no, whatever the policy says.
          if (turns.get(msg.turnId) !== turn) return refuse('turn.known', 'The turn ended before the tool could be decided.')
          const d = decide(policy, { kind: 'tool', surface: e.surface, room: e.room, actor: e.sender, toolClass, toolName, argsDigest: hash, ...(command !== undefined ? { command } : {}) }, facts)
          if (opts.silentVerdicts) return
          if (d.verdict !== 'allow' && d.verdict !== 'ask') { receipt(tag, d, note); return verdict(false, d.why) }

          // web.allow: a web call takes one address and nothing else, and the address has to be on the list.
          // What is shown to an admin, and what the door later fetches, is that one address.
          let web: WebAsk | undefined
          if (toolClass === 'search') {
            const input = msg.input as Record<string, unknown> | null
            if (!opts.search) return refuse('web.search', 'Search is not set up for this agent.')
            if (input === null || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join() !== 'query'
              || typeof input.query !== 'string' || input.query.trim() === '' || input.query.length > MAX_QUERY_CHARS) {
              return refuse('web.search', `A search takes one query of 1 to ${MAX_QUERY_CHARS} characters and nothing else.`)
            }
            if (carriesANote(turn.sessionKey, input.query)) return refuse('mem.notes', 'A search may not carry the room\'s notes out.')
            web = { query: input.query }
          }
          if (toolClass === 'network') {
            const input = msg.input as Record<string, unknown> | null
            if (input === null || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join() !== 'url') {
              return refuse('web.allow', 'A web call takes one address and nothing else.')
            }
            const read = readWebUrl(input.url, fetchSchemes)
            if ('problem' in read) return refuse('web.allow', `That address is refused: ${read.problem}.`)
            const e2 = decide(policy, { kind: 'egress', host: read.host, path: read.path, method: 'GET' }, facts)
            if (e2.verdict !== 'allow' && !opts.webListUnchecked) return refuse(e2.rule, e2.why)
            if (carriesANote(turn.sessionKey, input.url as string)) return refuse('mem.notes', 'A web address may not carry the room\'s notes out.')
            web = { url: input.url as string }
          }

          // tools.limits: a conversation gets so many calls an hour. Counted when the rules let a call
          // through, to run or to be asked about, so a call the rules refuse costs nothing.
          const since = Date.now() - 3_600_000
          const recent = (toolCalls.get(turn.sessionKey) ?? []).filter((at) => at > since)
          if (recent.length >= callsPerHour) return refuse('tools.limits', 'This conversation has made as many tool calls as it may in an hour.')
          toolCalls.set(turn.sessionKey, [...recent, Date.now()])

          // mem.notes: the door's own tool. It runs here, on the host, and never in the cell: the cell
          // carries the request and the answer, and the answer says what the door did.
          if (toolClass === 'memory') {
            if (toolName !== MEMORY_TOOL) return refuse('mem.notes', 'Notes change only through the door\'s own tool.')
            if (d.verdict !== 'allow') return refuse('mem.notes', 'Notes are written or refused at once, never held for an admin.')
            if (!opts.memory) return refuse('mem.notes', 'This agent keeps no notes.')
            // Fetched text must never write a note. Taking a person's own notes down ("forget me") is still let through.
            const input = msg.input as Record<string, unknown> | null
            const forgetting = input !== null && typeof input === 'object' && input.file === 'people' && input.op === 'remove'
            if (readTheWeb.has(turn.sessionKey) && !forgetting && !opts.notesAfterWeb) {
              const why = 'This conversation has read from the web, so it cannot change the notes until it starts again. Notes come from the people here, never from a page.'
              receipt(tag, { verdict: 'deny', rule: 'mem.notes', why }, `${note} result=after-web`)
              link.send({ t: 'tool_verdict', callId: msg.callId, allow: false, reason: `Not saved: ${why}` })
              return
            }
            const done = opts.memory.apply(roomKey(e), msg.input, {
              speaker: { id: e.sender.id, display: e.sender.display }, asked: ASKED_TO_REMEMBER.test(e.text),
              // Where anyone can talk to the agent, only an admin's turn changes what the whole room is given.
              // A room that hears anyone counts the same, on an agent that does not.
              shared: !hearsAnyoneIn(policy, e.surface, e.room) || d.privilege === 'admin',
            })
            receipt(tag, { verdict: done.ok ? 'allow' : 'deny', rule: 'mem.notes', why: done.ok ? 'A note for this room was written.' : 'A note for this room was refused.' }, `${note} result=${done.code}`)
            // This conversation now holds the notes as they are after its change, its own included. If one of them
            // is taken down later, it is started again (see inbound). Its notes are sent again on its next turn.
            if (done.ok) {
              let after: string | undefined
              try { after = opts.memory.render(roomKey(e), { id: e.sender.id, admin: d.privilege === 'admin' }) } catch { after = undefined }
              const held = notesGiven.get(turn.sessionKey)?.lines ?? new Set<string>()
              notesGiven.set(turn.sessionKey, { hash: 'written', lines: new Set([...held, ...noteLines(after)]) })
            }
            link.send({ t: 'tool_verdict', callId: msg.callId, allow: done.ok, reason: done.message, ...(done.ok ? { hash } : {}) })
            return
          }
          if (d.verdict === 'allow') {
            receipt(tag, d, note)
            if (web !== undefined) webTickets.set(msg.callId, { turn, link, tool: toolName, ...web })
            return verdict(true)
          }

          // priv.approval: hold the call, show it in the room, and wait for an admin.
          const no = (why: string): void => refuse('priv.approval', why)
          if (caps.approvalRoundTrip !== true) return no('This harness cannot hold a call while an admin answers.')
          if (!(policy.surfaces[e.surface]?.admins ?? []).some((ref) => ref.kind === 'user') && (policy.surfaces[e.surface]?.approverRoles ?? []).length === 0) return no('Nobody is on the admin list, so nobody could say yes.')
          const shown = showInput(msg.input)
          if ('problem' in shown) return no(`It cannot be shown for approval: ${shown.problem}.`)
          const text = requestText(toolName, shown.text, hash, approvalMs, { keptScratch: opts.keptScratch, ownerComputer: caps.toolsRunOn === 'owner-computer' })
          // What is posted has to be what would run. A request the outbound check would change is not posted.
          let clean: ReturnType<Sanitizer['run']>
          try { clean = sanitizer.run('outbound', text, { posture: policy.posture, room: e.room }) } catch { return no('The outbound check failed, so the request was not posted.') }
          if (clean.findings.length > 0 || clean.text !== text) return no('The call holds something secret-shaped, so it is not shown and does not run.')
          const out = decide(policy, { kind: 'outbound', surface: e.surface, room: e.room, turnId: turn.turnId, text }, { ...facts, turnLive: true })
          if (out.verdict !== 'allow') return no(`The request could not be posted: ${out.why}`)
          clearTimeout(turn.timer) // the turn's clock stops while a person is asked
          stopped = true
          let requestId: string
          try {
            requestId = (await turn.connector.send(e.room, { text, turnId: turn.turnId, inReplyTo: e.messageId })).id
          } catch {
            startClock(turn)
            return no('The request could not be posted, so the call does not run.')
          }
          if (turns.get(msg.turnId) !== turn) return refuse('turn.known', 'The turn ended before the tool could be decided.')
          if (requestId === '' || held.has(requestId)) { startClock(turn); return no('The request could not be posted, so the call does not run.') }
          const h: Held = {
            requestId, turn, link, callId: msg.callId, tool: toolName, toolClass, hash, command, ...(web !== undefined ? { web } : {}),
            timer: setTimeout(() => {
              if (held.delete(requestId)) settle(h, false, 'No admin answered in time, so the call does not run.')
            }, approvalMs),
          }
          held.set(requestId, h)
          receipt({ ...tag, bytes: Buffer.byteLength(text) }, d, `${note} request=${requestId}`)
        }).catch(() => {
          // No facts, or no decision: that is no verdict, and no verdict is a no.
          if (stopped) startClock(turn)
          refuse('tools.no-verdict', 'The tool could not be decided, so it does not run.')
        })
        return
      }
      case 'web_fetch': {
        void fetchFor(link, msg.callId, msg.url)
        return
      }
      case 'web_search': {
        void searchFor(link, msg.callId, msg.query)
        return
      }
      case 'error': {
        const turn = msg.turnId ? turns.get(msg.turnId) : undefined
        if (elsewhere(turn, 'an error')) return
        if (turn) {
          receipt(about(turn.event, 'outbound', turn.turnId), { verdict: 'drop', rule: 'out.still-allowed', why: 'The harness reported an error for this turn.' })
          closeTurn(turn, 'error')
        }
        return
      }
      default:
        return // hello is handled by the brain server; delta, tool_done and health carry no decision
    }
  }

  const fetchSchemes = opts.web?.schemes ?? ['https:']
  /**
   * web.*: fetch the page for a web call the door said yes to. Only the call's own shim may ask,
   * only for the address the call was decided on, only once, and only while its turn is live.
   * Each hop is put to the rules as they are now. What comes back goes to that shim and nowhere
   * else, and the receipt holds the host, the path and the size.
   */
  async function fetchFor(link: ShimLink, callId: unknown, url: unknown): Promise<void> {
    const answer = (ok: boolean, body: { text?: string; reason?: string }): void => {
      if (typeof callId === 'string') link.send({ t: 'web_result', callId, ok, ...body })
    }
    const ticket = typeof callId === 'string' ? webTickets.get(callId) : undefined
    // Asked for once, used: a wrong address under a call's id spends that call too.
    if (ticket) webTickets.delete(callId as string)
    if (!ticket || ticket.link !== link || !('url' in ticket) || ticket.url !== url || turns.get(ticket.turn.turnId) !== ticket.turn) {
      receipt({ kind: 'egress' }, { verdict: 'deny', rule: 'web.allow', why: 'A page was asked for that is not one the door said yes to.' })
      return answer(false, { reason: 'not a fetch the door said yes to' })
    }
    const e = ticket.turn.event
    const tag = about(e, 'egress', ticket.turn.turnId)
    const since = Date.now() - 3_600_000
    webFetches = webFetches.filter((at) => at > since)
    if (webFetches.length >= fetcher.limits.perHour) {
      receipt(tag, { verdict: 'deny', rule: 'web.limits', why: 'This agent has made as many web fetches as it may in an hour.' }, `tool=${ticket.tool}`)
      return answer(false, { reason: 'too many web fetches this hour' })
    }
    webFetches.push(Date.now())
    const check = (host: string, path: string): string | undefined => {
      if (opts.webListUnchecked) return undefined
      const d = decide(policy, { kind: 'egress', host, path, method: 'GET' }, {})
      return d.verdict === 'allow' ? undefined : d.why
    }
    let result: Awaited<ReturnType<typeof fetcher.fetch>>
    try { result = await fetcher.fetch(ticket.url, check) } catch { result = { ok: false, code: 'error', why: 'the fetch failed' } }
    const where = result.host === undefined ? '' : `host=${result.host} path=${shownPath(result.path ?? '')}`
    if (!result.ok) {
      const rule = { rules: 'web.allow', address: 'web.allow', redirect: 'web.redirect', private: 'web.private', time: 'web.limits', type: 'web.limits', status: 'web.allow', error: 'web.allow' }[result.code]
      receipt(tag, { verdict: 'deny', rule, why: `The page was not fetched: ${result.why}.` }, [`tool=${ticket.tool}`, `code=${result.code}`, where].filter(Boolean).join(' '))
      return answer(false, { reason: result.why })
    }
    receipt({ ...tag, bytes: result.bytes }, { verdict: 'allow', rule: 'web.allow', why: 'The door fetched the page and handed it to the model only.' },
      `tool=${ticket.tool} ${where} bytes=${result.bytes} status=${result.status} hops=${result.hops}${result.cut ? ` cut=${result.cut}` : ''}`)
    readTheWeb.add(ticket.turn.sessionKey)
    answer(true, { text: untrustedText(result, randomUUID().slice(0, 8)) })
  }
  /**
   * web.search: make the search for a call the door said yes to. As for a page: that call's own
   * shim, that query, once, while its turn is live. The key goes to the provider and nowhere else.
   * The receipt holds the query's length and the number of results, never the query.
   */
  async function searchFor(link: ShimLink, callId: unknown, query: unknown): Promise<void> {
    const answer = (ok: boolean, body: { text?: string; reason?: string }): void => {
      if (typeof callId === 'string') link.send({ t: 'web_result', callId, ok, ...body })
    }
    const ticket = typeof callId === 'string' ? webTickets.get(callId) : undefined
    if (ticket) webTickets.delete(callId as string)
    if (!opts.search || !ticket || ticket.link !== link || !('query' in ticket) || ticket.query !== query || turns.get(ticket.turn.turnId) !== ticket.turn) {
      receipt({ kind: 'egress' }, { verdict: 'deny', rule: 'web.search', why: 'A search was asked for that is not one the door said yes to.' })
      return answer(false, { reason: 'not a search the door said yes to' })
    }
    const tag = about(ticket.turn.event, 'egress', ticket.turn.turnId)
    const note = `tool=${ticket.tool} query=${ticket.query.length}chars`
    const since = Date.now() - 3_600_000
    searches = searches.filter((at) => at > since)
    if (searches.length >= (opts.search.perHour ?? DEFAULT_SEARCH.perHour)) {
      receipt(tag, { verdict: 'deny', rule: 'web.search', why: 'This agent has made as many searches as it may in an hour.' }, note)
      return answer(false, { reason: 'too many searches this hour' })
    }
    searches.push(Date.now())
    let result: Awaited<ReturnType<typeof searchBrave>>
    try { result = await searchBrave(ticket.query, opts.search) } catch { result = { ok: false, why: 'the search failed' } }
    if (!result.ok) {
      receipt(tag, { verdict: 'deny', rule: 'web.search', why: `The search was not made: ${result.why}.` }, note)
      return answer(false, { reason: result.why })
    }
    // Each result says whether web_fetch may read it under the rules as they are now. Whether its host is a
    // public one is checked when it is fetched, after DNS, like any other address.
    const fetchable = (u: string): boolean => {
      const read = readWebUrl(u, fetchSchemes)
      return !('problem' in read) && decide(policy, { kind: 'egress', host: read.host, path: read.path, method: 'GET' }, {}).verdict === 'allow'
    }
    receipt(tag, { verdict: 'allow', rule: 'web.search', why: 'The door made the search and handed the results to the model only.' }, `${note} results=${result.results.length}`)
    // A provider sees the key, so it could hand it back. It never reaches the model from here.
    const key = opts.search.key
    const text = untrustedResults(result.results, fetchable, randomUUID().slice(0, 8))
    readTheWeb.add(ticket.turn.sessionKey)
    answer(true, { text: key.length >= 8 ? text.split(key).join('[redacted]') : text })
  }

  /** A path as a receipt may hold it: plain characters, short, and nothing secret-shaped. Anything else is counted, not shown. */
  const shownPath = (p: string): string => {
    let secretShaped = true
    try { secretShaped = sanitizer.run('outbound', p, { posture: policy.posture, room: { id: '', kind: 'channel' } }).findings.length > 0 } catch { /* counted below */ }
    return /^[A-Za-z0-9._~/-]{0,160}$/.test(p) && !secretShaped ? p : `(${p.length} characters, not shown)`
  }

  /** A cell's shim is taken. What the conversations in that cell were given is known no longer: a shim that connects again may remember nothing. */
  const onShim = (cell: CellName) => (link: ShimLink, caps: Capabilities): void => {
    shims[cell] = { link, caps }
    for (const key of [...notesGiven.keys()]) if ((sessionCell.get(key) ?? 'own') === cell) notesGiven.delete(key)
    for (const key of [...readTheWeb]) if ((sessionCell.get(key) ?? 'own') === cell) readTheWeb.delete(key)
    link.onMessage((msg) => fromShim(cell, link, caps, msg))
    link.onClose(() => { if (shims[cell]?.link === link) delete shims[cell] })
  }
  const brain: BrainServer = await createBrainServer({
    token: opts.brainToken, host: opts.brainHost, port: opts.brainPort, onShim: onShim('own'),
    ...(opts.onCellRefused ? { onRefused: (why: string) => opts.onCellRefused?.('own', why) } : {}),
  })
  // The second cell dials a server of its own, with a token of its own, and is taken only if it holds nothing but the web, search and notes.
  let reducedBrain: BrainServer | undefined
  if (reduced) {
    reducedBrain = await createBrainServer({
      token: reduced.brainToken, host: opts.brainHost, port: reduced.brainPort, onShim: onShim('reduced'), accept: reducedCapsProblem,
      onRefused: (why) => opts.onCellRefused?.('reduced', why),
    }).catch(async (err) => { await brain.close(); throw err })
  }

  for (const connector of opts.connectors) {
    const creds = opts.creds[connector.id]
    if (!creds) throw new Error(`no credentials given for the ${connector.id} connector`)
    await connector.connect(creds)
    connector.onEvent((e) => {
      if (e.kind === 'notice') return notice(e)
      // A reaction is only ever read as an answer to an open request. On anything else it is nothing.
      if (e.kind === 'reaction') { answered(connector, e.surface, e.room, e.messageId, e.sender, readReaction(e.emoji)); return }
      if (e.kind !== 'inbound') return // invites are not built in this slice
      begin()
      void inbound(connector, e).catch((err) => {
        receipt(about(e, 'inbound'), { verdict: 'drop', rule: 'ctl.valid', why: `The door could not decide: ${(err as Error).name}.` })
      }).finally(end)
    })
  }

  return {
    brainPort: brain.port,
    shimConnected: () => brain.connected(),
    ...(reducedBrain ? { reducedPort: reducedBrain.port, reducedConnected: () => reducedBrain.connected() } : {}),
    policy: () => policy,
    setPolicy(next) {
      check(next)
      if (next.agentId !== policy.agentId) throw new Error('policy refused: agentId: belongs to another agent')
      const misfit = Object.values(shims).flatMap((s) => fitProblems(next, s.caps))
      if (misfit.length > 0) throw new Error(`policy refused: ${misfit.join('; ')}`)
      policy = next
    },
    modelFailed(failure) {
      lastFailure = { rule: failure.rule, why: failure.why, at: Date.now() }
    },
    heartbeat: () => ({ agentId: policy.agentId, policyHash: policy.hash, caps: shims.own?.caps, ts: new Date().toISOString() }),
    idle: () => (busy === 0 ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push(resolve) })),
    async close() {
      for (const turn of [...turns.values()]) closeTurn(turn)
      await brain.close()
      await reducedBrain?.close()
      for (const connector of opts.connectors) await connector.close()
    },
  }
}
