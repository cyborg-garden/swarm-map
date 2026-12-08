// @vitest-environment node
/**
 * The pure parts of scripts/install-server.sh: option validation, the ssh port
 * detection, and the files it renders. Each case sources the script in a real
 * bash and calls one helper. Nothing here installs anything: sourcing the
 * script does not run it.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'install-server.sh')

/** Source the script, then run `body` with `args` as its positional parameters. */
function sh(body: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-c', `source "$0"; ${body}`, SCRIPT, ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', ...env },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const accepts = (fn: string, value: string) => sh(`${fn} "$1"`, [value]).code === 0

const HOSTILE = [
  'example.com; rm -rf /',
  'example.com;id',
  'exa mple.com',
  ' example.com',
  'example.com ',
  'example.com\nevil.example.com',
  'example.com\n',
  '\nexample.com',
  'example.com\r',
  'example.com\t',
  '$(id).example.com',
  '`id`.example.com',
  '${HOME}.example.com',
  'example.com{',
  'example.com }',
  'example.com/path',
  'example.com:443',
  'https://example.com',
  '*.example.com',
  'a@example.com',
  "example.com'",
  'example.com"',
  'example.com\\',
  'example.com#x',
  'example.com|id',
  'example.com&&id',
  '-example.com',
  '--help',
  'exämple.com',
]

describe('install-server.sh', () => {
  it('does nothing when sourced', () => {
    const r = sh('echo sourced')
    expect(r.code).toBe(0)
    expect(r.out).toBe('sourced\n')
  })

  it('stops on errors and unset variables', () => {
    expect(fs.readFileSync(SCRIPT, 'utf8')).toMatch(/^set -euo pipefail$/m)
  })

  describe('validate_domain', () => {
    it.each(['example.com', 'swarm.example.com', 'a.b.c.example.org', 'my-host.example.io', 'x1.example.com', 'xn--bcher-kva.example'])(
      'accepts %s',
      (d) => expect(accepts('validate_domain', d)).toBe(true),
    )

    it.each([
      '',
      'localhost',
      'example',
      '.example.com',
      'example.com.',
      'example..com',
      'exam_ple.com',
      'example.c',
      'example.123',
      '192.0.2.10',
      'host-.example.com',
      'EXAMPLE.com',
      `${'a'.repeat(64)}.example.com`,
      `${'a.'.repeat(126)}example.com`,
    ])('rejects %j', (d) => expect(accepts('validate_domain', d)).toBe(false))

    it.each(HOSTILE)('rejects hostile value %j', (d) => {
      expect(accepts('validate_domain', d)).toBe(false)
    })
  })

  describe('validate_port', () => {
    it.each(['1024', '3000', '3002', '65535'])('accepts %s', (p) => expect(accepts('validate_port', p)).toBe(true))
    it.each(['', '0', '80', '443', '1023', '2019', '65536', '99999', '03000', '3000 ', '30 00', '3e3', '-1', '3000;id', '3000\n80', '$(id)'])(
      'rejects %j',
      (p) => expect(accepts('validate_port', p)).toBe(false),
    )
  })

  describe('validate_email', () => {
    it.each(['ops@example.com', 'first.last+tag@mail.example.org'])('accepts %s', (e) =>
      expect(accepts('validate_email', e)).toBe(true),
    )
    it.each(['', 'ops', 'ops@', '@example.com', 'ops@example', 'o ps@example.com', 'ops@example.com\n}', 'ops@example.com }', 'ops@$(id).com', 'ops@example.com;id'])(
      'rejects %j',
      (e) => expect(accepts('validate_email', e)).toBe(false),
    )
  })

  describe('validate_ref', () => {
    it.each(['main', 'v1.2.0', 'release/1.x', 'f7ad8fa', 'dev/someone/topic-slug'])('accepts %s', (r) =>
      expect(accepts('validate_ref', r)).toBe(true),
    )
    it.each(['', '-main', '--upload-pack=x', 'main..other', 'ma in', 'main;id', 'main\nx', '$(id)', 'a~1', 'a^{commit}'])('rejects %j', (r) =>
      expect(accepts('validate_ref', r)).toBe(false),
    )
  })

  describe('validate_repo', () => {
    it.each(['https://github.com/example/swarm-map.git', 'file:///srv/src', '/srv/src'])('accepts %s', (r) =>
      expect(accepts('validate_repo', r)).toBe(true),
    )
    it.each([
      '',
      'http://example.com/x.git',
      'git@example.com:x/y.git',
      'https://user@example.com/x.git',
      '--upload-pack=touch /tmp/x',
      'ext::sh -c id',
      'https://example.com/x.git; id',
      'https://example.com/x.git\nid',
      'https://example.com/$(id)',
      'relative/path',
    ])('rejects %j', (r) => expect(accepts('validate_repo', r)).toBe(false))
  })

  describe('check_arch', () => {
    it.each(['x86_64', 'amd64'])('accepts %s', (a) => expect(accepts('check_arch', a)).toBe(true))
    it.each(['aarch64', 'arm64', 'armv7l', 'riscv64', 'i686', ''])('refuses %j', (a) =>
      expect(accepts('check_arch', a)).toBe(false),
    )
  })

  describe('ssh_ports_from', () => {
    const ports = (sshdT: string, conn = '', sock = '') =>
      sh('ssh_ports_from "$1" "$2" "$3"', [sshdT, conn, sock]).out.trim().split('\n')

    it('falls back to 22 when nothing can be read', () => {
      expect(ports('')).toEqual(['22'])
    })

    it('reads the port from sshd -T', () => {
      expect(ports('port 22\naddressfamily any\nlistenaddress 0.0.0.0:22\nlistenaddress [::]:22')).toEqual(['22'])
    })

    it('keeps 22 and adds a moved sshd port', () => {
      expect(ports('port 2222\nlistenaddress [::]:2222\nlistenaddress 0.0.0.0:2222')).toEqual(['22', '2222'])
    })

    it('reads several ports, and a port given only on a listen address', () => {
      expect(ports('port 2222\nport 2200\nlistenaddress 0.0.0.0:2022')).toEqual(['22', '2022', '2200', '2222'])
    })

    it('adds the port of the session running the installer', () => {
      expect(ports('', '198.51.100.7 51234 203.0.113.9 4022')).toEqual(['22', '4022'])
    })

    it('adds the port of a socket-activated sshd', () => {
      expect(ports('', '', 'Listen=0.0.0.0:2022 (Stream) [::]:2022 (Stream)')).toEqual(['22', '2022'])
      expect(ports('', '', 'Listen=[::]:2023 (Stream)')).toEqual(['22', '2023'])
    })

    it('ignores values that are not ports', () => {
      expect(ports('port abc\nport 70000\nport 0\npermitrootlogin yes', 'a b c d', 'Listen=')).toEqual(['22'])
    })
  })

  describe('firewall_rules', () => {
    it('opens ssh, http and https, and the app port only to Docker bridges', () => {
      const r = sh('firewall_rules 3000 22 2222')
      expect(r.code).toBe(0)
      expect(r.out.trim().split('\n')).toEqual([
        'allow 22/tcp',
        'allow 2222/tcp',
        'allow 80/tcp',
        'allow 443/tcp',
        'allow 443/udp',
        'allow in on docker0 from 172.16.0.0/12 to any port 3000 proto tcp',
        'allow in on br-+ from 172.16.0.0/12 to any port 3000 proto tcp',
        'allow in on docker0 from 192.168.0.0/16 to any port 3000 proto tcp',
        'allow in on br-+ from 192.168.0.0/16 to any port 3000 proto tcp',
      ])
    })

    it('never opens the app port to every source', () => {
      const lines = sh('firewall_rules 3456 22').out.trim().split('\n')
      const appRules = lines.filter((l) => l.includes('3456'))
      expect(appRules.length).toBeGreaterThan(0)
      for (const rule of appRules) expect(rule).toMatch(/^allow in on (docker0|br-\+) from \S+ to any port 3456 proto tcp$/)
    })
  })

  describe('rendered files', () => {
    it('writes the port and token into the env file', () => {
      const r = sh('render_env_file 3002 abc123')
      expect(r.out).toContain('\nNODE_ENV=production\n')
      expect(r.out).toContain('\nPORT=3002\n')
      expect(r.out).toContain('\nHSM_OPERATOR_TOKEN=abc123\n')
    })

    it('runs the service as the app user, from the checkout, on the port in the env file', () => {
      const unit = sh('render_unit').out
      expect(unit).toContain('\nUser=swarmmap\n')
      expect(unit).toContain('\nWorkingDirectory=/opt/swarm-map\n')
      expect(unit).toContain('\nEnvironmentFile=/etc/swarm-map/env\n')
      expect(unit).toContain('\nExecStart=/usr/bin/node node_modules/next/dist/bin/next start --hostname 0.0.0.0 --port ${PORT}\n')
      expect(unit).toContain('\nRestart=on-failure\n')
      expect(unit).not.toMatch(/HSM_OPERATOR_TOKEN/)
    })

    it('proxies the domain to the app port', () => {
      const caddy = sh('render_caddyfile swarm.example.com 3002 ""').out
      expect(caddy).toContain('\nswarm.example.com {\n')
      expect(caddy).toContain('\n\treverse_proxy 127.0.0.1:3002\n')
      expect(caddy).not.toContain('email')
    })

    it('names the certificate contact only when one is given', () => {
      const caddy = sh('render_caddyfile swarm.example.com 3000 ops@example.com').out
      expect(caddy).toContain('{\n\temail ops@example.com\n}\n')
    })
  })

  // The Caddyfile refuses, on the public side, the routes proxy.ts leaves open
  // for agents. These patterns must cover the same paths as proxy.ts.
  describe('agent-only paths refused at the proxy', () => {
    const pattern = (name: string) => new RegExp(sh(`printf %s "$${name}"`).out)
    const read = pattern('AGENT_READ_PATH_RE')
    const post = pattern('AGENT_POST_PATH_RE')

    it.each([
      '/api/harnesses/h_example/surfaces/discord/groups/123',
      '/api/harnesses/h_example/surfaces/signal/admins/u_1',
      '/api/harnesses/h_example/policy',
    ])('refuses GET %s', (p) => expect(read.test(p)).toBe(true))

    it('refuses the group approval POST', () => {
      expect(post.test('/api/harnesses/h_example/surfaces/discord/groups/123')).toBe(true)
      expect(post.test('/api/harnesses/h_example/policy')).toBe(false)
    })

    it.each([
      '/api/harnesses',
      '/api/harnesses/h_example',
      '/api/harnesses/h_example/surfaces/discord/admins',
      '/api/harnesses/h_example/surfaces',
      '/api/health/docker',
      '/api/auth/login',
      '/login',
    ])('lets %s through', (p) => {
      expect(read.test(p)).toBe(false)
      expect(post.test(p)).toBe(false)
    })

    it('covers every path proxy.ts opens to agents', () => {
      const proxy = fs.readFileSync(path.resolve(path.dirname(SCRIPT), '..', 'proxy.ts'), 'utf8')
      const block = (name: string) => {
        const m = proxy.match(new RegExp(`const ${name}: RegExp\\[\\] = \\[([\\s\\S]*?)\\n\\]`))
        expect(m, `${name} not found in proxy.ts`).not.toBeNull()
        return [...m![1].matchAll(/^\s*\/(\^.*\$)\/,/gm)].map((x) => x[1])
      }
      const sample = (source: string) => source.replace(/\\\//g, '/').replace(/\[\^\/\]\+/g, 'x').replace(/^\^|\$$/g, '')
      const reads = block('AGENT_READABLE_GET_PATHS')
      const posts = block('AGENT_CALLABLE_POST_PATHS')
      expect(reads.length).toBeGreaterThan(0)
      expect(posts.length).toBeGreaterThan(0)
      for (const source of reads) expect(read.test(sample(source)), source).toBe(true)
      for (const source of posts) expect(post.test(sample(source)), source).toBe(true)
    })
  })

  describe('option handling', () => {
    const settings = (args: string[], env: Record<string, string> = {}) =>
      sh('parse_args "$@"; validate_settings; printf "%s|%s|%s|%s|%s|%s" "$DOMAIN" "$EMAIL" "$REF" "$REPO" "$PORT" "$DRY_RUN"', args, env)

    it('uses the defaults', () => {
      const r = settings(['--domain', 'swarm.example.com'])
      expect(r.code).toBe(0)
      expect(r.out).toBe('swarm.example.com||main|https://github.com/cyborg-garden/swarm-map.git|3000|0')
    })

    it('reads every flag, in both spellings', () => {
      const r = settings(['--domain=Swarm.Example.COM', '--email', 'ops@example.com', '--ref=v1.0.0', '--repo', '/srv/src', '--port=3002', '--dry-run'])
      expect(r.code).toBe(0)
      expect(r.out).toBe('swarm.example.com|ops@example.com|v1.0.0|/srv/src|3002|1')
    })

    it('reads SM_* from the environment, and flags win', () => {
      const r = settings(['--port', '3005'], { SM_DOMAIN: 'swarm.example.com', SM_PORT: '3002', SM_REF: 'v2' })
      expect(r.code).toBe(0)
      expect(r.out).toBe('swarm.example.com||v2|https://github.com/cyborg-garden/swarm-map.git|3005|0')
    })

    it('needs a domain', () => {
      const r = settings([])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('--domain is required')
    })

    it.each([['--no-tls'], ['--domain'], ['extra'], ['--domain', 'swarm.example.com', '--port', '80']])('refuses %j', (...args) => {
      expect(settings(args).code).not.toBe(0)
    })

    it.each(HOSTILE)('refuses hostile --domain %j without echoing it', (d) => {
      const r = settings(['--domain', d])
      expect(r.code).not.toBe(0)
      expect(r.out).toBe('')
      expect(r.err).toBe('ERROR: --domain must be a hostname such as swarm.example.com\n')
    })
  })

  // End to end on the script itself: a hostile domain stops a dry run before
  // any step prints, so it can never reach a file the installer writes.
  it('a hostile --domain stops the installer before its first step', () => {
    const r = spawnSync('bash', [SCRIPT, '--dry-run', '--domain', 'example.com\n}\nevil.example.com {'], { encoding: 'utf8' })
    expect(r.status).not.toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('ERROR: --domain must be a hostname such as swarm.example.com\n')
  })
})
