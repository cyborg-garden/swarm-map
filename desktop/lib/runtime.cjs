// Pure helpers for the desktop shell. No Electron imports, so the unit tests
// run them under plain Node.
'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const DEFAULT_PORT = 3002
const PORT_SCAN_WIDTH = 10
const OPERATOR_TOKEN_ENV = 'HSM_OPERATOR_TOKEN'

/**
 * @param {string | undefined} currentPath
 * @param {string} platform
 * @param {string} home
 * @returns {string}
 *
 * A GUI app does not inherit the login shell's PATH: launched from Finder or a
 * desktop menu it gets a bare system PATH, so `docker` and `git` installed by
 * Homebrew, Docker Desktop or OrbStack are not found and every agent view
 * comes up empty. Append the usual install locations, keeping whatever PATH
 * was already there in front.
 */
function augmentPath(currentPath, platform, home) {
  const sep = platform === 'win32' ? ';' : ':'
  const extra =
    platform === 'darwin'
      ? [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.posix.join(home, '.orbstack', 'bin'),
          path.posix.join(home, '.docker', 'bin'),
          '/Applications/Docker.app/Contents/Resources/bin',
        ]
      : platform === 'linux'
        ? ['/usr/local/bin', '/usr/bin', '/bin', '/snap/bin', path.posix.join(home, '.docker', 'bin')]
        : []
  const parts = (currentPath || '').split(sep).filter(Boolean)
  for (const dir of extra) if (!parts.includes(dir)) parts.push(dir)
  return parts.join(sep)
}

/**
 * Parse `KEY=value` lines, one value per line. Blank lines and comments are
 * skipped, a leading `export` is allowed, a quoted value loses its quotes (and
 * a comment after the closing quote), `\n` inside double quotes is a newline,
 * and an unquoted value ends at the first `#`. A line without a valid name is
 * ignored. Values that span lines and `$VAR` references are not expanded.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseEnvFile(text) {
  const out = {}
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '')
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eq + 1).trim()
    const quote = value[0]
    if (quote === '"' || quote === "'") {
      // The closing quote is the first one with nothing but a comment after it.
      for (let end = value.indexOf(quote, 1); end > 0; end = value.indexOf(quote, end + 1)) {
        if (!/^\s*(#.*)?$/.test(value.slice(end + 1))) continue
        value = value.slice(1, end)
        if (quote === '"') value = value.replace(/\\n/g, '\n')
        break
      }
    } else {
      value = value.replace(/#.*$/, '').trim()
    }
    out[key] = value
  }
  return out
}

/**
 * The operator token for this install. An explicit environment value wins;
 * otherwise the token file is read, and created (0600) on first run.
 *
 * The server's own bootstrap writes `.env.local` into its working directory,
 * which inside an installed app is read-only (and inside a signed macOS bundle
 * must stay untouched). The shell owns the token so the server always starts
 * with one already set.
 *
 * @param {string} tokenFile
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function ensureOperatorToken(tokenFile, env = {}) {
  const fromEnv = (env[OPERATOR_TOKEN_ENV] || '').trim()
  if (fromEnv) return fromEnv
  let existing = ''
  try {
    existing = fs.readFileSync(tokenFile, 'utf8').trim()
  } catch {
    // No token file yet: fall through and create one.
  }
  if (existing) {
    // The file is the operator's secret however it got here: a restored backup
    // or a hand-made file is tightened to owner-only as well.
    try {
      fs.chmodSync(tokenFile, 0o600)
    } catch {
      // Not ours to change (or a filesystem without modes): still usable.
    }
    return existing
  }
  const token = crypto.randomBytes(32).toString('hex')
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
  // `mode` only applies on creation; an empty pre-existing file keeps its own.
  fs.chmodSync(tokenFile, 0o600)
  return token
}

class PortBusyError extends Error {
  constructor(port) {
    super(`Port ${port} is already in use`)
    this.name = 'PortBusyError'
    this.port = port
  }
}

/** Another Swarm Map already serves this machine: starting a second one would run two servers over the same data. */
class AlreadyRunningError extends Error {
  constructor(port) {
    super(`Swarm Map is already running on port ${port}`)
    this.name = 'AlreadyRunningError'
    this.port = port
  }
}

/** The operator asked for a port that is not one. */
class BadPortError extends Error {
  constructor(value) {
    super(`"${value}" is not a port number`)
    this.name = 'BadPortError'
    this.value = value
  }
}

function validPort(value) {
  // Digits only: `0x10` and `1e3` are numbers to JavaScript and typos to an operator.
  if (typeof value === 'string' ? !/^\d+$/.test(value.trim()) : typeof value !== 'number') return null
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

/**
 * Pick the port the server listens on.
 *
 * Agents are created with this port written into their `.env` (the policy
 * callback URL), so it must not drift between launches. A port that was
 * chosen before — by the operator (`pinned`) or on an earlier run (`saved`) —
 * is used as-is or refused with PortBusyError. A pinned value that is not a
 * port is refused with BadPortError instead of being dropped, because the
 * operator pins a port to match what agents already call.
 *
 * Only a first run scans upward from the default. The scan steps past a port
 * some other program holds, but not past another Swarm Map: that one owns the
 * data this one would open, so the scan stops with AlreadyRunningError.
 *
 * @param {{
 *   pinned?: unknown,
 *   saved?: unknown,
 *   isFree: (port: number) => boolean | Promise<boolean>,
 *   isSwarmMap?: (port: number) => boolean | Promise<boolean>,
 *   start?: number,
 *   width?: number,
 * }} opts
 * @returns {Promise<number>}
 */
async function choosePort({ pinned, saved, isFree, isSwarmMap, start = DEFAULT_PORT, width = PORT_SCAN_WIDTH }) {
  const asked = pinned === undefined || pinned === null ? '' : String(pinned).trim()
  if (asked && validPort(asked) === null) throw new BadPortError(asked)
  const fixed = validPort(asked || null) ?? validPort(saved)
  if (fixed !== null) {
    if (await isFree(fixed)) return fixed
    throw new PortBusyError(fixed)
  }
  for (let port = start; port <= start + width; port++) {
    if (await isFree(port)) return port
    if (isSwarmMap && (await isSwarmMap(port))) throw new AlreadyRunningError(port)
  }
  throw new PortBusyError(start)
}

/**
 * The IPv4 address in the output of `ip -4 -o addr show dev <name>`, or null.
 *
 * The bridge address is read this way rather than from os.networkInterfaces(),
 * which leaves out an interface with no carrier: `docker0` has none whenever no
 * container sits on the default bridge, which is the usual state of a host
 * whose agents all run on compose networks.
 *
 * @param {string} output
 * @returns {string | null}
 */
function parseBridgeAddress(output) {
  const match = /\binet\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?\b/.exec(String(output))
  return match ? match[1] : null
}

/**
 * The address the server binds.
 *
 * Loopback wherever agents can reach it. Docker Desktop and OrbStack forward
 * `host.docker.internal` to the host's loopback, so macOS and Windows stay on
 * 127.0.0.1 and the dashboard is never offered to the local network.
 *
 * Docker Engine on Linux has no such forwarding: containers reach the host at
 * the default bridge's address. When that bridge exists the server binds its
 * address, which containers and the host reach and which no other machine is
 * routed to by default.
 *
 * @param {string} platform
 * @param {Record<string, string | undefined>} [env]
 * @param {string | null} [bridgeAddress] the default Docker bridge's address, if any
 * @returns {string}
 */
function bindHost(platform, env = {}, bridgeAddress = null) {
  const override = (env.SWARM_MAP_DESKTOP_HOST || '').trim()
  if (override) return override
  if (platform === 'linux' && bridgeAddress) return bridgeAddress
  return '127.0.0.1'
}

/**
 * The address the shell itself uses to reach a server bound to `host`. A
 * wildcard bind is reached over loopback; a specific address only answers there.
 *
 * @param {string} host
 * @returns {string}
 */
function connectHost(host) {
  if (host === '0.0.0.0' || host === '') return '127.0.0.1'
  if (host === '::') return '[::1]'
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * Environment for the server process. Precedence, lowest first: the inherited
 * environment, the operator's env file, then the values the shell must own.
 *
 * @param {{
 *   baseEnv: Record<string, string | undefined>,
 *   fileEnv: Record<string, string>,
 *   platform: string,
 *   home: string,
 *   port: number,
 *   host: string,
 *   token: string,
 * }} opts
 * @returns {Record<string, string | undefined>}
 */
function buildServerEnv({ baseEnv, fileEnv, platform, home, port, host, token }) {
  const merged = { ...baseEnv, ...fileEnv }
  let currentPath = merged.PATH
  if (platform === 'win32') {
    // Windows names it `Path` and matches names without regard to case, so an
    // inherited `Path` beside a `PATH` from the env file would leave the child
    // with whichever the OS happened to keep. Fold them into one.
    const pathOf = (env) => {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')
      return key ? env[key] : undefined
    }
    currentPath = pathOf(fileEnv) ?? pathOf(baseEnv)
    for (const key of Object.keys(merged)) if (key.toUpperCase() === 'PATH') delete merged[key]
  }
  return {
    ...merged,
    PATH: augmentPath(currentPath, platform, home),
    NODE_ENV: 'production',
    PORT: String(port),
    HOSTNAME: host,
    [OPERATOR_TOKEN_ENV]: token,
    NEXT_TELEMETRY_DISABLED: '1',
  }
}

/** The object in a JSON file, or `{}` when the file is missing, damaged, or holds anything else. */
function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** Write through a temporary file and a rename, so a crash never leaves half a file behind. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

module.exports = {
  AlreadyRunningError,
  BadPortError,
  DEFAULT_PORT,
  OPERATOR_TOKEN_ENV,
  PortBusyError,
  augmentPath,
  bindHost,
  buildServerEnv,
  choosePort,
  connectHost,
  ensureOperatorToken,
  parseBridgeAddress,
  parseEnvFile,
  readJson,
  writeJson,
}
