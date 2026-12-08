// Swarm Map desktop shell.
//
// The app is the same Next.js server a headless install runs, started as a
// child process, with one window pointed at it. Nothing about the server is
// desktop-specific: this file chooses its port, gives it a PATH that can find
// Docker, owns the operator token, and signs the window in.
'use strict'

const { app, BrowserWindow, dialog, shell, session, utilityProcess } = require('electron')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const {
  PortBusyError,
  bindHost,
  buildServerEnv,
  choosePort,
  ensureOperatorToken,
  parseEnvFile,
  readJson,
  writeJson,
} = require('./lib/runtime.cjs')

const STARTUP_TIMEOUT_MS = 90_000
const LOG_ROTATE_BYTES = 5 * 1024 * 1024

// Smoke mode starts the server, proves the packaged pieces work, and exits
// without opening a window. CI runs it against the built app on every OS.
const SMOKE = process.env.SWARM_MAP_DESKTOP_SMOKE === '1'
if (process.env.SWARM_MAP_DESKTOP_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.SWARM_MAP_DESKTOP_USER_DATA))
}

let serverProcess = null
let mainWindow = null
let quitting = false

/** The staged server: inside the app's resources when installed, `build/` in a checkout. */
function serverDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'server') : path.join(__dirname, 'build', 'server')
}

function isPortFree(host) {
  return (port) =>
    new Promise((resolve) => {
      const probe = net.createServer()
      probe.once('error', () => resolve(false))
      probe.once('listening', () => probe.close(() => resolve(true)))
      probe.listen(port, host)
    })
}

function openLog(userData) {
  const dir = path.join(userData, 'logs')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'server.log')
  try {
    if (fs.statSync(file).size > LOG_ROTATE_BYTES) fs.renameSync(file, `${file}.1`)
  } catch {
    // No log yet.
  }
  return { file, stream: fs.createWriteStream(file, { flags: 'a' }) }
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
  throw new Error('The server did not start in time.')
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
  const Database = require(path.join(dir, 'node_modules', 'better-sqlite3'))
  const db = new Database(':memory:')
  const { v } = db.prepare('select sqlite_version() as v').get()
  db.close()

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
  const origin = new URL(base).origin
  const isOurs = (url) => {
    try {
      return new URL(url).origin === origin
    } catch {
      return false
    }
  }
  const openOutside = (url) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
  }
  // The window only ever shows the dashboard. Anything else goes to the
  // system browser instead of loading inside a window that holds the session.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isOurs(url)) return { action: 'allow' }
    openOutside(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isOurs(url)) return
    event.preventDefault()
    openOutside(url)
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.loadURL(base)
}

function fail(title, detail) {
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

  const host = bindHost(process.platform, merged)
  let port
  try {
    port = await choosePort({ pinned: merged.SWARM_MAP_DESKTOP_PORT, saved: settings.port, isFree: isPortFree(host) })
  } catch (err) {
    if (err instanceof PortBusyError) {
      return fail(
        'Swarm Map cannot start',
        `Port ${err.port} is already in use. Swarm Map keeps the same port between launches because ` +
          `agents are configured to call back on it.\n\nIf another copy of Swarm Map is running, stop it and try again.`,
      )
    }
    throw err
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
  log.stream.write(`\n--- ${new Date().toISOString()} starting on ${host}:${port} ---\n`)
  serverProcess = utilityProcess.fork(entry, [], {
    cwd: dir,
    env,
    stdio: 'pipe',
    serviceName: 'Swarm Map Server',
  })
  serverProcess.stdout?.on('data', (chunk) => log.stream.write(chunk))
  serverProcess.stderr?.on('data', (chunk) => log.stream.write(chunk))
  serverProcess.once('exit', (code) => {
    serverProcess = null
    if (quitting) return
    fail('Swarm Map stopped', `The server exited (code ${code}). The log is at:\n${log.file}`)
  })

  const base = `http://127.0.0.1:${port}`
  try {
    await waitForServer(base, () => serverProcess !== null)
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
