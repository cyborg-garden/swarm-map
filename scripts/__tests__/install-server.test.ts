// @vitest-environment node
/**
 * The pure parts of scripts/install-server.sh: option validation, the ssh port
 * detection, and the files it renders. Each case sources the script in a real
 * bash and calls one helper. Nothing here installs anything: sourcing the
 * script does not run it.
 */
import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OPEN_PATHS } from '../../lib/auth/open-paths'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const SCRIPT = path.resolve(HERE, '..', 'install-server.sh')

/** A scratch directory, removed when the test file finishes. */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-install-test-'))
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }))
let scratchCount = 0
const scratchDir = () => {
  const dir = path.join(SCRATCH, String(++scratchCount))
  fs.mkdirSync(dir)
  return dir
}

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

    it('saves the options of a run, and never the token', () => {
      const r = sh('DOMAIN=swarm.example.com EMAIL=ops@example.com REF=v1 REPO=/srv/src PORT=3002 TOKEN=s3cr3t; render_settings_file')
      expect(r.out.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual([
        'domain=swarm.example.com',
        'email=ops@example.com',
        'ref=v1',
        'repo=/srv/src',
        'port=3002',
      ])
      expect(r.out).not.toContain('s3cr3t')
    })
  })

  // Caddy refuses the routes the app serves to agents without a session. It
  // checks two forms of every request: the path after decoding and cleaning
  // (path_regexp), and the request line as sent (vars_regexp on the original
  // URI). Either one matching refuses the request.
  describe('agent-only routes refused at the proxy', () => {
    const decoded = new RegExp(sh('agent_path_re').out)
    const rawSource = sh('agent_raw_uri_re').out
    const raw = new RegExp(rawSource.replace(/^\(\?i\)/, ''), 'i')

    /** The path as Caddy matches it: query dropped, decoded once, cleaned. */
    const cleaned = (uri: string) => {
      const p = decodeURIComponent(uri.split(/[?#]/)[0])
      const n = path.posix.normalize(p)
      return n.startsWith('/') ? n : `/${n}`
    }
    const byDecoded = (uri: string) => decoded.test(cleaned(uri))
    const byRaw = (uri: string) => raw.test(uri)
    const refused = (uri: string) => byDecoded(uri) || byRaw(uri)

    it('writes the raw pattern case-insensitive', () => {
      expect(rawSource.startsWith('(?i)')).toBe(true)
    })

    it('builds a pattern that also matches percent-encoded letters', () => {
      expect(sh('pct_word ab').out).toBe('(a|%61)(b|%62)')
    })

    // Plain ids, a trailing slash, a query, a deeper path, an encoded slash
    // in any segment and a double-encoded one: both forms refuse each.
    it.each([
      '/api/harnesses/h_x/policy',
      '/api/harnesses/h_x/policy/',
      '/api/harnesses/h_x/policy?action=budget-check',
      '/api/harnesses/h_x/policy/extra',
      '/api/harnesses/h_x/policy.rsc',
      '/api/harnesses/h_x/policy.rsc?action=budget-check',
      '/_next/data/build1/api/harnesses/h_x/policy.json',
      '/_next/data/build1/api/harnesses/h_x/policy.json?action=budget-check',
      '/_next/data/build1/api/harnesses/h_x/surfaces/signal/groups/g1.json',
      '/_next/data/build1/api/harnesses/h_x/surfaces/signal/admins/u1.json',
      '/_next/data/build1/api/keys.json',
      '/_next/data',
      '/api/harnesses/h_x/surfaces/signal/groups/g1.rsc',
      '/api/harnesses/h_x/surfaces/signal/admins/u1.rsc',
      '/api/harnesses/h_x/surfaces/signal/groups/g1',
      '/api/harnesses/h_x/surfaces/signal/groups/g1/',
      '/api/harnesses/h_x/surfaces/signal/groups/g1?x=1',
      '/api/harnesses/h_x/surfaces/signal/groups/g1/more',
      '/api/harnesses/h_x/surfaces/discord/admins/u1',
      '/api/harnesses/h_x/surfaces/discord/admins/u1/',
      '/api/harnesses/h_x/surfaces/signal/groups/a%2Fb',
      '/api/harnesses/h_x/surfaces/signal/groups/a%2fb',
      '/api/harnesses/h_x/surfaces/signal/groups/a%2Fb%2F',
      '/api/harnesses/h_x/surfaces/signal/groups/a%252Fb',
      '/api/harnesses/h_x/surfaces/discord/admins/a%2Fb',
      '/api/harnesses/h_x/surfaces/discord/admins/a%252Fb',
      '/api/harnesses/h_x/surfaces/sig%2Fnal/groups/g1',
      '/api/harnesses/a%2Fb/policy',
      '/api/harnesses/a%252Fb/policy',
      '/api/harnesses/a%2Fb/surfaces/signal/admins/u1',
    ])('refuses %s in both forms', (uri) => {
      expect(byDecoded(uri)).toBe(true)
      expect(byRaw(uri)).toBe(true)
    })

    // Other spellings of the same routes: at least one form refuses each.
    it.each([
      '/api/harnesses/h_x/%70olicy',
      '/api/harnesses/h_x/policy%2Ersc',
      '/api/harnesses/h_x/%70olicy%2e%72sc',
      '/api/harnesses/h_x/policy.rsc/',
      '/_next/dat%61/build1/api/harnesses/h_x/policy.json',
      '/%5Fnext/data/build1/api/harnesses/h_x/policy.json',
      '/_next//data/build1/api/harnesses/h_x/policy.json',
      '/_NEXT/DATA/build1/api/harnesses/h_x/policy.json',
      '/api/harnesses/h_x/%70%6F%6C%69%63%79',
      '/api/harnesses/h_x/surfaces/signal/%67roups/g1',
      '/api/harnesses/h_x/surfaces/signal/%61dmins/u1',
      '/api/harnesses/h_x/%73urfaces/signal/groups/g1',
      '/api/harnesses/h_x/surfaces/signal/groups/%2F',
      '/api/harnesses/..%2Fh_x/policy',
      '/api/harnesses/..%2Fh_x/%70olicy',
      '/api/harnesses/..%2Fh_x/surfaces/signal/groups/g1',
      '/api/harnesses/h_x/surfaces/signal/groups/..%2F..%2Fadmins',
      '/api/harnesses/h_x/surfaces/signal/admins/%2e%2e%2Fadmins',
      '/api/harnesses/h_x/surfaces/signal/admins/..',
      '/api/harnesses/h_x/policy/foo/%2e%2e',
      '/api/harnesses/h_x/policy/foo/..',
      '/api/harnesses/h_x/foo/../policy',
      '/api/harnesses/h_x/surfaces/signal/x/../groups/g1',
      '//api//harnesses/h_x//policy',
      '/api/harnesses/h_x/surfaces/signal/groups//g1',
      '/API/harnesses/h_x/POLICY',
    ])('refuses %s', (uri) => expect(refused(uri)).toBe(true))

    // What the dashboard and people use. Neither form may match.
    it.each([
      '/',
      '/login',
      '/harnesses/h_policy',
      '/api/harnesses',
      '/api/harnesses/h_x',
      '/api/harnesses/h_policy',
      '/api/harnesses/policy_x',
      '/_next/static/chunks/policy.js',
      '/api/harnesses/h_x/policy.json',
      '/api/harnesses/h_x/policy.rscx',
      '/_next/static/chunks/0abc.js',
      '/_next/static/css/data.css',
      '/_next/image?url=%2F_next%2Fdata%2Fx&w=64&q=75',
      '/harnesses/h_x?_rsc=abc',
      '/api/harnesses/h_x.rsc',
      '/api/harnesses/h_x/surfaces/discord/admins.rsc',
      '/api/harnesses/h_x/surfaces/discord/admins',
      '/api/harnesses/h_x/surfaces/discord/admins?x=1',
      '/api/harnesses/h_x/surfaces/discord/admins/',
      '/api/harnesses/h_x/surfaces/connect',
      '/api/harnesses/h_x/surfaces/disconnect',
      '/api/surfaces/signal',
      '/api/surfaces/signal/groups',
      '/api/surfaces/signal/groups?phone=x',
      '/api/surfaces/mattermost/channels?url=https%3A%2F%2Fchat.example.com%2Fgroups%2Fx&token=from-env',
      '/api/settings?next=/api/harnesses/h_x/policy',
      '/api/health/docker',
      '/api/auth/login',
      '/api/auth/logout',
      '/api/accounts',
    ])('lets %s through', (uri) => expect(refused(uri)).toBe(false))

    // Every API route in the app, by its file: only the three agent routes
    // are refused, so no dashboard call is caught by accident.
    it('refuses exactly the agent routes among all API routes', () => {
      const routes: string[] = []
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(dir, e.name))
          else if (e.name === 'route.ts') routes.push(path.relative(ROOT, dir).split(path.sep).join('/'))
        }
      }
      walk(path.join(ROOT, 'app', 'api'))
      expect(routes.length).toBeGreaterThan(50)
      const refusedRoutes = routes.filter((r) => refused('/' + r.replace(/^app\//, '').replace(/\[[^\]]+\]/g, 'x1'))).sort()
      expect(refusedRoutes).toEqual([
        'app/api/harnesses/[id]/policy',
        'app/api/harnesses/[id]/surfaces/[platform]/admins/[userId]',
        'app/api/harnesses/[id]/surfaces/[platform]/groups/[groupId]',
      ])
    })

    // The tie to the app's own list of open paths (lib/auth/open-paths.ts).
    describe('against the paths the app serves without a session', () => {
      // Open on purpose, for people: sign-in, sign-out and the setup wizard's
      // Docker check. Anything else that is open must be refused at the proxy.
      const PUBLIC_ON_PURPOSE = ['/api/auth/login', '/api/auth/logout', '/api/health/docker']

      /** A path the pattern matches, built from its source. */
      const sampleOf = (re: RegExp) => {
        expect(re.flags, `${re} carries flags this test does not model`).toBe('')
        const sample = re.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\[\^\/\]\+/g, 'x1')
        expect(sample, `${re} has a shape this test cannot sample`).toMatch(/^[A-Za-z0-9_/-]+$/)
        expect(re.test(sample), `${re} does not match its own sample ${sample}`).toBe(true)
        return sample
      }

      it('knows every kind of open path', () => {
        expect(Object.keys(OPEN_PATHS).sort()).toEqual(['agentGet', 'agentPost', 'excluded', 'publicGet'])
      })

      it('refuses every path that is open to agents, in both forms', () => {
        const agent = [...OPEN_PATHS.agentGet, ...OPEN_PATHS.agentPost]
        expect(agent.length).toBeGreaterThanOrEqual(4)
        for (const re of agent) {
          const sample = sampleOf(re)
          expect(byDecoded(sample), `decoded form lets ${sample} through`).toBe(true)
          expect(byRaw(sample), `raw form lets ${sample} through`).toBe(true)
        }
      })

      it('leaves open only the paths that are public on purpose', () => {
        const open = [...OPEN_PATHS.excluded, ...OPEN_PATHS.publicGet].sort()
        expect(open).toEqual(PUBLIC_ON_PURPOSE)
        for (const p of open) expect(refused(p)).toBe(false)
      })

      it('finds no other open path in the gate itself', () => {
        const gate = fs.readFileSync(path.join(ROOT, 'proxy.ts'), 'utf8')
        // Path strings: only the matcher. Path patterns: only the owner-only one.
        expect(gate.match(/['"`]\/api[^'"`\n]*['"`]/g)).toEqual(["'/api/:path*'"])
        expect(gate.match(/\/\^\\\/[^\n]*\//g)).toEqual(['/^\\/api\\/accounts(\\/|$)/'])
        expect(gate).toContain("import { OPEN_PATHS } from '@/lib/auth/open-paths'")
      })
    })
  })

  describe('Caddyfile wiring', () => {
    const caddy = sh('render_caddyfile swarm.example.com 3000 ""').out
    const matchers = [...caddy.matchAll(/^\t@(\w+) (.*)$/gm)].map((m) => ({ name: m[1], rule: m[2] }))

    it('defines the decoded and the raw matcher from the tested patterns', () => {
      expect(matchers).toEqual([
        { name: 'agent_only', rule: `path_regexp ${sh('agent_path_re').out}` },
        { name: 'agent_only_raw', rule: `vars_regexp {http.request.orig_uri} ${sh('agent_raw_uri_re').out}` },
      ])
    })

    it('answers 403 for each matcher', () => {
      expect(matchers.length).toBe(2)
      for (const { name } of matchers) expect(caddy).toContain(`\n\trespond @${name} 403\n`)
    })

    it('refuses every method, HEAD included', () => {
      // No method condition anywhere: a matcher applies to all methods.
      expect(caddy).not.toMatch(/^\s*method\b/m)
      expect(caddy).not.toMatch(/^\t@\w+ \{/m)
    })
  })

  describe('signing keys', () => {
    const FPR = 'A'.repeat(40)
    const OTHER = 'B'.repeat(40)
    const key = (fpr: string, sub = 'C'.repeat(40)) =>
      `pub:-:4096:1:${fpr.slice(-16)}:1:::-:::scESC::::::23::0:\nfpr:::::::::${fpr}:\nuid:-::::1::x::Example::::::::::0:\nsub:-:4096:1:${sub.slice(-16)}:1::::::e::::::23:\nfpr:::::::::${sub}:`
    const matches = (listing: string, want: string) => sh('key_listing_matches "$1" "$2"', [listing, want]).code === 0

    it('accepts a download that holds exactly the pinned key', () => {
      expect(matches(key(FPR), FPR)).toBe(true)
    })

    it.each([
      ['another key', key(OTHER), FPR],
      ['the pinned key and a second key', `${key(FPR)}\n${key(OTHER)}`, FPR],
      ['a second key and the pinned key', `${key(OTHER)}\n${key(FPR)}`, FPR],
      ['a key whose subkey has the pinned fingerprint', key(OTHER, FPR), FPR],
      ['nothing', '', FPR],
      ['no fingerprint to compare with', key(FPR), ''],
    ])('refuses %s', (_name, listing, want) => expect(matches(listing, want)).toBe(false))

    // install_apt_key with stand-ins for curl and gpg: the keyring is written
    // only when the listing is exactly the pinned key.
    const install = (listing: string) => {
      const dir = scratchDir()
      const r = sh(
        `gpg() { case " $* " in *" --show-keys "*) printf '%s\\n' "$FAKE_LISTING" ;; *" --dearmor "*) cat ;; esac; }
         curl() { printf '%s\\n' "$*" > "$SCRATCH_DIR/curl-args"; while [ $# -gt 0 ]; do if [ "$1" = -o ]; then echo key > "$2"; fi; shift; done; }
         install_apt_key https://keys.example.com/key "$2" "$1/keyrings/test.gpg"`,
        [dir, FPR],
        { FAKE_LISTING: listing, SCRATCH_DIR: dir },
      )
      return { ...r, dir, keyring: path.join(dir, 'keyrings', 'test.gpg') }
    }

    it('installs the keyring when the key matches', () => {
      const r = install(key(FPR))
      expect(r.code).toBe(0)
      expect(fs.existsSync(r.keyring)).toBe(true)
    })

    it('installs nothing and stops when the key does not match', () => {
      for (const listing of [key(OTHER), `${key(FPR)}\n${key(OTHER)}`, '']) {
        const r = install(listing)
        expect(r.code).not.toBe(0)
        expect(r.err).toContain('is not exactly the expected key')
        expect(fs.existsSync(r.keyring)).toBe(false)
      }
    })

    it('downloads over https only, redirects included', () => {
      const args = fs.readFileSync(path.join(install(key(FPR)).dir, 'curl-args'), 'utf8')
      expect(args).toContain('--proto =https')
      expect(args).toContain('--proto-redir =https')
    })
  })

  describe('settings', () => {
    const settings = (args: string[], env: Record<string, string> = {}, saved?: string) => {
      const file = path.join(scratchDir(), 'install.conf')
      if (saved !== undefined) fs.writeFileSync(file, saved)
      return sh(
        'SETTINGS_FILE="$1"; shift; resolve_settings "$@"; printf "%s|%s|%s|%s|%s|%s" "$DOMAIN" "$EMAIL" "$REF" "$REPO" "$PORT" "$DRY_RUN"',
        [file, ...args],
        env,
      )
    }
    const SAVED = '# comment\ndomain=saved.example.com\nemail=saved@example.com\nref=v1.2.0\nrepo=/srv/saved\nport=3456\n'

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

    it('needs a domain on the first run', () => {
      const r = settings([])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('--domain is required')
    })

    it('reuses the saved options when run with none', () => {
      const r = settings([], {}, SAVED)
      expect(r.code).toBe(0)
      expect(r.out).toBe('saved.example.com|saved@example.com|v1.2.0|/srv/saved|3456|0')
    })

    it('lets a flag or the environment replace one saved option', () => {
      expect(settings(['--port', '3002'], {}, SAVED).out).toBe('saved.example.com|saved@example.com|v1.2.0|/srv/saved|3002|0')
      expect(settings([], { SM_REF: 'main' }, SAVED).out).toBe('saved.example.com|saved@example.com|main|/srv/saved|3456|0')
      expect(settings(['--email', ''], {}, SAVED).out).toBe('saved.example.com||v1.2.0|/srv/saved|3456|0')
      expect(settings(['--domain', 'flag.example.com'], {}, SAVED).out).toBe('flag.example.com|saved@example.com|v1.2.0|/srv/saved|3456|0')
      expect(settings(['--repo', '/srv/flag'], {}, SAVED).out).toBe('saved.example.com|saved@example.com|v1.2.0|/srv/flag|3456|0')
      expect(settings(['--ref', 'v2'], {}, SAVED).out).toBe('saved.example.com|saved@example.com|v2|/srv/saved|3456|0')
      expect(settings(['--email', 'flag@example.com'], {}, SAVED).out).toBe('saved.example.com|flag@example.com|v1.2.0|/srv/saved|3456|0')
    })

    it('validates saved options like any other', () => {
      const r = settings([], {}, 'domain=saved.example.com {\nport=3000\n')
      expect(r.code).not.toBe(0)
      expect(r.out).toBe('')
      expect(settings([], {}, 'domain=saved.example.com\nport=80\n').code).not.toBe(0)
      expect(settings([], {}, 'domain=saved.example.com\nref=--upload-pack=x\n').code).not.toBe(0)
    })

    it('reads the saved file as data', () => {
      const dir = scratchDir()
      const r = settings([], {}, `domain=saved.example.com\n$(touch ${dir}/ran)\nPATH=/nowhere\ntouch ${dir}/ran\n`)
      expect(r.code).toBe(0)
      expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false)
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

  // On the script itself: a bad value stops a dry run before any step prints,
  // so it can never reach a command or a file the installer writes.
  describe('every option is checked before the first step', () => {
    const run = (...args: string[]) => spawnSync('bash', [SCRIPT, '--dry-run', ...args], { encoding: 'utf8' })

    it.each([
      [['--domain', 'example.com\n}\nevil.example.com {'], 'ERROR: --domain must be a hostname such as swarm.example.com\n'],
      [['--domain', 'swarm.example.com', '--email', 'ops@example.com }'], 'ERROR: --email is not a valid address\n'],
      [['--domain', 'swarm.example.com', '--ref', '--upload-pack=x'], 'ERROR: --ref is not a valid git ref\n'],
      [['--domain', 'swarm.example.com', '--repo', 'ext::sh -c id'], 'ERROR: --repo must be an https:// URL, a file:/// URL or an absolute path\n'],
      [['--domain', 'swarm.example.com', '--port', '80'], 'ERROR: --port must be a number from 1024 to 65535, and not 2019\n'],
    ])('%j', (args, message) => {
      const r = run(...args)
      expect(r.status).not.toBe(0)
      expect(r.stdout).toBe('')
      expect(r.stderr).toBe(message)
    })
  })

  // A whole dry run with the real steps, on scratch paths. Only the machine
  // check is stood in for, so this runs on any developer machine.
  describe('a dry run', () => {
    const dir = scratchDir()
    const r = sh(
      `preflight() { :; }
       APP_DIR="$1/app"; ENV_DIR="$1/etc"; ENV_FILE="$1/etc/env"; SETTINGS_FILE="$1/etc/install.conf"
       TOKEN_SHOWN_MARK="$1/etc/token-shown"; UNIT_FILE="$1/unit"; CADDYFILE="$1/Caddyfile"
       main --dry-run --domain swarm.example.com --email ops@example.com`,
      [dir],
    )
    const at = (text: string) => {
      const i = r.out.indexOf(text)
      expect(i, `"${text}" not in the dry run`).toBeGreaterThanOrEqual(0)
      return i
    }

    it('completes and changes nothing', () => {
      expect(r.code).toBe(0)
      expect(fs.readdirSync(dir)).toEqual([])
    })

    it('opens ssh before the firewall is on, and turns it on before the app starts', () => {
      expect(at('ufw allow 22/tcp')).toBeLessThan(at('ufw --force enable'))
      expect(at('ufw default deny incoming')).toBeLessThan(at('systemctl restart swarm-map.service'))
      expect(at('ufw --force enable')).toBeLessThan(at('systemctl restart swarm-map.service'))
      expect(at('ufw --force enable')).toBeLessThan(at('systemctl restart caddy'))
    })

    it('writes the env file and the saved options for root only', () => {
      at(`write ${dir}/etc/env (mode 0600, owner root:root)`)
      at(`write ${dir}/etc/install.conf (mode 0600, owner root:root)`)
      at(`install -d -o root -g root -m 0700 ${dir}/etc`)
    })

    it('names the variables of a root-only file, never their values', () => {
      at('HSM_OPERATOR_TOKEN=<not shown>')
      at('PORT=<not shown>')
      expect(r.out).not.toMatch(/HSM_OPERATOR_TOKEN=(?!<not shown>)/)
      expect(r.out).not.toContain('PORT=3000')
    })

    it('never calls npx, and the seed script runs the installed tsx', () => {
      expect(r.out).not.toContain('npx')
      expect(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.seed).toBe('tsx lib/seed.ts')
    })

    it('waits for the package lock', () => {
      for (const line of r.out.split('\n').filter((l) => l.includes('apt-get'))) expect(line).toContain('DPkg::Lock::Timeout=')
    })
  })

  describe('write_file', () => {
    it('creates the file with the mode it is given', () => {
      const file = path.join(scratchDir(), 'env')
      const r = sh('printf "A=1\\n" | write_file "$1" 0600 "$(id -un):$(id -gn)"', [file])
      expect(r.code).toBe(0)
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(fs.readFileSync(file, 'utf8')).toBe('A=1\n')
    })
  })

  describe('the checkout directory', () => {
    const checkout = (prepare: (app: string, root: string) => void, setup = ':') => {
      const root = scratchDir()
      const app = path.join(root, 'swarm-map')
      prepare(app, root)
      const r = sh(`${setup}; APP_DIR="$1"; DRY_RUN=1; REF=main; REPO=/srv/src; checkout_source`, [app])
      return { ...r, app, root }
    }

    it('clones beside the target and moves the clone into place', () => {
      const r = checkout(() => {})
      expect(r.code).toBe(0)
      expect(r.out).toMatch(/git clone --quiet -- \/srv\/src \.\n/)
      expect(r.out).toMatch(new RegExp(`mv ${r.app}\\.clone\\.\\d+ ${r.app}\\n`))
    })

    it('reuses an empty target directory', () => {
      const r = checkout((app) => fs.mkdirSync(app))
      expect(r.code).toBe(0)
      expect(r.out).toContain(`rmdir ${r.app}\n`)
    })

    it('clears what an interrupted clone left behind', () => {
      const r = checkout((app) => fs.mkdirSync(`${app}.clone.123`), 'APP_USER="$(id -un)"')
      expect(r.code).toBe(0)
      expect(r.out).toContain(`rm -rf -- ${r.app}.clone.123\n`)
    })

    it('leaves a directory of that name alone when the service user does not own it', () => {
      const r = checkout((app) => fs.mkdirSync(`${app}.clone.123`), 'APP_USER=sm-test-no-such-user')
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('rm -rf')
      expect(fs.existsSync(`${r.app}.clone.123`)).toBe(true)
    })

    it('removes its own clone directory when the clone fails', () => {
      const root = scratchDir()
      const app = path.join(root, 'swarm-map')
      // Stand-ins: creating a directory without changing its owner, and a
      // clone that fails after it has written something.
      const r = sh(
        `install() { mkdir -p "\${@: -1}"; }
         as_app_in() { echo partial > "$1/partial"; return 1; }
         APP_DIR="$1"; DRY_RUN=0; REF=main; REPO=/srv/src; checkout_source`,
        [app],
      )
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('could not clone /srv/src')
      expect(fs.readdirSync(root)).toEqual([])
    })

    it('never touches a directory that is not empty and not a checkout', () => {
      const r = checkout((app) => {
        fs.mkdirSync(app)
        fs.writeFileSync(path.join(app, 'keep.txt'), 'mine')
      })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('is not a Swarm Map checkout')
      expect(r.out).not.toContain('rm ')
      expect(r.out).not.toContain('rmdir')
      expect(fs.readFileSync(path.join(r.app, 'keep.txt'), 'utf8')).toBe('mine')
    })

    it('says why when a fetch fails', () => {
      const script = fs.readFileSync(SCRIPT, 'utf8')
      expect(script).toMatch(/git fetch --quiet --prune --tags --force origin; then\n\s+die "could not fetch from \$\{REPO\}/)
    })
  })

  describe('the operator token', () => {
    it('says where the token is when a run that made one stops early, without printing it', () => {
      const env = path.join(scratchDir(), 'env')
      fs.writeFileSync(env, 'HSM_OPERATOR_TOKEN=s3cr3t\n')
      const r = sh('trap on_exit EXIT; ENV_FILE="$1"; TOKEN=s3cr3t; TOKEN_IS_NEW=1; exit 7', [env])
      expect(r.code).toBe(7)
      expect(r.err).toContain(`stored in ${env}`)
      expect(r.out + r.err).not.toContain('s3cr3t')
    })

    it('says nothing when the run made no token, or finished', () => {
      const env = path.join(scratchDir(), 'env')
      fs.writeFileSync(env, 'HSM_OPERATOR_TOKEN=s3cr3t\n')
      expect(sh('trap on_exit EXIT; ENV_FILE="$1"; TOKEN_IS_NEW=0; exit 7', [env]).err).toBe('')
      expect(sh('trap on_exit EXIT; ENV_FILE="$1"; TOKEN_IS_NEW=1; exit 0', [env]).err).toBe('')
    })

    // main with stand-in steps: one makes a token, a later one stops the run.
    it('main says where the token is when a later step stops the run', () => {
      const dir = scratchDir()
      const r = sh(
        `for step in preflight save_settings install_packages create_user checkout_source build_app write_caddyfile setup_firewall start_services summary; do eval "$step() { :; }"; done
         getent() { return 0; }
         ENV_FILE="$1/env"
         write_env_file() { TOKEN=s3cr3t; TOKEN_IS_NEW=1; echo "HSM_OPERATOR_TOKEN=$TOKEN" > "$ENV_FILE"; }
         write_unit() { exit 7; }
         main --domain swarm.example.com`,
        [dir],
      )
      expect(r.code).toBe(7)
      expect(r.err).toContain(`stored in ${dir}/env`)
      expect(r.out + r.err).not.toContain('s3cr3t')
    })

    // write_env_file with stand-ins for the two commands that need root.
    const writeEnv = (dir: string) =>
      sh(
        `install() { mkdir -p "\${@: -1}"; }
         chown() { :; }
         ENV_DIR="$1/etc"; ENV_FILE="$1/etc/env"; TOKEN_SHOWN_MARK="$1/etc/token-shown"; PORT=3000
         write_env_file >/dev/null; printf '%s %s' "$TOKEN_IS_NEW" "\${#TOKEN}"`,
        [dir],
      )

    it('a new token is one that has not been shown yet', () => {
      const dir = scratchDir()
      fs.mkdirSync(path.join(dir, 'etc'))
      fs.writeFileSync(path.join(dir, 'etc', 'token-shown'), '')
      const r = writeEnv(dir)
      expect(r.code).toBe(0)
      expect(r.out).toBe('1 64')
      expect(fs.readFileSync(path.join(dir, 'etc', 'env'), 'utf8')).toMatch(/^HSM_OPERATOR_TOKEN=[0-9a-f]{64}$/m)
      expect(fs.statSync(path.join(dir, 'etc', 'env')).mode & 0o777).toBe(0o600)
      expect(fs.existsSync(path.join(dir, 'etc', 'token-shown'))).toBe(false)
    })

    it('an existing token is kept, and stays marked as shown', () => {
      const dir = scratchDir()
      fs.mkdirSync(path.join(dir, 'etc'))
      fs.writeFileSync(path.join(dir, 'etc', 'token-shown'), '')
      fs.writeFileSync(path.join(dir, 'etc', 'env'), 'PORT=3002\nHSM_OPERATOR_TOKEN=kept\n')
      const r = writeEnv(dir)
      expect(r.code).toBe(0)
      expect(r.out).toBe('0 4')
      expect(fs.readFileSync(path.join(dir, 'etc', 'env'), 'utf8')).toBe('PORT=3000\nHSM_OPERATOR_TOKEN=kept\n')
      expect(fs.existsSync(path.join(dir, 'etc', 'token-shown'))).toBe(true)
    })

    it('the summary names every reused option', () => {
      const out = sh('TOKEN_SHOWN_MARK="$1/m"; DOMAIN=swarm.example.com; TOKEN=x; SKIP_SERVICES=0; summary', [scratchDir()]).out
      expect(out).toContain('domain, email, ref, repository and port')
    })

    it('is shown at the end of the first run that finishes, and not again', () => {
      const dir = scratchDir()
      const body = 'TOKEN_SHOWN_MARK="$1/token-shown"; DOMAIN=swarm.example.com; TOKEN=s3cr3t; SKIP_SERVICES=0; summary'
      const first = sh(body, [dir])
      expect(first.out).toContain('Operator token:  s3cr3t\n')
      const second = sh(body, [dir])
      expect(second.code).toBe(0)
      expect(second.out).not.toContain('s3cr3t')
      expect(second.out).toContain('not shown again')
    })
  })
})
