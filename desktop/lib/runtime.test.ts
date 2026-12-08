// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import runtime from './runtime.cjs'

const {
  AlreadyRunningError,
  BadPortError,
  augmentPath,
  bindHost,
  buildServerEnv,
  choosePort,
  connectHost,
  ensureOperatorToken,
  parseBridgeAddress,
  parseEnvFile,
  PortBusyError,
  readJson,
  writeJson,
} = runtime

describe('augmentPath', () => {
  it('adds the macOS Docker install locations after the existing PATH', () => {
    const out = augmentPath('/usr/bin:/bin', 'darwin', '/Users/op').split(':')
    expect(out.slice(0, 2)).toEqual(['/usr/bin', '/bin'])
    expect(out).toContain('/opt/homebrew/bin')
    expect(out).toContain('/usr/local/bin')
    expect(out).toContain('/Users/op/.orbstack/bin')
  })

  it('does not repeat a directory that is already present', () => {
    const out = augmentPath('/usr/local/bin:/usr/bin', 'linux', '/home/op').split(':')
    expect(out.filter((d: string) => d === '/usr/local/bin')).toHaveLength(1)
  })

  it('leaves a Windows PATH unchanged', () => {
    expect(augmentPath('C:\\Windows;C:\\Docker', 'win32', 'C:\\Users\\op')).toBe('C:\\Windows;C:\\Docker')
  })

  it('copes with no PATH at all', () => {
    expect(augmentPath(undefined, 'darwin', '/Users/op')).toContain('/opt/homebrew/bin')
  })
})

describe('parseEnvFile', () => {
  it('reads keys, skips comments, and strips one layer of quotes', () => {
    expect(
      parseEnvFile('# note\nA=1\n\nB="two words"\nC=\'x\'\nD=a=b\n  E = spaced \n'),
    ).toEqual({ A: '1', B: 'two words', C: 'x', D: 'a=b', E: 'spaced' })
  })

  it('ignores lines without a valid name', () => {
    expect(parseEnvFile('=novalue\n1BAD=x\nnot a line\nGOOD=y')).toEqual({ GOOD: 'y' })
  })

  it('reads export, comments, quotes and escapes', () => {
    const text = [
      '\uFEFFexport A=1',
      'B=2 # trailing comment',
      'C="x" # after a quote',
      'D="line\\nbreak"',
      "E='kept\\nliteral'",
      'F="has # hash"',
      'G=a#b',
      'J= # only a comment',
      'K=#c',
      'H="a # b" # c',
      'I="unterminated',
    ].join('\r\n')
    expect(parseEnvFile(text)).toEqual({
      A: '1',
      B: '2',
      C: 'x',
      D: 'line\nbreak',
      E: 'kept\\nliteral',
      F: 'has # hash',
      G: 'a',
      J: '',
      K: '',
      H: 'a # b',
      I: '"unterminated',
    })
  })
})

describe('ensureOperatorToken', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-desktop-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('prefers a token already in the environment and writes nothing', () => {
    const file = path.join(dir, 'operator-token')
    expect(ensureOperatorToken(file, { HSM_OPERATOR_TOKEN: ' abc ' })).toBe('abc')
    expect(fs.existsSync(file)).toBe(false)
  })

  it('creates a 0600 token on first run and returns the same one afterwards', () => {
    const file = path.join(dir, 'nested', 'operator-token')
    const first = ensureOperatorToken(file, {})
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }
    expect(ensureOperatorToken(file, {})).toBe(first)
  })

  it('replaces an empty token file and makes it owner-only', () => {
    const file = path.join(dir, 'operator-token')
    fs.writeFileSync(file, '\n', { mode: 0o644 })
    expect(ensureOperatorToken(file, {})).toMatch(/^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }
  })

  it('tightens a token file that already exists with loose permissions', () => {
    const file = path.join(dir, 'operator-token')
    fs.writeFileSync(file, 'restored-token\n', { mode: 0o644 })
    expect(ensureOperatorToken(file, {})).toBe('restored-token')
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }
  })
})

describe('choosePort', () => {
  const freeExcept = (...busy: number[]) => async (p: number) => !busy.includes(p)

  it('takes the default on a first run', async () => {
    expect(await choosePort({ isFree: freeExcept() })).toBe(3002)
  })

  it('scans upward on a first run when the default is taken', async () => {
    expect(await choosePort({ isFree: freeExcept(3002, 3003) })).toBe(3004)
  })

  it('never drifts off a saved port: busy means an error, not a new port', async () => {
    await expect(choosePort({ saved: 3002, isFree: freeExcept(3002) })).rejects.toBeInstanceOf(PortBusyError)
  })

  it('lets a pinned port override the saved one', async () => {
    expect(await choosePort({ pinned: '4000', saved: 3002, isFree: freeExcept() })).toBe(4000)
  })

  it('refuses a pinned value that is not a port instead of dropping it', async () => {
    await expect(choosePort({ pinned: 'nope', saved: 3005, isFree: freeExcept() })).rejects.toBeInstanceOf(BadPortError)
    for (const pinned of ['70000', '0', '0x10', '1e3', '+80', '30 02']) {
      await expect(choosePort({ pinned, isFree: freeExcept() })).rejects.toBeInstanceOf(BadPortError)
    }
    expect(await choosePort({ pinned: ' 4001 ', isFree: freeExcept() })).toBe(4001)
  })

  it('reads a saved value that is not a number as no saved port', async () => {
    for (const saved of [true, [3005], {}, null]) {
      expect(await choosePort({ saved, isFree: freeExcept() })).toBe(3002)
    }
  })

  it('treats an empty pin as no pin', async () => {
    expect(await choosePort({ pinned: ' ', saved: 3005, isFree: freeExcept() })).toBe(3005)
  })

  it('does not fall back to the saved port when the pinned one is busy', async () => {
    await expect(choosePort({ pinned: '4000', saved: 3002, isFree: freeExcept(4000) })).rejects.toMatchObject({
      name: 'PortBusyError',
      port: 4000,
    })
  })

  it('scans up to the last port of the first-run range and no further', async () => {
    const busy = Array.from({ length: 10 }, (_, i) => 3002 + i)
    expect(await choosePort({ isFree: freeExcept(...busy) })).toBe(3012)
    await expect(choosePort({ isFree: freeExcept(...busy, 3012) })).rejects.toBeInstanceOf(PortBusyError)
  })

  it('stops a first run when the busy port is another Swarm Map', async () => {
    await expect(
      choosePort({ isFree: freeExcept(3002), isSwarmMap: async (p: number) => p === 3002 }),
    ).rejects.toMatchObject({ name: 'AlreadyRunningError', port: 3002 })
    expect(new AlreadyRunningError(1)).toBeInstanceOf(Error)
  })

  it('steps past a first-run port some other program holds', async () => {
    expect(await choosePort({ isFree: freeExcept(3002), isSwarmMap: async () => false })).toBe(3003)
  })

  it('fails when the whole first-run range is taken', async () => {
    await expect(choosePort({ isFree: async () => false })).rejects.toBeInstanceOf(PortBusyError)
  })
})

describe('bindHost', () => {
  it('stays on loopback on macOS and Windows', () => {
    expect(bindHost('darwin', {})).toBe('127.0.0.1')
    expect(bindHost('win32', {})).toBe('127.0.0.1')
  })

  it('binds the Docker bridge address on Linux, where agents arrive over it', () => {
    expect(bindHost('linux', {}, '172.17.0.1')).toBe('172.17.0.1')
  })

  it('stays on loopback on Linux when there is no Docker bridge', () => {
    expect(bindHost('linux', {}, null)).toBe('127.0.0.1')
  })

  it('ignores a Docker bridge on other platforms', () => {
    expect(bindHost('darwin', {}, '172.17.0.1')).toBe('127.0.0.1')
  })

  it('honours an explicit override', () => {
    expect(bindHost('darwin', { SWARM_MAP_DESKTOP_HOST: '0.0.0.0' })).toBe('0.0.0.0')
  })
})

describe('parseBridgeAddress', () => {
  it('reads the address of a bridge that has no carrier', () => {
    const out = '3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever\n'
    expect(parseBridgeAddress(out)).toBe('172.17.0.1')
  })

  it('returns null when the device is missing or has no IPv4 address', () => {
    expect(parseBridgeAddress('')).toBeNull()
    expect(parseBridgeAddress('Device "docker0" does not exist.')).toBeNull()
  })
})

describe('connectHost', () => {
  it('reaches a wildcard bind over loopback', () => {
    expect(connectHost('0.0.0.0')).toBe('127.0.0.1')
    expect(connectHost('::')).toBe('[::1]')
  })

  it('reaches a specific address at that address', () => {
    expect(connectHost('172.17.0.1')).toBe('172.17.0.1')
    expect(connectHost('fd00::1')).toBe('[fd00::1]')
  })
})

describe('buildServerEnv', () => {
  it('folds the Windows Path spellings into one, the env file first', () => {
    const base = { baseEnv: { Path: 'C:\\Windows' }, platform: 'win32', home: 'C:\\Users\\op', port: 1, host: 'h', token: 't' }
    const inherited = buildServerEnv({ ...base, fileEnv: {} })
    expect(inherited.PATH).toBe('C:\\Windows')
    expect(Object.keys(inherited).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH'])
    const fromFile = buildServerEnv({ ...base, fileEnv: { path: 'D:\\Docker' } })
    expect(fromFile.PATH).toBe('D:\\Docker')
    expect(Object.keys(fromFile).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH'])
  })

  it('lets the env file override the inherited environment but not the port, address or mode', () => {
    const env = buildServerEnv({
      baseEnv: { PATH: '/usr/bin', HERMES_DIR: '/a', PORT: '9' },
      fileEnv: { HERMES_DIR: '/b', HSM_OPERATOR_TOKEN: 'from-file', NODE_ENV: 'development' },
      platform: 'linux',
      home: '/home/op',
      port: 3002,
      host: '0.0.0.0',
      token: 'tok',
    })
    expect(env.HERMES_DIR).toBe('/b')
    expect(env.PORT).toBe('3002')
    expect(env.HOSTNAME).toBe('0.0.0.0')
    expect(env.NODE_ENV).toBe('production')
    expect(env.HSM_OPERATOR_TOKEN).toBe('tok')
    expect(env.PATH?.split(':')).toContain('/usr/local/bin')
  })
})

describe('readJson and writeJson', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-desktop-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips an object and leaves no temporary file', () => {
    const file = path.join(dir, 'nested', 'desktop.json')
    writeJson(file, { port: 3004 })
    expect(readJson(file)).toEqual({ port: 3004 })
    expect(fs.readdirSync(path.dirname(file))).toEqual(['desktop.json'])
  })

  it('reads anything that is not an object as empty settings', () => {
    const file = path.join(dir, 'desktop.json')
    expect(readJson(file)).toEqual({})
    for (const text of ['null', '[1]', '3', '{"port":', '']) {
      fs.writeFileSync(file, text)
      expect(readJson(file)).toEqual({})
    }
  })
})
