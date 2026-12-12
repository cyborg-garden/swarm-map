// What the Languid shim declares to the sidecar. Pinned to one release of the
// `languid` CLI: a new release means a new run of the checks, not an edit here.
// Each field says only what has been run. See docs/lab/languid.md.
//
// A Languid agent is an outside member, not a door agent:
// - Its model is Languid's, picked in the owner's Languid account. Nothing in
//   it can be pointed at the door's model route, so the door neither routes
//   nor counts its model traffic.
// - Its tools run on a computer connected to the owner's Languid account,
//   through Languid's runner, not in a cell. The door decides whether each
//   call runs, by the owner's own approval mode, but not where.
import type { ToolClass } from '../../core/policy/types.ts'
import type { Capabilities } from '../../door/protocol.ts'
import type { AcpToolKind } from '../acp/permission.ts'

export const LANGUID_VERSION = '1.27.0'
/** What `languid acp` reports as its name and version at ACP `initialize`. The shim sends no prompt to anything else. */
export const LANGUID_AGENT_INFO = { name: 'languid', version: 'client-1.27.0+396cc86e30c9' }

/**
 * The session mode the agent is held to: "Ask first", where every command and file change waits
 * for the client's answer. Its other modes ("auto", "allow") run some or all calls without
 * asking, so a session in either is sent no prompt, and a switch to either is a breach.
 */
export const LANGUID_PINNED_MODE = 'ask'

/**
 * The Languid computer tools a room may offer, classified. It has more (memory, web search and
 * fetch, atproto calls, background tasks, notifications). Those were not seen asking over ACP, so
 * they are not listed: the door never offers them, and a request for one is refused.
 */
export const LANGUID_TOOL_MAP: Record<string, ToolClass> = {
  bash: 'shell',
  read: 'file_read',
  edit: 'file_write',
}

/** Which ACP tool kind Languid reports for each. Any other kind is refused. */
export const LANGUID_KINDS: Partial<Record<AcpToolKind, string>> = {
  execute: 'bash',
  read: 'read',
  edit: 'edit',
}

export const LANGUID_CAPS: Capabilities = {
  harness: 'languid',
  version: LANGUID_VERSION,
  ownsChat: false, // in this runtime it is reached only through the door
  toolVeto: 'pre-call',
  // In "Ask first" it holds a call for as long as the permission request is open.
  approvalRoundTrip: true,
  toolMap: LANGUID_TOOL_MAP,
  modelBaseUrl: false, // the model is Languid's
  mcpClient: false, // every session is opened with no MCP server
  nativeMemory: 'always-on', // its memory lives in the owner's atproto Space, across every session
  sessions: 'many',
  steer: false,
  resume: true, // `session/load`
  usage: 'route-only', // nothing is reported, and there is no route: the door counts none of it
  streaming: false,
  toolChange: 'restart',
  // Every session's calls run on the same connected computer.
  sessionIsolation: 'none',
  modelShape: 'none',
  toolsRunOn: 'owner-computer',
}
