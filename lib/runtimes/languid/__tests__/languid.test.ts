// @vitest-environment node
//
// What the Languid shim declares, and how it starts the CLI. No Languid, no
// network: the live run is conformance/live/languid-room.ts.
import { describe, expect, it } from 'vitest'
import { capsProblem } from '../../../door/protocol.ts'
import { LANGUID_CAPS, LANGUID_KINDS, LANGUID_PINNED_MODE, LANGUID_TOOL_MAP } from '../caps.ts'
import { languidEnv, languidHandleProblem, languidLaunch } from '../shim.ts'

describe('Languid shim: what it declares', () => {
  it('[U:languid-caps] its hello is accepted by the door', () => {
    expect(capsProblem(LANGUID_CAPS)).toBeUndefined()
  })

  it('[U:languid-caps] it says plainly what the door does not control: the model, and where tools run', () => {
    expect(LANGUID_CAPS).toMatchObject({ modelBaseUrl: false, modelShape: 'none', sessionIsolation: 'none', approvalRoundTrip: true, toolVeto: 'pre-call', toolsRunOn: 'owner-computer' })
  })

  it('[U:languid-caps] every ACP kind it maps names a tool it declares, and only computer tools are declared', () => {
    for (const tool of Object.values(LANGUID_KINDS)) expect(LANGUID_TOOL_MAP).toHaveProperty(tool as string)
    expect(Object.keys(LANGUID_TOOL_MAP).sort()).toEqual(['bash', 'edit', 'read'])
  })

  it('[U:languid-caps] the session is held to the mode that asks before every call', () => {
    expect(LANGUID_PINNED_MODE).toBe('ask')
  })
})

describe('Languid shim: how the CLI is started', () => {
  it('[U:languid-launch] runs `languid acp <handle>`', () => {
    const l = languidLaunch({ command: ['/home/owner/.local/bin/languid'], handle: 'agent.example.org', homeDir: '/home/owner' })
    expect(l.command).toEqual(['/home/owner/.local/bin/languid', 'acp', 'agent.example.org'])
  })

  it('[U:languid-launch] passes on the home, a PATH and network settings, and nothing else', () => {
    const env = languidEnv({
      homeDir: '/home/owner',
      proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:9', OPENROUTER_API_KEY: 'sk-or-not-for-languid', AWS_SECRET_ACCESS_KEY: 'x', no_proxy: 'localhost', NODE_OPTIONS: '--network-family-autoselection-attempt-timeout=2000' },
    })
    expect(Object.keys(env).sort()).toEqual(['HOME', 'HTTPS_PROXY', 'NODE_OPTIONS', 'PATH', 'no_proxy'])
    expect(env.HOME).toBe('/home/owner')
    expect(JSON.stringify(env)).not.toContain('sk-or-')
  })

  it('[U:languid-launch] a handle that is not a plain domain name is refused', () => {
    expect(languidHandleProblem('agent.example.org')).toBeUndefined()
    for (const bad of ['', '-x', 'a b', 'a;rm -rf', '../x', 'x\n']) expect(languidHandleProblem(bad)).toBeDefined()
  })
})
