/**
 * Why a save of an agent on Colibri was refused, in the page's own words.
 *
 * A refused save answers with the parser's lines: the name of a setting, a
 * colon, and a sentence in the launcher's words. The page shows neither the
 * name nor that sentence. It reads the name only, and says which field it is
 * about, where that field is, and what the field needs, in one short sentence
 * of its own. A name it does not know is said by one general sentence that
 * names nothing.
 */

/** Where on the page a field is: on the page itself, in a part under "More", or nowhere (the page has no field for it). */
export type SaveArea = 'page' | 'Model and budget' | 'Who else it hears' | 'Persona' | 'Tools' | null

export interface SaveProblem {
  /** The label of the field, as the page shows it. */
  field: string
  area: SaveArea
  /** What is wrong, or what the field needs, in one short sentence. */
  say: string
}

/** What is said of a line whose setting the page does not know. It names no setting. */
export const UNKNOWN_SAVE_PROBLEM: SaveProblem = {
  field: 'A setting this page has no field for', area: null,
  say: 'Something in the settings was not taken, and this page cannot say what. Nothing was saved.',
}

const ACCOUNT_LIST = 'needs to be an account id, and each only once.'
const ON_OR_OFF = 'It needs to be on or off.'
const NO_FIELD = 'This page has no field for it.'

/**
 * A sentence for each setting the parser can name for an agent on Colibri, by the setting's name
 * with any place in a list taken out. A name with more parts is looked up by its longest beginning
 * that is here, so `tools.mode.shell` is said as `tools.mode`.
 */
const SAVE_PROBLEMS: Record<string, SaveProblem> = {
  'colibri.did': { field: 'Bot account', area: 'page', say: 'The bot account needs to be an account id.' },
  'colibri.space': { field: 'Channel', area: 'page', say: 'The channel needs to be a channel reference.' },
  'colibri.adminDids': { field: 'Who can approve', area: 'page', say: 'It needs at least one account id, each only once, and none of them the bot account or a named bot.' },
  'colibri.allowedDids': { field: 'Other people', area: 'Who else it hears', say: `Each of the other people ${ACCOUNT_LIST}` },
  'colibri.allowedRoleKeys': { field: 'Roles', area: 'Who else it hears', say: 'Each role needs to be one word of up to 64 characters.' },
  'colibri.approverRoleKeys': { field: 'Roles that can approve', area: 'Who else it hears', say: 'Each role needs to be one word of up to 64 characters, and named only once.' },
  'colibri.mentionNames': { field: 'Names it answers to', area: 'Who else it hears', say: 'Up to 10 names, each on one line, 1 to 64 characters, with no @ in front.' },
  'colibri.mentionRequired': { field: 'Only when mentioned', area: 'Who else it hears', say: ON_OR_OFF },
  'colibri.anyoneInChannel': { field: 'Anyone in the channel', area: 'Who else it hears', say: ON_OR_OFF },
  'colibri.announce': { field: 'Say one line at the first start', area: 'Who else it hears', say: ON_OR_OFF },
  'colibri.bots': { field: 'Other bots', area: 'Who else it hears', say: 'To hear the named bots, name at least one under Named bots. Or choose to ignore all of them.' },
  'colibri.botRoster': { field: 'Named bots', area: 'Who else it hears', say: `Each named bot ${ACCOUNT_LIST}` },
  'colibri.botLoopLimit': { field: 'How often bots may answer each other', area: null, say: `It needs to be a whole number from 0 to 20. ${NO_FIELD}` },
  'colibri.plcUrl': { field: 'The account directory', area: null, say: `Its address needs to be an https address with nothing after the host. ${NO_FIELD}` },
  'model.id': { field: 'Model', area: 'Model and budget', say: 'A model name is needed.' },
  'model.baseUrl': { field: 'Model base URL', area: 'Model and budget', say: 'It needs to be an https address ending in /v1, with no password or query in it.' },
  'model.usdPerMTokIn': { field: 'USD per million tokens in', area: 'Model and budget', say: 'It needs to be a number, 0 or more.' },
  'model.usdPerMTokOut': { field: 'USD per million tokens out', area: 'Model and budget', say: 'It needs to be a number, 0 or more.' },
  'model': { field: 'Model', area: 'Model and budget', say: 'The model settings were not taken. Fill in the model, its base URL and the two prices.' },
  'budget.monthlyUsd': { field: 'Monthly budget, USD', area: 'Model and budget', say: 'It needs to be a number above 0.' },
  'budget': { field: 'Monthly budget, USD', area: 'Model and budget', say: 'It needs to be a number above 0.' },
  'secrets.modelKeyFile': { field: 'Model key file', area: 'Model and budget', say: 'It needs to be the full path of the file, on one line.' },
  'secrets.searchKeyFile': { field: 'Search key file', area: 'Tools', say: 'It needs to be the full path of the file, on one line.' },
  'persona.name': { field: 'Persona name', area: 'Persona', say: "One line of 1 to 40 characters: letters, digits, blanks, - ' and a full stop, starting with a letter or a digit. It is posted in the channel as it is." },
  'persona.description': { field: 'Persona description', area: 'Persona', say: 'One line, up to 600 characters.' },
  'persona.document': { field: 'Persona', area: 'Persona', say: 'The persona needs to be plain text, and no longer than its limit.' },
  'persona': { field: 'Persona', area: 'Persona', say: 'The persona was not taken. It needs a name, and a description or a text of its own.' },
  'memory': { field: 'Keep notes for each room', area: 'Tools', say: ON_OR_OFF },
  'tools.keepScratch': { field: 'Keep the scratch folder after a stop', area: 'Tools', say: 'Nothing writes to the scratch folder. Switch on writing files or the shell, or stop keeping the folder.' },
  'tools.mode.file_write': { field: 'Tools', area: 'Tools', say: 'With the shell set to ask first, writing files has to ask first too, or be off.' },
  'tools.mode': { field: 'Tools', area: 'Tools', say: 'Each tool is off, allowed, or asks first.' },
  'tools.enabled': { field: 'Tools', area: 'Tools', say: 'The tools switched on were not taken. Each tool is listed once.' },
  'tools.approvalSeconds': { field: 'Tools', area: 'Tools', say: 'How long it waits for a yes needs to be a whole number of seconds, from 10 to 600.' },
  'tools.commands': { field: 'Tools', area: 'Tools', say: 'The lists of shell commands were not taken. Each is a list of command names.' },
  'tools.web.allow': { field: 'Allowed sites', area: 'Tools', say: 'Each allowed site needs to be a host, such as en.wikipedia.org or github.com/some-org, and each only once.' },
  'tools.web.approval': { field: 'Each address or search', area: 'Tools', say: 'An agent that hears anyone reads the public web only with a yes from someone who can approve. Set it to ask first, allow listed sites only, or turn off Anyone in the channel.' },
  'tools.web': { field: 'Web', area: 'Tools', say: 'The web settings were not taken. Choose listed sites or the public web, and whether each address asks first.' },
  'tools': { field: 'Tools', area: 'Tools', say: 'One of the tool settings was not taken.' },
  // The whole record, read once more as the door will hold it: every finding is about a tool that does not go with the harness or with who is heard.
  'policy': { field: 'Tools', area: 'Tools', say: 'The tools switched on do not go with this harness, or with who the agent hears. Switch off the tool that was just turned on, or turn off Anyone in the channel.' },
  'agentId': { field: 'The name', area: null, say: 'The name is fixed when the agent is made.' },
  'harness': { field: 'The harness', area: null, say: 'The harness is fixed when the agent is made.' },
}

/** The first part of every name the parser gives a line. A line that begins with none of these is a sentence, not a setting. */
const ROOTS = ['agentId', 'harness', 'persona', 'memory', 'colibri', 'discord', 'budget', 'tools', 'model', 'secrets', 'policy', 'rules', 'config']
// A name ends at its colon. One line of the parser's runs a name into its sentence with a full stop and no colon, so a name with
// more parts than one also ends at a blank.
const KEY = new RegExp(`^(?:${ROOTS.join('|')})(?:(?:\\.[\\w$-]+|\\[\\d+\\])+(?=: | )|(?=: ))`)

/** The setting a line of a refused save names, or undefined for a line that names none. */
export function saveKeyOf(line: string): string | undefined {
  return KEY.exec(line)?.[0]
}

/** What the page says of a setting a save was refused for: the longest beginning of its name that has a sentence, or the general one. */
export function saveProblemOf(key: string): SaveProblem {
  const parts = key.replace(/\[\d+\]/g, '').split('.')
  for (let n = parts.length; n > 0; n--) {
    const name = parts.slice(0, n).join('.')
    if (Object.hasOwn(SAVE_PROBLEMS, name)) return SAVE_PROBLEMS[name]
  }
  return UNKNOWN_SAVE_PROBLEM
}

/**
 * The lines of a refused save, as the page says them: one for each field, in the order given, with
 * the three fields of the page first. `sentences` are the lines that name no setting, which the
 * service wrote as sentences of its own.
 */
export function saveProblems(lines: readonly string[]): { problems: SaveProblem[]; sentences: string[] } {
  const problems: SaveProblem[] = []
  const sentences: string[] = []
  for (const line of lines) {
    const key = saveKeyOf(line)
    if (key === undefined) { sentences.push(line); continue }
    const problem = saveProblemOf(key)
    if (!problems.some((p) => p.field === problem.field && p.say === problem.say)) problems.push(problem)
  }
  problems.sort((a, b) => Number(b.area === 'page') - Number(a.area === 'page'))
  return { problems, sentences }
}

/** Where a field is, said after its label: nothing for a field of the page itself. */
export function whereOf(problem: SaveProblem): string {
  return problem.area === null || problem.area === 'page' ? '' : `, under More in ${problem.area}`
}
