import { describe, it, expect } from 'vitest'
import { generateEnvContent, generateAgentCompose } from '../agent-deploy-templates'
import { AGENT_PIDS_LIMIT, generateStandaloneCompose } from '../harness-compose'

describe('generateEnvContent', () => {
  const base = { name: 'matilde', port: 8642, provider: 'anthropic', primaryModel: 'claude-opus-4-6' }

  // Base package v1: these look like guards but nothing in the runtime reads
  // them (0 readers in hermes-agent-mt). A guard nothing reads is worse than
  // none, so new agents must not get them.
  it('never writes the dead guard keys', () => {
    const env = generateEnvContent({ ...base, discordToken: 'd', signalPhone: '+1' })
    for (const k of ['HERMES_DM_POLICY', 'HERMES_APPROVAL_ADMIN_ONLY', 'HERMES_MEMORY_SCOPE', 'LLM_DAILY_COST_LIMIT']) {
      expect(env).not.toContain(`${k}=`)
    }
  })

  it('writes a standard anthropic api key to ANTHROPIC_API_KEY', () => {
    const env = generateEnvContent({ ...base, llmKey: 'sk-ant-api-abc123' })
    expect(env).toContain('ANTHROPIC_API_KEY=sk-ant-api-abc123')
    expect(env).not.toContain('ANTHROPIC_TOKEN=')
  })

  it('routes a bearer-style anthropic credential to ANTHROPIC_TOKEN', () => {
    const env = generateEnvContent({ ...base, llmKey: 'sk-ant-oat-xyz' })
    expect(env).toContain('ANTHROPIC_TOKEN=sk-ant-oat-xyz')
    expect(env).not.toContain('ANTHROPIC_API_KEY=sk-ant-oat-xyz')
  })

  it('host ollama mode points OLLAMA_BASE_URL at host.docker.internal', () => {
    const env = generateEnvContent({ name: 'x', port: 8642, provider: 'ollama', primaryModel: 'qwen3:8b' })
    expect(env).toContain('OLLAMA_BASE_URL=http://host.docker.internal:11434/v1')
  })

  it('bundled ollama mode points OLLAMA_BASE_URL at the sidecar service', () => {
    const env = generateEnvContent({ name: 'sci', port: 8642, provider: 'ollama', primaryModel: 'qwen2.5:0.5b', bundledOllama: true })
    expect(env).toContain('OLLAMA_BASE_URL=http://ollama-sci:11434/v1')
    expect(env).not.toContain('host.docker.internal:11434')
  })

  it('writes the GLM key to GLM_API_KEY for the zai provider', () => {
    const env = generateEnvContent({ name: 'matilde', port: 8642, provider: 'zai', primaryModel: 'glm-5.2', llmKey: 'glm-secret-123' })
    expect(env).toContain('GLM_API_KEY=glm-secret-123')
    // zai is Z.ai cloud (base_url baked into the runtime plugin) — no local ollama URL.
    expect(env).not.toContain('OLLAMA_BASE_URL=')
  })

  it('writes signal env when a phone is provided', () => {
    const env = generateEnvContent({ ...base, signalPhone: '+15551234567' })
    expect(env).toContain('SIGNAL_ACCOUNT=+15551234567')
    expect(env).toContain('SIGNAL_HTTP_URL=http://host.docker.internal:8080')
  })

  it('adds CAMOFOX_URL only when browser enabled', () => {
    expect(generateEnvContent({ ...base, browserEnabled: true })).toContain('CAMOFOX_URL=')
    expect(generateEnvContent({ ...base })).not.toContain('CAMOFOX_URL=')
  })

  it('writes discord env + secure policy defaults when a bot token is provided', () => {
    const env = generateEnvContent({ ...base, discordToken: 'discord.bot.token' })
    expect(env).toContain('DISCORD_BOT_TOKEN=discord.bot.token')
    expect(env).toContain('DISCORD_ALLOWED_USERS=')
    // Mention-gating defaults on (mirrors the adapter's own default).
    expect(env).toContain('DISCORD_REQUIRE_MENTION=true')
  })

  it('seeds a new discord agent fail-closed rather than unscoped', () => {
    const env = generateEnvContent({ ...base, discordToken: 'discord.bot.token' })
    // NOT an empty channel list: the adapter reads empty as "no channel gate at
    // all", so a new agent would answer in every channel the moment a user is
    // added to the allowlist. '0' can never be a snowflake, so it denies until the
    // operator scopes the agent deliberately.
    expect(env).toMatch(/^DISCORD_ALLOWED_CHANNELS=0$/m)
    expect(env).not.toMatch(/^DISCORD_ALLOWED_CHANNELS=$/m)
    // Explicit: this check runs BEFORE the human allowlist and skips it entirely
    // when it permits a bot, so it must not be left to an implicit default.
    expect(env).toMatch(/^DISCORD_ALLOW_BOTS=none$/m)
    // Org policy (2026-08-05): bot senders must carry a literal inline
    // @mention — a reply-ping alone must not trigger the agent. Inert while
    // ALLOW_BOTS=none, but opening bot access later inherits the strict posture.
    expect(env).toMatch(/^DISCORD_BOTS_REQUIRE_INLINE_MENTION=true$/m)
  })

  it('seeds mention-required in threads (2026-10-06 incident)', () => {
    const env = generateEnvContent({ ...base, discordToken: 'discord.bot.token' })
    // Without it the adapter default (false) lets a bot answer every message in
    // any thread it has "participated" in, mentioned or not.
    expect(env).toMatch(/^DISCORD_THREAD_REQUIRE_MENTION=true$/m)
  })

  it('starts a new Discord agent with DMs closed, never open', () => {
    const env = generateEnvContent({ ...base, discordToken: 'discord.bot.token' })
    expect(env).toMatch(/^DISCORD_DM_ALLOWED_USERS=$/m)
    expect(generateEnvContent({ ...base })).not.toMatch(/^DISCORD_DM_ALLOWED_USERS=/m)
  })

  it('starts a new Signal agent with a real deny value: the adapter reads unset as * and empty as open', () => {
    const env = generateEnvContent({ ...base, signalPhone: '+15550001111' })
    expect(env).toMatch(/^SIGNAL_ALLOWED_USERS=0$/m)
    expect(generateEnvContent({ ...base })).not.toMatch(/^SIGNAL_ALLOWED_USERS=/m)
  })

  it('does not emit the thread gate for a non-discord agent', () => {
    expect(generateEnvContent({ ...base })).not.toMatch(/^DISCORD_THREAD_REQUIRE_MENTION=/m)
  })

  it('seeds channel-scoped access on (inert until channels are approved)', () => {
    const env = generateEnvContent({ ...base, discordToken: 'discord.bot.token' })
    // Org policy: anyone in an admin-approved channel may talk to the bot.
    // Safe as a seed: the '0' sentinel parses to no explicit channel ids and
    // '*' is never honored as a grant, so the flag grants nothing until an
    // operator approves concrete channels.
    expect(env).toMatch(/^DISCORD_CHANNEL_SCOPED_ACCESS=true$/m)
  })

  it('leaves discord vars commented out when no token is provided', () => {
    const env = generateEnvContent({ ...base })
    expect(env).toContain('# DISCORD_BOT_TOKEN=')
    expect(env).not.toMatch(/^DISCORD_BOT_TOKEN=/m)
  })

  it('writes slack env (both tokens) + secure policy defaults when both tokens provided', () => {
    const env = generateEnvContent({ ...base, slackBotToken: 'xoxb-x', slackAppToken: 'xapp-y' })
    expect(env).toContain('SLACK_BOT_TOKEN=xoxb-x')
    expect(env).toContain('SLACK_APP_TOKEN=xapp-y')
    expect(env).toContain('SLACK_ALLOWED_USERS=')
    expect(env).toContain('SLACK_ALLOWED_CHANNELS=')
    expect(env).toContain('SLACK_REQUIRE_MENTION=true')
  })

  it('writes SLACK_CHANNEL_POLICY=approved-only in the secure policy defaults', () => {
    // Secure-by-default: with the runtime contract, approved-only + empty
    // SLACK_ALLOWED_CHANNELS approves NO channels, so a fresh agent responds in
    // none until the operator approves them. Emitted unconditionally (like the
    // Signal group-invite default), independent of whether Slack tokens are set.
    const env = generateEnvContent({ ...base })
    expect(env).toContain('SLACK_CHANNEL_POLICY=approved-only')
  })

  it('leaves slack vars commented out when tokens are missing/partial', () => {
    // Only one token → not a usable Slack connection → stays commented.
    const env = generateEnvContent({ ...base, slackBotToken: 'xoxb-x' })
    expect(env).toContain('# SLACK_BOT_TOKEN=')
    expect(env).not.toMatch(/^SLACK_BOT_TOKEN=/m)
  })

  it('writes GITHUB_TOKEN and a literal GITHUB_PERSONAL_ACCESS_TOKEN when a github token is provided', () => {
    // The github MCP server reads GITHUB_PERSONAL_ACCESS_TOKEN; the compose sets
    // it via ${GITHUB_TOKEN} interpolation that resolves from process env (empty),
    // not env_file — so the token must ALSO be written as a literal PAT line.
    const env = generateEnvContent({ ...base, githubToken: 'ghp_test123' })
    expect(env).toContain('GITHUB_TOKEN=ghp_test123')
    expect(env).toContain('GITHUB_PERSONAL_ACCESS_TOKEN=ghp_test123')
    // Must be literal values, not shell interpolation placeholders.
    expect(env).not.toContain('${')
  })

  it('writes ONLY the canonical NOTION_API_KEY literal (not a duplicate NOTION_TOKEN)', () => {
    // NOTION_API_KEY is HSM's canonical var (the one the keys registry rotates/
    // revokes). The notion MCP server reads NOTION_TOKEN, but that's mapped from
    // NOTION_API_KEY in the config.yaml mcp_servers env block — single source of
    // truth. A second NOTION_TOKEN literal here would go stale on rotation.
    const env = generateEnvContent({ ...base, notionKey: 'ntn_test123' })
    expect(env).toContain('NOTION_API_KEY=ntn_test123')
    expect(env).not.toContain('NOTION_TOKEN')
    expect(env).not.toContain('${')
  })

  it('omits notion vars when no notion key is provided', () => {
    const env = generateEnvContent({ ...base })
    expect(env).not.toContain('NOTION_API_KEY')
    expect(env).not.toContain('NOTION_TOKEN')
  })

  it('pins HERMES_UID/HERMES_GID to the process owner (Linux bind-mount writability)', () => {
    const env = generateEnvContent({ ...base })
    expect(env).toMatch(/^HERMES_UID=\d+$/m)
    expect(env).toMatch(/^HERMES_GID=\d+$/m)
    expect(env).not.toContain('${')
  })

  // The Hermes-to-Letta bridge is gone. No input may produce its env vars,
  // including a caller that still passes the old `lettaBrain` argument.
  it('never emits a LETTA_BRAIN_* line, even when handed the old lettaBrain argument', () => {
    const stale = {
      ...base,
      lettaBrain: { url: 'http://host.docker.internal:1', agentId: 'agent-x', apiKey: 'FAKE-key' },
    } as Parameters<typeof generateEnvContent>[0]
    const env = generateEnvContent(stale)
    expect(env).not.toMatch(/LETTA_BRAIN/i)
    expect(env).not.toContain('agent-x')
    expect(env).not.toContain('FAKE-key')
  })

  it('never emits a LETTA_BRAIN_* line with every optional field set', () => {
    const env = generateEnvContent({
      ...base,
      fallbackModel: 'm2', llmKey: 'FAKE-llm', bundledOllama: true,
      mattermostUrl: 'http://mm.invalid', mattermostToken: 'FAKE-mm', telegramToken: 'FAKE-tg',
      discordToken: 'FAKE-dc', slackBotToken: 'FAKE-sb', slackAppToken: 'FAKE-sa',
      signalPhone: '+10000000000', githubToken: 'FAKE-gh', braveKey: 'FAKE-brave', notionKey: 'FAKE-notion',
      googleClientId: 'FAKE-gid', googleClientSecret: 'FAKE-gsecret', browserEnabled: true,
    })
    expect(env).not.toMatch(/LETTA/i)
  })
})

describe('generateAgentCompose', () => {
  const args = { slug: 'sci', port: 8642, agentDataDir: '/home/u/.hermes-sci', imageOrBuild: { image: 'ghcr.io/x:latest' } as const }

  it('caps the agent service at the shared process-count limit', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild)
    expect(c).toMatch(new RegExp(`^ {8}limits:\\n(?: {10}.*\\n)*? {10}pids: ${AGENT_PIDS_LIMIT}$`, 'm'))
    expect(c.match(/^\s+pids:/gm)).toHaveLength(1)
    // Compose rejects a service-level pids_limit beside deploy.resources.limits.
    expect(c).not.toContain('pids_limit')
    // Same line as the standalone generator writes.
    expect(generateStandaloneCompose(args.slug, args.port, args.agentDataDir)).toContain(`          pids: ${AGENT_PIDS_LIMIT}\n`)
  })

  it('publishes the agent API port on loopback only', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild)
    expect(c).toMatch(/^ {6}- host_ip: "127\.0\.0\.1"\n {8}published: 8642\n {8}target: 8642$/m)
    // Port allocation and the settings route read the first published: line.
    expect(c.match(/published:\s*(\d+)/)?.[1]).toBe('8642')
  })

  it('publishes the agent API port on an explicit apiBindHost', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { apiBindHost: '100.64.0.9' })
    expect(c).toMatch(/^ {6}- host_ip: "100\.64\.0\.9"\n {8}published: 8642\n {8}target: 8642$/m)
    // No loopback publish. (The healthcheck's in-container 127.0.0.1 is not a publish.)
    expect(c).not.toContain('host_ip: "127.0.0.1"')
    const empty = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { apiBindHost: '' })
    expect(empty).toContain('      - host_ip: "127.0.0.1"\n')
    for (const bad of ['[::1]', 'a: b', 'localhost', '127.0.0.1, target: 22']) {
      const c2 = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { apiBindHost: bad })
      expect(c2).not.toContain(`host_ip: "${bad}`)
      expect(c2).not.toContain(`host_ip: ${bad}`)
      expect(c2).toContain('      - host_ip: "127.0.0.1"\n        published: 8642\n')
    }
  })

  it('writes the API bind address quoted, so an IPv6 address ending in a colon stays a string', () => {
    for (const addr of ['::', '1::', 'fe80::', '2001:db8::']) {
      for (const extra of [{}, { googleMcpDir: '/src/google-mcp' }, { sharedVpn: 'private' }]) {
        const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { ...extra, apiBindHost: addr })
        expect(c, addr).toMatch(new RegExp(`- host_ip: "${addr}"\\n.*published: 8642\\n`))
      }
    }
    const zone = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { apiBindHost: 'fe80::1%en0' })
    expect(zone).not.toContain('%en0')
    expect(zone).toContain('      - host_ip: "127.0.0.1"\n')
  })

  it('omits the ollama sidecar by default', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild)
    expect(c).not.toContain('ollama-sci:')
    expect(c).toContain('hermes-sci:')
  })

  it('omits the state-volume layout when useStateVolume is false (no state-init, no named volume, no depends_on)', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { useStateVolume: false })
    expect(c).not.toContain('state-init-sci:')
    expect(c).not.toContain('- hermes-state-sci:/state')
    expect(c).not.toContain('depends_on:')
    expect(c).not.toMatch(/^volumes:\s*$/m)
  })

  // Left out = ON: the generator cannot see the Docker engine, and the layout
  // is the side that cannot tear a database.
  it.each([
    ['set', { useStateVolume: true }],
    ['left out', {}],
    ['no options at all', undefined],
    ['null', { useStateVolume: null }],
  ])('emits the state-volume layout when useStateVolume is %s', (_label, opts) => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, opts)
    expect(c).toContain('  state-init-sci:')
    expect(c).toContain('- hermes-state-sci:/state')
    expect(c).toMatch(/state-init-sci:\s*\n\s*condition: service_completed_successfully/)
    expect(c).toMatch(/^volumes:\s*$/m)
  })

  it('emits a healthy-gated ollama sidecar when bundledOllama is set', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { bundledOllama: true })
    expect(c).toContain('ollama-sci:')
    expect(c).toContain('image: ollama/ollama')
    expect(c).toContain('qwen2.5:0.5b')
    expect(c).toContain('/home/u/.hermes-sci/.ollama:/root/.ollama')
    // hermes waits for the sidecar
    expect(c).toMatch(/depends_on:\s*\n\s*ollama-sci:\s*\n\s*condition: service_healthy/)
  })

  it('does NOT set GITHUB_PERSONAL_ACCESS_TOKEN via a compose environment override', () => {
    // A compose `environment:` entry takes precedence over env_file, and
    // ${GITHUB_TOKEN} resolves from the (empty) process env — so this override
    // blanked the token the env_file supplies. The token now comes solely from
    // the agent .env (env_file); the compose must not re-declare it.
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { githubMcpEnabled: true })
    expect(c).not.toContain('GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}')
    expect(c).not.toContain('environment:')
    expect(c).toContain(`${args.agentDataDir}/.env`)
  })

  it('still mounts the google mcp volume when a dir is given', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild, { googleMcpDir: '/opt/gmcp' })
    expect(c).toContain('/opt/gmcp:/opt/google-multiplayer-mcp:ro')
  })

  it('mounts /run as exec so s6-overlay can boot under the read-only rootfs', () => {
    const c = generateAgentCompose(args.slug, args.port, args.agentDataDir, args.imageOrBuild)
    // We harden the container with a read-only rootfs...
    expect(c).toContain('read_only: true')
    // ...but s6-overlay execs /run/s6/basedir/bin/init. A bare `tmpfs: - /run`
    // is mounted noexec, so init fails with EACCES (exit 126) and the agent
    // restart-loops. /run must therefore be mounted exec.
    expect(c).toMatch(/-\s*\/run:exec\b/)
    expect(c).not.toMatch(/^\s*-\s*\/run\s*$/m)
  })
})
