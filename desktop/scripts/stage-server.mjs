#!/usr/bin/env node
// Build the Next.js server in standalone mode and stage it at
// desktop/build/server, the directory the installers ship as a resource.
//
//   node desktop/scripts/stage-server.mjs            build, then stage
//   node desktop/scripts/stage-server.mjs --no-build stage an existing build
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(desktopDir, '..')
const standalone = path.join(repoRoot, '.next', 'standalone')
const out = path.join(desktopDir, 'build', 'server')

const copy = (from, to) => fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true })

if (!process.argv.includes('--no-build')) {
  // A stale standalone tree would carry files a fresh build no longer traces.
  fs.rmSync(standalone, { recursive: true, force: true })
  execFileSync(process.execPath, [path.join(repoRoot, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, SWARM_MAP_DESKTOP: '1', NEXT_TELEMETRY_DISABLED: '1' },
  })
}

if (!fs.existsSync(path.join(standalone, 'server.js'))) {
  console.error(`No standalone server at ${standalone}. Build with SWARM_MAP_DESKTOP=1.`)
  process.exit(1)
}

// Several services read paths built at runtime, so Next traces the whole
// checkout into standalone output: sources, docs, tests, and `.git` (which on
// a CI runner holds the checkout credential). Stage by allowlist instead: the
// compiled server and its dependencies are all the runtime needs.
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
for (const name of ['server.js', 'package.json', '.next', 'node_modules']) {
  copy(path.join(standalone, name), path.join(out, name))
}

// Standalone output leaves these for the deployer to place.
copy(path.join(repoRoot, '.next', 'static'), path.join(out, '.next', 'static'))

// `public/` is served as-is, and `infra/` is read at runtime relative to the
// working directory: the artifact manifest, base package, templates, and the
// signal-cli compose files. Both are copied from git's list of tracked files,
// not from disk, so a file a developer keeps there untracked (a local skill
// config, a Python cache) never reaches an installer. `public/` is optional:
// the app serves no static files unless the repo tracks some there.
const copyTracked = (dir, { optional = false } = {}) => {
  let files
  try {
    files = execFileSync('git', ['ls-files', '-z', '--', dir], { cwd: repoRoot }).toString().split('\0').filter(Boolean)
  } catch (err) {
    console.error(`Could not list ${dir}/ with git (${err.code || err.message}). Stage from a git checkout, with git installed.`)
    process.exit(1)
  }
  if (files.length === 0) {
    if (optional) return
    console.error(`git lists no tracked files under ${dir}/. Stage from a git checkout.`)
    process.exit(1)
  }
  for (const rel of files) {
    const from = path.join(repoRoot, rel)
    if (!fs.existsSync(from)) {
      console.error(`${rel} is tracked but missing from the checkout. Restore it and stage again.`)
      process.exit(1)
    }
    const to = path.join(out, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
  }
}
copyTracked('public', { optional: true })
copyTracked('infra')

// better-sqlite3 loads its binary by platform at runtime, which tracing cannot
// follow. Ship the whole package, keeping only this platform's binaries.
const sqliteFrom = path.join(repoRoot, 'node_modules', 'better-sqlite3')
const sqliteTo = path.join(out, 'node_modules', 'better-sqlite3')
fs.rmSync(sqliteTo, { recursive: true, force: true })
copy(fs.realpathSync(sqliteFrom), sqliteTo)
const prebuilds = path.join(sqliteTo, 'prebuilds')
const kept = []
for (const name of fs.readdirSync(prebuilds)) {
  if (name.startsWith(process.platform)) kept.push(name)
  else fs.rmSync(path.join(prebuilds, name), { recursive: true, force: true })
}
if (kept.length === 0) {
  console.error(`better-sqlite3 ships no prebuilt binary for ${process.platform}.`)
  process.exit(1)
}

// The build refers to external packages through hashed aliases, links in
// `.next/node_modules` pointing at the real package. Links do not survive every
// installer format, and a Windows junction is an absolute path into the build
// machine. Replace each with a real package that re-exports its target.
const aliasDir = path.join(out, '.next', 'node_modules')
const stagedModules = path.join(out, 'node_modules')
const aliases = []
const shim = (full, name) => {
  // The link is relative to its own directory; a scoped target keeps its scope.
  const target = path
    .relative(stagedModules, path.resolve(path.dirname(full), fs.readlinkSync(full)))
    .split(path.sep)
    .join('/')
  if (target.startsWith('..') || !fs.existsSync(path.join(stagedModules, target))) {
    console.error(`Alias ${name} points at ${target}, which is not staged.`)
    process.exit(1)
  }
  const up = path.relative(full, stagedModules).split(path.sep).join('/')
  fs.rmSync(full, { recursive: true, force: true })
  fs.mkdirSync(full)
  fs.writeFileSync(path.join(full, 'package.json'), `${JSON.stringify({ name, main: 'index.js' })}\n`)
  fs.writeFileSync(path.join(full, 'index.js'), `module.exports = require(${JSON.stringify(`${up}/${target}`)})\n`)
  aliases.push(`${name} -> ${target}`)
}
const shimAll = (dir, scope = '') => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (fs.lstatSync(full).isSymbolicLink()) shim(full, `${scope}${entry.name}`)
    else if (!scope && entry.name.startsWith('@') && entry.isDirectory()) shimAll(full, `${entry.name}/`)
  }
}
if (fs.existsSync(aliasDir)) shimAll(aliasDir)
const strayLinks = []
const findLinks = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (fs.lstatSync(full).isSymbolicLink()) strayLinks.push(path.relative(out, full))
    else if (entry.isDirectory()) findLinks(full)
  }
}
// Nothing staged may be a link: besides the aliases, a root installed with pnpm
// leaves `node_modules` as links into its store, which would ship dangling.
findLinks(out)
if (strayLinks.length > 0) {
  console.error(`Links survived staging (install the repo root with \`npm ci\`): ${strayLinks.slice(0, 10).join(', ')}`)
  process.exit(1)
}

// Next copies the checkout's env files into standalone output. On a developer
// machine .env.local holds the operator token; an installer must never carry
// one. Remove every env file and every per-deployment override, then verify.
const SECRET_NAME = /^\.env($|\.)|^docker-compose\.override\.yml$/
const removed = []
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (SECRET_NAME.test(entry.name)) {
      fs.rmSync(full, { recursive: true, force: true })
      removed.push(path.relative(out, full))
    } else if (entry.isDirectory() && entry.name !== 'node_modules') {
      walk(full)
    }
  }
}
walk(out)
const leftover = []
const verify = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SECRET_NAME.test(entry.name)) leftover.push(path.relative(out, path.join(dir, entry.name)))
    else if (entry.isDirectory() && entry.name !== 'node_modules') verify(path.join(dir, entry.name))
  }
}
verify(out)
if (leftover.length > 0) {
  console.error(`Env files survived staging: ${leftover.join(', ')}`)
  process.exit(1)
}

const size = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const full = path.join(dir, e.name)
    if (e.isSymbolicLink()) return sum
    return sum + (e.isDirectory() ? size(full) : fs.statSync(full).size)
  }, 0)

console.log(`Staged ${out}`)
console.log(`  size: ${(size(out) / 1024 / 1024).toFixed(1)} MB`)
console.log(`  sqlite binaries: ${kept.join(', ')}`)
if (aliases.length > 0) console.log(`  aliases: ${aliases.join(', ')}`)
if (removed.length > 0) console.log(`  removed: ${removed.join(', ')}`)
