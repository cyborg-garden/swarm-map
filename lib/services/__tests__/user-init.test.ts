// @vitest-environment node
//
// The agent container has a read-only root filesystem, so the image's boot
// hook cannot rewrite /etc/passwd to move its `hermes` user onto the uid that
// owns the bind-mounted data dir. On a native Linux engine, where bind-mount
// ownership is real, a one-shot user-init service does that rewrite in its own
// writable filesystem and hands the two files to the agent read-only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import os from 'os'
import {
  USER_INIT_SCRIPT,
  USER_INIT_FILES,
  USER_INIT_CAPS,
  userInitService,
  userInitEnvLines,
  ensureUserInitFiles,
  ensureUserInitFilesForCompose,
  composeUserInitDir,
  setComposeImage,
  addStateMigrationToCompose,
  processUidGid,
} from '@/lib/services/harness-compose'
import { generateAgentCompose } from '@/lib/services/agent-deploy-templates'
import { engineIsNativeLinux, type DockerHostInfo } from '@/lib/services/state-volume'

const FIXTURES = path.join(__dirname, 'fixtures')
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf-8')

type Source = { image: string } | { build: string }
type Options = NonNullable<Parameters<typeof generateAgentCompose>[4]>

// Every combination of the generator's options, with a hash of the file the
// generator writes for it on an engine that gets no user-init service
// ('throws' where it refuses the combination). The user-init service must not
// change any of them; only a change meant for every engine updates them.
const MATRIX = JSON.parse(fixture('agent-compose-matrix.json')) as Array<[Source, Options, string]>
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
const gen = (source: Source, options?: Options) => generateAgentCompose('sci', 8642, '/home/u/.hermes-sci', source, options)

const IMAGE: Source = { image: 'ghcr.io/x:latest' }
const BUILD: Source = { build: '/src/hermes' }
const DIR = '/home/u/.hermes-swarm-map/compose/sci/user-init'
const { uid: UID, gid: GID } = processUidGid()

/** The lines of one service, from its key to the next 2-space key. */
function serviceBlock(compose: string, service: string): string {
  const lines = compose.split('\n')
  const start = lines.indexOf(`  ${service}:`)
  expect(start, `service ${service}`).toBeGreaterThanOrEqual(0)
  let end = start + 1
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

/** The list items under one 4-space key of a service block. */
function listUnder(block: string, key: string): string[] {
  const m = block.match(new RegExp(`^ {4}${key}:\\n((?: {6}.*\\n?)+)`, 'm'))
  return m ? m[1].split('\n').filter((l) => /^ {6}- /.test(l)).map((l) => l.slice(8)) : []
}

describe('generateAgentCompose without userInitDir (macOS, Docker Desktop, any VM engine)', () => {
  // The file an engine without the user-init service gets (see MATRIX).
  it('default options: byte-for-byte the recorded file', () => {
    expect(gen(IMAGE)).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(gen(IMAGE, {})).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(gen(IMAGE, { userInitDir: null })).toBe(fixture('agent-compose-vm-engine.yml'))
    expect(gen(IMAGE, { userInitDir: undefined, useStateVolume: true })).toBe(fixture('agent-compose-vm-engine.yml'))
  })

  it('state volume off: byte-for-byte the recorded file', () => {
    expect(gen(IMAGE, { useStateVolume: false })).toBe(fixture('agent-compose-plain.yml'))
    expect(gen(IMAGE, { useStateVolume: false, userInitDir: null })).toBe(fixture('agent-compose-plain.yml'))
  })

  it('every option combination: the same bytes as before, with userInitDir left out or null', () => {
    expect(MATRIX.length).toBe(384)
    const differing: string[] = []
    for (const [source, options, recorded] of MATRIX) {
      for (const opts of [options, { ...options, userInitDir: null }]) {
        let now: string
        try { now = sha(gen(source, opts)) } catch { now = 'throws' }
        if (now !== recorded) differing.push(JSON.stringify([source, opts]))
      }
    }
    expect(differing).toEqual([])
  })

  it('has no user-init service, no /etc mounts, no FOWNER and no uid in the compose environment', () => {
    for (const [source, options, recorded] of MATRIX) {
      if (recorded === 'throws') continue
      const c = gen(source, options)
      expect(c).not.toContain('user-init')
      expect(c).not.toContain(':/etc/')
      expect(c).not.toContain('FOWNER')
      expect(serviceBlock(c, 'hermes-sci')).not.toContain('HERMES_UID')
      // An environment block only where the shared VPN pins the API port.
      expect(c.includes('    environment:')).toBe(options.sharedVpn === 'private')
    }
  })
})

describe('generateAgentCompose with userInitDir (native Linux engine)', () => {
  const linux = gen(IMAGE, { useStateVolume: false, userInitDir: DIR })
  const plain = fixture('agent-compose-plain.yml')

  it('every option combination: lines are added and none is changed or removed', () => {
    let checked = 0
    for (const [source, options, recorded] of MATRIX) {
      if (recorded === 'throws') {
        expect(() => gen(source, { ...options, userInitDir: DIR })).toThrow()
        continue
      }
      const rest = gen(source, { ...options, userInitDir: DIR }).split('\n')
      for (const line of gen(source, options).split('\n')) {
        // The shared VPN opens an environment block for its port pin only when
        // the service has none; here it has one, and the pin goes into it.
        // That moves the pin, so with the VPN the order is not compared.
        if (line === '    environment: # shared-vpn') continue
        const at = rest.indexOf(line)
        expect(at, `${JSON.stringify([source, options])}: line missing or out of order: ${JSON.stringify(line)}`).toBeGreaterThanOrEqual(0)
        if (options.sharedVpn === 'private') rest.splice(at, 1)
        else rest.splice(0, at + 1)
      }
      checked++
    }
    expect(checked).toBe(MATRIX.filter((m) => m[2] !== 'throws').length)
  })

  it('what the hermes service gains, and nothing else', () => {
    const hermes = serviceBlock(linux, 'hermes-sci').split('\n')
    const before = serviceBlock(plain, 'hermes-sci').split('\n')
    expect(hermes.filter((l) => !before.includes(l))).toEqual([
      '    depends_on:',
      '      user-init-sci:',
      '        condition: service_completed_successfully',
      '    environment:',
      `      - HERMES_UID=${UID}`,
      `      - HERMES_GID=${GID}`,
      `      - ${DIR}/passwd:/etc/passwd:ro`,
      `      - ${DIR}/group:/etc/group:ro`,
      "      # The image's boot hook chmods a /run directory it has just handed to",
      '      # the agent user; root needs FOWNER for a file it does not own.',
      '      - FOWNER',
    ])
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
    expect(listUnder(serviceBlock(plain, 'hermes-sci'), 'cap_add').sort()).toEqual(['CHOWN', 'DAC_OVERRIDE', 'NET_BIND_SERVICE', 'SETGID', 'SETUID'])
    for (const [source, options, recorded] of MATRIX) {
      if (recorded === 'throws') continue
      const caps = listUnder(serviceBlock(gen(source, { ...options, userInitDir: DIR }), 'hermes-sci'), 'cap_add')
      expect(caps.sort()).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE', 'SETGID', 'SETUID'])
    }
  })

  it('mounts the two user files read-only, and nothing else under /etc', () => {
    const hermes = serviceBlock(linux, 'hermes-sci')
    expect(hermes.match(/:\/etc\/[^\n]*/g)).toEqual([':/etc/passwd:ro', ':/etc/group:ro'])
    expect(USER_INIT_FILES).toEqual(['passwd', 'group'])
  })

  it('the compose file is the one place the uid and gid are read from', () => {
    const c = gen(IMAGE, { useStateVolume: true, userInitDir: DIR })
    const want = [`HERMES_UID=${UID}`, `HERMES_GID=${GID}`]
    // In the hermes service a compose environment entry outranks the env_file.
    expect(listUnder(serviceBlock(c, 'hermes-sci'), 'environment')).toEqual(want)
    expect(listUnder(serviceBlock(c, 'user-init-sci'), 'environment')).toEqual(want)
    expect(listUnder(serviceBlock(c, 'state-init-sci'), 'environment')).toEqual(want)
  })

  it('the user-init service: confined to what it needs', () => {
    const init = serviceBlock(linux, 'user-init-sci')
    expect(init.split('\n')[1]).toBe('    image: ghcr.io/x:latest')
    expect(init).toContain('    container_name: user-init-sci')
    expect(init).toContain('    restart: "no"')
    expect(init).toContain('    network_mode: none')
    expect(listUnder(init, 'cap_drop')).toEqual(['ALL'])
    expect(listUnder(init, 'cap_add')).toEqual(['DAC_OVERRIDE'])
    expect([...USER_INIT_CAPS]).toEqual(['DAC_OVERRIDE'])
    expect(listUnder(init, 'security_opt')).toEqual(['no-new-privileges:true'])
    // The uid and gid, and nothing else of the agent's.
    expect(listUnder(init, 'environment')).toEqual([`HERMES_UID=${UID}`, `HERMES_GID=${GID}`])
    expect(init).not.toContain('env_file')
    expect(init).not.toContain('.hermes-sci')
    // The image declares /opt/data a volume; an empty tmpfs keeps Docker from
    // making an anonymous one for every run.
    expect(listUnder(init, 'tmpfs')).toEqual(['/opt/data'])
    expect(listUnder(init, 'volumes')).toEqual([`${DIR}:/out`])
    // Its filesystem must be writable; it runs for a moment and exits.
    expect(init).not.toContain('read_only')
    // Every 4-space key it has.
    expect(init.match(/^ {4}[a-z_]+:/gm)).toEqual([
      '    image:', '    container_name:', '    restart:', '    network_mode:', '    cap_drop:', '    cap_add:',
      '    security_opt:', '    environment:', '    entrypoint:', '    tmpfs:', '    volumes:',
    ])
    // Comes before the hermes service, and is not a hermes-* name.
    expect(linux.indexOf('  user-init-sci:')).toBeLessThan(linux.indexOf('  hermes-sci:'))
    expect(linux.match(/^ {2}hermes-[\w.-]+:\s*$/gm)).toEqual(['  hermes-sci:'])
  })

  it('escapes every shell $ of the script for compose interpolation', () => {
    const init = serviceBlock(linux, 'user-init-sci')
    expect(init).toContain('uid="$${HERMES_UID:-}"')
    expect(init).not.toMatch(/[^$]\$[A-Za-z{(]/)
  })

  describe('a build source', () => {
    const built = gen(BUILD, { useStateVolume: false, userInitDir: DIR })

    it('user-init runs the image the hermes service builds, and builds or pulls none of its own', () => {
      const init = serviceBlock(built, 'user-init-sci').split('\n')
      // Compose names an untagged build `<project>-<service>`.
      expect(init.slice(1, 3)).toEqual(['    image: ${COMPOSE_PROJECT_NAME}-hermes-sci', '    pull_policy: never'])
      expect(init.join('\n')).not.toContain('build:')
      expect(built.match(/^ {4}build:/gm)).toHaveLength(1)
      expect(serviceBlock(built, 'hermes-sci').split('\n').slice(1, 4)).toEqual(['    build:', '      context: /src/hermes', '      dockerfile: Dockerfile'])
      // The one interpolated variable in the file.
      expect(built.match(/(?<!\$)\$[A-Za-z{(][^\s"']*/g)).toEqual(['${COMPOSE_PROJECT_NAME}-hermes-sci'])
    })

    it('moving to a registry image rewrites both services and lets user-init pull', () => {
      const next = setComposeImage(built, 'ghcr.io/x:v2')
      expect(serviceBlock(next, 'user-init-sci').split('\n').slice(1, 3)).toEqual(['    image: ghcr.io/x:v2', '    container_name: user-init-sci'])
      expect(serviceBlock(next, 'hermes-sci').split('\n')[1]).toBe('    image: ghcr.io/x:v2')
      expect(next).not.toContain('pull_policy')
      expect(next).not.toContain('COMPOSE_PROJECT_NAME')
      expect(next).not.toContain('build:')
    })
  })

  it('an image update rewrites the user-init image along with the agent image', () => {
    const next = setComposeImage(linux, 'ghcr.io/x:v2')
    expect(serviceBlock(next, 'user-init-sci').split('\n')[1]).toBe('    image: ghcr.io/x:v2')
    expect(serviceBlock(next, 'hermes-sci').split('\n')[1]).toBe('    image: ghcr.io/x:v2')
    expect(next).not.toContain('ghcr.io/x:latest')
    // Nothing else moves.
    expect(next.split('\n').length).toBe(linux.split('\n').length)
  })

  it('combines with the state volume, the ollama sidecar and the shared VPN', () => {
    const c = gen(IMAGE, { useStateVolume: true, bundledOllama: true, userInitDir: DIR })
    expect(serviceBlock(c, 'hermes-sci')).toMatch(
      / {4}depends_on:\n {6}user-init-sci:\n {8}condition: service_completed_successfully\n {6}ollama-sci:\n {8}condition: service_healthy\n {6}state-init-sci:\n {8}condition: service_completed_successfully\n/,
    )
    const vpn = gen(IMAGE, { useStateVolume: false, userInitDir: DIR, sharedVpn: 'private' })
    expect(serviceBlock(vpn, 'user-init-sci')).toContain('    network_mode: none')
    expect(serviceBlock(vpn, 'hermes-sci')).toContain(`      - ${DIR}/passwd:/etc/passwd:ro`)
    expect(serviceBlock(vpn, 'hermes-sci')).toContain('      - FOWNER')
    expect(serviceBlock(vpn, 'hermes-sci')).toContain('    network_mode: "container:gluetun-private"')
    // One environment block: the uid, the gid and the VPN's port pin.
    expect(serviceBlock(vpn, 'hermes-sci').match(/^ {4}environment:/gm)).toHaveLength(1)
    expect(listUnder(serviceBlock(vpn, 'hermes-sci'), 'environment').slice(0, 2)).toEqual([`HERMES_UID=${UID}`, `HERMES_GID=${GID}`])
    expect(listUnder(serviceBlock(vpn, 'hermes-sci'), 'environment').some((e) => e.startsWith('API_SERVER_PORT=8642'))).toBe(true)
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

  it('refuses a directory that would not render as one mount source', () => {
    for (const bad of ['relative/dir', '/a\n/b', '/a:b', '']) {
      expect(() => gen(IMAGE, { userInitDir: bad }), JSON.stringify(bad)).toThrow(/userInitDir/)
    }
  })
})

describe('userInitService', () => {
  it('embeds the script it exports', () => {
    const block = userInitService('sci', '    image: ghcr.io/x:latest', DIR, '1000', '1000')
    for (const line of USER_INIT_SCRIPT.trimEnd().split('\n')) {
      expect(block).toContain(line.replace(/\$/g, '$$$$'))
    }
  })

  it('refuses a uid or gid that is not a plain number', () => {
    expect(userInitEnvLines('1000', '100')).toBe('      - HERMES_UID=1000\n      - HERMES_GID=100\n')
    for (const bad of ['', '10 00', '1000\n      - X=1', '${X}', '-1', '123456']) {
      expect(() => userInitEnvLines(bad, '1000'), JSON.stringify(bad)).toThrow(/uid/)
      expect(() => userInitEnvLines('1000', bad), JSON.stringify(bad)).toThrow(/gid/)
    }
  })
})

describe('ensureUserInitFiles', () => {
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-user-init-files-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('creates the directory and both files, empty, and says it did', () => {
    const dir = path.join(root, 'compose', 'sci', 'user-init')
    expect(ensureUserInitFiles(dir)).toBe(true)
    for (const f of USER_INIT_FILES) {
      const st = fs.statSync(path.join(dir, f))
      expect(st.isFile()).toBe(true)
      expect(st.size).toBe(0)
    }
    expect(fs.readdirSync(dir).sort()).toEqual(['group', 'passwd'])
  })

  // An empty file is one the user-init service has not filled yet: a caller
  // must still run it, however many times it asks.
  it('says a file is unfilled while it is empty, and not once both hold content', () => {
    const dir = path.join(root, 'user-init')
    expect(ensureUserInitFiles(dir)).toBe(true)
    expect(ensureUserInitFiles(dir)).toBe(true)
    fs.writeFileSync(path.join(dir, 'passwd'), 'hermes:x:1000:1000::/opt/data:/bin/sh\n')
    expect(ensureUserInitFiles(dir)).toBe(true) // group is still empty
    fs.writeFileSync(path.join(dir, 'group'), 'hermes:x:1000:\n')
    expect(ensureUserInitFiles(dir)).toBe(false)
  })

  // The agent container reads these as its own uid, so they are world-readable
  // whatever umask Swarm Map runs under, and writable by their owner only.
  it.each([0o077, 0o027, 0o002, 0o000])('the files are 0644 under umask %o', (mask) => {
    const dir = path.join(root, 'user-init')
    const old = process.umask(mask)
    try {
      ensureUserInitFiles(dir)
    } finally {
      process.umask(old)
    }
    for (const f of USER_INIT_FILES) expect(fs.statSync(path.join(dir, f)).mode & 0o7777).toBe(0o644)
  })

  it('leaves files that already hold the last run alone', () => {
    const dir = path.join(root, 'user-init')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'passwd'), 'hermes:x:1000:1000::/opt/data:/bin/sh\n')
    expect(ensureUserInitFiles(dir)).toBe(true) // group was missing
    expect(fs.readFileSync(path.join(dir, 'passwd'), 'utf-8')).toBe('hermes:x:1000:1000::/opt/data:/bin/sh\n')
    expect(fs.statSync(path.join(dir, 'group')).size).toBe(0)
  })

  it('refuses a directory in the way', () => {
    const dir = path.join(root, 'user-init')
    fs.mkdirSync(path.join(dir, 'passwd'), { recursive: true })
    expect(() => ensureUserInitFiles(dir)).toThrow(/passwd.*not a regular file/)
  })

  it('refuses a symlink, also one that points at a regular file', () => {
    const dir = path.join(root, 'user-init')
    fs.mkdirSync(dir)
    const target = path.join(root, 'elsewhere')
    fs.writeFileSync(target, 'keep')
    fs.symlinkSync(target, path.join(dir, 'group'))
    expect(() => ensureUserInitFiles(dir)).toThrow(/group.*not a regular file/)
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep')
  })
})

describe('the user-init directory of a compose file', () => {
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-user-init-compose-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('is read from the two mounts the generator writes', () => {
    for (const [source, options, recorded] of MATRIX) {
      if (recorded === 'throws') continue
      expect(composeUserInitDir(gen(source, { ...options, userInitDir: DIR }))).toBe(DIR)
      expect(composeUserInitDir(gen(source, options))).toBeNull()
    }
  })

  it('is null unless both mounts name the same directory', () => {
    const S = 'services:\n  user-init-a:\n'
    expect(composeUserInitDir(S + '      - /a/passwd:/etc/passwd:ro\n')).toBeNull()
    expect(composeUserInitDir(S + '      - /a/passwd:/etc/passwd:ro\n      - /b/group:/etc/group:ro\n')).toBeNull()
    expect(composeUserInitDir(S + '      - /a/passwd:/etc/passwd:ro\n      - /a/group:/etc/group:ro\n')).toBe('/a')
    // A writable or relative mount is not the generator's.
    expect(composeUserInitDir(S + '      - /a/passwd:/etc/passwd\n      - /a/group:/etc/group\n')).toBeNull()
    expect(composeUserInitDir(S + '      - a/passwd:/etc/passwd:ro\n      - a/group:/etc/group:ro\n')).toBeNull()
  })

  // A compose file that mounts a passwd and group of its own, with no
  // user-init service, is not managed here: its files are never created,
  // checked or used to change how it restarts.
  it('is null for the same mounts in a file with no user-init service', () => {
    const mounts = '      - /a/passwd:/etc/passwd:ro\n      - /a/group:/etc/group:ro\n'
    expect(composeUserInitDir('services:\n  hermes-a:\n    volumes:\n' + mounts)).toBeNull()
    expect(composeUserInitDir('services:\n  hermes-a:\n    volumes:\n      - /etc/passwd:/etc/passwd:ro\n      - /etc/group:/etc/group:ro\n')).toBeNull()
    // A deeper or commented mention of the name is not a service.
    expect(composeUserInitDir('services:\n  hermes-a:\n    # user-init-a:\n    labels:\n      user-init-a:\n' + mounts)).toBeNull()
  })

  it('ensureUserInitFilesForCompose leaves a hand-written file with its own user mounts alone', () => {
    const dir = path.join(root, 'own')
    const composeFile = path.join(root, 'docker-compose.yml')
    fs.writeFileSync(composeFile, `services:\n  hermes-a:\n    volumes:\n      - ${dir}/passwd:/etc/passwd:ro\n      - ${dir}/group:/etc/group:ro\n`)
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(false)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('ensureUserInitFilesForCompose puts missing files back and says so', () => {
    const dir = path.join(root, 'user-init')
    const composeFile = path.join(root, 'docker-compose.yml')
    fs.writeFileSync(composeFile, gen(IMAGE, { useStateVolume: false, userInitDir: dir }))
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(true)
    expect(fs.readdirSync(dir).sort()).toEqual(['group', 'passwd'])
    // Still empty: user-init has not run, so the answer stays yes.
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(true)
    for (const f of USER_INIT_FILES) fs.writeFileSync(path.join(dir, f), 'x\n')
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(false)
    fs.rmSync(path.join(dir, 'group'))
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(true)
  })

  it('ensureUserInitFilesForCompose leaves other compose files, and unreadable ones, alone', () => {
    const composeFile = path.join(root, 'docker-compose.yml')
    fs.writeFileSync(composeFile, gen(IMAGE))
    expect(ensureUserInitFilesForCompose(composeFile)).toBe(false)
    expect(ensureUserInitFilesForCompose(path.join(root, 'absent.yml'))).toBe(false)
    expect(fs.readdirSync(root)).toEqual(['docker-compose.yml'])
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

// The REAL script, run by /bin/sh. Its two directories are fixed in the script
// (/etc and /out), so the harness points those two lines at temp dirs. usermod,
// groupmod and id are stand-ins on PATH that keep a fake user database there.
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
      `  -u) sed -n 's/^hermes:x:\\([0-9]*\\):.*/\\1/p' "$FAKE_ETC/passwd" ;;`,
      `  -g) sed -n 's/^hermes:x:[0-9]*:\\([0-9]*\\):.*/\\1/p' "$FAKE_ETC/passwd" ;;`,
      '  *) exit 1 ;;',
      'esac',
    ])
    // usermod -u UID hermes
    stub('usermod', [
      'echo "usermod $*" >> "$CALLS"',
      '[ -z "${FAKE_USERMOD_FAIL:-}" ] || { echo "usermod: UID already exists" >&2; exit 4; }',
      '[ "$1" = -u ] && [ "$3" = hermes ] || exit 2',
      `sed "s/^hermes:x:[0-9]*:/hermes:x:$2:/" "$FAKE_ETC/passwd" > "$FAKE_ETC/passwd.new"`,
      'cat "$FAKE_ETC/passwd.new" > "$FAKE_ETC/passwd"',
    ])
    // groupmod -o -g GID hermes
    stub('groupmod', [
      'echo "groupmod $*" >> "$CALLS"',
      '[ -z "${FAKE_GROUPMOD_FAIL:-}" ] || exit 4',
      '[ "$1" = -o ] && [ "$2" = -g ] && [ "$4" = hermes ] || exit 2',
      `sed "s/^hermes:x:[0-9]*:/hermes:x:$3:/" "$FAKE_ETC/group" > "$FAKE_ETC/group.new"`,
      'cat "$FAKE_ETC/group.new" > "$FAKE_ETC/group"',
      `sed "s/^\\(hermes:x:[0-9]*\\):[0-9]*:/\\1:$3:/" "$FAKE_ETC/passwd" > "$FAKE_ETC/passwd.new"`,
      'cat "$FAKE_ETC/passwd.new" > "$FAKE_ETC/passwd"',
    ])
  })

  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  function run(env: Record<string, string> = {}, script?: string) {
    const lines = USER_INIT_SCRIPT.split('\n')
    expect(lines.slice(0, 3)).toEqual(['set -eu', 'ETC=/etc', 'OUT=/out'])
    const local = ['set -eu', `ETC='${etc}'`, `OUT='${out}'`, ...lines.slice(3)].join('\n')
    const base = { ...process.env }
    for (const k of ['HERMES_UID', 'HERMES_GID', 'PUID', 'PGID']) delete base[k]
    return spawnSync('/bin/sh', ['-c', script ?? local], {
      env: { ...base, PATH: `${bin}:${process.env.PATH}`, FAKE_ETC: etc, CALLS: calls, ...env },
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

  // The service's environment comes from the compose file alone, and the
  // script's directories from the script alone.
  it('reads its directories from nowhere but the script', () => {
    expect(USER_INIT_SCRIPT).not.toContain('USER_INIT_')
    expect(USER_INIT_SCRIPT.match(/\$\{[A-Za-z_]+/g)?.sort()).toEqual(['${HERMES_GID', '${HERMES_UID'])
    // Run as shipped, with variables an earlier version honoured: it still
    // goes to /out, which is not there, and writes nothing here.
    const res = run({ USER_INIT_ETC: etc, USER_INIT_OUT: out, ETC: etc, OUT: out }, USER_INIT_SCRIPT)
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('user-init: /out/passwd is not a regular file')
    expect(written('passwd')).toBe('')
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

  it.each([
    ['unset', {}],
    ['only the PUID/PGID aliases, which the compose file never passes', { PUID: '1500', PGID: '1600' }],
    ['root', { HERMES_UID: '0', HERMES_GID: '0' }],
    ['just above the range', { HERMES_UID: '65535', HERMES_GID: '65535' }],
    ['six digits', { HERMES_UID: '100000', HERMES_GID: '999999' }],
    ['more digits than a shell integer holds', { HERMES_UID: '9'.repeat(30), HERMES_GID: '1' + '0'.repeat(40) }],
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
    expect(run({ HERMES_UID: '65534', HERMES_GID: '1' }).status).toBe(0)
    expect(written('passwd')).toContain('hermes:x:65534:1:')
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
