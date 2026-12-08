// Swarm Map desktop shell.
//
// The app is the same Next.js server a headless install runs, started as a
// child process, with one window pointed at it. Nothing about the server is
// desktop-specific: this file chooses its port, gives it a PATH that can find
// Docker, owns the operator token, and signs the window in.
'use strict'

const { app, BrowserWindow, dialog, shell, session, utilityProcess } = require('electron')
const { execFileSync } = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const {
  AlreadyRunningError,
  BadPortError,
  PortBusyError,
  bindHost,
  buildServerEnv,
  choosePort,
  connectHost,
  ensureOperatorToken,
  parseBridgeAddress,
  parseEnvFile,
  readJson,
  writeJson,
} = require('./lib/runtime.cjs')

const STARTUP_TIMEOUT_MS = 90_000
const LOG_ROTATE_BYTES = 5 * 1024 * 1024
// The health route runs two Docker commands with 5 s each before it answers.
const HEALTH_TIMEOUT_MS = 12_000

// Smoke mode starts the server, proves the packaged pieces work, and exits
// without opening a window. CI runs it against the built app on every OS.
const SMOKE = process.env.SWARM_MAP_DESKTOP_SMOKE === '1'
if (process.env.SWARM_MAP_DESKTOP_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.SWARM_MAP_DESKTOP_USER_DATA))
}

let serverProcess = null
let mainWindow = null
let quitting = false
let failed = false

/** The staged server: inside the app's resources when installed, `build/` in a checkout. */
function serverDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'server') : path.join(__dirname, 'build', 'server')
}

/**
 * A port is free when nothing answers on the address the server will use and
 * that address can be bound. Binding alone is not enough: macOS lets a loopback
 * bind succeed beside a wildcard listener, which is exactly how a server
 * install (`next start` on every interface) holds the port. Without the
 * connect check the app would start a second server over the same data.
 *
 * A bind that fails for any reason other than the port being taken is a bad
 * address, and is reported as that instead of as a busy port.
 */
function isPortFree(host) {
  const target = connectHost(host).replace(/^\[|\]$/g, '')
  const answers = (port) =>
    new Promise((resolve) => {
      const socket = net.connect({ port, host: target })
      const done = (value) => {
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(300, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })
  const binds = (port) =>
    new Promise((resolve, reject) => {
      const probe = net.createServer()
      probe.once('error', (err) => {
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') return resolve(false)
        reject(new Error(`Cannot listen on ${host}: ${err.code || err.message}. Check SWARM_MAP_DESKTOP_HOST.`))
      })
      probe.once('listening', () => probe.close(() => resolve(true)))
      probe.listen(port, host)
    })
  return async (port) => !(await answers(port)) && binds(port)
}

/**
 * Whether the thing holding a port is a Swarm Map server: its public health
 * route answers with the shape only that route has. It runs before any window
 * exists, once per busy port of a first run, and waits as long as that route
 * can take: a Swarm Map whose Docker engine hangs is still a Swarm Map.
 */
function isSwarmMapOn(host) {
  const base = `http://${connectHost(host)}`
  return async (port) => {
    try {
      const res = await fetch(`${base}:${port}/api/health/docker`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
      const body = await res.json()
      return typeof body?.available === 'boolean'
    } catch {
      return false
    }
  }
}

/** The default Docker bridge's address on Linux, or null. */
function dockerBridgeAddress(env) {
  if (process.platform !== 'linux') return null
  try {
    // A desktop session's PATH often leaves out the sbin directories `ip` lives in.
    const PATH = [env.PATH, '/usr/sbin', '/sbin', '/usr/bin', '/bin'].filter(Boolean).join(':')
    const out = execFileSync('ip', ['-4', '-o', 'addr', 'show', 'dev', 'docker0'], {
      env: { ...env, PATH },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    })
    return parseBridgeAddress(out.toString())
  } catch {
    return null
  }
}

/**
 * The server log: one file plus one older generation, each capped near
 * LOG_ROTATE_BYTES, checked at launch and as output arrives so an app left
 * open for weeks cannot fill the disk.
 */
function openLog(userData) {
  const dir = path.join(userData, 'logs')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'server.log')
  let stream = null
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    // No log yet.
  }
  const open = () => {
    if (size > LOG_ROTATE_BYTES) {
      stream?.end()
      try {
        fs.renameSync(file, `${file}.1`)
      } catch {
        // Still held open (Windows): keep appending and try again a cap later.
      }
      size = 0
    }
    stream = fs.createWriteStream(file, { flags: 'a', mode: 0o600 })
    // A full disk or a vanished directory must not take the app down with it.
    stream.on('error', () => {})
  }
  open()
  return {
    file,
    write(chunk) {
      if (size > LOG_ROTATE_BYTES) open()
      size += Buffer.byteLength(chunk)
      stream.write(chunk)
    },
  }
}

async function waitForServer(base, isAlive) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error('The server stopped while starting.')
    try {
      // Any HTTP answer means the server is listening; this path is public.
      await fetch(`${base}/api/health/docker`, { signal: AbortSignal.timeout(3000) })
      return
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  // On macOS the server waits, silent, for as long as a folder access question
  // stays unanswered.
  const hint =
    process.platform === 'darwin'
      ? ' If macOS asked whether Swarm Map may access a folder, choose Allow and open Swarm Map again.'
      : ''
  throw new Error(`The server did not start in time.${hint}`)
}

/**
 * Sign the window in: exchange the operator token for the session cookie and
 * put that cookie in the window's session, so the operator never has to find
 * and paste a token to use an app on their own machine.
 */
async function signIn(base, token) {
  const cookies = []
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  if (!res.ok) throw new Error(`Sign-in failed (HTTP ${res.status}).`)
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';')
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    cookies.push(pair.trim())
    await session.defaultSession.cookies.set({
      url: base,
      name: pair.slice(0, eq).trim(),
      value: pair.slice(eq + 1).trim(),
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
    })
  }
  if (cookies.length === 0) throw new Error('Sign-in returned no session.')
  return cookies.join('; ')
}

/**
 * The checks that only a packaged app can fail: the staged SQLite binary loads
 * under this Electron on this OS, the auth gate is closed without the session,
 * and the session the shell obtained opens it, from the window as well.
 */
async function smoke(base, dir, cookie) {
  // Load SQLite the way the server does: through each alias the build left in
  // `.next/node_modules`, so a link that did not survive packaging fails here.
  const aliasDir = path.join(dir, '.next', 'node_modules')
  const aliases = fs.readdirSync(aliasDir).filter((name) => name.startsWith('better-sqlite3'))
  if (aliases.length === 0) throw new Error(`No better-sqlite3 alias in ${aliasDir}.`)
  let v
  for (const name of aliases) {
    const Database = require(path.join(aliasDir, name))
    const db = new Database(':memory:')
    v = db.prepare('select sqlite_version() as v').get().v
    db.close()
  }

  const anonymous = await fetch(`${base}/api/settings`)
  if (anonymous.status !== 401) throw new Error(`Expected 401 without a session, got ${anonymous.status}.`)
  const signedIn = await fetch(`${base}/api/settings`, { headers: { cookie } })
  if (signedIn.status !== 200) throw new Error(`Expected 200 with a session, got ${signedIn.status}.`)
  // The window's own session, not the cookie header above: a hidden window
  // loads the dashboard and calls a gated route the way the real one does.
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } })
  try {
    await win.loadURL(base)
    const status = await win.webContents.executeJavaScript(`fetch('/api/settings').then((r) => r.status)`)
    if (status !== 200) throw new Error(`Expected the window's session to be signed in, got ${status}.`)
  } finally {
    win.destroy()
  }
  console.log(`SMOKE OK electron=${process.versions.electron} sqlite=${v} platform=${process.platform}-${process.arch}`)
}

/**
 * The dashboard is the only thing these windows show. Every web contents the
 * app ever creates gets the same rules: it stays on the dashboard's origin,
 * other links go to the system browser, it opens no child windows, and it is
 * granted no device or browser permission beyond writing to the clipboard.
 */
function lockDown(origin) {
  const isOurs = (url) => {
    try {
      return new URL(url).origin === origin
    } catch {
      return false
    }
  }
  const openOutside = (url) => {
    if (/^https?:\/\//i.test(url) && !isOurs(url)) shell.openExternal(url).catch(() => {})
  }
  app.on('web-contents-created', (_event, contents) => {
    const guard = (event, url) => {
      if (isOurs(url)) return
      event.preventDefault()
      openOutside(url)
    }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    contents.setWindowOpenHandler(({ url }) => {
      if (isOurs(url)) contents.loadURL(url).catch(() => {})
      else openOutside(url)
      return { action: 'deny' }
    })
  })
  const allowed = (permission, requestingUrl) => permission === 'clipboard-sanitized-write' && isOurs(requestingUrl)
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowed(permission, details.requestingUrl || contents?.getURL() || '')),
  )
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    allowed(permission, requestingOrigin),
  )
}

function createWindow(base) {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    title: 'Swarm Map',
    backgroundColor: '#111111',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.loadURL(base).catch((err) => {
    // A navigation that replaces this load aborts it, which is not a failure.
    if (err.code === 'ERR_ABORTED') return
    fail('Swarm Map could not open its window', `${err.message}\n\nThe server is at ${base}.`)
  })
}

/**
 * The window must reach the server directly. Chromium skips a configured proxy
 * for loopback only, and on Linux the server sits on the Docker bridge address:
 * through a proxy the window would come up blank and hand the proxy its session
 * cookie. When this session would send the dashboard's address to a proxy, it
 * stops using one.
 */
async function reachDirectly(base) {
  let route = 'DIRECT'
  try {
    route = await session.defaultSession.resolveProxy(base)
  } catch {
    // The lookup itself failed, so no proxy is known: load as the session stands.
  }
  // A failure to go direct is not swallowed: the window must not load through a proxy.
  if (route.trim().toUpperCase() !== 'DIRECT') await session.defaultSession.setProxy({ mode: 'direct' })
}

function fail(title, detail) {
  // One failure, one report: a server that dies while starting trips both the
  // exit handler and the startup wait.
  if (failed) return
  failed = true
  if (SMOKE) {
    console.error(`SMOKE FAILED: ${title}\n${detail}`)
    quitting = true
    serverProcess?.kill()
    app.exit(1)
    return
  }
  dialog.showErrorBox(title, detail)
  app.quit()
}

async function start() {
  const userData = app.getPath('userData')
  const settingsFile = path.join(userData, 'desktop.json')
  const settings = readJson(settingsFile)

  // Optional operator overrides (HERMES_DIR, DATA_DIR, ARTIFACT_GIT_TOKEN, ...):
  // the installed app has no checkout to keep a .env in.
  let fileEnv = {}
  try {
    fileEnv = parseEnvFile(fs.readFileSync(path.join(userData, 'swarm-map.env'), 'utf8'))
  } catch {
    // No env file: defaults apply.
  }
  const merged = { ...process.env, ...fileEnv }

  const dir = serverDir()
  const entry = path.join(dir, 'server.js')
  if (!fs.existsSync(entry)) {
    return fail('Swarm Map is incomplete', `The server is missing from this build:\n${entry}`)
  }

  const host = bindHost(process.platform, merged, dockerBridgeAddress(merged))
  let port
  try {
    port = await choosePort({
      pinned: merged.SWARM_MAP_DESKTOP_PORT,
      saved: settings.port,
      isFree: isPortFree(host),
      isSwarmMap: isSwarmMapOn(host),
    })
  } catch (err) {
    if (err instanceof PortBusyError) {
      return fail(
        'Swarm Map cannot start',
        `Port ${err.port} is already in use, or this account may not listen on it. Swarm Map keeps the same ` +
          `port between launches because agents are configured to call back on it.\n\n` +
          `If another copy of Swarm Map is running, stop it and try again.`,
      )
    }
    if (err instanceof AlreadyRunningError) {
      return fail(
        'Swarm Map is already running',
        `Another Swarm Map answers on port ${err.port}. Two copies would both work on the same agents and data, ` +
          `so this one will not start.\n\nTo use the desktop app instead, stop the other copy, then set ` +
          `SWARM_MAP_DESKTOP_PORT=${err.port} so existing agents can still call back.`,
      )
    }
    if (err instanceof BadPortError) {
      return fail(
        'Swarm Map cannot start',
        `SWARM_MAP_DESKTOP_PORT is set to "${err.value}", which is not a port number.`,
      )
    }
    return fail('Swarm Map cannot start', err.message)
  }
  if (settings.port !== port) writeJson(settingsFile, { ...settings, port })

  const token = ensureOperatorToken(path.join(userData, 'operator-token'), merged)
  const env = buildServerEnv({
    baseEnv: process.env,
    fileEnv,
    platform: process.platform,
    home: os.homedir(),
    port,
    host,
    token,
  })

  const log = openLog(userData)
  log.write(`\n--- ${new Date().toISOString()} starting on ${host}:${port} ---\n`)
  serverProcess = utilityProcess.fork(entry, [], {
    cwd: dir,
    env,
    stdio: 'pipe',
    serviceName: 'Swarm Map Server',
  })
  serverProcess.stdout?.on('data', (chunk) => log.write(chunk))
  serverProcess.stderr?.on('data', (chunk) => log.write(chunk))
  serverProcess.once('exit', (code) => {
    serverProcess = null
    if (quitting) return
    fail('Swarm Map stopped', `The server exited (code ${code}). The log is at:\n${log.file}`)
  })

  const base = `http://${connectHost(host)}:${port}`
  lockDown(new URL(base).origin)
  try {
    await waitForServer(base, () => serverProcess !== null)
    await reachDirectly(base)
    const cookie = await signIn(base, token)
    if (SMOKE) {
      await smoke(base, dir, cookie)
      return app.quit()
    }
  } catch (err) {
    if (quitting) return
    return fail('Swarm Map could not start', `${err.message}\n\nThe log is at:\n${log.file}`)
  }
  createWindow(base)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  app.on('before-quit', () => {
    quitting = true
    serverProcess?.kill()
  })
  // The server is the app: with the window gone there is nothing left to show,
  // so quit on every platform instead of idling in the macOS dock.
  app.on('window-all-closed', () => app.quit())
  if (SMOKE) app.dock?.hide()
  app.whenReady().then(start).catch((err) => fail('Swarm Map could not start', String(err?.stack || err)))
}
