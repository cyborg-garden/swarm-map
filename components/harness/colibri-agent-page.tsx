'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { useApi } from '@/lib/hooks/use-api'
import { StatusDot } from '@/components/shared/status-dot'
import { RuntimeBadge } from '@/components/shared/runtime-badge'
import { ConfirmDialog } from '@/components/shared/confirm-dialog'
import { Button, buttonVariants } from '@/components/ui/button'
import { TagInput } from '@/components/ui/tag-input'
import type { Harness } from '@/lib/types'
import type { DoorAgentService } from '@/lib/services/door-agents'
import type { ColibriConsentView, ColibriStartCode } from '@/lib/services/door-colibri'
import { COLIBRI_ACCOUNT, isColibriChannel } from '@/lib/lab/pi-discord/channels'
import { channelFromLink, colibriHandle } from '@/lib/lab/pi-discord/colibri-typed'
import { toolSupport } from '@/lib/lab/pi-discord/harnesses'
import { DOOR_PAGE_HEADERS } from './add-door-agent-dialog'
import { Amount, Card, Field, inputClass, Logs, Receipts, Row, Text, Toggle, usd, when } from './door-agent-page'
import { DoorMemoryCard, DoorPersonaCard } from './door-persona-card'
import { DoorToolsCard, modeOf } from './door-tools-card'
import { saveKeyOf, saveProblemOf, saveProblems, whereOf, type SaveProblem } from './colibri-save-problems'

/**
 * The page of a door agent on Colibri, an open-source chat app built on AT
 * Protocol where each channel is a private room.
 *
 * It shows little: one line that says how the agent stands, the three things
 * that have to be filled in (the bot account, the channel, who can approve),
 * one button for the next step, and one card when something needs doing. The
 * page picks the step: Save, Sign in, Start, Stop. Everything else is under
 * "More", closed.
 *
 *  GET    /api/harnesses/:id/door/colibri   the record, status, room and sign-in
 *  PUT    /api/harnesses/:id/door/rules     save and apply
 *  POST   /api/harnesses/:id/door/consent   start a sign-in as the bot
 *  GET    /api/harnesses/:id/door/consent   how the sign-in stands, asked while it waits
 *  DELETE /api/harnesses/:id/door/consent   cancel it
 *  POST   /api/harnesses/:id/door/revoke    sign the bot out
 *  POST   /api/harnesses/:id/door/lookup    the account id a handle stands for
 *  POST   /api/harnesses/:id/start | stop,  DELETE /api/harnesses/:id
 *
 * What the routes say is shown as they say it. A refusal comes as a word and
 * a sentence that says what to do next; the page shows the sentence and reads
 * only the word. It is given no path to the sign-in files and shows none, and
 * the lines a refused start carries are not drawn: the page route gives the
 * same refusal as words.
 *
 * A handle typed for the bot account, or for someone who can approve, is not
 * saved: the page offers to look it up, the server finds the account id, and
 * the field takes the id with the handle shown beside it. The page asks its
 * own server and nothing else. A link to the channel on Colibri is read as the
 * channel's reference as it is pasted, by its shape alone, with no request.
 */

type PageView = ReturnType<DoorAgentService['colibriPage']>
type Rules = PageView['record']['rules']
type Draft = { rules: Rules; secrets: PageView['record']['secrets'] }
type Busy = 'save' | 'sign-in' | 'cancel' | 'start' | 'stop' | 'sign-out' | 'clear' | 'remove'
type Asking = 'stop' | 'sign-out' | 'clear' | 'remove'

/** How often a sign-in that waits is asked about. */
export const SIGN_IN_POLL_MS = 2000

/**
 * Every word a start can be refused or warned with. A line of a dry run is read as a word and its
 * sentence only when it begins with one of these. A new word does not compile until it is here.
 */
const START_WORDS: Record<ColibriStartCode, true> = {
  'no-grant': true, 'secret-files': true, 'key-unreadable': true, 'old-client': true, 'locked': true, 'sign-in-refused': true, 'scope': true,
  'sign-in-failed': true, 'stopped-early': true, 'no-first-line': true, 'not-listed': true, 'no-approver-heard': true, 'members-unread': true, 'failed': true,
  'warn-no-first-line': true, 'warn-not-listed': true, 'warn-no-approver-heard': true, 'warn-members-unread': true, 'warn-approvers-unheard': true, 'warn-roles-withheld': true, 'warn-members-stale': true,
}

/** A line the page route gives for a dry run: a known word and its sentence, or the line as it is. */
export function dryRunLine(line: string): { code?: ColibriStartCode; text: string } {
  const at = line.indexOf(': ')
  const word = at < 0 ? '' : line.slice(0, at)
  return Object.hasOwn(START_WORDS, word) ? { code: word as ColibriStartCode, text: line.slice(at + 2) } : { text: line }
}

/** What an account id, a handle and a channel reference look like, with made-up values. */
export const EXAMPLE_ACCOUNT = 'did:plc:exampleexampleexampleexa'
export const EXAMPLE_HANDLE = 'name.example.com'
export const EXAMPLE_CHANNEL = `at:space/${EXAMPLE_ACCOUNT}/social.colibri.beta.channel.text/general`

/**
 * Which refusal is acted on first, where a start is refused for more than one reason: the one that
 * unblocks the rest. The sign-in comes first, then whether the channel lists the bot, then whether
 * anyone who can approve is heard, then everything else in the order it was given.
 */
const FIRST: readonly ColibriStartCode[] = ['no-grant', 'secret-files', 'key-unreadable', 'old-client', 'locked', 'sign-in-refused', 'scope', 'sign-in-failed', 'no-first-line', 'not-listed', 'no-approver-heard', 'members-unread']
export function inOrder<L extends { code?: ColibriStartCode }>(lines: L[]): L[] {
  const rank = (line: L): number => { const at = line.code === undefined ? -1 : FIRST.indexOf(line.code); return at < 0 ? FIRST.length + (line.code === undefined ? 1 : 0) : at }
  return lines.map((line, i) => ({ line, i })).sort((a, b) => rank(a.line) - rank(b.line) || a.i - b.i).map(({ line }) => line)
}

/** Why what is typed for the bot account cannot be saved, or undefined when it can. */
export function botAccountProblem(value: string): string | undefined {
  const v = value.trim()
  if (v === '' || COLIBRI_ACCOUNT.test(v)) return undefined
  if (colibriHandle(v) !== undefined) return 'That is a handle. Look it up to fill in the account id.'
  if (v.startsWith('did:')) return `That is not a whole account id. It looks like ${EXAMPLE_ACCOUNT}.`
  return `That is not an account id or a handle. An account id looks like ${EXAMPLE_ACCOUNT}. A handle looks like ${EXAMPLE_HANDLE}.`
}

/** Why what is pasted for the channel cannot be saved, or undefined when it can. A link to the channel is read as its reference before this is asked. */
export function channelProblem(value: string): string | undefined {
  const v = value.trim()
  if (v === '' || isColibriChannel(v)) return undefined
  if (/^https?:\/\//i.test(v)) return `That link is not one to a channel on colibri.social. Paste a link to the channel, or its reference. It looks like ${EXAMPLE_CHANNEL}.`
  return `That is not a channel reference. It looks like ${EXAMPLE_CHANNEL}.`
}

/**
 * The address of the sign-in tab, where it is one this page makes a link of: an https address with
 * no sign-in of its own in it. The service checks the same before it hands one on; this is the
 * page's own look at it, so nothing else is ever a link here.
 */
export function signInAddress(url: unknown): string | undefined {
  if (typeof url !== 'string' || url === '' || /[\u0000-\u0020\u007f]/.test(url)) return undefined
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.username === '' && u.password === '' ? url : undefined
  } catch { return undefined }
}

/** How long until a sign-in is asked about again: longer after each answer in a row that did not come, up to a limit. */
export const SIGN_IN_POLL_MAX_MS = 30_000
export function signInPollMs(errorsInARow: number): number {
  return Math.min(SIGN_IN_POLL_MS * 2 ** Math.min(Math.max(errorsInARow, 0), 5), SIGN_IN_POLL_MAX_MS)
}

async function answerOf(res: Response): Promise<Record<string, unknown>> {
  return await res.json().catch(() => ({})) as Record<string, unknown>
}
const sentence = (body: Record<string, unknown>, fallback: string): string => (typeof body.error === 'string' && body.error !== '' ? body.error : fallback)

/** The fields this page draws itself: what a refused save says of one is said under it. */
const OWN_FIELDS: readonly string[] = ['Anyone in the channel', 'Bot account', 'Channel', 'Model', 'Model base URL', 'Model key file', 'Monthly budget, USD', 'Named bots', 'Names it answers to', 'Only when mentioned', 'Other bots', 'Other people', 'Roles', 'Roles that can approve', 'Say one line at the first start', 'USD per million tokens in', 'USD per million tokens out', 'Who can approve']

/** What the one card says: what happened, and the one thing to do next. */
type Notice = { title: string; text: string; details?: string[]; more?: number; clear?: boolean; open?: string; strong?: boolean }

export function ColibriAgentPage({ harness }: { harness: Harness }) {
  const router = useRouter()
  const id = harness.id
  const { data: view, error, refetch } = useApi<PageView>(`/api/harnesses/${id}/door/colibri`, 5000)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [asking, setAsking] = useState<Asking | null>(null)
  const [refusal, setRefusal] = useState<Notice | null>(null)

  async function remove() {
    setBusy('remove')
    try {
      const res = await fetch(`/api/harnesses/${id}`, { method: 'DELETE' })
      if (!res.ok) { setRefusal({ title: 'It was not removed', text: sentence(await answerOf(res), 'Remove failed') }); return }
      toast.success(`Removed "${harness.name}"`)
      router.push('/harnesses')
    } catch {
      toast.error('Remove failed')
    } finally {
      setBusy(null)
    }
  }

  const header = (running: boolean) => (
    <div className="flex items-center gap-3 mb-4">
      <StatusDot status={running ? 'running' : 'stopped'} />
      <div className="min-w-0">
        <h2 className="text-2xl font-semibold break-words">{harness.name}</h2>
        <div className="flex flex-wrap items-center gap-2 mt-1">
          <RuntimeBadge runtime={harness.runtime} />
          <span className="text-sm text-muted-foreground">on Colibri</span>
        </div>
      </div>
    </div>
  )

  if (!view) {
    // What the route says where it will not show the agent, as with Colibri switched off: the sentence, without the status line before it.
    const why = error?.replace(/^\d{3}[^:]*: /, '')
    return (
      <div className="max-w-2xl">
        {header(false)}
        {why === undefined ? <p className="text-muted-foreground">Loading...</p> : (
          <div className="space-y-4">
            <p role="status" className="text-sm">{why}</p>
            {refusal && <NoticeCard notice={refusal} />}
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setAsking('remove')} className="text-destructive border-destructive/30 hover:bg-destructive/10">Remove</Button>
            <ConfirmDialog
              open={asking === 'remove'} title={`Remove ${harness.name}?`} confirmLabel="Remove"
              description="This forgets its rules, its receipts and its spend record. The model key file is left where it is."
              onCancel={() => setAsking(null)} onConfirm={() => { setAsking(null); remove() }}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="max-w-2xl">
      {header(view.status.state === 'running')}
      <Loaded
        id={id} name={harness.name} view={view} refetch={refetch}
        busy={busy} setBusy={setBusy} asking={asking} setAsking={setAsking} refusal={refusal} setRefusal={setRefusal} remove={remove}
      />
    </div>
  )
}

function Loaded({ id, name, view, refetch, busy, setBusy, asking, setAsking, refusal, setRefusal, remove }: {
  id: string; name: string; view: PageView; refetch: () => Promise<void>
  busy: Busy | null; setBusy: (b: Busy | null) => void
  asking: Asking | null; setAsking: (a: Asking | null) => void
  refusal: Notice | null; setRefusal: (n: Notice | null) => void
  remove: () => void
}) {
  const [draft, setDraft] = useState<Draft>({ rules: view.record.rules, secrets: view.record.secrets })
  const [dirty, setDirty] = useState(false)
  // Whether what is in "Channel" was read from a link pasted there.
  const [fromLink, setFromLink] = useState(false)
  // A newer record, from a save here or somewhere else, replaces what is in the fields. What is open stays open.
  const [version, setVersion] = useState(view.record.version)
  if (version !== view.record.version) {
    setVersion(view.record.version)
    setDraft({ rules: view.record.rules, secrets: view.record.secrets })
    setDirty(false)
    setFromLink(false)
  }
  const [moreOpen, setMoreOpen] = useState(false)
  // Why a save was last refused, field by field, in the page's own words, as it stood then. Said beside the fields until the next save.
  const [refused, setRefused] = useState<{ problems: SaveProblem[]; sentences: string[] } | null>(null)
  // Why what was last typed for "Who can approve" was not added.
  const [notAdded, setNotAdded] = useState<string | null>(null)
  // The handles looked up on this page, by the account id each came to. Shown beside the id, and never saved.
  const [handles, setHandles] = useState<Record<string, string>>({})
  const [lookingUp, setLookingUp] = useState<'bot' | 'approver' | null>(null)
  // What the last look-up said where it was refused, and for which field.
  const [lookUpSaid, setLookUpSaid] = useState<{ at: 'bot' | 'approver'; say: string } | null>(null)
  // What is in the box of "Who can approve" now, and a count that empties the box when it changes.
  const [approverTyped, setApproverTyped] = useState('')
  const [approverBox, setApproverBox] = useState(0)

  const r = draft.rules
  const k = r.colibri
  const set = (rules: Rules) => { setDraft({ ...draft, rules }); setDirty(true) }
  const colibri = (patch: Partial<Rules['colibri']>) => set({ ...r, colibri: { ...k, ...patch } })
  const model = (patch: Partial<Rules['model']>) => set({ ...r, model: { ...r.model, ...patch } })
  const secret = (patch: Partial<Draft['secrets']>) => { setDraft({ ...draft, secrets: { ...draft.secrets, ...patch } }); setDirty(true) }

  // How the sign-in stands is what the server last said, and nothing the page remembers of an older answer.
  const consent = view.colibri.consent
  const waiting = consent.state === 'waiting'
  const signedIn = view.colibri.signIn.stored
  const address = waiting ? signInAddress(consent.url) : undefined
  const running = view.status.state === 'running'
  const room = view.colibri.room
  const saved = view.record.rules.colibri
  const filled = saved.did !== '' && saved.space !== '' && saved.adminDids.length > 0
  const botProblem = botAccountProblem(k.did)
  /** The handle in a field, where what is in it is one and so can be looked up. */
  const botHandle = COLIBRI_ACCOUNT.test(k.did) ? undefined : colibriHandle(k.did)
  const approverHandle = colibriHandle(approverTyped)
  const refusedAt = (at: 'bot' | 'approver'): string | undefined => (lookUpSaid?.at === at ? lookUpSaid.say : undefined)
  const roomProblem = channelProblem(k.space)
  /** Why an account id cannot be one of the people who can approve, or undefined when it can. */
  const approverProblem = (v: string): string | undefined =>
    v !== '' && v === k.did ? 'That is the bot account. The bot cannot approve its own requests.'
      : colibriHandle(v) !== undefined ? 'That is a handle. Look it up to add the account id.'
      : !COLIBRI_ACCOUNT.test(v) ? `That is not an account id, so it was not added. It looks like ${EXAMPLE_ACCOUNT}.`
      : undefined
  /** Why the last save was refused for the field with this label, or undefined when it was not. */
  const why = (label: string): string | undefined => refused?.problems.find((p) => p.field === label)?.say
  /** What a refused save said of a part under "More" that has no field of this page's own to say it beside. */
  const inPart = (area: SaveProblem['area']): SaveProblem[] => (refused?.problems ?? []).filter((p) => p.area === area && !OWN_FIELDS.includes(p.field))
  const areas = [...new Set([...view.problems.rules.map((line) => { const key = saveKeyOf(line); return key === undefined ? 'More' : saveProblemOf(key).area ?? 'More' }).filter((a) => a !== 'page'), ...(view.record.secrets.modelKeyFile === '' ? ['Model and budget'] : [])])]
  const ready = filled && areas.length === 0

  // While a sign-in waits, ask how it stands: one request at a time, later after each that fails, and not at
  // all while the tab is hidden. A settled answer makes the page read its view again, which is what it shows;
  // nothing is opened and nothing is navigated from here. Asking ends when the view is settled, and when the page is left.
  useEffect(() => {
    if (!waiting) return
    let here = true
    let out = false
    let errors = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => { if (here) timer = setTimeout(turn, signInPollMs(errors)) }
    const turn = async () => {
      if (!here || out || document.hidden) return
      out = true
      try {
        const res = await fetch(`/api/harnesses/${id}/door/consent`)
        if (!res.ok) errors++
        else {
          errors = 0
          const next = await res.json() as ColibriConsentView
          if (here && next.state !== 'waiting') await refetch()
        }
      } catch { errors++ } finally { out = false; later() }
    }
    const seen = () => { if (!document.hidden) { clearTimeout(timer); void turn() } }
    document.addEventListener('visibilitychange', seen)
    later()
    return () => { here = false; clearTimeout(timer); document.removeEventListener('visibilitychange', seen) }
  }, [waiting, id, refetch])

  /** Send one request that changes something, and say how it went: the answer's body, or null where it was refused or never came. */
  async function send(what: Busy, url: string, init: RequestInit, failedAs: string): Promise<Record<string, unknown> | null> {
    setBusy(what)
    setRefusal(null)
    setRefused(null)
    try {
      const res = await fetch(url, init)
      const body = await answerOf(res)
      if (res.ok) return body
      // A refused save carries the reasons, each under the name of a setting. The names are not shown: each is said
      // by the label of its field, and for the three fields of the page beside the field. A refused start carries
      // the launcher's own lines, which are not shown here: the page route gives that refusal as words.
      const lines = what === 'save' && Array.isArray(body.details) ? body.details.filter((d): d is string => typeof d === 'string') : []
      const read = saveProblems(lines)
      if (read.problems.length > 0) {
        // For the three fields of the page, what is wrong is worked out from what is in the field now: the answer names the setting, and its sentence is not read.
        const here = (p: SaveProblem): SaveProblem => ({
          ...p, say: p.field === 'Bot account' ? `The bot account was not taken. Its account id is needed. It looks like ${EXAMPLE_ACCOUNT}.`
            : p.field === 'Channel' ? `The channel was not taken. Its reference is needed. It looks like ${EXAMPLE_CHANNEL}.`
            : p.field !== 'Who can approve' ? p.say
            : k.adminDids.length === 0 ? 'Add at least one person who can approve.'
            : k.adminDids.includes(k.did) ? 'The bot account is on this list. The bot cannot approve its own requests: take it off.'
            : k.adminDids.some((d) => k.botRoster.includes(d)) ? 'An account under Named bots is on this list. A bot cannot approve: take it off one of the two.'
            : `One of these was not taken. Each is an account id. It looks like ${EXAMPLE_ACCOUNT}.`,
        })
        setRefused({ problems: read.problems.map(here), sentences: read.sentences })
        return null
      }
      setRefusal({
        title: failedAs, text: sentence(body, failedAs),
        ...(read.sentences.length > 0 ? { details: read.sentences } : {}),
        ...(body.localClearing === true ? { clear: true } : {}),
      })
      return null
    } catch {
      setRefusal({ title: failedAs, text: 'Swarm Map did not answer. Try again.' })
      return null
    } finally {
      // The view is read again before the buttons come back, so they come back for what is true now.
      await refetch()
      setBusy(null)
    }
  }
  const json = { 'Content-Type': 'application/json' }

  /**
   * Ask the server which account a handle stands for, and put the account id where the handle was typed. The
   * three fields are not changed while it is asked. A refusal is said under the field, in the server's sentence.
   */
  async function lookUp(at: 'bot' | 'approver', typed: string) {
    setLookingUp(at)
    setLookUpSaid(null)
    setNotAdded(null)
    let say: string | undefined
    try {
      const res = await fetch(`/api/harnesses/${id}/door/lookup`, { method: 'POST', headers: { ...json, ...DOOR_PAGE_HEADERS }, body: JSON.stringify({ handle: typed }) })
      const body = await answerOf(res)
      const { account, handle } = body
      // Only an account id and a handle are taken from the answer, each by its shape.
      if (!res.ok || typeof account !== 'string' || !COLIBRI_ACCOUNT.test(account) || typeof handle !== 'string' || colibriHandle(handle) !== handle) {
        say = sentence(body, 'The handle could not be looked up. Try again, or type the account id.')
      } else if (at === 'approver' && approverProblem(account) !== undefined) {
        say = approverProblem(account)
      } else {
        setHandles((had) => ({ ...had, [account]: handle }))
        setDraft((d) => {
          const c = d.rules.colibri
          const patch = at === 'bot' ? { did: account } : { adminDids: c.adminDids.includes(account) ? c.adminDids : [...c.adminDids, account] }
          return { ...d, rules: { ...d.rules, colibri: { ...c, ...patch } } }
        })
        setDirty(true)
        if (at === 'approver') { setApproverTyped(''); setApproverBox((n) => n + 1) }
      }
    } catch {
      say = 'Swarm Map did not answer. Try again.'
    } finally {
      if (say !== undefined) setLookUpSaid({ at, say })
      setLookingUp(null)
    }
  }
  const lookUpButton = (at: 'bot' | 'approver', typed: string) => (
    <Button type="button" size="sm" variant="outline" disabled={busy !== null || lookingUp !== null} onClick={() => lookUp(at, typed)}>
      {lookingUp === at ? 'Looking up…' : 'Look up'}
    </Button>
  )

  async function save() {
    const body = await send('save', `/api/harnesses/${id}/door/rules`, { method: 'PUT', headers: json, body: JSON.stringify({ ...draft, version: view.record.version }) }, 'It was not saved')
    if (!body) return
    toast.success(body.applied === 'restarted' ? 'Saved. The agent was restarted on the new settings' : 'Saved')
  }

  async function signIn() {
    // Nothing is opened from here: an answer that comes later is not a click, and a browser may block a tab it
    // opens. The view read after it carries the address, and the page makes a link of it for the one click.
    await send('sign-in', `/api/harnesses/${id}/door/consent`, { method: 'POST', headers: DOOR_PAGE_HEADERS }, 'The sign-in did not start')
  }

  async function cancelSignIn() {
    await send('cancel', `/api/harnesses/${id}/door/consent`, { method: 'DELETE', headers: DOOR_PAGE_HEADERS }, 'The sign-in was not cancelled')
  }

  async function act(verb: 'start' | 'stop') {
    const body = await send(verb, `/api/harnesses/${id}/${verb}`, { method: 'POST' }, verb === 'start' ? 'It did not start' : 'It did not stop')
    if (body) toast.success(verb === 'stop' ? 'Stopped' : 'The cell was checked and the agent is starting')
  }

  async function signOut(local: boolean) {
    const body = await send(local ? 'clear' : 'sign-out', `/api/harnesses/${id}/door/revoke`, { method: 'POST', headers: { ...json, ...DOOR_PAGE_HEADERS }, body: JSON.stringify(local ? { local: true } : {}) }, 'The bot was not signed out')
    if (!body) return
    if (typeof body.note === 'string') setRefusal({ title: 'One more thing to do', text: body.note })
    else toast.success('Signed out')
  }

  // ---- the one card -------------------------------------------------------

  const dryRunLines = !running && view.dryRun && view.dryRun.result !== 'ready' ? inOrder(view.dryRun.lines.map(dryRunLine)) : []
  const firstRefused = refused?.problems[0]
  const refusedUnderMore = refused?.problems.find((p) => p.area !== 'page' && p.area !== null)
  const notice: Notice | null =
    // A refused save: the field, where it is, and what is wrong with it. The rest are said beside their fields.
    firstRefused ? {
      title: 'It was not saved', text: `${firstRefused.field}${whereOf(firstRefused)}: ${firstRefused.say}`, more: refused!.problems.length - 1,
      ...(refused!.sentences.length > 0 ? { details: refused!.sentences } : {}), ...(refusedUnderMore ? { open: refusedUnderMore.area as string } : {}),
    }
    // What the last thing asked for came to. A refused start that left a dry run is said by the dry run, as words.
    : refusal && !(refusal.title === 'It did not start' && dryRunLines.length > 0) ? refusal
      : waiting && consent.url !== undefined && address === undefined ? { title: 'The sign-in tab cannot be opened', text: 'The address of the sign-in tab is not one this page opens. Cancel, then sign in again.', strong: true }
      : consent.state === 'failed' || consent.state === 'timed-out' ? {
        title: consent.code === 'wrong-account' ? 'That was another account, not the bot' : 'The sign-in did not go through',
        text: consent.guidance ?? 'Sign in again.', strong: consent.code === 'wrong-account',
      }
      : dryRunLines.length > 0 ? { title: 'It did not start', text: dryRunLines[0].text, more: dryRunLines.filter((l) => l.code !== undefined).length - (dryRunLines[0].code === undefined ? 0 : 1) }
      : !running && room?.refused ? { title: 'The last start was refused', text: room.refused.guidance }
      : dirty ? null
      : filled && areas.length > 0 ? { title: 'One more thing before it can start', text: `Fill in ${areas.join(', ')}. It is under More.`, open: areas[0] }
      // With the bot signed in, what is left here is about the files the operator named.
      : ready && signedIn && !running && view.problems.secrets.length > 0 ? { title: 'One more thing before it can start', text: view.problems.secrets[0], more: view.problems.secrets.length - 1, open: 'Model and budget' }
      : null

  const status =
    running && room?.waitingForAgent ? 'Starting. Waiting for the agent to join; it reads the channel once it has.'
      : running ? `Running since ${when(view.status.startedAt)}.`
      : waiting && dirty ? 'Finish or cancel the sign-in, then save your changes.'
      : waiting ? (consent.url === undefined ? 'Getting the sign-in ready…' : 'Waiting for you to approve in the sign-in tab…')
      : dirty ? 'You have changes that are not saved.'
      : !filled ? 'Not set up yet. Fill in the three things below, then save.'
      : areas.length > 0 ? 'Almost there. One more thing is needed under More.'
      : !signedIn ? (consent.state === 'cancelled' ? 'The sign-in was cancelled. Next: sign in as the bot.' : 'Saved. Next: sign in as the bot.')
      : 'Signed in as the bot. Ready to start.'

  const step: 'save' | 'waiting' | 'sign-in' | 'start' | 'stop' =
    // A sign-in that waits keeps its link and its Cancel whatever else is on the page: nothing is saved until it is settled.
    waiting ? 'waiting' : dirty || !ready ? (running && !dirty ? 'stop' : 'save') : running ? 'stop' : signedIn ? 'start' : 'sign-in'

  return (
    <div className="space-y-4">
      <p role="status" aria-live="polite" className="text-sm">{status}</p>

      {/* While a sign-in waits the three are not to be changed: it was asked for with what is in them, and a save is refused until it is settled. */}
      <fieldset disabled={waiting || lookingUp !== null} className="min-w-0 space-y-2 [&_label>span:last-child]:[overflow-wrap:anywhere] [&:disabled_label]:opacity-60">
      <Card title="Set-up">
        <Field label="Bot account" hint={refusedAt('bot') ?? botProblem ?? why('Bot account') ?? (handles[k.did] !== undefined ? 'Looked up from this handle. The account id is what is saved.' : `The account the agent posts as. Type its account id, or type its handle and look it up. An account id looks like ${EXAMPLE_ACCOUNT}.`)}>
          <Text name="colibri.did" value={k.did} onChange={(did) => { setLookUpSaid(null); colibri({ did: did.trim() }) }} placeholder="did:plc:…" />
          {botHandle !== undefined && lookUpButton('bot', k.did)}
          {handles[k.did] !== undefined && <span className="block w-fit max-w-full rounded bg-muted px-2 py-0.5 text-xs font-mono [overflow-wrap:anywhere]">{handles[k.did]}</span>}
        </Field>
        <Field label="Channel" hint={roomProblem ?? why('Channel') ?? (fromLink ? 'Read from the link you pasted. This reference is what is saved.' : `The one channel it is in. Paste a link to it on colibri.social, or its reference. A reference looks like ${EXAMPLE_CHANNEL}.`)}>
          {/* A link to the channel is read as its reference as it is pasted: the field holds what is saved. */}
          <Text name="colibri.space" value={k.space} onChange={(space) => { const read = channelFromLink(space); setFromLink(read !== undefined); colibri({ space: read ?? space.trim() }) }} placeholder="at:space/…" />
        </Field>
        <Field label="Who can approve" hint={refusedAt('approver') ?? (approverHandle !== undefined ? 'That is a handle. Look it up to add the account id.' : undefined) ?? notAdded ?? why('Who can approve') ?? "The people whose yes counts when the agent asks to use a tool. Add each one's account id, or type a handle and look it up. Each needs to have posted once in the channel."}>
          {/* What cannot be added stays in the box, and why is said under it. A looked-up account is shown with its handle beside it. */}
          <TagInput
            key={approverBox}
            values={k.adminDids} onChange={(adminDids) => { setNotAdded(null); colibri({ adminDids }) }} placeholder="did:plc:… then Enter"
            validate={(v) => { const why = approverProblem(v); setNotAdded(why ?? null); return why === undefined }}
            onInputChange={(v) => { setApproverTyped(v); setLookUpSaid(null) }}
            renderTag={(v) => (handles[v] !== undefined ? `${v} (${handles[v]})` : v)}
          />
          {approverHandle !== undefined && lookUpButton('approver', approverTyped)}
        </Field>
      </Card>
      {waiting && <p className="text-xs text-muted-foreground">Finish or cancel the sign-in to change these.</p>}
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        {step === 'save' && (
          <Button size="sm" disabled={!dirty || busy !== null || botProblem !== undefined || roomProblem !== undefined} onClick={save}>
            {busy === 'save' ? (running ? 'Checking the new settings…' : 'Saving…') : 'Save'}
          </Button>
        )}
        {step === 'sign-in' && (
          <>
            <Button size="sm" disabled={busy !== null} onClick={signIn}>{busy === 'sign-in' ? 'Getting the sign-in ready…' : 'Sign in as the bot'}</Button>
            <span className="text-xs text-muted-foreground">You then open a sign-in tab. Approve there as the bot account, not as yourself.</span>
          </>
        )}
        {step === 'waiting' && (
          <>
            {/* A link the operator clicks: the tab is opened by that click and by nothing else, and is given no way back to this page. */}
            {address && <a className={buttonVariants({ size: 'sm' })} href={address} target="_blank" rel="noopener noreferrer">Open the sign-in tab</a>}
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={cancelSignIn}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel'}</Button>
            <span className="text-xs text-muted-foreground">Approve there as the bot account, not as yourself.</span>
          </>
        )}
        {step === 'start' && <Button size="sm" disabled={busy !== null} onClick={() => act('start')}>{busy === 'start' ? 'Checking the cell…' : 'Start'}</Button>}
        {step === 'stop' && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setAsking('stop')}>{busy === 'stop' ? 'Stopping…' : 'Stop'}</Button>}
        {step === 'save' && running && <span className="text-xs text-muted-foreground">Save checks the new settings, then restarts the agent on them.</span>}
      </div>

      {notice ? (
        <NoticeCard notice={notice}>
          {notice.open || notice.clear ? (
            <>
              {notice.open && <Button size="sm" variant="outline" onClick={() => setMoreOpen(true)}>Open More</Button>}
              {notice.clear && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setAsking('clear')}>Clear the sign-in here</Button>}
            </>
          ) : null}
        </NoticeCard>
      ) : running && (
        <Hearing rules={view.record.rules} room={room} />
      )}

      <details open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <summary className="cursor-pointer text-sm font-medium">More</summary>
        {moreOpen && (
          <div className="mt-3 space-y-2">
            <Section title="Model and budget" openFirst={notice?.open === 'Model and budget'} problems={inPart('Model and budget')}>
              <Field label="Model base URL" hint={why('Model base URL') ?? "OpenAI-compatible, https, ending in /v1."}>
                <Text name="model.baseUrl" value={r.model.baseUrl} onChange={(baseUrl) => model({ baseUrl })} placeholder="https://…/v1" />
              </Field>
              <Field label="Model" hint={why('Model')}><Text name="model.id" value={r.model.id} onChange={(modelId) => model({ id: modelId })} placeholder="provider/model" /></Field>
              <Field label="Model key file" hint={why('Model key file') ?? "The path of a file only you can read, outside the repo, that holds the model key. Never paste a key into this page."}>
                <Text name="secrets.modelKeyFile" value={draft.secrets.modelKeyFile} onChange={(modelKeyFile) => secret({ modelKeyFile })} placeholder="/full/path/to/the/file" />
              </Field>
              <Field label="Monthly budget, USD" hint={why('Monthly budget, USD') ?? "After it, model calls are refused until the next month."}>
                <Amount name="budget.monthlyUsd" value={r.budget.monthlyUsd} onChange={(monthlyUsd) => set({ ...r, budget: { monthlyUsd } })} />
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="USD per million tokens in" hint={why('USD per million tokens in')}><Amount name="model.usdPerMTokIn" value={r.model.usdPerMTokIn} onChange={(usdPerMTokIn) => model({ usdPerMTokIn })} /></Field>
                <Field label="USD per million tokens out" hint={why('USD per million tokens out')}><Amount name="model.usdPerMTokOut" value={r.model.usdPerMTokOut} onChange={(usdPerMTokOut) => model({ usdPerMTokOut })} /></Field>
              </div>
            </Section>
            <Section title="Who else it hears" openFirst={notice?.open === 'Who else it hears'} problems={inPart('Who else it hears')}>
              <Field label="Other people" hint={why('Other people') ?? "Heard, but their yes does not count. Account ids."}>
                <TagInput values={k.allowedDids} onChange={(allowedDids) => colibri({ allowedDids })} validate={(v) => COLIBRI_ACCOUNT.test(v)} placeholder="did:plc:…" />
              </Field>
              <Field label="Roles" hint={why('Roles') ?? "Holders of these roles are heard. A role's key, one word."}>
                <TagInput values={k.allowedRoleKeys} onChange={(allowedRoleKeys) => colibri({ allowedRoleKeys })} placeholder="role key" />
              </Field>
              <Field label="Roles that can approve" hint={why('Roles that can approve') ?? "Holders of these roles can say yes or no when the agent asks to use a tool, as an admin can. Read from the community's member records. A role's key, one word."}>
                <TagInput values={k.approverRoleKeys ?? []} onChange={(keys) => colibri({ approverRoleKeys: keys.length > 0 ? keys : undefined })} placeholder="role key" />
              </Field>
              <Field label="Names it answers to" hint={why('Names it answers to') ?? "What people write to mention it, with no @ in front."}>
                <TagInput values={k.mentionNames} onChange={(mentionNames) => colibri({ mentionNames })} placeholder="name" />
              </Field>
              <Toggle label="Only when mentioned" hint={why('Only when mentioned') ?? "Answer only when the bot is mentioned."} checked={k.mentionRequired} onChange={(mentionRequired) => colibri({ mentionRequired })} />
              <Toggle label="Anyone in the channel" hint={why('Anyone in the channel') ?? "Hear anyone who can post there. Such an agent gets no shell or file tools."} checked={k.anyoneInChannel} onChange={(anyoneInChannel) => colibri({ anyoneInChannel })} />
              <Toggle label="Say one line at the first start" hint={why('Say one line at the first start') ?? "The channel lists the bot once it has posted. Until it has, nothing it asks there can be answered."} checked={k.announce !== false} onChange={(announce) => colibri({ announce })} />
              <Field label="Other bots" hint={why('Other bots')}>
                <select name="colibri.bots" value={k.bots} onChange={(e) => colibri({ bots: e.target.value as Rules['colibri']['bots'] })} className={inputClass}>
                  <option value="none">Ignore all of them</option>
                  <option value="mentions">Hear the named bots when they mention it</option>
                </select>
              </Field>
              <Field label="Named bots" hint={why('Named bots') ?? "The accounts known to be bots."}>
                <TagInput values={k.botRoster} onChange={(botRoster) => colibri({ botRoster })} validate={(v) => COLIBRI_ACCOUNT.test(v)} placeholder="did:plc:…" />
              </Field>
            </Section>
            <Section title="Persona" openFirst={notice?.open === 'Persona'} problems={inPart('Persona')}>
              <DoorPersonaCard rules={r} savedPrompt={view.systemPrompt ?? null} onChange={(persona) => set({ ...r, persona })} />
            </Section>
            <Section title="Tools" openFirst={notice?.open === 'Tools'} problems={inPart('Tools')}>
              <DoorToolsCard rules={r} harness={view.harness.runtime} onChange={(tools) => set({ ...r, tools })}
                searchKeyFile={draft.secrets.searchKeyFile ?? ''} onSearchKeyFile={(searchKeyFile) => secret({ searchKeyFile })} />
              <DoorMemoryCard
                rules={r} harnessLabel={view.harness.label} keepsScratch={toolSupport(view.harness.runtime).keepScratch}
                writes={!k.anyoneInChannel && (modeOf(r.tools, 'file_write', view.harness.runtime) !== 'never' || modeOf(r.tools, 'shell', view.harness.runtime) !== 'never')}
                onChange={(patch) => {
                  const next = { ...r, ...patch }
                  if ('memory' in patch && patch.memory === undefined) delete next.memory
                  set(next)
                }}
              />
            </Section>
            <Section title="Details">
              <Details view={view} signedIn={signedIn} />
            </Section>
            <Section title="Log"><Logs id={id} /></Section>
            <Section title="Receipts"><Receipts id={id} /></Section>
            <Section title="Run it under a supervisor">
              <p className="text-xs text-muted-foreground">
                Start runs the agent as a background process. To have it restarted when it exits with an error, run it under pm2 instead:
              </p>
              <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs font-mono">{view.supervisor.command}</pre>
            </Section>
            <Section title="Sign out or remove">
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" variant="outline" disabled={busy !== null || !signedIn || running || waiting} onClick={() => setAsking('sign-out')}>
                  {busy === 'sign-out' ? 'Signing out…' : 'Sign the bot out'}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {!signedIn ? 'Nobody is signed in as the bot.' : running ? 'Stop the agent first.' : 'Ends the sign-in at the bot account\'s server.'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" variant="outline" disabled={busy !== null || signedIn || waiting} onClick={() => setAsking('remove')} className="text-destructive border-destructive/30 hover:bg-destructive/10">
                  Remove
                </Button>
                <span className="text-xs text-muted-foreground">
                  {signedIn ? 'Sign the bot out first. Removing it now would leave the sign-in good at the bot account\'s server, with nothing here to end it.' : 'Forgets the agent and its settings.'}
                </span>
              </div>
            </Section>
          </div>
        )}
      </details>

      <ConfirmDialog
        open={asking !== null}
        {...CONFIRM[asking ?? 'stop'](name)}
        onCancel={() => setAsking(null)}
        onConfirm={() => {
          const what = asking
          setAsking(null)
          if (what === 'stop') act('stop')
          else if (what === 'sign-out') signOut(false)
          else if (what === 'clear') signOut(true)
          else if (what === 'remove') remove()
        }}
      />
    </div>
  )
}

const CONFIRM: Record<Asking, (name: string) => { title: string; description: string; confirmLabel: string }> = {
  stop: (name) => ({ title: `Stop ${name}?`, description: 'It drops the conversation it is in the middle of, its cell is removed, and it stays offline until you start it again.', confirmLabel: 'Stop' }),
  'sign-out': (name) => ({ title: `Sign ${name}'s bot out?`, description: 'This ends the sign-in at the bot account\'s server and removes it from this machine. To start the agent again, you sign in as the bot again.', confirmLabel: 'Sign out' }),
  clear: (name) => ({ title: `Clear ${name}'s sign-in here?`, description: 'This removes the sign-in from this machine only. It is not ended at the bot account\'s server: remove this app\'s access in the bot account\'s own settings.', confirmLabel: 'Clear' }),
  remove: (name) => ({ title: `Remove ${name}?`, description: 'This forgets its rules, its receipts and its spend record. The model key file is left where it is.', confirmLabel: 'Remove' }),
}

/** One card: what happened, and the one thing to do next. */
function NoticeCard({ notice, children }: { notice: Notice; children?: React.ReactNode }) {
  return (
    <div role="alert" className={`rounded-xl border bg-[var(--surface)] p-4 space-y-2 ${notice.strong ? 'border-destructive/50' : 'border-[var(--border)]'}`}>
      <h3 className="font-medium text-sm">{notice.title}</h3>
      <p className="text-sm break-words">{notice.text}</p>
      {notice.details && notice.details.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-0.5 break-words">
          {notice.details.map((d, i) => <li key={i}>{d}</li>)}
        </ul>
      )}
      {notice.more !== undefined && notice.more > 0 && (
        <p className="text-xs text-muted-foreground">{notice.more === 1 ? 'One more thing comes after this.' : `${notice.more} more things come after this.`}</p>
      )}
      {children && <div className="flex flex-wrap gap-2">{children}</div>}
    </div>
  )
}

const people = (n: number): string => (n === 1 ? '1 person' : `${n} people`)

/** What a running agent can and cannot hear: who is listed, and how many of them the channel does not let it hear yet. */
function Hearing({ rules, room }: { rules: Rules; room: PageView['colibri']['room'] }) {
  const k = rules.colibri
  const listed = new Set([...k.adminDids, ...k.allowedDids]).size
  const who = k.anyoneInChannel ? 'Anyone who can post in the channel' : `The ${people(listed)} you listed${k.allowedRoleKeys.length > 0 ? ', and holders of the roles you named' : ''}`
  const cannot =
    !room ? 'The channel has not been read yet. Look again in a moment.'
      : room.waitingForAgent ? 'Anyone, for the moment: the agent has not joined yet. What is said meanwhile waits in the channel and reaches it once it has.'
      : room.state !== 'live' && room.state !== 'idle' ? 'It is not connected to the channel right now. Stop it, then start it again. Details, under More, has the reason.'
      : room.unheard === null ? 'Who can be heard is not known yet.'
      : room.unheard.count === 0 ? 'Nobody you listed. Everyone else is ignored.'
      : `${people(room.unheard.count)} you listed${room.unheard.mayAnswer > 0 ? `, ${room.unheard.mayAnswer} of whom can approve` : ''}. Everyone else is ignored.`
  return (
    <Card title="What it can hear">
      {/* Each under its own label, so neither is squeezed on a narrow screen. */}
      <div className="text-sm">
        <p className="text-muted-foreground">It hears</p>
        <p>{`${who}${k.mentionRequired ? ', when they mention it' : ''}.`}</p>
      </div>
      <div className="text-sm">
        <p className="text-muted-foreground">It cannot hear yet</p>
        <p>{cannot}</p>
      </div>
      {room && room.warned.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-0.5">
          {room.warned.map((w) => <li key={w.code}>{w.guidance}</li>)}
        </ul>
      )}
    </Card>
  )
}

/** One closed part of "More". What is in it is drawn once it has been opened. */
function Section({ title, openFirst = false, problems = [], children }: { title: string; openFirst?: boolean; problems?: SaveProblem[]; children: React.ReactNode }) {
  const [open, setOpen] = useState(openFirst)
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-md border border-[var(--border)] p-3">
      <summary className="cursor-pointer text-sm">{title}</summary>
      {open && (
        <div className="mt-3 space-y-3">
          {/* What a refused save said of a field this part draws with a card of its own. */}
          {problems.map((p) => <p key={p.field + p.say} className="text-xs text-muted-foreground"><span className="text-foreground">{p.field}:</span> {p.say}</p>)}
          {children}
        </div>
      )}
    </details>
  )
}

function Details({ view, signedIn }: { view: PageView; signedIn: boolean }) {
  const { status, usage, harness } = view
  const room = view.colibri.room
  const sealed = status.cellSealed === null ? 'not checked yet. It is checked at every Start' : status.cellSealed ? 'yes' : 'no'
  return (
    <div className="space-y-2">
      <Row label="Agent" value={status.state === 'running' ? `running since ${when(status.startedAt)}` : 'stopped'} />
      <Row label="Signed in as the bot" value={signedIn ? 'yes' : 'no'} />
      <Row label="Harness" value={`${harness.label} ${harness.version}, pinned`} />
      <Row label="Cell sealed" value={status.sealCheckedAt ? `${sealed} (checked ${when(status.sealCheckedAt)})` : sealed} />
      {status.state === 'running' && <Row label="Settings in force" value={status.rulesInForce ? 'the ones on record' : 'older ones than on record. Save, or stop and start, to apply them'} />}
      <Row label={`Spent in ${usage.month}`} value={`${usd(usage.spentThisMonthUsd)} of ${usd(usage.budgetMonthlyUsd)}`} />
      {room && (
        <>
          <Row label="Channel, as last read" value={`${room.state}${room.why ? `: ${room.why}` : ''} (${when(room.at)})`} />
          <Row label="Channel lists the bot" value={room.listed ? 'yes' : 'no'} />
          {room.unheard && room.unheard.count > 0 && (
            <Row label="Cannot be heard" value={`${room.unheard.notListed} not posted yet, ${room.unheard.noKey} with no key, ${room.unheard.unreachable} not looked up`} />
          )}
          {room.failedPosts > 0 && <Row label="Posts the channel did not take" value={String(room.failedPosts)} />}
          {!room.grantStored && <Row label="Sign-in" value="the newest one could not be saved on this machine" />}
        </>
      )}
      <div className="text-xs text-muted-foreground">
        <p>What {harness.label} cannot do here:</p>
        <ul className="list-disc pl-5 space-y-0.5">
          {harness.limits.map((limit) => <li key={limit}>{limit}</li>)}
        </ul>
      </div>
    </div>
  )
}
