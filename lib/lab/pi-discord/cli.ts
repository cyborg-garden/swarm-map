// One agent in one Discord channel, or in one Colibri channel
// (config.colibri.example.json): check it, start it, stop it. `consent` and
// `revoke` get and end the grant an agent on Colibri signs in with. The
// harness is Pi unless the config names another: `"harness": "letta-code"`
// or `"harness": "opencode"`.
//
//   node lib/lab/pi-discord/cli.ts build                         once, and again after you pull
//   node lib/lab/pi-discord/cli.ts build --harness letta-code    the same, for a Letta Code agent
//   node lib/lab/pi-discord/cli.ts build --harness opencode      the same, for an OpenCode agent
//   node lib/lab/pi-discord/cli.ts dry-run  --config <file>
//   node lib/lab/pi-discord/cli.ts start    --config <file>
//   node lib/lab/pi-discord/cli.ts stop     --config <file>      the kill switch
//   node lib/lab/pi-discord/cli.ts status   --config <file>
//   node lib/lab/pi-discord/cli.ts receipts --config <file> [--last 20]
//   node lib/lab/pi-discord/cli.ts consent  --config <file> [--paste] [--replace]   Colibri: get the sign-in grant
//   node lib/lab/pi-discord/cli.ts revoke   --config <file> [--local]               Colibri: end it
//   ... consent|revoke ... --json-lines     the same, said as one JSON event to a line, for a program
//
// The config holds ids and limits (config.example.json). The bot token and
// the model key are read from two files, named by SMLAB_DISCORD_TOKEN_FILE
// and SMLAB_MODEL_KEY_FILE. See docs/lab/pi-discord.md. A Colibri grant and
// its key are kept in two more, named by SMLAB_COLIBRI_GRANT_FILE and
// SMLAB_COLIBRI_DPOP_FILE. See docs/lab/colibri.md.
import { mkdtempSync, readFileSync } from 'node:fs'
import { removeTree } from '../../safe-remove.ts'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { botsLine, channelIdsOf, channelRulesOf, chatOf, harnessLines, harnessOf, parseConfig, policyFor, reducedRoomsOf, statusLine, toolsLine, type LabConfig } from './config.ts'
import { DEFAULT_HARNESS, isLauncherHarness, LAUNCHER_HARNESSES } from './harnesses.ts'
import { startRefusal } from './surfaces.ts'
import { consentCommand, consentForProgram, DPOP_FILE_ENV, GRANT_FILE_ENV, readSurfaceStatus, refusalOf, revokeCommand, revokeEvents, surfaceStatusLines, withCode, type GrantCommand, type GrantEvent } from './colibri.ts'
import { alive, onSignal, prepareStateDir, readRun, REPO_ROOT, sealChecks, start, startStatusFor, stopRun, type Check } from './launch.ts'
import { buildImages, dockerProblems, docker, launcherImages } from './cell.ts'
import { MODEL_KEY_FILE_ENV, readSecretFile, SEARCH_KEY_FILE_ENV, secretFileProblem, TOKEN_FILE_ENV } from './secrets.ts'
import { monthOf } from '../../door/spend-ledger.ts'
import type { Receipt } from '../../door/receipts.ts'

const [command, ...rest] = process.argv.slice(2)
const flag = (name: string): string | undefined => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined }
const say = (line: string): void => { console.log(line) }
const fail = (line: string, code = 1): never => { console.error(line); process.exit(code) }

function loadConfig(): LabConfig {
  const file = flag('config')
  if (!file) return fail('usage: cli.ts build | dry-run|start|stop|status|receipts --config <file> [--state <folder>]', 2)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path.resolve(file), 'utf8')) } catch { return fail(`config: ${file} is not there or is not JSON`) }
  const { config, errors } = parseConfig(raw, { colibri: true })
  if (!config) return fail(['config: refused', ...errors.map((e) => `  ${e}`)].join('\n'))
  return config
}
/** Where the run's state folder is, or would be. Nothing is made. */
const stateDirPath = (config: LabConfig): string => path.resolve(flag('state') ?? process.env.SMLAB_STATE_DIR ?? path.join(os.homedir(), '.swarm-map-lab', config.agentId))
const stateDirFor = (config: LabConfig): string => prepareStateDir(stateDirPath(config))
const mark = (c: Check): string => `  ${c.pass ? 'pass' : 'FAIL'}  ${c.id.padEnd(4)} ${c.title}${c.pass ? '' : `\n          ${c.detail}`}`

async function dryRun(): Promise<void> {
  const config = loadConfig()
  const policy = policyFor(config)
  const chat = chatOf(config)
  const harness = harnessOf(config)
  say('config')
  for (const line of harnessLines(config)) say(line)
  const channels = channelIdsOf(config)
  say(`  ok    agent ${config.agentId}: ${'colibri' in config ? 'one Colibri channel' : `one server, ${channels.length === 1 ? 'one channel' : `${channels.length} channels, each a conversation of its own`}`}${chat.mentionRequired ? ', answers only when mentioned' : ', answers without a mention'}`)
  for (const id of channels.slice(1)) {
    const r = channelRulesOf(config, id)
    const tools = r.tools === 'inherit' ? 'the same tools' : r.tools === 'web-only' ? 'the web only' : 'no tools'
    say(`  ok    also channel ${id}: ${chat.anyone ? 'hears anyone' : r.anyoneInChannel ? 'hears anyone, only when mentioned' : 'hears the same people'}, ${tools}`)
  }
  const reducedRooms = reducedRoomsOf(config)
  if (reducedRooms.length > 0) {
    say(`  ok    two cells: the agent's own, and a second with no shell or file tools for ${reducedRooms.length === 1 ? 'the channel' : `the ${reducedRooms.length} channels`} with fewer tools (${reducedRooms.join(', ')}). Each is sent only its own channels' messages`)
  }
  const tools = toolsLine(config)
  say(`  ok    it introduces itself as "${config.persona.name}", and is told ${tools === 'tools: none' ? 'it has no tools' : 'which tools it has'}`)
  say(`  ok    persona: ${config.persona.document ? `a document of ${Buffer.byteLength(config.persona.document)} bytes, before what the rules say it can do` : 'its name and one line'}; notes for each room: ${config.memory?.notes ? 'on, kept by the door in the state folder' : 'off'}${config.tools?.keepScratch ? '; the scratch folder is kept across a stop' : ''}`)
  say(`  ok    heard: ${chat.admins.length} admin(s), ${chat.allowedUsers.length} other people, ${chat.allowedRoles.length} role(s)${chat.anyone ? ', and anyone in the channel' : ''}`)
  say(`  ${chat.bots === 'mentions' && chat.allowedBots.length === 0 ? 'note' : 'ok  '}  ${botsLine(config)}`)
  say(`  ${tools === 'tools: none' ? 'ok  ' : 'note'}  direct messages: refused; ${tools}`)
  if ('discord' in config) say(config.discord.readAllMessages
    ? '  note  this config asks Discord for the Message Content intent. Switch it ON for the bot in the Developer Portal, or the start is refused. The dry run connects to nothing, so it cannot check'
    : '  ok    the Message Content intent is not asked for, so its switch in the Developer Portal does not matter')
  say(statusLine(config))
  say(`  ok    budget $${config.budget.monthlyUsd} a month, then model calls are refused; model ${config.model.id}`)
  if (config.model.usdPerMTokIn === 0 && config.model.usdPerMTokOut === 0) say('  note  both prices are 0, so the budget can never be reached')
  say(`  ok    policy ${policy.hash.slice(0, 12)}`)

  const onColibri = 'colibri' in config
  say(`secrets (the files are checked, not opened to ${onColibri ? 'Colibri' : 'Discord'} or the model)`)
  // The search key is needed only when the config switches search on. An agent on Colibri signs in with a grant and its key, not a bot token.
  const secretNames = [...(onColibri ? [GRANT_FILE_ENV, DPOP_FILE_ENV] : [TOKEN_FILE_ENV]), MODEL_KEY_FILE_ENV, ...(config.tools?.web?.search === true ? [SEARCH_KEY_FILE_ENV] : [])]
  const missing = secretNames.map((name) => secretFileProblem(name, process.env, REPO_ROOT)).filter((p): p is string => p !== undefined)
  for (const name of secretNames) {
    const problem = secretFileProblem(name, process.env, REPO_ROOT)
    say(problem ? `  FAIL  ${problem}` : `  ok    ${name}: a file only you can read, outside the repo`)
  }
  // Whether the stored grant is one this config signs in with. The server is not asked.
  const grantUnfit = onColibri && missing.length === 0 ? startRefusal(config) : undefined
  if (grantUnfit) { missing.push(grantUnfit.message); say(`  FAIL  ${withCode(grantUnfit.message, grantUnfit.code)}`) }

  say('docker')
  const dockerIssues = dockerProblems(launcherImages(harness), harness)
  for (const p of dockerIssues) say(`  FAIL  ${p}`)
  let checks: Check[] = []
  let secondChecks: Check[] = []
  if (dockerIssues.length === 0) {
    say('  ok    this machine\'s Docker, both lab images built')
    say('containment (the real cell is started, probed from inside and watched from outside, then removed)')
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'smlab-dry-'))
    try {
      checks = await sealChecks({ model: config.model.id, workDir, log: () => {}, harness })
      for (const c of checks) say(mark(c))
      // The second cell is checked the same way, as it would be started: with the web, search and notes only.
      if (reducedRooms.length > 0) {
        say('containment, second cell (for the channels with fewer tools: no shell or file tools)')
        secondChecks = await sealChecks({ model: config.model.id, workDir, log: () => {}, harness, role: 'reduced' })
        for (const c of secondChecks) say(mark(c))
      }
    } finally { removeTree(workDir, { within: os.tmpdir() }) }
  }
  const sealed = dockerIssues.length === 0 && checks.length > 0 && checks.every((c) => c.pass)
    && (reducedRooms.length === 0 || (secondChecks.length > 0 && secondChecks.every((c) => c.pass)))
  say('')
  say(onColibri ? 'Nothing was connected: no sign-in was made on Colibri, the room was not read, and no model was called.' : 'Nothing was connected: no Discord connection was opened and no model was called.')
  if (!sealed) fail('RESULT: not ready. The cell is not shown to be sealed.')
  if (missing.length > 0) fail('RESULT: the cell is sealed, but the secret files are not in place yet.', 3)
  say(onColibri ? 'RESULT: ready to start. Who can be heard in the room is checked at the start, once it has been read.' : 'RESULT: ready to start.')
}

async function run(): Promise<void> {
  const config = loadConfig()
  // What this machine holds for the surface, looked at before a folder is made: for Colibri, the grant and its key.
  // A refusal of a Colibri start ends with its word, `code=<word>`, for a program that reads the line.
  // The status file is this start's from here on: what the start before left is forgotten, and a refusal that
  // comes before the state folder is made is written to one that is already there. None is made for it, and
  // a folder that would be refused as a state folder (inside the repo, a link) has nothing in it touched.
  const status = startStatusFor(config, stateDirPath(config))
  status.begin()
  const unfit = startRefusal(config)
  if (unfit !== undefined) { status.refused(unfit); fail(withCode(`start: ${unfit.message}`, unfit.code)) }
  const stateDir = stateDirFor(config)
  const secrets: { discordToken: string; modelKey: string; searchKey?: string } = { discordToken: '', modelKey: '' }
  try {
    // An agent on Colibri has no bot token. Its grant is read at the start, from its own file.
    if (!('colibri' in config)) secrets.discordToken = readSecretFile(TOKEN_FILE_ENV, process.env, REPO_ROOT)
    secrets.modelKey = readSecretFile(MODEL_KEY_FILE_ENV, process.env, REPO_ROOT)
    if (config.tools?.web?.search === true) secrets.searchKey = readSecretFile(SEARCH_KEY_FILE_ENV, process.env, REPO_ROOT)
  } catch (err) { status.refused(err); fail(`secrets: ${(err as Error).message}`) }
  // Belt and braces: whatever a line says, the two secrets are never printed.
  const log = (line: string): void => {
    let out = line
    for (const s of Object.values(secrets)) if (s !== '') out = out.split(s).join('[redacted]')
    say(`${new Date().toISOString()} ${out}`)
  }
  let running: Awaited<ReturnType<typeof start>> | undefined
  // A Colibri start holds the grant's lock and may be in the middle of a sign-in, which spends the grant. A signal
  // that comes then takes down what there is, keeps the grant the sign-in brings, and ends as a start that failed.
  let halt: (() => Promise<void>) | undefined
  let stopping = false
  const stop = async (code: number): Promise<void> => {
    if (stopping) return
    stopping = true
    const plan = onSignal({ colibri: 'colibri' in config, running: running !== undefined, canHalt: halt !== undefined, code })
    if (plan.halt) await halt?.()
    await running?.stop()
    process.exit(plan.code)
  }
  process.on('SIGINT', () => { void stop(0) })
  process.on('SIGTERM', () => { void stop(0) })
  try {
    running = await start({ config, secrets, stateDir, log, onFatal: (why) => { log(`${why}. Stopping.`); void stop(1) }, ...('colibri' in config ? { starting: (h: () => Promise<void>) => { halt = h } } : {}) })
  } catch (err) {
    const line = `start: ${[secrets.discordToken, secrets.modelKey, secrets.searchKey ?? ''].filter((s) => s.length >= 8).reduce((m, s) => m.split(s).join('[redacted]'), (err as Error).message)}`
    const code = refusalOf(err)
    fail(code ? withCode(line, code) : line)
  }
  log(`receipts: ${path.join(stateDir, 'receipts.jsonl')}`)
  log('to stop: run this command again with `stop`, or press Ctrl-C here')
}

async function status(): Promise<void> {
  const config = loadConfig()
  const stateDir = stateDirFor(config)
  const r = readRun(stateDir)
  if (!r) { say('not running: no run is recorded'); return }
  say(`door: pid ${r.pid} ${alive(r.pid) ? 'running' : 'NOT running'}, started ${r.startedAt}, policy ${r.policyHash.slice(0, 12)}`)
  const containersOf = (project: string): string => docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}} {{.State}}']).out.trim().split('\n').join(', ') || 'no containers'
  say(`cell: ${containersOf(r.project)}`)
  // The second cell, for the channels with fewer tools, when the run has one.
  if (typeof r.reducedProject === 'string') say(`second cell (no shell or file tools): ${containersOf(r.reducedProject)}`)
  // What the connector knows of the room, as the door last wrote it down.
  if ('colibri' in config) for (const line of surfaceStatusLines(readSurfaceStatus(stateDir))) say(line)
  try {
    const ledger = JSON.parse(readFileSync(path.join(stateDir, 'spend.json'), 'utf8')) as { months: Record<string, number> }
    say(`spent this month: $${(ledger.months[monthOf(new Date())] ?? 0).toFixed(4)} of $${config.budget.monthlyUsd}`)
  } catch { say('spent this month: nothing recorded yet') }
}

function receipts(): void {
  const config = loadConfig()
  const file = path.join(stateDirFor(config), 'receipts.jsonl')
  let lines: string[]
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { say('no receipts yet'); return }
  for (const line of lines.slice(-(Number(flag('last')) || 20))) {
    const r = JSON.parse(line) as Receipt
    const where = [r.event.room && `room ${r.event.room}`, r.event.sender && `from ${r.event.sender}`, r.event.messageId && `msg ${r.event.messageId}`].filter(Boolean).join(' ')
    say(`${r.ts}  ${r.event.kind.padEnd(8)} ${r.verdict.padEnd(7)} ${r.rule.padEnd(18)} ${r.why}${r.note ? ` (${r.note})` : ''}${where ? `  [${where}]` : ''}`)
  }
}

/** What the two grant commands are given: the config's `colibri` block, and nothing that allows a server on this machine. */
function grantCommand(name: string): GrantCommand {
  const config = loadConfig()
  if (!('colibri' in config)) return fail(`${name}: this config is not for a Colibri channel`)
  return { colibri: config.colibri, env: process.env, repoRoot: REPO_ROOT, say }
}

// For a program (`--json-lines`): events on stdout, one JSON object to a line, and nothing else there.
const jsonLines = rest.includes('--json-lines')
const emit = (event: GrantEvent): void => { say(JSON.stringify(event)) }

/** `consent --json-lines`: see `consentForProgram`. It ends with code 0 only when the grant was stored. */
async function consentJsonLines(): Promise<never> {
  if (rest.includes('--paste')) fail('consent: --json-lines takes the answer on this machine, and no --paste', 2)
  const { say: _say, ...o } = grantCommand('consent')
  void _say
  const stored = await consentForProgram({ ...o, replace: rest.includes('--replace'), emit, said: (line) => console.error(`consent: ${line}`) })
  return process.exit(stored ? 0 : 1)
}

async function consent(): Promise<void> {
  if (jsonLines) await consentJsonLines()
  const o = grantCommand('consent')
  // On a machine with no browser, the address the browser ends on is read here instead of listened for.
  const paste = !rest.includes('--paste') ? undefined : async (signal: AbortSignal): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try { return await rl.question('> ', { signal }) } finally { rl.close() }
  }
  try { await consentCommand({ ...o, paste, replace: rest.includes('--replace') }) } catch (err) { fail(`consent: ${(err as Error).message}`) }
}

async function revoke(): Promise<void> {
  if (jsonLines) {
    const { say: _say, ...o } = grantCommand('revoke')
    void _say
    process.exit(await revokeEvents({ ...o, local: rest.includes('--local'), emit, said: (line) => console.error(`revoke: ${line}`) }) ? 0 : 1)
  }
  try { await revokeCommand({ ...grantCommand('revoke'), local: rest.includes('--local') }) } catch (err) { fail(`revoke: ${(err as Error).message}`) }
}

switch (command) {
  case 'build': {
    const harness = flag('harness') ?? DEFAULT_HARNESS
    if (!isLauncherHarness(harness)) fail(`build: --harness must be one of ${LAUNCHER_HARNESSES.join(', ')}`, 2)
    else process.exit(buildImages(harness) ? 0 : 1)
    break
  }
  case 'dry-run': await dryRun(); process.exit(0); break
  case 'start': await run(); break
  case 'stop': process.exit(await stopRun(stateDirFor(loadConfig()), say) ? 0 : 1); break
  case 'status': await status(); break
  case 'receipts': receipts(); break
  case 'consent': await consent(); process.exit(0); break
  case 'revoke': await revoke(); process.exit(0); break
  default: fail('usage: cli.ts build [--harness <name>] | dry-run|start|stop|status|receipts --config <file> [--state <folder>] | consent [--paste] [--replace] | revoke [--local] --config <file>', 2)
}
