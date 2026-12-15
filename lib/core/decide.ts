// decide(): the one place a rule is evaluated. Pure: no I/O, no clock, no
// mutation. The sidecar, the "why didn't it answer?" view and the tests all
// call this same function. Spec section 4.3.
import type { Decision, Event, Facts, InboundEvent, Principal, RoomRef, Verdict } from './events.ts'
import { assertRendered, UnrenderedError } from './policy/deferred.ts'
import { shapeErrors } from './policy/shape.ts'
import type { PolicyRecord, PrincipalRef, RoomRule, SurfaceId, SurfacePolicy, ToolClass } from './policy/types.ts'
import { sessionKeyFor } from './session-key.ts'
import { egressAllows } from './tools/web.ts'
import { classifyCommand } from './tools/command-policy.ts'

type Trace = Decision['trace']
type Privilege = Decision['privilege']

function rolesOf(p: Principal, facts: Facts): string[] {
  return [...p.roles, ...(facts.rolesOf?.[p.id] ?? [])]
}

function matches(refs: PrincipalRef[], p: Principal, facts: Facts): boolean {
  const roles = rolesOf(p, facts)
  return refs.some((ref) => (ref.kind === 'user' ? ref.id === p.id : roles.includes(ref.id)))
}

function ruleMatchesRoom(rule: RoomRule, room: RoomRef): boolean {
  if ('room' in rule.match) return rule.match.room === room.id || rule.match.room === room.parentId
  return room.categoryId !== undefined && rule.match.category === room.categoryId
}

/** 'ignore' beats everything; otherwise the first matching rule wins. */
function roomRule(surface: SurfacePolicy, room: RoomRef): RoomRule | undefined {
  const hits = surface.rooms.filter((rule) => ruleMatchesRoom(rule, room))
  return hits.find((rule) => rule.mode === 'ignore') ?? hits[0]
}
function roomMode(surface: SurfacePolicy, room: RoomRef): RoomRule['mode'] | undefined {
  return roomRule(surface, room)?.mode
}

/**
 * Does this room hear anyone who can post in it? On a public agent every room does. Otherwise
 * only a room whose own rule says so (`anyone`). The door reads this too, for what a turn in the
 * room may change.
 */
export function hearsAnyoneIn(policy: PolicyRecord, surfaceId: SurfaceId | undefined, room: RoomRef): boolean {
  if (policy.posture === 'public') return true
  const surface = surfaceId ? policy.surfaces[surfaceId] : undefined
  if (!surface || room.kind === 'dm') return false
  const rule = roomRule(surface, room)
  return rule !== undefined && rule.mode !== 'ignore' && rule.anyone === true
}

function decideInbound(policy: PolicyRecord, e: InboundEvent, facts: Facts): Omit<Decision, 'policyHash'> {
  const trace: Trace = []
  const surface = policy.surfaces[e.surface]
  const pass = (rule: string) => { trace.push({ rule, outcome: 'pass' }) }
  const drop = (rule: string, why: string) => {
    trace.push({ rule, outcome: 'fail' })
    return { verdict: 'drop' as Verdict, rule, why, privilege: 'guest' as Privilege, trace }
  }

  if (!surface || !surface.enabled) return drop('adm.surface', `The ${e.surface} surface is switched off.`)
  pass('adm.surface')

  if (e.sender.isSelf) return drop('bots.no-self', 'The agent never answers itself.')
  if (e.sender.isBot) {
    if (surface.bots.mode === 'none') return drop('bots.mode', 'Other bots are ignored here.')
    // Where bots are named, only those are heard. The id is the surface's own for the sender, never anything it wrote.
    const named = surface.bots.ids ?? []
    if (named.length > 0 && !named.includes(e.sender.id)) return drop('bots.mode', 'This bot is not one of the bots that are heard here.')
    pass('bots.mode')
  }

  // Privilege comes from the admin list and the sender's id as the surface
  // reported it. Nothing in the text or the display name can change it.
  const privilegeFor = (admitted: 'listed' | 'open'): Privilege => {
    const admin = matches(surface.admins, e.sender, facts)
    trace.push({ rule: 'priv.admins', outcome: admin ? 'pass' : 'n/a' })
    return admin ? 'admin' : admitted === 'listed' ? 'member' : 'guest'
  }
  const heard = (verdict: 'deliver' | 'observe', rule: string, why: string, privilege: Privilege) => {
    pass(rule)
    return { verdict: verdict as Verdict, rule, why, privilege, trace,
      sessionKey: sessionKeyFor(e.surface, e.room, e.sender.id, e.isDm) }
  }

  // Direct messages have their own admission. The room and user lists do not apply.
  if (e.isDm) {
    const dm = surface.dm
    if (dm.mode === 'closed') return drop('dm.closed', 'Direct messages are off.')
    if (dm.mode === 'open') return heard('deliver', 'dm.open', 'Direct messages are open to anyone.', privilegeFor('open'))
    if (dm.users.length === 0) return drop('adm.empty-is-closed', 'Nobody is listed for direct messages, so nobody is heard.')
    if (!matches(dm.users, e.sender, facts)) return drop('dm.allowlist', 'The sender is not on the direct-message list.')
    return heard('deliver', 'dm.allowlist', 'The sender is on the direct-message list.', privilegeFor('listed'))
  }

  // Where
  if (surface.rooms.length === 0) return drop('adm.empty-is-closed', 'No rooms are listed, so no room is heard.')
  const rule = roomRule(surface, e.room)
  const mode = rule?.mode
  if (mode === 'ignore') return drop('adm.rooms.ignore', 'This room is on the ignore list.')
  if (mode === undefined) return drop('adm.rooms', 'This room is not on the list.')
  pass('adm.rooms')
  // A room of its own that hears anyone. It always needs a mention, in its threads too.
  const openRoom = rule?.anyone === true

  // Who. A bot was already admitted by the bots rule above.
  let admitted: 'listed' | 'open'
  if (e.sender.isBot) {
    admitted = 'open'
  } else if (matches(surface.users, e.sender, facts)) {
    admitted = 'listed'
    pass('adm.users')
  } else if (surface.anyoneInAllowedRoom || openRoom) {
    admitted = 'open'
    pass('adm.anyone-in-room')
  } else if (surface.users.length === 0) {
    return drop('adm.empty-is-closed', 'Nobody is listed, so nobody is heard.')
  } else {
    return drop('adm.users', 'The sender is not on the list.')
  }

  // Addressing. From a bot, a reply-ping only counts when the policy says so.
  const pinged = e.mention || e.inlineMention || e.replyToAgent
  const addressed = e.sender.isBot && surface.bots.inlineMentionOnly ? e.inlineMention : pinged
  if (e.sender.isBot && surface.bots.mode === 'mentions' && !addressed) {
    return pinged
      ? drop('bots.inline-mention', 'From a bot, a reply-ping is not a mention.')
      : drop('bots.mode', 'Bots are heard only when they address the agent.')
  }

  // A bot that would be heard is counted first. The count is the door's: how
  // many bot messages in a row it has already delivered in this room with no
  // person speaking in between. No count is not read as "none yet".
  if (e.sender.isBot) {
    const run = facts.botTurnsInARow
    if (typeof run !== 'number' || !Number.isInteger(run) || run < 0) {
      return drop('bots.loop', 'How many bot messages in a row were answered is not known, so this one is not.')
    }
    if (run >= surface.bots.maxAlternatingTurns) {
      return drop('bots.loop', 'Too many bot messages in a row were answered here. A person has to speak first.')
    }
    pass('bots.loop')
  }

  const privilege = privilegeFor(admitted)
  const isThread = e.room.kind === 'thread'
  const needsMention = openRoom || (isThread ? surface.threadsRequireMention : mode === 'mention')
  const addrRule = isThread ? 'addr.threads' : 'addr.mention'
  if (!needsMention) {
    return heard('deliver', isThread ? 'addr.threads' : 'addr.free-rooms', 'This room needs no mention.', privilege)
  }
  if (addressed) return heard('deliver', addrRule, 'The agent was addressed in an approved room.', privilege)
  if (surface.observeUnmentioned) {
    return heard('observe', 'addr.observe', 'Not addressed: kept as context, not answered.', privilege)
  }
  trace.push({ rule: addrRule, outcome: 'fail' })
  const why = e.roleMention === 'other' ? 'This room needs a mention and there was none: a role was mentioned, not the agent.'
    : e.roleMention === 'unlearned' ? "This room needs a mention and there was none: a role was mentioned, and the agent's own role is not known yet."
      : 'This room needs a mention and there was none.'
  return { verdict: 'drop', rule: addrRule, why, privilege, trace }
}

/** Tool classes a public agent never gets, whatever its allow list says. */
const PUBLIC_LOSES: ToolClass[] = ['shell', 'file_read', 'file_write', 'code_exec', 'chat_admin']

type Partial_ = Omit<Decision, 'policyHash'>

function decideTool(policy: PolicyRecord, e: Extract<Event, { kind: 'tool' }>, facts: Facts): Partial_ {
  const trace: Trace = []
  const surface = e.surface ? policy.surfaces[e.surface] : undefined
  // The privilege of whoever triggered the turn, from the door's own record.
  const privilege: Privilege = surface && matches(surface.admins, e.actor, facts) ? 'admin' : 'guest'
  const end = (verdict: 'allow' | 'ask' | 'deny', rule: string, why: string): Partial_ => {
    trace.push({ rule, outcome: verdict === 'deny' ? 'fail' : 'pass' })
    return { verdict, rule, why, privilege, trace }
  }
  // tools.lists, by room: the room's own entry, or its parent's for a thread. It only takes away.
  const here = policy.tools.perRoom?.[e.room.id] ?? (e.room.parentId !== undefined ? policy.tools.perRoom?.[e.room.parentId] : undefined)
  const asksHere = (k: ToolClass): boolean => policy.tools.ask.includes(k) || (here?.ask?.includes(k) ?? false)
  // A public agent, or a room that hears anyone: whoever triggered the turn, an admin too.
  if (hearsAnyoneIn(policy, e.surface, e.room)) {
    const pub = policy.posture === 'public'
    if (e.toolClass === 'unknown') return end('deny', 'tools.unknown', `This tool is not classified, and ${pub ? 'this agent is public' : 'this room hears anyone'}.`)
    if (PUBLIC_LOSES.includes(e.toolClass)) return end('deny', 'tools.posture', pub ? `Public agents do not get ${e.toolClass} tools.` : `There are no ${e.toolClass} tools in a room that hears anyone.`)
    // The public web with no yes would let anyone in the room steer the door to any address, and put
    // what the agent knows into it. Where anyone is heard, the public web is read only with an admin's yes,
    // unless the operator has chosen to open it there (egress.openToAnyone). The lists below still decide.
    if (e.toolClass === 'network' && policy.egress.default === 'public' && policy.egress.openToAnyone !== true && !asksHere('network')) {
      return end('deny', 'tools.posture', pub ? 'A public agent reads the public web only with an admin\'s yes for each address.' : 'In a room that hears anyone, the public web is read only with an admin\'s yes for each address.')
    }
    trace.push({ rule: 'tools.posture', outcome: 'pass' })
  }
  if (policy.tools.deny.includes(e.toolClass)) return end('deny', 'tools.lists', `${e.toolClass} tools are on the deny list.`)
  if (here) {
    const listed = here.allow !== undefined || here.ask !== undefined
    if (here.deny?.includes(e.toolClass) || (listed && ![...(here.allow ?? []), ...(here.ask ?? [])].includes(e.toolClass))) {
      return end('deny', 'tools.lists', `${e.toolClass} tools are not on this room's list.`)
    }
  }
  // tools.commands: a shell that is on, and a command the policy has read whole. The rule it names comes
  // from the policy's own lists or a fixed code, never from the command.
  const shellOn = policy.tools.ask.includes('shell') || policy.tools.allow.includes('shell')
  if (e.toolClass === 'shell' && shellOn && policy.tools.commands && typeof e.command === 'string') {
    const c = classifyCommand(e.command, policy.tools.commands)
    if (c.verdict === 'block') return end('deny', 'tools.commands', `This command never runs (${c.rule}).`)
    if (c.verdict === 'allow') return end('allow', 'tools.commands', `Every part of this command is on the allow list (${c.rule}).`)
    trace.push({ rule: 'tools.commands', outcome: 'n/a' })
  }
  // Ask comes before allow: a class on both lists waits for a yes.
  // A room's `ask` makes a class the agent has wait there. It never gives one the agent lacks.
  const has = policy.tools.ask.includes(e.toolClass) || policy.tools.allow.includes(e.toolClass)
  if (has && asksHere(e.toolClass)) return end('ask', 'priv.approval', `${e.toolClass} tools need an admin's yes in the room.`)
  if (!policy.tools.allow.includes(e.toolClass)) return end('deny', 'tools.lists', `${e.toolClass} tools are not on the allow list.`)
  return end('allow', 'tools.lists', `${e.toolClass} tools are allowed.`)
}

/**
 * May this account answer a request to approve a tool call? A person on the admin list, by the id
 * the surface reported, or a holder of a role named in `approverRoles` (priv.approver-roles). The
 * role is read only from the live facts the door fetched when the answer came in, never from the
 * roles the answer's own event carried: with no facts for the account, the answer does not count.
 * A role among the admins is not enough, a bot is never enough (a named one too), and the agent
 * cannot answer for itself.
 */
function decideApproval(policy: PolicyRecord, e: Extract<Event, { kind: 'approval' }>, facts: Facts): Partial_ {
  const surface = policy.surfaces[e.surface]
  const end = (verdict: 'allow' | 'deny', why: string): Partial_ => ({
    verdict, rule: 'priv.approval', why, privilege: verdict === 'allow' ? 'admin' : 'guest',
    trace: [{ rule: 'priv.approval', outcome: verdict === 'allow' ? 'pass' : 'fail' }],
  })
  if (!surface || !surface.enabled) return end('deny', `The ${e.surface} surface is switched off.`)
  if (e.approver.isSelf) return end('deny', 'The agent cannot approve its own tool call.')
  if (e.approver.isBot) return end('deny', 'A bot cannot approve a tool call.')
  const listed = surface.admins.some((ref) => ref.kind === 'user' && ref.id === e.approver.id)
  if (listed) return end('allow', 'An admin answered.')
  const wanted = surface.approverRoles
  if (wanted.length === 0) return end('deny', 'Only an admin can answer a request to run a tool.')
  const live = facts.rolesOf?.[e.approver.id]
  if (!Array.isArray(live)) return end('deny', 'Whether this account holds an approver role could not be read, so its answer does not count.')
  return live.some((role) => wanted.includes(role))
    ? end('allow', 'A holder of an approver role answered.')
    : end('deny', 'Only an admin, or a holder of an approver role, can answer a request to run a tool.')
}

function decideModel(policy: PolicyRecord, facts: Facts): Partial_ {
  const budget = policy.budget
  const spent = facts.spentUsdThisMonth
  const end = (verdict: 'allow' | 'deny', why: string): Partial_ => ({
    verdict, rule: 'budget.cap', why, privilege: 'guest',
    trace: [{ rule: 'budget.cap', outcome: verdict === 'allow' ? 'pass' : 'fail' }],
  })
  if (!budget) return end('allow', 'No budget is set.')
  // No figure, or one that is not an amount of money, is not read as "nothing spent".
  if (typeof spent !== 'number' || !Number.isFinite(spent) || spent < 0) {
    return budget.onExceed === 'warn'
      ? end('allow', 'Spend this month is not known, and the cap is set to warn only.')
      : end('deny', 'Spend this month is not known, so the cap cannot be checked.')
  }
  if (spent < budget.monthlyUsd) return end('allow', 'Spend is under the monthly cap.')
  if (budget.onExceed === 'warn') return end('allow', 'Spend is over the monthly cap, and the cap is set to warn only.')
  return end('deny', 'The monthly budget is spent.')
}

function decideOutbound(policy: PolicyRecord, e: Extract<Event, { kind: 'outbound' }>, facts: Facts): Partial_ {
  const surface = policy.surfaces[e.surface]
  const end = (verdict: 'allow' | 'drop', why: string): Partial_ => ({
    verdict, rule: 'out.still-allowed', why, privilege: 'guest',
    trace: [{ rule: 'out.still-allowed', outcome: verdict === 'allow' ? 'pass' : 'fail' }],
  })
  if (!surface || !surface.enabled) return end('drop', `The ${e.surface} surface is switched off.`)
  if (facts.turnLive === false) return end('drop', 'The turn this reply belongs to is no longer live.')
  if (e.room.kind === 'dm') {
    return surface.dm.mode === 'closed'
      ? end('drop', 'Direct messages are off now.')
      : end('allow', 'Direct messages are still on.')
  }
  const mode = roomMode(surface, e.room)
  if (mode === undefined || mode === 'ignore') return end('drop', 'This room is no longer approved.')
  return end('allow', 'The room is still approved.')
}

/**
 * May the door fetch this address for the agent? Only by GET, and only a host on the
 * list, with a path under one of its prefixes when it names any. The door asks this for
 * the address the agent gave and again for every redirect, under the policy as it is then.
 * Whether the host's address is a private one is the door's to check: it needs DNS.
 */
function decideEgress(policy: PolicyRecord, e: Extract<Event, { kind: 'egress' }>): Partial_ {
  const end = (verdict: 'allow' | 'deny', why: string): Partial_ => ({
    verdict, rule: 'web.allow', why, privilege: 'guest',
    trace: [{ rule: 'web.allow', outcome: verdict === 'allow' ? 'pass' : 'fail' }],
  })
  if (e.method !== 'GET') return end('deny', 'The door only reads from the web: GET, nothing else.')
  if (typeof e.host !== 'string' || typeof (e.path ?? '/') !== 'string') return end('deny', 'That is not an address.')
  // The public web: any address. Whether it is a public one is the door's to check, after DNS, as on the list.
  if (policy.egress.default === 'public') return end('allow', 'The public web is on, so any public address may be read.')
  return egressAllows(policy.egress, e.host, e.path ?? '/', e.method)
    ? end('allow', 'That address is on the web allowlist.')
    : end('deny', 'That address is not on the web allowlist.')
}

/** Event kinds this slice has no rule for, and the rule that will cover each. */
const UNBUILT_EVENTS: Partial<Record<Event['kind'], string>> = {
  invite: 'invite.policy',
  memory: 'mem.scope',
}

/** The answer under a record that is not valid: nothing is heard, posted, run or spent. */
function refuseAll(event: Event, problem: string): Partial_ | undefined {
  const verdict: Verdict | undefined =
    event.kind === 'inbound' || event.kind === 'outbound' ? 'drop'
      : event.kind === 'tool' || event.kind === 'model' || event.kind === 'approval' || event.kind === 'egress' ? 'deny'
        : undefined
  if (!verdict) return undefined
  return {
    verdict, rule: 'ctl.valid', why: `The policy record is not valid (${problem}), so nothing is allowed.`,
    privilege: 'guest', trace: [{ rule: 'ctl.valid', outcome: 'fail' }],
  }
}

/**
 * Decide what happens to one event under one policy.
 * A record with a value outside its declared set gets a plain no for every
 * event (rule `ctl.valid`): each comparison below is against a known name, so
 * an unknown one would otherwise read as the permissive case.
 * Throws UnrenderedError (fail closed) when the policy or the event asks for
 * something this slice does not enforce yet.
 */
export function decide(policy: PolicyRecord, event: Event, facts: Facts): Decision {
  const done = (d: Partial_): Decision => ({ ...d, policyHash: typeof policy?.hash === 'string' ? policy.hash : '' })
  assertRendered(policy)
  const problems = shapeErrors(policy)
  if (problems.length > 0) {
    const refused = refuseAll(event, problems[0])
    if (refused) return done(refused)
  }
  switch (event.kind) {
    case 'inbound': return done(decideInbound(policy, event, facts))
    case 'tool': return done(decideTool(policy, event, facts))
    case 'approval': return done(decideApproval(policy, event, facts))
    case 'model': return done(decideModel(policy, facts))
    case 'outbound': return done(decideOutbound(policy, event, facts))
    case 'egress': return done(decideEgress(policy, event))
    default: throw new UnrenderedError(`event.${event.kind}`, UNBUILT_EVENTS[event.kind] ?? 'unknown')
  }
}
