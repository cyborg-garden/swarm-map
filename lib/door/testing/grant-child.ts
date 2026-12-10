// Tests only. The launcher's `consent --json-lines` and `revoke --json-lines`,
// run as a process of their own against a sign-in server on this machine.
//
// The launcher's command line takes no server on this machine and no plain
// http, and no setting of it allows one. This file is the same code with that
// one allowance made (`allowLoopbackHttp`), so that a test can run the
// commands as a child and say yes at a fake consent page. It reads the config
// as the command line does. The directory of the fake server and how long to
// wait for the answer come from two variables only this file reads.
//
//   node lib/door/testing/grant-child.ts consent|revoke --config <file> [--local]
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { consentForProgram, revokeEvents, type GrantEvent } from '../../lab/pi-discord/colibri.ts'
import { parseConfig } from '../../lab/pi-discord/config.ts'

const [command, ...rest] = process.argv.slice(2)
const file = rest[rest.indexOf('--config') + 1]
const { config } = parseConfig(JSON.parse(readFileSync(path.resolve(file), 'utf8')), { colibri: true })
if (!config || !('colibri' in config)) { console.error('grant-child: not a Colibri config'); process.exit(2) }

const plcUrl = process.env.TEST_PLC_URL
if (!plcUrl || !/^http:\/\/127\.0\.0\.1:\d+$/.test(plcUrl)) { console.error('grant-child: TEST_PLC_URL must name a server on 127.0.0.1'); process.exit(2) }
const waitMs = Number(process.env.TEST_WAIT_MS) || undefined
const o = {
  colibri: { ...config.colibri, plcUrl }, env: process.env, repoRoot: path.resolve(import.meta.dirname, '..', '..', '..'),
  net: { allowLoopbackHttp: true, ...(waitMs ? { waitMs } : {}) },
  emit: (event: GrantEvent): void => { console.log(JSON.stringify(event)) },
  said: (line: string): void => { console.error(`${command}: ${line}`) },
}
if (command === 'consent') process.exit(await consentForProgram(o) ? 0 : 1)
else if (command === 'revoke') process.exit(await revokeEvents({ ...o, local: rest.includes('--local') }) ? 0 : 1)
else { console.error('grant-child: consent or revoke'); process.exit(2) }
