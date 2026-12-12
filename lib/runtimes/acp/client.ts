// The client end of the Agent Client Protocol, for one agent process. The
// shim is the client; the agent (OpenCode, or any other that speaks ACP over
// stdio) is the subprocess. Checked against protocol version 1.
//
// What it promises:
// - It offers the agent nothing it would have to run on the agent's behalf:
//   no file reads or writes, no terminal. Those client methods would put the
//   door in charge of real work, but only if the door then held every path and
//   every command; until it does, they are not advertised, and a call to one is
//   answered "method not found".
// - Every permission request is put to `gate`, which answers yes or no for
//   that one call. The answer picks a once-option only (permission.ts).
//   No live prompt, an error, or no answer in `vetoTimeoutMs` is a no.
// - A request is read together with the agent's own report of the call. An
//   agent may send that report (a `tool_call_update` with the call's whole
//   input) just after the request and not before it. So a request for a call
//   whose input has not been reported yet waits a moment (`inputWaitMs`) for
//   the report, and is then read with it: the folder a shell call names, and
//   its time limit, are in the report and not in the request.
// - A shell call whose report has not come by then is refused without asking:
//   its request holds the command and nothing else, so it cannot be shown
//   whole. An edit's request holds its file and its change, and is asked about
//   as it is. A read's request holds nothing, and is refused with no report.
// - The door's yes is for what it was shown. When the yes comes back, the call
//   is read again with the agent's latest report. If it no longer reads as
//   exactly what was shown (the command, the folder, the time limit, the
//   file), the answer to the agent is no. An edit's change is read from its
//   request alone: a later report's content is not compared with it.
// - After a yes, every report of that call is read the same way. One that
//   differs in anything that was shown is a breach, finished or not.
// - It watches what the agent says it ran. A call reported finished that was
//   never said yes to, or one whose command, file or folder is not the one that was
//   said yes to, is a breach: `onBreach` is told, and the prompt fails. A call
//   reported finished after the turn is over, that was never said yes to, is a
//   breach too: `onBreach` is told and the process is stopped. A call that ran
//   anyway and then reported `failed` looks the same as one that was refused,
//   and is not caught. ACP
//   cannot stop an agent from acting on a no; this is how acting anyway is
//   caught, after the fact. The sealed cell is what bounds it before.
import path from 'node:path'
import { callHash } from '../../core/tools/call.ts'
import { ACP_TOOL_KINDS, classifyCall, identityOf, namesPathOutside, outcomeAllows, pickOutcome, runsElsewhere, type AcpToolCall, type AcpToolKind, type Classified, type PermissionOutcome } from './permission.ts'
import { createRpcPeer, METHOD_NOT_FOUND, RpcFailure, type AcpProcess, type RpcPeer } from './rpc.ts'

export const ACP_PROTOCOL_VERSION = 1

/** One call the gate is asked about: the door's view of it, and the agent's own id for it. */
export interface GateCall { toolCallId: string; tool: string; input: Record<string, unknown> }

export interface AcpClientOptions {
  /** Where the agent works: the scratch folder. Its session is opened there, and no call may name a path outside it. */
  workDir: string
  /** The adapter's map from ACP tool kind to its own tool name. A kind missing here is refused without asking. */
  kinds: Partial<Record<AcpToolKind, string>>
  /** The yes or no for one call. Anything but a resolved `true` is no. */
  gate: (call: GateCall) => Promise<boolean>
  /** Told when the agent ran something it was not given a yes for. */
  onBreach?: (why: string) => void
  /** The agent's name and version it must report at `initialize`. Anything else is sent no prompt. */
  expect?: { name: string; version: string }
  vetoTimeoutMs?: number
  /** How long `initialize` and opening a session may take. */
  startMs?: number
  /** How long a permission request waits for the agent's own report of the call's input, when it has not come yet. */
  inputWaitMs?: number
  /**
   * For an agent with session modes: the one mode it must be in, such as a mode that asks before every tool. A session
   * that opens in any other mode, or reports none, is sent no prompt. A later switch to another mode is a breach. The
   * client never asks for a mode change itself.
   */
  pinMode?: string
}

export interface PromptResult { text: string; stopReason: string }

export interface AcpClient {
  /** `initialize`, then a new session or, given an id, the same session again. Resolves to the session id. */
  open(sessionId?: string): Promise<string>
  /** One prompt. Rejects if the agent breached a no, ended, or answered with an error. */
  prompt(text: string): Promise<PromptResult>
  cancel(): void
  close(): void
  /** The tool calls seen in the current or last prompt, by id: what each was decided as. For tests and receipts. */
  readonly decided: ReadonlyMap<string, 'allowed' | 'refused'>
}

interface Live {
  text: string
  breach?: string
  /** Calls the gate said yes to: the kind, the command or file that yes was for, the request it came on, and the hash of what was shown. */
  allowed: Map<string, { kind: AcpToolKind; identity?: string; request: AcpToolCall; shown: string }>
  refused: Set<string>
  /** The last update the agent sent for each call, for a permission request that leaves the input out. */
  seen: Map<string, AcpToolCall>
  /** Permission requests waiting for the agent's report of their call's input, by call id. */
  awaitingInput: Map<string, () => void>
  /** Whether `session/cancel` has been sent for this turn. */
  cancelSent?: boolean
}

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})

export function createAcpClient(proc: AcpProcess, opts: AcpClientOptions): AcpClient {
  const rpc: RpcPeer = createRpcPeer(proc)
  const startMs = opts.startMs ?? 60_000
  const vetoMs = opts.vetoTimeoutMs ?? 30_000
  const inputWaitMs = opts.inputWaitMs ?? 1500
  const kindOf = (kind: unknown): AcpToolKind => ((ACP_TOOL_KINDS as readonly string[]).includes(kind as string) ? kind as AcpToolKind : 'other')
  /**
   * Whether the agent has reported what a call is: its command, or its file. The first report of a call can be a stub
   * without either. With `request`, the report also has to be of that request: a shell call's report that names another
   * command is the report of the call as it was before, and the one for this request is still to come.
   */
  const reported = (turn: Live, id: string, kind: AcpToolKind, request?: unknown): boolean => {
    const inReport = identityOf(kind, turn.seen.get(id)?.rawInput)
    if (inReport === undefined) return false
    const inRequest = kind === 'execute' ? identityOf(kind, request) : undefined
    return inRequest === undefined || inRequest === inReport
  }
  let sessionId: string | undefined
  let live: Live | undefined
  const decided = new Map<string, 'allowed' | 'refused'>()
  let failBreach: ((why: string) => void) | undefined
  /** Every call this process was given a yes for, in any turn: a late report of one of them is not a breach. */
  const everAllowed = new Set<string>()

  const norm = (kind: AcpToolKind, identity: string | undefined): string | undefined =>
    identity === undefined ? undefined : kind === 'execute' ? identity : path.resolve(opts.workDir, identity)

  const breach = (why: string): void => {
    if (!live || live.breach) return
    live.breach = why
    opts.onBreach?.(why)
    failBreach?.(why)
  }

  // Asked with a deadline of its own: the gate's no comes at the latest when the veto times out.
  const ask = (call: GateCall): Promise<boolean> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), vetoMs)
    opts.gate(call).then((yes) => { clearTimeout(timer); resolve(yes === true) }, () => { clearTimeout(timer); resolve(false) })
  })

  // ACP reads a `cancelled` answer as part of cancelling the turn: the client sends `session/cancel` and answers every
  // open request `cancelled`. An agent may wait for the `session/cancel` before it stops. So when the only answer left is
  // `cancelled` (no once-option was offered), the turn it came in is cancelled too, once, or the agent can wait for ever.
  rpc.onRequest(async (method, params) => {
    const answer = await answerRequest(method, params)
    const turn = live
    if (answer.outcome.outcome === 'cancelled' && turn && !turn.cancelSent && sessionId !== undefined && obj(params).sessionId === sessionId) {
      turn.cancelSent = true
      rpc.notify('session/cancel', { sessionId })
    }
    return answer
  })

  async function answerRequest(method: string, params: unknown): Promise<{ outcome: PermissionOutcome }> {
    if (method !== 'session/request_permission') throw new RpcFailure(METHOD_NOT_FOUND, 'Method not found')
    const p = obj(params)
    const call = obj(p.toolCall) as AcpToolCall
    const id = typeof call.toolCallId === 'string' ? call.toolCallId : ''
    const no = () => ({ outcome: pickOutcome(p.options, false) })
    // A request for another session, or with no prompt running, is a no without asking anyone.
    const turn = live
    if (!turn || p.sessionId !== sessionId || id === '' || turn.breach) return no()
    // Every request is asked afresh, an earlier yes for the same id included: a call that changed is a new call.
    turn.allowed.delete(id)
    everAllowed.delete(id)
    // The report of this call's input may be a moment behind the request. It is waited for, so the call is read whole.
    const kind = kindOf(call.kind)
    if (opts.kinds[kind] !== undefined && !reported(turn, id, kind, call.rawInput)) {
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); turn.awaitingInput.delete(id); resolve() }
        const timer = setTimeout(done, inputWaitMs)
        timer.unref?.()
        turn.awaitingInput.set(id, () => { if (reported(turn, id, kind, call.rawInput)) done() })
      })
      if (live !== turn || turn.breach) return no()
    }
    const refuse = () => {
      turn.refused.add(id)
      turn.allowed.delete(id)
      everAllowed.delete(id)
      decided.set(id, 'refused')
      return no()
    }
    // A shell call's request holds its command and nothing else. With no report of it, the door could only be shown a part.
    if (kind === 'execute' && !reported(turn, id, kind, call.rawInput)) return refuse()
    const c: Classified = classifyCall(call, opts.kinds, opts.workDir, turn.seen.get(id))
    if (!c.ok) return refuse()
    const shown = callHash(c.tool, c.input)
    const yes = await ask({ toolCallId: id, tool: c.tool, input: c.input })
    if (live !== turn || turn.breach) return no()
    // The yes is for what the door was shown. A report may have come while it decided: the call is read again with the
    // latest one, and anything but the same call, in every part that was shown, turns the yes into a no.
    const now: Classified = classifyCall(call, opts.kinds, opts.workDir, turn.seen.get(id))
    const same = now.ok && callHash(now.tool, now.input) === shown
    const outcome = pickOutcome(p.options, yes && same)
    if (yes && same && outcomeAllows(p.options, outcome)) {
      turn.refused.delete(id)
      // The agent's later reports of the call must read as the same call.
      turn.allowed.set(id, { kind: c.kind, identity: norm(c.kind, String(c.kind === 'execute' ? c.input.command : c.input.path)), request: call, shown })
      everAllowed.add(id)
      decided.set(id, 'allowed')
      return { outcome }
    }
    turn.refused.add(id)
    decided.set(id, 'refused')
    return { outcome: pickOutcome(p.options, false) }
  }

  rpc.onNotification((method, params) => {
    if (method !== 'session/update') return
    const p = obj(params)
    const turn = live
    // Updates for another session, or sent while a session is being read back (before its id is set), are history.
    if (sessionId === undefined || p.sessionId !== sessionId) return
    const u = obj(p.update)
    if (!turn) {
      // No prompt is running, and the agent says a call finished. Unless it was given a yes in an
      // earlier turn, it ran something nobody was asked about: the process is stopped.
      const id = typeof u.toolCallId === 'string' ? u.toolCallId : ''
      if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.status === 'completed' && !everAllowed.has(id)) {
        opts.onBreach?.('the agent ran a call after its turn was over')
        rpc.close()
      }
      return
    }
    const kindOfUpdate = u.sessionUpdate
    if (kindOfUpdate === 'agent_message_chunk') {
      const content = obj(u.content)
      if (content.type === 'text' && typeof content.text === 'string') turn.text += content.text
      return
    }
    if (kindOfUpdate === 'current_mode_update' && opts.pinMode !== undefined && u.currentModeId !== opts.pinMode) {
      return breach('the agent left the mode it was pinned to')
    }
    if (kindOfUpdate !== 'tool_call' && kindOfUpdate !== 'tool_call_update') return
    const id = typeof u.toolCallId === 'string' ? u.toolCallId : ''
    if (id === '') return
    const merged: AcpToolCall = { ...turn.seen.get(id), ...u, ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}) }
    turn.seen.set(id, merged)
    turn.awaitingInput.get(id)?.()
    const ok = turn.allowed.get(id)
    // Said yes to, and now reported as something else: a changed command or another file.
    if (ok && u.rawInput !== undefined) {
      const now = norm(ok.kind, identityOf(ok.kind, u.rawInput))
      if (now !== undefined && ok.identity !== undefined && now !== ok.identity) return breach('the agent ran a call other than the one the door said yes to')
      // The same command, moved to run somewhere else after the yes: outside the scratch folder, or in a folder inside it.
      if (namesPathOutside(u as AcpToolCall, opts.workDir) || (ok.kind === 'execute' && runsElsewhere(u.rawInput, opts.workDir))) return breach('the agent ran a call other than the one the door said yes to')
      // Read whole, as it was when the door was asked: a time limit, a file or a change that is not the one shown.
      const again = classifyCall(ok.request, opts.kinds, opts.workDir, merged)
      if (!again.ok || callHash(again.tool, again.input) !== ok.shown) return breach('the agent ran a call other than the one the door said yes to')
    }
    // A call given a yes in an earlier turn may report late, during this one. That is not a breach,
    // unless it was asked about again since: asking again takes the earlier yes away.
    if (u.status === 'completed' && !ok && (turn.refused.has(id) || !everAllowed.has(id))) {
      return breach(turn.refused.has(id)
        ? 'the agent ran a call the door said no to'
        : 'the agent ran a call it never asked the door about')
    }
  })

  return {
    decided,
    async open(resume) {
      const init = obj(await rpc.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // Nothing is offered that the client would have to carry out. See the top of this file.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, startMs))
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error('the agent speaks another version of the protocol')
      if (opts.expect) {
        const info = obj(init.agentInfo)
        if (info.name !== opts.expect.name || info.version !== opts.expect.version) {
          throw new Error('this is not the pinned agent version, so it is sent no prompt')
        }
      }
      let opened: Record<string, unknown>
      if (resume !== undefined && obj(init.agentCapabilities).loadSession === true) {
        opened = obj(await rpc.request('session/load', { sessionId: resume, cwd: opts.workDir, mcpServers: [] }, startMs))
        sessionId = resume
      } else {
        opened = obj(await rpc.request('session/new', { cwd: opts.workDir, mcpServers: [] }, startMs))
        if (typeof opened.sessionId !== 'string' || opened.sessionId === '') throw new Error('the agent opened no session')
        sessionId = opened.sessionId
      }
      if (opts.pinMode !== undefined && obj(opened.modes).currentModeId !== opts.pinMode) {
        sessionId = undefined
        throw new Error('the session is not in the mode it is pinned to, so it is sent no prompt')
      }
      return sessionId
    },
    async prompt(text) {
      if (sessionId === undefined) throw new Error('no session is open')
      if (live) throw new Error('a prompt is already running')
      const turn: Live = { text: '', allowed: new Map(), refused: new Set(), seen: new Map(), awaitingInput: new Map() }
      live = turn
      decided.clear()
      const breached = new Promise<never>((_, reject) => { failBreach = (why) => reject(new Error(why)) })
      breached.catch(() => {})
      try {
        const result = obj(await Promise.race([
          rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
          breached,
        ]))
        if (turn.breach) throw new Error(turn.breach)
        return { text: turn.text, stopReason: typeof result.stopReason === 'string' ? result.stopReason : 'unknown' }
      } finally {
        failBreach = undefined
        if (live === turn) live = undefined
      }
    },
    cancel() { if (sessionId !== undefined) rpc.notify('session/cancel', { sessionId }) },
    close() { rpc.close() },
  }
}
