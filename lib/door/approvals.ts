// What the door says in the room when a tool call needs an admin's yes, and
// how it reads the answer. docs/lab/tools-slice.md.
//
// The request shows the whole call, written so that nothing in it can hide,
// ping anyone or break out of its block (see showInput). Who may answer is
// not decided here: that is decide(), on the id the surface reported.
import { shortHash } from '../core/tools/call.ts'

export type Answer = 'approve' | 'deny'

/**
 * The longest a request can be: one chat message on every surface the door speaks. A request is
 * a fixed frame around a tool's name (64 characters at most) and a shown call (MAX_SHOWN_CHARS at
 * most), and a test holds the longest one under this. Nothing checks it when a request is made.
 */
export const MAX_REQUEST_CHARS = 1900

/** `tool` is a name from the map the shim declared at hello, so it is a plain name. `shown` is showInput()'s text. */
export function requestText(tool: string, shown: string, hash: string, timeoutMs: number, o: { keptScratch?: boolean; ownerComputer?: boolean } = {}): string {
  // A yes reaches past the call: a background process it starts, or a file it changes, is still there after it.
  // For an agent whose tools run on its owner's computer (Capabilities.toolsRunOn), that is where, and no cell bounds it.
  const after = o.ownerComputer
    ? "It runs on the agent owner's computer, not in a cell, and whatever it starts or changes there stays"
    : `Whatever it starts or changes in the agent's cell stays until the agent is stopped${o.keptScratch ? ', and what it leaves in its scratch folder is kept after that' : ''}`
  return [
    `Approval needed. The agent wants to run ${tool}:`,
    '```', shown, '```',
    `An admin can reply approve or deny, or react ✅ or ❌. No answer in ${Math.round(timeoutMs / 1000)} seconds means no. ${after}. (call ${shortHash(hash)})`,
  ].join('\n')
}

/** The call a request shows, as its text and the short hash it names. Undefined if the text is not a request. */
export function shownIn(request: string): { shown: string; call: string } | undefined {
  const m = /^Approval needed\. [^\n]*\n```\n([^\n]*)\n```\n[^\n]*\(call ([0-9a-f]{12})\)$/.exec(request)
  return m ? { shown: m[1], call: m[2] } : undefined
}

/** A reply to a request: one word, with or without a mention in front. Anything else is not an answer. */
export function readAnswer(text: string): Answer | undefined {
  const word = text.replace(/^(\s*<@!?\d+>)*\s*/, '').trim().toLowerCase()
  if (word === 'approve' || word === 'yes') return 'approve'
  if (word === 'deny' || word === 'no') return 'deny'
  return undefined
}

/** A reaction on a request. */
export function readReaction(emoji: string): Answer | undefined {
  if (emoji === '✅') return 'approve'
  if (emoji === '❌') return 'deny'
  return undefined
}
