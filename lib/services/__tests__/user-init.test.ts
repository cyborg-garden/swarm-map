// @vitest-environment node
//
// The agent container has a read-only root filesystem, so the image's boot
// hook cannot rewrite /etc/passwd to move its `hermes` user onto the uid that
// owns the bind-mounted data dir. On a native Linux engine, where bind-mount
// ownership is real, a one-shot user-init service does that rewrite in its own
// writable filesystem and hands the two files to the agent read-only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import {
  USER_INIT_SCRIPT,
  USER_INIT_FILES,
  userInitService,
  ensureUserInitFiles,
  setComposeImage,
  addStateMigrationToCompose,
} from '@/lib/services/harness-compose'
import { generateAgentCompose } from '@/lib/services/agent-deploy-templates'
import { engineIsNativeLinux, type DockerHostInfo } from '@/lib/services/state-volume'

const FIXTURES = path.join(__dirname, 'fixtures')
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf-8')

const ARGS = ['sci', 8642, '/home/u/.hermes-sci', { image: 'ghcr.io/x:latest' }] as const
const DIR = '/home/u/.hermes-swarm-map/compose/sci/user-init'

/** The lines of one service, from its key to the next 2-space key. */
function serviceBlock(compose: string, service: string): string {
  const lines = compose.split('\n')
  const start = lines.indexOf(`  ${service}:`)
  expect(start).toBeGreaterThanOrEqual(0)
  let end = start + 1
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

describe('generateAgentCompose without userInitDir (macOS, Docker Desktop, any VM engine)', () => {
  // Recorded from the generator before the user-init service existed.
  it('default options: byte-for-byte the recorded file', () => {
    expect(generateAgentCompose(...ARGS)).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(generateAgentCompose(...ARGS, {})).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(generateAgentCompose(...ARGS, { userInitDir: null })).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(generateAgentCompose(...ARGS, { userInitDir: undefined, useStateVolume: true })).toBe(fixture('agent-compose-vm-engine.yml'))
  })

  it('state volume off: byte-for-byte the recorded file', () => {
    expect(generateAgentCompose(...ARGS, { useStateVolume: false })).toBe(fixture('agent-compose-plain.yml'))
    expect(generateAgentCompose(...ARGS, { useStateVolume: false, userInitDir: null })).toBe(fixture('agent-compose-plain.yml'))
  })

  it('has no user-init service, no /etc mounts and no FOWNER', () => {
    const c = generateAgentCompose(...ARGS)
    expect(c).not.toContain('user-init')
    expect(c).not.toContain('/etc/')
    expect(c).not.toContain('FOWNER')
  })
})

describe('generateAgentCompose with userInitDir (native Linux engine)', () => {
  const linux = generateAgentCompose(...ARGS, { useStateVolume: false, userInitDir: DIR })
  const plain = fixture('agent-compose-plain.yml')

  it('adds lines and changes none: the rest of the file is the recorded one', () => {
    const added = [...linux.split('\n')]
    for (const line of plain.split('\n')) {
      const at = added.indexOf(line)
      expect(at, `line missing or out of order: ${JSON.stringify(line)}`).toBeGreaterThanOrEqual(0)
      added.splice(0, at + 1)
    }
    // Every recorded line is there, in order. What the hermes service gained:
    const hermes = serviceBlock(linux, 'hermes-sci').split('\n')
    const before = serviceBlock(plain, 'hermes-sci').split('\n')
    expect(hermes.filter((l) => !before.includes(l))).toEqual([
      '    depends_on:',
      '      user-init-sci:',
      '        condition: service_completed_successfully',
      `      - ${DIR}/passwd:/etc/passwd:ro`,
      `      - ${DIR}/group:/etc/group:ro`,
      // A comment explains the capability; it is the only one added.
      ...hermes.filter((l) => /^ {6}# /.test(l) && !before.includes(l)),
      '      - FOWNER',
    ].sort((a, b) => hermes.indexOf(a) - hermes.indexOf(b)))
  })

  it('keeps the hardening: read-only root, tmpfs set, every capability dropped first', () => {
    const hermes = serviceBlock(linux, 'hermes-sci')
    expect(hermes).toContain('    read_only: true')
    expect(hermes).toMatch(/ {4}cap_drop:\n {6}- ALL\n/)
    expect(hermes).toMatch(/ {4}tmpfs:\n {6}- \/tmp\n {6}- \/var\/tmp\n(?: {6}#.*\n)* {6}- \/run:exec\n/)
    // The container still starts as root and drops to the agent user itself.
    expect(hermes).not.toMatch(/^ {4}user:/m)
    expect(hermes).not.toContain('privileged')
  })

  it('adds exactly one capability, FOWNER, to the five the agent already had', () => {
    const caps = (c: string) => {
      const block = serviceBlock(c, 'hermes-sci').match(/ {4}cap_add:\n((?: {6}.*\n)+)/)![1]
      return block.split('\n').filter((l) => /^ {6}- /.test(l)).map((l) => l.trim().slice(2)).sort()
    }
    expect(caps(plain)).toEqual(['CHOWN', 'DAC_OVERRIDE', 'NET_BIND_SERVICE', 'SETGID', 'SETUID'])
    expect(caps(linux)).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE', 'SETGID', 'SETUID'])
  })

  it('mounts the two user files read-only, and nothing else under /etc', () => {
    const hermes = serviceBlock(linux, 'hermes-sci')
    expect(hermes.match(/:\/etc\/[^\n]*/g)).toEqual([':/etc/passwd:ro', ':/etc/group:ro'])
    expect(USER_INIT_FILES).toEqual(['passwd', 'group'])
  })

  it('the user-init service: same image, the agent env, one writable mount, not a hermes-* name', () => {
    const init = serviceBlock(linux, 'user-init-sci')
    expect(init.split('\n')[1]).toBe('    image: ghcr.io/x:latest')
    expect(init).toContain('    container_name: user-init-sci')
    expect(init).toContain('    restart: "no"')
    expect(init).toMatch(/ {4}env_file:\n {6}- \/home\/u\/\.hermes-sci\/\.env\n/)
    expect(init).toMatch(/ {4}volumes:\n {6}- \/home\/u\/\.hermes-swarm-map\/compose\/sci\/user-init:\/out$/)
    // The agent's data dir is not mounted: usermod would walk and re-own it.
    expect(init).not.toContain('/opt/data')
    // Its filesystem must be writable; it runs for a moment and exits.
    expect(init).not.toContain('read_only')
    // Comes before the hermes service, so tools that take the first hermes-*
    // service still find the agent.
    expect(linux.indexOf('  user-init-sci:')).toBeLessThan(linux.indexOf('  hermes-sci:'))
    expect(linux.match(/^ {2}hermes-[\w.-]+:\s*$/gm)).toEqual(['  hermes-sci:'])
  })

  it('escapes every shell $ for compose interpolation', () => {
    const init = serviceBlock(linux, 'user-init-sci')
    expect(init).toContain('$${HERMES_UID:-')
    expect(init).not.toMatch(/[^$]\$[A-Za-z{(]/)
  })

  it('a build source is reused the same way', () => {
    const c = generateAgentCompose('sci', 8642, '/home/u/.hermes-sci', { build: '/src/hermes' }, { useStateVolume: false, userInitDir: DIR })
    expect(serviceBlock(c, 'user-init-sci')).toContain('    build:\n      context: /src/hermes\n      dockerfile: Dockerfile')
  })

  it('combines with the state volume, the ollama sidecar and the shared VPN', () => {
    const c = generateAgentCompose(...ARGS, { useStateVolume: true, bundledOllama: true, userInitDir: DIR })
    expect(serviceBlock(c, 'hermes-sci')).toMatch(
      / {4}depends_on:\n {6}user-init-sci:\n {8}condition: service_completed_successfully\n {6}ollama-sci:\n {8}condition: service_healthy\n {6}state-init-sci:\n {8}condition: service_completed_successfully\n/,
    )
    const vpn = generateAgentCompose(...ARGS, { useStateVolume: false, userInitDir: DIR, sharedVpn: 'private' })
    expect(vpn).toContain('  user-init-sci:')
    expect(serviceBlock(vpn, 'hermes-sci')).toContain(`      - ${DIR}/passwd:/etc/passwd:ro`)
    expect(serviceBlock(vpn, 'hermes-sci')).toContain('      - FOWNER')
  })

  it('refuses a directory that would not render as one mount source', () => {
    for (const bad of ['relative/dir', '/a\n/b', '/a:b', '']) {
      expect(() => generateAgentCompose(...ARGS, { userInitDir: bad }), JSON.stringify(bad)).toThrow(/userInitDir/)
    }
  })

  it('a later move of the databases onto the state volume keeps the user-init wiring', () => {
    const migrated = addStateMigrationToCompose(linux, 'sci', '/home/u/.hermes-sci')
    expect(migrated).toContain('  user-init-sci:')
    expect(migrated).toContain('  state-init-sci:')
    const hermes = serviceBlock(migrated, 'hermes-sci')
    expect(hermes).toMatch(/ {6}user-init-sci:\n {8}condition: service_completed_successfully\n/)
    expect(hermes).toMatch(/ {6}state-init-sci:\n {8}condition: service_completed_successfully\n/)
    expect(hermes).toContain(`      - ${DIR}/passwd:/etc/passwd:ro`)
    expect(hermes).toContain('      - hermes-state-sci:/state')
    expect(hermes.match(/^ {4}depends_on:/gm)).toHaveLength(1)
  })

  it('an image update rewrites the user-init image along with the agent image', () => {
    const next = setComposeImage(linux, 'ghcr.io/x:v2')
    expect(serviceBlock(next, 'user-init-sci').split('\n')[1]).toBe('    image: ghcr.io/x:v2')
    expect(serviceBlock(next, 'hermes-sci').split('\n')[1]).toBe('    image: ghcr.io/x:v2')
    expect(next).not.toContain('ghcr.io/x:latest')
  })
})

describe('userInitService', () => {
  it('embeds the script it exports', () => {
    const block = userInitService('sci', '/home/u/.hermes-sci', '    image: ghcr.io/x:latest', DIR)
    for (const line of USER_INIT_SCRIPT.trimEnd().split('\n')) {
      expect(block).toContain(line.replace(/\$/g, '$$$$'))
    }
  })
})

describe('ensureUserInitFiles', () => {
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-user-init-files-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('creates the directory and both files, empty and not group- or world-writable', () => {
    const dir = path.join(root, 'compose', 'sci', 'user-init')
    ensureUserInitFiles(dir)
    for (const f of USER_INIT_FILES) {
      const st = fs.statSync(path.join(dir, f))
      expect(st.isFile()).toBe(true)
      expect(st.size).toBe(0)
      expect(st.mode & 0o777).toBe(0o644)
    }
    expect(fs.readdirSync(dir).sort()).toEqual(['group', 'passwd'])
  })

  it('leaves files that already hold the last run alone', () => {
    const dir = path.join(root, 'user-init')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'passwd'), 'hermes:x:1000:1000::/opt/data:/bin/sh\n')
    ensureUserInitFiles(dir)
    expect(fs.readFileSync(path.join(dir, 'passwd'), 'utf-8')).toBe('hermes:x:1000:1000::/opt/data:/bin/sh\n')
    expect(fs.statSync(path.join(dir, 'group')).size).toBe(0)
  })

  it('refuses when something that is not a regular file is in the way', () => {
    const dir = path.join(root, 'user-init')
    fs.mkdirSync(path.join(dir, 'passwd'), { recursive: true })
    expect(() => ensureUserInitFiles(dir)).toThrow(/passwd.*not a regular file/)
  })
})

describe('engineIsNativeLinux', () => {
  const NATIVE: DockerHostInfo = {
    operatingSystem: 'Ubuntu 24.04.1 LTS',
    kernelVersion: '6.8.0-45-generic',
    osType: 'linux',
    endpoint: 'unix:///var/run/docker.sock',
  }

  it('true only for a Linux process on an engine that reads as native', () => {
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => NATIVE })).toBe(true)
  })

  it('false on macOS and Windows, without asking the engine', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      let asked = 0
      expect(engineIsNativeLinux({ platform, hostInfo: () => { asked++; return NATIVE } })).toBe(false)
      expect(asked).toBe(0)
    }
  })

  it('false for a VM engine, a remote engine, an engine that does not answer, and a probe that throws', () => {
    const desktop = { ...NATIVE, operatingSystem: 'Docker Desktop', kernelVersion: '6.10.14-linuxkit' }
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => desktop })).toBe(false)
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => ({ ...NATIVE, endpoint: 'tcp://10.0.0.5:2375' }) })).toBe(false)
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => ({ ...NATIVE, containerised: true }) })).toBe(false)
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => null })).toBe(false)
    expect(engineIsNativeLinux({ platform: 'linux', hostInfo: () => { throw new Error('docker: command not found') } })).toBe(false)
  })
})

// The REAL script, run by /bin/sh against temp dirs. usermod, groupmod and id
// are stand-ins on PATH: they keep a fake user database in the temp "etc".
describe('USER_INIT_SCRIPT', () => {
  let root: string
  let etc: string
  let out: string
  let bin: string
  let calls: string

  const PASSWD = 'root:x:0:0:root:/root:/bin/bash\nhermes:x:10000:10000::/opt/data:/bin/sh\n'
  const GROUP = 'root:x:0:\nhermes:x:10000:\n'

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-user-init-'))
    etc = path.join(root, 'etc')
    out = path.join(root, 'out')
    bin = path.join(root, 'bin')
    calls = path.join(root, 'calls.log')
    for (const d of [etc, out, bin]) fs.mkdirSync(d)
    fs.writeFileSync(path.join(etc, 'passwd'), PASSWD)
    fs.writeFileSync(path.join(etc, 'group'), GROUP)
    fs.writeFileSync(calls, '')
    ensureUserInitFiles(out)
    const stub = (name: string, body: string[]) =>
      fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...body, ''].join('\n'), { mode: 0o755 })
    // id -u hermes / id -g hermes: read the fake database.
    stub('id', [
      '[ "$2" = hermes ] || exit 1',
      'case "$1" in',
      `  -u) sed -n 's/^hermes:x:\\([0-9]*\\):.*/\\1/p' "$USER_INIT_ETC/passwd" ;;`,
      `  -g) sed -n 's/^hermes:x:[0-9]*:\\([0-9]*\\):.*/\\1/p' "$USER_INIT_ETC/passwd" ;;`,
      '  *) exit 1 ;;',
      'esac',
    ])
    // usermod -u UID hermes
    stub('usermod', [
      'echo "usermod $*" >> "$CALLS"',
      '[ -z "${FAKE_USERMOD_FAIL:-}" ] || { echo "usermod: UID already exists" >&2; exit 4; }',
      '[ "$1" = -u ] && [ "$3" = hermes ] || exit 2',
      `sed "s/^hermes:x:[0-9]*:/hermes:x:$2:/" "$USER_INIT_ETC/passwd" > "$USER_INIT_ETC/passwd.new"`,
      'cat "$USER_INIT_ETC/passwd.new" > "$USER_INIT_ETC/passwd"',
    ])
    // groupmod -o -g GID hermes
    stub('groupmod', [
      'echo "groupmod $*" >> "$CALLS"',
      '[ -z "${FAKE_GROUPMOD_FAIL:-}" ] || exit 4',
      '[ "$1" = -o ] && [ "$2" = -g ] && [ "$4" = hermes ] || exit 2',
      `sed "s/^hermes:x:[0-9]*:/hermes:x:$3:/" "$USER_INIT_ETC/group" > "$USER_INIT_ETC/group.new"`,
      'cat "$USER_INIT_ETC/group.new" > "$USER_INIT_ETC/group"',
      `sed "s/^\\(hermes:x:[0-9]*\\):[0-9]*:/\\1:$3:/" "$USER_INIT_ETC/passwd" > "$USER_INIT_ETC/passwd.new"`,
      'cat "$USER_INIT_ETC/passwd.new" > "$USER_INIT_ETC/passwd"',
    ])
  })

  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  function run(env: Record<string, string> = {}) {
    const base = { ...process.env }
    for (const k of ['HERMES_UID', 'HERMES_GID', 'PUID', 'PGID']) delete base[k]
    return spawnSync('/bin/sh', ['-c', USER_INIT_SCRIPT], {
      env: { ...base, PATH: `${bin}:${process.env.PATH}`, USER_INIT_ETC: etc, USER_INIT_OUT: out, CALLS: calls, ...env },
      encoding: 'utf-8',
    })
  }
  const written = (f: string) => fs.readFileSync(path.join(out, f), 'utf-8')
  const called = () => fs.readFileSync(calls, 'utf-8').trim().split('\n').filter(Boolean)

  it('moves hermes to HERMES_UID/HERMES_GID and writes both files', () => {
    const res = run({ HERMES_UID: '996', HERMES_GID: '986' })
    expect(res.status, res.stderr).toBe(0)
    expect(called()).toEqual(['usermod -u 996 hermes', 'groupmod -o -g 986 hermes'])
    expect(written('passwd')).toBe('root:x:0:0:root:/root:/bin/bash\nhermes:x:996:986::/opt/data:/bin/sh\n')
    expect(written('group')).toBe('root:x:0:\nhermes:x:986:\n')
    expect(res.stdout).toContain('user-init: hermes is 996:986')
  })

  it('writes in place: the file the agent container has bind-mounted keeps its inode', () => {
    const ino = fs.statSync(path.join(out, 'passwd')).ino
    expect(run({ HERMES_UID: '996', HERMES_GID: '986' }).status).toBe(0)
    expect(fs.statSync(path.join(out, 'passwd')).ino).toBe(ino)
    expect(fs.readdirSync(out).sort()).toEqual(['group', 'passwd'])
  })

  it('a second run with nothing changed touches neither file', () => {
    expect(run({ HERMES_UID: '996', HERMES_GID: '986' }).status).toBe(0)
    const old = new Date('2020-01-01T00:00:00Z')
    for (const f of USER_INIT_FILES) fs.utimesSync(path.join(out, f), old, old)
    fs.writeFileSync(calls, '')
    expect(run({ HERMES_UID: '996', HERMES_GID: '986' }).status).toBe(0)
    expect(called()).toEqual([])
    for (const f of USER_INIT_FILES) expect(fs.statSync(path.join(out, f)).mtime).toEqual(old)
  })

  it('PUID/PGID are read when HERMES_UID/HERMES_GID are not set, and lose when they are', () => {
    expect(run({ PUID: '1500', PGID: '1600' }).status).toBe(0)
    expect(written('passwd')).toContain('hermes:x:1500:1600:')
    expect(run({ HERMES_UID: '1001', HERMES_GID: '1002', PUID: '1500', PGID: '1600' }).status).toBe(0)
    expect(written('passwd')).toContain('hermes:x:1001:1002:')
  })

  it.each([
    ['unset', {}],
    ['root', { HERMES_UID: '0', HERMES_GID: '0' }],
    ['above the range', { HERMES_UID: '65535', HERMES_GID: '100000' }],
    ['not a number', { HERMES_UID: '99x', HERMES_GID: '$(id)' }],
    ['already the image user', { HERMES_UID: '10000', HERMES_GID: '10000' }],
  ])('%s: no remap, the image files are written as they are', (_label, env) => {
    const res = run(env)
    expect(res.status, res.stderr).toBe(0)
    expect(called()).toEqual([])
    expect(written('passwd')).toBe(PASSWD)
    expect(written('group')).toBe(GROUP)
  })

  it('the ends of the range are accepted', () => {
    expect(run({ HERMES_UID: '1', HERMES_GID: '65534' }).status).toBe(0)
    expect(written('passwd')).toContain('hermes:x:1:65534:')
  })

  it('a usermod that fails stops the run before anything is written', () => {
    const res = run({ HERMES_UID: '996', HERMES_GID: '986', FAKE_USERMOD_FAIL: '1' })
    expect(res.status).not.toBe(0)
    expect(written('passwd')).toBe('')
    expect(written('group')).toBe('')
  })

  it('a groupmod that fails is reported and the run goes on, as in the image boot hook', () => {
    const res = run({ HERMES_UID: '996', HERMES_GID: '986', FAKE_GROUPMOD_FAIL: '1' })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stderr).toContain('user-init: WARNING')
    expect(written('passwd')).toContain('hermes:x:996:10000:')
  })

  it.each(['passwd', 'group'])('refuses when %s is not a regular file in the output directory', (f) => {
    fs.rmSync(path.join(out, f))
    fs.mkdirSync(path.join(out, f))
    const res = run({ HERMES_UID: '996', HERMES_GID: '986' })
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain(`${out}/${f}`)
  })

  it('refuses a symlink in the output directory', () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.writeFileSync(elsewhere, 'keep')
    fs.rmSync(path.join(out, 'passwd'))
    fs.symlinkSync(elsewhere, path.join(out, 'passwd'))
    expect(run({ HERMES_UID: '996', HERMES_GID: '986' }).status).not.toBe(0)
    expect(fs.readFileSync(elsewhere, 'utf-8')).toBe('keep')
  })
})
