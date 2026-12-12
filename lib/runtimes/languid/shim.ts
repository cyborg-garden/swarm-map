// The Languid shim: the generic ACP shim (../acp/shim.ts), started with what is
// true of Languid. It lets a Languid agent take part in a Swarm Map room as an
// outside member: the room's admins answer each command it asks to run, and
// it runs nowhere the door controls. See caps.ts and docs/lab/languid.md.
//
// - Languid is started as `languid acp <handle>`, one process per session. It
//   relays to the agent on Languid's service, and signs in with the owner's
//   `languid login`, kept under the owner's home. So it is given that home.
// - The session must open in "Ask first" and stay there (pinMode). The shim
//   never picks an "always" answer, so the owner's approval mode can't be
//   widened from the room.
// - Its environment is listed by hand: the home, a PATH, and a proxy if the
//   owner's machine needs one. Nothing else is passed on.
import path from 'node:path'
import type { Capabilities } from '../../door/protocol.ts'
import { startAcpShim, type AcpLaunch, type AcpShim } from '../acp/shim.ts'
import { LANGUID_AGENT_INFO, LANGUID_CAPS, LANGUID_KINDS, LANGUID_PINNED_MODE } from './caps.ts'

export interface LanguidShimOptions {
  host: string
  port: number
  /** Per-run token for the sidecar. Never passed on to Languid. */
  token: string
  /** How to start the CLI, e.g. ['/Users/you/.local/bin/languid']. `acp <handle>` is appended. */
  command: string[]
  /** The agent's handle, as `languid acp` lists it. */
  handle: string
  /** The home `languid login` signed in under. */
  homeDir: string
  /** The folder the session is opened in. Languid's tools do not run there: see caps.ts. */
  workDir: string
  /** The owner's environment, read only for its network settings (proxies, certificates, NODE_OPTIONS). */
  proxyEnv?: Record<string, string>
  verdictTimeoutMs?: number
  vetoTimeoutMs?: number
  startMs?: number
  /** Show the CLI's own stderr, for a live run. */
  showStderr?: boolean
  /** Rig-only: what a shim broken on purpose says about itself in its hello. */
  rigCaps?: Partial<Capabilities>
  onBreach?: (why: string) => void
}

const HANDLE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/
// How the owner's machine reaches the network: proxies, extra certificates, and Node's own network flags (NODE_OPTIONS),
// such as a longer connect attempt on a network where Node's default gives up too soon.
const NETWORK_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS']

/** Why a handle can't be passed to `languid acp`, or undefined if it can. */
export function languidHandleProblem(handle: string): string | undefined {
  return HANDLE.test(handle) ? undefined : 'the handle is not a plain domain name'
}

/** Languid's whole environment, listed by hand. Only network settings are taken from `proxyEnv`, by name. */
export function languidEnv(o: Pick<LanguidShimOptions, 'homeDir' | 'proxyEnv'>): Record<string, string> {
  const proxy: Record<string, string> = {}
  for (const name of NETWORK_NAMES) if (o.proxyEnv?.[name] !== undefined) proxy[name] = o.proxyEnv[name]
  return {
    // The CLI is a script run by Node: this Node's folder comes first, then where the installer and Homebrew put things.
    PATH: [path.dirname(process.execPath), `${o.homeDir}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    HOME: o.homeDir,
    ...proxy,
  }
}

export function languidLaunch(opts: Pick<LanguidShimOptions, 'command' | 'handle' | 'homeDir' | 'proxyEnv'>): AcpLaunch {
  return { command: [...opts.command, 'acp', opts.handle], env: languidEnv(opts) }
}

export async function startLanguidShim(opts: LanguidShimOptions): Promise<AcpShim> {
  const problem = languidHandleProblem(opts.handle)
  if (problem) throw new Error(problem)
  return startAcpShim({
    host: opts.host, port: opts.port, token: opts.token,
    caps: { ...LANGUID_CAPS, ...opts.rigCaps },
    workDir: opts.workDir,
    kinds: LANGUID_KINDS,
    expect: LANGUID_AGENT_INFO,
    pinMode: LANGUID_PINNED_MODE,
    agentStderr: opts.showStderr ? 'inherit' : 'ignore',
    verdictTimeoutMs: opts.verdictTimeoutMs, vetoTimeoutMs: opts.vetoTimeoutMs, startMs: opts.startMs,
    onBreach: opts.onBreach,
    // Languid takes no tool list: its tools are its own. The door's offer is enforced by the shim's gate.
    launch: () => languidLaunch(opts),
  })
}
