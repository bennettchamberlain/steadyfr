import {createHmac, timingSafeEqual} from 'node:crypto'
import {wallClock} from './notionLead'

/**
 * Dialpad call events → "Steady - Offline Conversions" (Notion), live.
 *
 * Dialpad POSTs a call event to /api/dialpad-webhook on every subscribed call
 * state. This does, per call, what the morning sweep's `dialpad-calls.mjs` does
 * from the daily export, so both write the same lines and skip each other's work
 * (a Call Log line ends in `#<call id>`, the id of the call's first leg):
 *   - Known lead (phone matches a row): prepend a Call Log line.
 *   - New number calling the Steady line (or an Ippei tracking number): a website
 *     `Phone tap · …` row up to 15 min before the call becomes the lead; otherwise
 *     a `Caller (xxx) xxx-xxxx · call | voicemail | missed call` row is created.
 * Naming callers from transcripts stays with the morning sweep (needs AI).
 * `recap_summary` events add Dialpad's Ai Recap to the row's Notes (no new rows).
 * Missed calls and voicemails to us add a "Call back …" task to the Notion
 * "Daily Tasks (automated)" list (one per number per day; see addCallbackTask).
 *
 * Only the call's first leg (no entry_point_call_id) logs or creates; later legs
 * and later states (voicemail_uploaded …) only upgrade a line that's already
 * there (missed → voicemail / answered). New rows are created only on `hangup`,
 * so a call's several events can't create two rows.
 */

const NOTION_VERSION = '2022-06-28'
const TIME_ZONE = 'America/Los_Angeles'
const DATABASE_ID = process.env.NOTION_DATABASE_ID?.trim() || '3f101274-8342-804a-b00a-d041a2867b1b'

const TASKS_DATABASE_ID =
  process.env.DAILY_TASKS_DATABASE_ID?.trim() || '41001274-8342-80f9-b4c4-e3b639f85f93'
/** Lead stages that never get a callback task. */
const NO_CALLBACK_STAGES = new Set(['Spam / Invalid', 'Dead'])

const STEADY_LINE = '+14153473270'
/** Affiliate (Ippei) tracking numbers → Source "Affiliate Recommendation". */
const IPPEI = ['+15103909618', '+19254386219']
/** Our own numbers (Steady line, Superhot user line, Ippei, owner's cell) — never leads. */
const OWN = new Set([STEADY_LINE, '+14158548563', ...IPPEI, '+19259486493'])
const AUTO_NAME = /^Caller \(\d{3}\) \d{3}-\d{4} · (call|voicemail|missed call)$/
const TAP_LINK_MIN = 15
const TAP_LOOK_MIN = 45
const MAX_LOG = 1900

/** States that mean a call (or its voicemail) is finished. Others are ignored. */
const HANDLED_STATES = new Set(['hangup', 'missed', 'voicemail', 'voicemail_uploaded'])

// ---------------------------------------------------------------------------
// Signature (HS256 JWT signed with the webhook's shared secret)
// ---------------------------------------------------------------------------

function base64UrlDecode(part: string): Buffer {
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

/**
 * Verify an HS256 JWT with `secret` and return its payload, or null if the
 * token is malformed, uses another algorithm, has a bad signature or is expired.
 */
export function verifyDialpadJwt(token: string, secret: string): Record<string, unknown> | null {
  const parts = token.trim().split('.')
  if (parts.length !== 3 || !secret) return null
  const [headerPart, payloadPart, signaturePart] = parts
  let header: {alg?: string}
  try {
    header = JSON.parse(base64UrlDecode(headerPart).toString('utf8'))
  } catch {
    return null
  }
  if (header.alg !== 'HS256') return null

  const expected = createHmac('sha256', secret).update(`${headerPart}.${payloadPart}`).digest()
  const given = base64UrlDecode(signaturePart)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(base64UrlDecode(payloadPart).toString('utf8'))
  } catch {
    return null
  }
  if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return null
  return payload
}

/** Pull the JWT out of a webhook body: a bare token, or a JSON string holding one. */
export function extractJwt(body: string): string | null {
  let text = body.trim()
  if (text.startsWith('"')) {
    try {
      text = String(JSON.parse(text))
    } catch {
      return null
    }
  }
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(text) ? text : null
}

// ---------------------------------------------------------------------------
// Call event → call summary
// ---------------------------------------------------------------------------

export type DialpadCallEvent = {
  call_id?: string | number
  entry_point_call_id?: string | number | null
  state?: string
  direction?: string
  external_number?: string
  internal_number?: string
  contact?: {name?: string; phone?: string} | null
  target?: {name?: string; phone?: string} | null
  date_started?: number | string | null
  date_connected?: number | string | null
  date_ended?: number | string | null
  voicemail_link?: string | null
  /** Dialpad Ai Recap of the call (sent with state `recap_summary`). Shape not documented: string or list. */
  recap_summary?: unknown
}

type Outcome = 'missed' | 'short' | 'voicemail' | 'answered'
const OUTCOME_RANK: Record<Outcome, number> = {missed: 0, short: 1, voicemail: 2, answered: 3}

type CallSummary = {
  callId: string
  isFirstLeg: boolean
  state: string
  phone: string
  direction: 'inbound' | 'outbound'
  startMs: number
  talkSec: number
  outcome: Outcome
  outcomeText: string
  toUs: boolean
  ippei: boolean
  callerId: string
  line: string
}

export function e164(raw: unknown): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '')
  if (digits.length === 11 && digits[0] === '1') digits = digits.slice(1)
  return digits.length === 10 ? `+1${digits}` : null
}

const pretty = (phone: string) => `(${phone.slice(2, 5)}) ${phone.slice(5, 8)}-${phone.slice(8)}`

function fmtDur(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return minutes ? `${minutes}m ${rest}s` : `${rest}s`
}

function toMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** "2026-12-16 1:05 PM" in Pacific time — same format as the sweep script. */
function stamp(ms: number) {
  const wall = wallClock(new Date(ms), TIME_ZONE)
  const [date, time] = wall.split('T')
  let hour = Number(time.slice(0, 2))
  const meridiem = hour >= 12 ? 'PM' : 'AM'
  hour = hour % 12 || 12
  return `${date} ${hour}:${time.slice(3, 5)} ${meridiem}`
}

function outcomeText(outcome: Outcome, direction: string, talkSec: number) {
  if (outcome === 'voicemail') return 'voicemail'
  if (outcome === 'missed') return direction === 'outbound' ? 'no answer' : 'missed'
  return `${direction === 'outbound' ? 'connected' : 'answered'} ${fmtDur(talkSec)}`
}

/** Summarise one event, or explain why it's ignored. */
export function summarizeCall(event: DialpadCallEvent): CallSummary | {ignore: string} {
  const state = String(event.state ?? '')
  if (!HANDLED_STATES.has(state)) return {ignore: `state ${state || '(none)'}`}
  if (!event.call_id) return {ignore: 'no call_id'}
  const phone = e164(event.external_number)
  if (!phone) return {ignore: 'no outside number'}
  if (OWN.has(phone)) return {ignore: 'own number'}
  const startMs = toMs(event.date_started)
  if (!startMs) return {ignore: 'no date_started'}

  const entry = event.entry_point_call_id ? String(event.entry_point_call_id) : ''
  const callId = entry || String(event.call_id)
  const isFirstLeg = !entry || entry === String(event.call_id)
  const direction = event.direction === 'outbound' ? 'outbound' : 'inbound'
  const connected = toMs(event.date_connected)
  const ended = toMs(event.date_ended)
  const talkSec = connected && ended && ended > connected ? (ended - connected) / 1000 : 0
  const voicemail = state.startsWith('voicemail') || Boolean(event.voicemail_link)
  const outcome: Outcome = voicemail
    ? 'voicemail'
    : connected
      ? talkSec >= 60
        ? 'answered'
        : 'short'
      : 'missed'
  const internal = e164(event.internal_number)
  const targetName = event.target?.name ?? ''
  const contactName = event.contact?.name?.trim() ?? ''
  const callerId =
    contactName && !/Steady Fence|Superhot/i.test(contactName) && !e164(contactName)
      ? contactName
      : ''
  const text = outcomeText(outcome, direction, talkSec)

  return {
    callId,
    isFirstLeg,
    state,
    phone,
    direction,
    startMs,
    talkSec,
    outcome,
    outcomeText: text,
    toUs:
      direction === 'inbound' &&
      ((internal !== null && (internal === STEADY_LINE || IPPEI.includes(internal))) ||
        targetName === 'Steady Fence & Railing'),
    ippei: internal !== null && IPPEI.includes(internal),
    callerId,
    line: `${stamp(startMs)} · ${direction} · ${text} · #${callId}`,
  }
}

/** Rank of the outcome written in an existing Call Log line (for upgrades). */
function lineRank(line: string): number {
  if (/· voicemail ·/.test(line)) return OUTCOME_RANK.voicemail
  const talk = /· (?:answered|connected) (?:(\d+)m )?\d+s ·/.exec(line)
  if (talk) return Number(talk[1] ?? 0) >= 1 ? OUTCOME_RANK.answered : OUTCOME_RANK.short
  return OUTCOME_RANK.missed
}

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

type NotionPage = {id: string; url?: string; properties: Record<string, any>} // eslint-disable-line @typescript-eslint/no-explicit-any

async function notion<T>(
  path: string,
  method: 'GET' | 'POST' | 'PATCH',
  body?: unknown,
): Promise<T> {
  const token = process.env.NOTION_TOKEN?.trim()
  if (!token) throw new Error('NOTION_TOKEN is not set')
  const response = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok)
    throw new Error(`Notion ${method} ${path}: ${response.status} ${text.slice(0, 200)}`)
  return JSON.parse(text) as T
}

const plain = (
  value: {rich_text?: {plain_text: string}[]; title?: {plain_text: string}[]} | undefined,
) => (value?.rich_text ?? value?.title ?? []).map((t) => t.plain_text).join('')
const richText = (s: string) => ({rich_text: [{text: {content: s.slice(0, 1990)}}]})
const title = (s: string) => ({title: [{text: {content: s.slice(0, 200)}}]})

type Lead = {id: string; url: string; name: string; stage: string; notes: string; log: string}

function toLead(page: NotionPage): Lead {
  return {
    id: page.id,
    url: page.url ?? '',
    name: plain(page.properties.Name),
    stage: page.properties['Lead Stage']?.status?.name ?? '',
    notes: plain(page.properties.Notes),
    log: plain(page.properties['Call Log']),
  }
}

/** Oldest row whose Phone matches in any of the formats used in the database. */
async function findLead(phone: string): Promise<Lead | null> {
  const d = phone.slice(2)
  const result = await notion<{results: NotionPage[]}>(`databases/${DATABASE_ID}/query`, 'POST', {
    page_size: 5,
    sorts: [{timestamp: 'created_time', direction: 'ascending'}],
    filter: {
      or: [
        {property: 'Phone', phone_number: {equals: phone}},
        {property: 'Phone', phone_number: {contains: d}},
        {
          property: 'Phone',
          phone_number: {contains: `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`},
        },
        {
          property: 'Phone',
          phone_number: {contains: `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`},
        },
      ],
    },
  })
  return result.results[0] ? toLead(result.results[0]) : null
}

/** Pacific offset in ms at an instant (e.g. -8h). */
function pacificOffsetMs(instantMs: number) {
  return Date.parse(`${wallClock(new Date(instantMs), TIME_ZONE)}Z`) - instantMs
}

/** A Notion date start → ms. Starts without an offset are Pacific wall clock (tap rows). */
function notionDateMs(start: string): number {
  if (/[zZ]|[+-]\d\d:\d\d$/.test(start)) return Date.parse(start)
  const asUtc = Date.parse(`${start.slice(0, 19)}Z`)
  return asUtc - pacificOffsetMs(asUtc)
}

/** Closest `Phone tap · …` row from 45 min before to 2 min after the call. */
async function findTap(call: CallSummary) {
  const result = await notion<{results: NotionPage[]}>(`databases/${DATABASE_ID}/query`, 'POST', {
    page_size: 10,
    filter: {
      and: [
        {property: 'Name', title: {starts_with: 'Phone tap'}},
        {
          property: 'Date',
          date: {on_or_after: new Date(call.startMs - TAP_LOOK_MIN * 60e3).toISOString()},
        },
        {property: 'Date', date: {on_or_before: new Date(call.startMs + 2 * 60e3).toISOString()}},
      ],
    },
  })
  const taps = result.results
    .map((page) => {
      const start: string = page.properties.Date?.date?.start ?? ''
      return {...toLead(page), minBefore: start ? (call.startMs - notionDateMs(start)) / 60e3 : NaN}
    })
    .filter((tap) => Number.isFinite(tap.minBefore) && tap.minBefore >= -2)
    .sort((a, b) => Math.abs(a.minBefore) - Math.abs(b.minBefore))
  return taps[0] ?? null
}

function prependLog(log: string, line: string) {
  let s = log ? `${line}\n${log}` : line
  if (s.length > MAX_LOG) s = s.slice(0, MAX_LOG).replace(/\n[^\n]*$/, '')
  return s
}

const nameSuffix = (outcome: Outcome) =>
  outcome === 'answered' ? 'call' : outcome === 'voicemail' ? 'voicemail' : 'missed call'

// ---------------------------------------------------------------------------
// Event handling
// ---------------------------------------------------------------------------

export type CallEventResult =
  | {action: 'ignored'; reason: string}
  | {
      action:
        | 'already-logged'
        | 'logged'
        | 'upgraded'
        | 'created'
        | 'linked-tap'
        | 'recap-added'
        | 'recap-exists'
      callId: string
      row: string
      dryRun: boolean
      task?: string
    }

const MAX_RECAP = 700
const NOTES_LIMIT = 1990
/** Dialpad sends this stock text instead of a recap for short calls and voicemails. */
const RECAP_PLACEHOLDER = /summaries are (currently )?not generated for short calls/i

/** Flatten the recap payload (string, list of strings, or objects with text/content/summary). */
export function recapText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(recapText).filter(Boolean).join(' ')
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    return recapText(v.content ?? v.text ?? v.summary ?? v.value ?? '')
  }
  return ''
}

/**
 * `recap_summary` event: add Dialpad's Ai Recap to the Notes of the row that has
 * this call (found by phone). Never creates a row or renames one; naming stays
 * with the morning sweep. Idempotent per call (`#<call id>` in the note).
 */
async function handleRecap(event: DialpadCallEvent, dryRun: boolean): Promise<CallEventResult> {
  const phone = e164(event.external_number)
  if (!phone || OWN.has(phone)) return {action: 'ignored', reason: 'recap: no outside number'}
  if (!event.call_id) return {action: 'ignored', reason: 'recap: no call_id'}
  const callId = event.entry_point_call_id
    ? String(event.entry_point_call_id)
    : String(event.call_id)
  let summary = recapText(event.recap_summary).replace(/\s+/g, ' ')
  if (!summary) return {action: 'ignored', reason: 'recap: empty summary'}
  if (RECAP_PLACEHOLDER.test(summary))
    return {action: 'ignored', reason: 'recap: placeholder (short call or voicemail)'}

  const lead = await findLead(phone)
  if (!lead) return {action: 'ignored', reason: 'recap: number on no row'}
  const marker = `Dialpad recap #${callId}`
  if (lead.notes.includes(marker) || lead.notes.includes(`Dialpad recap #${event.call_id}`)) {
    return {action: 'recap-exists', callId, row: lead.name, dryRun}
  }

  const today = wallClock(new Date(), TIME_ZONE).slice(0, 10)
  const prefix = `[webhook ${today}] ${marker}: `
  const room = NOTES_LIMIT - lead.notes.length - 1 - prefix.length
  if (room < 80) return {action: 'ignored', reason: 'recap: Notes is full'}
  const limit = Math.min(MAX_RECAP, room)
  if (summary.length > limit) summary = `${summary.slice(0, limit - 1).trimEnd()}…`
  const notes = `${lead.notes ? `${lead.notes}\n` : ''}${prefix}${summary}`

  if (!dryRun) await notion(`pages/${lead.id}`, 'PATCH', {properties: {Notes: richText(notes)}})
  return {action: 'recap-added', callId, row: lead.name, dryRun}
}

/**
 * Apply one Dialpad call event to Notion. With `dryRun`, reads Notion but writes
 * nothing (the result says what would happen).
 */
export async function handleCallEvent(
  event: DialpadCallEvent,
  {dryRun = false}: {dryRun?: boolean} = {},
): Promise<CallEventResult> {
  if (event.state === 'recap_summary') return handleRecap(event, dryRun)
  const call = summarizeCall(event)
  if ('ignore' in call) return {action: 'ignored', reason: call.ignore}
  const {result, lead} = await logCall(call, dryRun)
  if (result.action === 'ignored' || result.action === 'already-logged') return result
  // The call is logged; a task failure must not fail the webhook (Dialpad would retry the event).
  try {
    const task = await addCallbackTask(call, lead, event.voicemail_link ?? '', dryRun)
    return task ? {...result, task} : result
  } catch (err) {
    return {
      ...result,
      task: `failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`,
    }
  }
}

/** The lead a call was logged on, as the callback task needs it. */
type TaskLead = {id: string; name: string; stage: string; fromTap: boolean} | null

async function logCall(
  call: CallSummary,
  dryRun: boolean,
): Promise<{result: CallEventResult; lead: TaskLead}> {
  const done = (result: CallEventResult, lead: TaskLead = null) => ({result, lead})
  const write = async (path: string, method: 'POST' | 'PATCH', body: unknown) => {
    if (!dryRun) await notion(path, method, body)
  }
  const today = wallClock(new Date(), TIME_ZONE).slice(0, 10)
  const lead = await findLead(call.phone)

  if (lead) {
    const leadRef = {id: lead.id, name: lead.name, stage: lead.stage, fromTap: false}
    const lines = lead.log ? lead.log.split('\n') : []
    const index = lines.findIndex((l) => l.trimEnd().endsWith(`#${call.callId}`))
    if (index >= 0) {
      // Already logged (by an earlier event or the sweep): upgrade only if this event knows more.
      if (OUTCOME_RANK[call.outcome] <= lineRank(lines[index])) {
        return done({action: 'already-logged', callId: call.callId, row: lead.name, dryRun})
      }
      lines[index] = call.line
      const properties: Record<string, unknown> = {'Call Log': richText(lines.join('\n'))}
      const auto = AUTO_NAME.exec(lead.name)
      if (auto && auto[1] !== nameSuffix(call.outcome)) {
        properties.Name = title(lead.name.replace(/· [^·]+$/, `· ${nameSuffix(call.outcome)}`))
      }
      if (call.outcome === 'answered' && lead.stage === 'Not Contacted') {
        properties['Lead Stage'] = {status: {name: 'Contacted'}}
      }
      await write(`pages/${lead.id}`, 'PATCH', {properties})
      return done(
        {action: 'upgraded', callId: call.callId, row: lead.name, dryRun},
        {...leadRef, stage: properties['Lead Stage'] ? 'Contacted' : lead.stage},
      )
    }
    if (!call.isFirstLeg)
      return done({action: 'ignored', reason: 'later leg of a call not logged yet'})
    await write(`pages/${lead.id}`, 'PATCH', {
      properties: {'Call Log': richText(prependLog(lead.log, call.line))},
    })
    return done({action: 'logged', callId: call.callId, row: lead.name, dryRun}, leadRef)
  }

  if (!call.toUs)
    return done({action: 'ignored', reason: `${call.direction} call from a number on no row`})
  if (!call.isFirstLeg || call.state !== 'hangup') {
    return done({
      action: 'ignored',
      reason: 'new caller: rows are created on the first leg’s hangup only',
    })
  }

  const name = `Caller ${pretty(call.phone)} · ${nameSuffix(call.outcome)}`
  const stage = call.outcome === 'answered' ? 'Contacted' : 'Not Contacted'
  const tap = await findTap(call)
  const linked = tap !== null && tap.minBefore <= TAP_LINK_MIN
  const tapNote = linked
    ? ` Linked to website ${tap.name} (${Math.round(tap.minBefore)} min before the call; Source and ad click kept from the tap).`
    : tap
      ? ` Possible website tap: ${tap.name} (${Math.round(tap.minBefore)} min before; too far to link).`
      : ''
  const sourceNote = call.ippei
    ? ' Called an Ippei tracking number → Affiliate Recommendation.'
    : ''
  const callerNote = call.callerId ? ` Caller ID: "${call.callerId}".` : ''
  const note = `[webhook ${today}] ${linked ? 'Phone tap matched to' : 'Row created from'} a Dialpad call (${call.outcomeText}).${tapNote}${sourceNote}${callerNote}`

  if (linked && tap) {
    await write(`pages/${tap.id}`, 'PATCH', {
      properties: {
        'Name': title(name),
        'Phone': {phone_number: call.phone},
        'Lead Stage': {status: {name: stage}},
        'Call Log': richText(call.line),
        'Notes': richText(`${tap.notes ? `${tap.notes}\n` : ''}${note}`),
      },
    })
    return done(
      {action: 'linked-tap', callId: call.callId, row: `${tap.name} → ${name}`, dryRun},
      {id: tap.id, name, stage, fromTap: true},
    )
  }

  const created = dryRun
    ? null
    : await notion<NotionPage>('pages', 'POST', {
        parent: {database_id: DATABASE_ID},
        properties: {
          'Name': title(name),
          'Phone': {phone_number: call.phone},
          'Date': {
            date: {start: wallClock(new Date(call.startMs), TIME_ZONE), time_zone: TIME_ZONE},
          },
          'Lead Stage': {status: {name: stage}},
          'Source': {select: {name: call.ippei ? 'Affiliate Recommendation' : 'Organic / Unknown'}},
          'Call Log': richText(call.line),
          'Notes': richText(note),
        },
      })
  return done(
    {action: 'created', callId: call.callId, row: name, dryRun},
    {id: created?.id ?? '', name, stage, fromTap: false},
  )
}

// ---------------------------------------------------------------------------
// Callback task (Notion "Daily Tasks (automated)")
// ---------------------------------------------------------------------------

/**
 * Missed call or voicemail to us → a "Call back …" task, same columns and key
 * format as the morning sweep's `daily-tasks.mjs` (`callback:<10 digits>:<date>`),
 * so the two never duplicate. One task per number per day: a second missed call
 * or the voicemail refreshes it. Skipped when the row is Spam / Invalid or Dead,
 * and for a brand-new number that left no voicemail and wasn't a website tap
 * (no context; the no-context rule makes those spam). Never reopens a task the
 * owner set Done / Dismissed.
 */
async function addCallbackTask(
  call: CallSummary,
  lead: TaskLead,
  voicemailLink: string,
  dryRun: boolean,
): Promise<string | null> {
  if (call.direction !== 'inbound' || !call.toUs) return null
  if (call.outcome !== 'missed' && call.outcome !== 'voicemail') return null
  if (!lead || NO_CALLBACK_STAGES.has(lead.stage)) return null
  const autoNamed = AUTO_NAME.test(lead.name)
  if (autoNamed && call.outcome === 'missed' && !lead.fromTap) return null

  const [date, time, meridiem] = stamp(call.startMs).split(' ')
  const key = `callback:${call.phone.slice(2)}:${date}`
  const what = call.outcome === 'voicemail' ? 'voicemail' : 'missed call'
  const who = autoNamed
    ? `${pretty(call.phone)}${call.callerId ? ` (${call.callerId})` : ''}`
    : lead.name.split(' — ')[0]
  const name = `Call back ${who} ${autoNamed ? '' : `${pretty(call.phone)} `}— ${what} ${time} ${meridiem}`
  const today = wallClock(new Date(), TIME_ZONE).slice(0, 10)
  const line = `[webhook ${today}] ${call.outcome === 'voicemail' ? 'Voicemail' : 'Missed call'} ${date} ${time} ${meridiem} (#${call.callId}).`

  const found = await notion<{results: NotionPage[]}>(
    `databases/${TASKS_DATABASE_ID}/query`,
    'POST',
    {
      page_size: 1,
      filter: {property: 'Key', rich_text: {equals: key}},
    },
  )
  const existing = found.results[0]
  if (existing) {
    const status = existing.properties.Status?.select?.name ?? ''
    if (status === 'Done' || status === 'Dismissed') return `left alone (${status})`
    const details = plain(existing.properties.Details)
    if (details.includes(line.slice(line.indexOf('] ') + 2))) return 'already on the task'
    if (!dryRun) {
      await notion(`pages/${existing.id}`, 'PATCH', {
        properties: {
          ...(call.outcome === 'voicemail' ? {Name: title(name)} : {}),
          'Details': richText(`${details}\n${line}`),
          'Last seen': {date: {start: today}},
          ...(voicemailLink ? {Link: {url: voicemailLink}} : {}),
        },
      })
    }
    return 'refreshed'
  }

  if (!dryRun) {
    await notion('pages', 'POST', {
      parent: {database_id: TASKS_DATABASE_ID},
      properties: {
        'Name': title(name.replace(/\s+/g, ' ')),
        'Key': richText(key),
        'Status': {select: {name: 'To do'}},
        'Type': {select: {name: 'Callback'}},
        'Priority': {select: {name: 'High'}},
        'Who': richText(autoNamed ? `Caller ${pretty(call.phone)}` : lead.name),
        'Details': richText(line),
        ...(voicemailLink ? {Link: {url: voicemailLink}} : {}),
        'First seen': {date: {start: date}},
        'Last seen': {date: {start: today}},
        'Source': {select: {name: 'Dialpad webhook'}},
        ...(lead.id ? {Lead: {relation: [{id: lead.id}]}} : {}),
      },
    })
  }
  return 'created'
}
