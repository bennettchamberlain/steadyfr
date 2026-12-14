#!/usr/bin/env node
// Send closed-job conversions from Notion to Meta via the Conversions API (CAPI).
//
// For each lead whose "Lead Stage" is the won value (default "Finished"), this
// sends Meta a `Purchase` event with value = "Sold at", matched on hashed
// email/phone plus the Meta click id (fbclid), IP, and user agent. It's the
// Meta counterpart to scripts/offline-conversions (which feeds Google Ads).
//
// Safe by default: it only PRINTS what it would send. Add --send to actually
// send, and --test-event-code CODE to route a send to Events Manager → Test
// Events (so you can validate the payload without affecting real reporting).
//
// Env (you run this locally; Claude never handles the tokens):
//   NOTION_TOKEN        required — same token the website uses (in Vercel env)
//   META_CAPI_TOKEN     required for --send — Events Manager → dataset → Settings
//                       → Conversions API → Generate access token
//   NOTION_DATABASE_ID  optional — defaults to the leads database
//   META_DATASET_ID     optional — defaults to the site's pixel/dataset id
//
// Usage:
//   node send-conversions.mjs                      # dry run (prints events)
//   node send-conversions.mjs --test-event-code TESTxxbnd --send   # test events
//   node send-conversions.mjs --send               # real send
//   node send-conversions.mjs --max-age-days 7     # only sales from the last 7 days
//   node send-conversions.mjs --all-sources        # also non-Meta sales (not recommended)
//
// Meta rejects any event older than its upload window ("Event Timestamp Too
// Old": 7 days by default, up to 90 with "Allow historical conversion uploads"
// on), and ONE too-old event fails the whole batch. So sales older than
// --max-age-days (default 90) are skipped and listed instead of sent.
//
// Owner rules (2026-12-14), enforced here:
//   - Only Meta sales go to Meta: "Source" = "Meta ad" or a "Meta click ID" on
//     the row. Other sales would be claimed by Meta as view-through conversions
//     and inflate its ROAS. (--all-sources overrides; not recommended.)
//   - Never re-send: rows with a "Sent to Meta" date are skipped (Meta only
//     de-dupes the same event_id for ~48 h, so a re-send double-counts).
//   - No "Sold at" → skipped (it would otherwise go as a $0 sale).
//   - After a real --send (not a test send), each sent row gets "Sent to Meta"
//     = today's date in Notion.

import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {dirname, join} from 'node:path'

// Load scripts/meta-capi/.env.local (KEY=VALUE lines) into process.env without
// overriding anything already set on the command line. The file is git-ignored,
// so secrets stay on your machine and are never committed or deployed.
function loadLocalEnv() {
  try {
    const envPath = join(dirname(fileURLToPath(import.meta.url)), '.env.local')
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      const key = trimmed.slice(0, eq).trim()
      let val = trimmed.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (key && process.env[key] === undefined) process.env[key] = val
    }
  } catch {
    // No .env.local — fine; tokens can come from the shell/inline instead.
  }
}
loadLocalEnv()

const NOTION_VERSION = '2022-06-28'
const DEFAULT_DATABASE_ID = '3f101274-8342-804a-b00a-d041a2867b1b'
const DEFAULT_DATASET_ID = '767536079342741' // Steady's Meta pixel / dataset
const GRAPH_VERSION = 'v21.0'

const DEFAULTS = {
  wonStage: 'Finished',
  stageProp: 'Lead Stage',
  valueProp: 'Sold at',
  dateProp: 'Sold on',
  fbclidProp: 'Meta click ID',
  sourceProp: 'Source',
  metaSource: 'Meta ad',
  sentProp: 'Sent to Meta',
  ipProp: 'IP address',
  uaProp: 'User agent',
  currency: 'USD',
  eventName: 'Purchase',
  // Offline/CRM sale that happened away from the website. Override with
  // --action-source if your sales flow fits another value better.
  actionSource: 'physical_store',
  // Meta's longest upload window (needs "Allow historical conversion uploads"
  // ON in the dataset settings; use --max-age-days 7 if it's off).
  maxAgeDays: 90,
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    if (key === 'send' || key === 'all-sources') args[key] = true
    else args[key] = argv[++i]
  }
  return args
}

// --- Meta normalization + hashing (must match Meta's spec, or matches fail) ---
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function hashEmail(email) {
  const normalized = (email || '').trim().toLowerCase()
  return normalized ? sha256(normalized) : null
}

function hashPhone(phone) {
  // Digits only, with country code. Assume US (1) when a 10-digit number has none.
  let digits = (phone || '').replace(/\D/g, '')
  if (!digits) return null
  if (digits.length === 10) digits = `1${digits}`
  return sha256(digits)
}

// --- Notion ---
function plainText(property) {
  const rich = property?.rich_text || property?.title
  if (!Array.isArray(rich)) return ''
  return rich.map((r) => r.plain_text || '').join('').trim()
}
function stageName(property) {
  return property?.status?.name ?? property?.select?.name ?? ''
}
function extractFbclid(text) {
  if (!text) return ''
  const tagged = /fbclid=([^\s]+)/i.exec(text)
  if (tagged) return tagged[1]
  return !text.includes('=') ? text.trim() : ''
}

function notionHeaders() {
  const token = process.env.NOTION_TOKEN?.trim()
  if (!token) throw new Error('NOTION_TOKEN is not set in the environment.')
  return {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  }
}

async function fetchNotionLeads() {
  const headers = notionHeaders()
  const dbId = process.env.NOTION_DATABASE_ID?.trim() || DEFAULT_DATABASE_ID
  const pages = []
  let cursor
  do {
    const body = {page_size: 100}
    if (cursor) body.start_cursor = cursor
    const resp = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}))
      throw new Error(err.message || `Notion query failed (${resp.status})`)
    }
    const data = await resp.json()
    pages.push(...(data.results || []))
    cursor = data.has_more ? data.next_cursor : undefined
  } while (cursor)
  return pages
}

function eventTimeUnix(page, dateProp) {
  const sold = page.properties?.[dateProp]?.date?.start
  const iso = sold || page.last_edited_time
  const secs = Math.floor(new Date(iso).getTime() / 1000)
  return Number.isFinite(secs) ? secs : Math.floor(Date.now() / 1000)
}

// Meta's `fbc` format: fb.1.<click-time-ms>.<fbclid>. We don't store the exact
// click time, so we approximate with the lead's creation time.
function buildFbc(fbclid, page) {
  if (!fbclid) return undefined
  const ms = new Date(page.created_time || Date.now()).getTime()
  return `fb.1.${ms}.${fbclid}`
}

function buildEvents(pages, opts) {
  const events = []
  const skipped = []
  for (const page of pages) {
    const props = page.properties || {}
    const name = plainText(props.Name) || page.id
    if (stageName(props[opts.stageProp]).trim().toLowerCase() !== opts.wonStage.trim().toLowerCase()) {
      continue
    }

    const sentOn = props[opts.sentProp]?.date?.start
    if (sentOn) {
      skipped.push(`"${name}": already sent to Meta on ${sentOn}`)
      continue
    }

    const email = props.Email?.email || ''
    const phone = props.Phone?.phone_number || ''
    const fbclid = extractFbclid(plainText(props[opts.fbclidProp]))
    const source = props[opts.sourceProp]?.select?.name ?? ''
    if (!opts.allSources && source !== opts.metaSource && !fbclid) {
      skipped.push(`"${name}": Source "${source || 'blank'}", not a Meta ad sale`)
      continue
    }
    const em = hashEmail(email)
    const ph = hashPhone(phone)
    const fbc = buildFbc(fbclid, page)

    // Meta needs at least one strong matcher.
    if (!em && !ph && !fbc) {
      skipped.push(`"${name}": no email / phone / fbclid to match on`)
      continue
    }
    const rawValue = props[opts.valueProp]?.number
    if (rawValue === null || rawValue === undefined) {
      skipped.push(`"${name}": no "${opts.valueProp}" yet`)
      continue
    }
    const value = Number(rawValue)
    if (!Number.isFinite(value)) {
      skipped.push(`"${name}": invalid or missing value ("${opts.valueProp}")`)
      continue
    }

    const eventTime = eventTimeUnix(page, opts.dateProp)
    const ageDays = (Date.now() / 1000 - eventTime) / 86400
    if (ageDays > opts.maxAgeDays) {
      const day = new Date(eventTime * 1000).toISOString().slice(0, 10)
      skipped.push(`"${name}": sold ${day} (${Math.floor(ageDays)} days ago), older than Meta's ${opts.maxAgeDays}-day upload window`)
      continue
    }

    const userData = {}
    if (em) userData.em = [em]
    if (ph) userData.ph = [ph]
    if (fbc) userData.fbc = fbc
    const ip = plainText(props[opts.ipProp])
    const ua = plainText(props[opts.uaProp])
    if (ip) userData.client_ip_address = ip
    if (ua) userData.client_user_agent = ua

    events.push({
      event_name: opts.eventName,
      event_time: eventTime,
      action_source: opts.actionSource,
      event_id: page.id, // dedupe key
      user_data: userData,
      custom_data: {value: Math.round(value * 100) / 100, currency: opts.currency},
      _name: name,
    })
  }
  return {events, skipped}
}

function previewEvent(e) {
  const u = e.user_data
  const matchers = [u.em && 'email', u.ph && 'phone', u.fbc && 'fbclid', u.client_ip_address && 'ip', u.client_user_agent && 'ua']
    .filter(Boolean)
    .join(', ')
  return `  - ${e._name}: ${e.event_name} $${e.custom_data.value} ${e.custom_data.currency} · matched on [${matchers}] · ${new Date(e.event_time * 1000).toISOString().slice(0, 10)}`
}

async function sendToMeta(events, {testEventCode}) {
  const token = process.env.META_CAPI_TOKEN?.trim()
  if (!token) throw new Error('META_CAPI_TOKEN is not set (needed for --send).')
  const datasetId = process.env.META_DATASET_ID?.trim() || DEFAULT_DATASET_ID
  const payload = {data: events.map(({_name, ...e}) => e), access_token: token}
  if (testEventCode) payload.test_event_code = testEventCode
  const resp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${datasetId}/events`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
  })
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok) {
    const e = data?.error || {}
    // Meta's top-level message is often just "Invalid parameter"; the user_*
    // fields carry the real reason (e.g. "Event Timestamp Too Old").
    const detail = [e.message, e.error_user_title, e.error_user_msg].filter(Boolean).join(' — ')
    throw new Error(detail || `Meta CAPI request failed (${resp.status})`)
  }
  return data
}

// Today's date in Pacific time (YYYY-MM-DD), for the "Sent to Meta" column.
function todayPacific() {
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date())
}

async function markSent(events, sentProp) {
  const headers = notionHeaders()
  const date = todayPacific()
  const failed = []
  for (const e of events) {
    const resp = await fetch(`https://api.notion.com/v1/pages/${e.event_id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({properties: {[sentProp]: {date: {start: date}}}}),
    })
    if (!resp.ok) failed.push(e._name)
  }
  return {date, failed}
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const opts = {
    wonStage: args['won-stage'] || DEFAULTS.wonStage,
    stageProp: args['stage-prop'] || DEFAULTS.stageProp,
    valueProp: args['value-prop'] || DEFAULTS.valueProp,
    dateProp: args['date-prop'] || DEFAULTS.dateProp,
    fbclidProp: args['fbclid-prop'] || DEFAULTS.fbclidProp,
    sourceProp: args['source-prop'] || DEFAULTS.sourceProp,
    metaSource: args['meta-source'] || DEFAULTS.metaSource,
    sentProp: args['sent-prop'] || DEFAULTS.sentProp,
    allSources: Boolean(args['all-sources']),
    ipProp: args['ip-prop'] || DEFAULTS.ipProp,
    uaProp: args['ua-prop'] || DEFAULTS.uaProp,
    currency: args.currency || DEFAULTS.currency,
    eventName: args['event-name'] || DEFAULTS.eventName,
    actionSource: args['action-source'] || DEFAULTS.actionSource,
    maxAgeDays: args['max-age-days'] !== undefined ? Number(args['max-age-days']) : DEFAULTS.maxAgeDays,
  }
  if (!Number.isFinite(opts.maxAgeDays) || opts.maxAgeDays <= 0) {
    console.error('--max-age-days must be a positive number.')
    process.exit(1)
  }

  let pages
  try {
    pages = await fetchNotionLeads()
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }

  const {events, skipped} = buildEvents(pages, opts)

  console.log(`${events.length} event${events.length === 1 ? '' : 's'} to send:`)
  for (const e of events) console.log(previewEvent(e))
  if (skipped.length) {
    console.log(`\nSkipped ${skipped.length}:`)
    for (const s of skipped) console.log(`  - ${s}`)
  }

  if (!args.send) {
    console.log('\nDry run — nothing sent. Re-run with --send (and optionally --test-event-code CODE) to send.')
    return
  }
  if (events.length === 0) {
    console.log('\nNothing to send.')
    return
  }

  try {
    const result = await sendToMeta(events, {testEventCode: args['test-event-code']})
    console.log(`\nSent. Meta received ${result.events_received ?? '?'} events. fbtrace_id: ${result.fbtrace_id || 'n/a'}`)
    if (args['test-event-code']) {
      console.log('Open Events Manager → Test Events to confirm they arrived.')
      console.log(`Test send: "${opts.sentProp}" left blank, so the real send still goes.`)
    } else {
      const {date, failed} = await markSent(events, opts.sentProp)
      console.log(`Marked "${opts.sentProp}" = ${date} on ${events.length - failed.length} row(s) in Notion.`)
      if (failed.length) {
        console.error(`Could not mark ${failed.length} row(s) — fill "${opts.sentProp}" by hand so they aren't re-sent: ${failed.join(', ')}`)
        process.exitCode = 1
      }
    }
  } catch (err) {
    console.error(`\nSend failed: ${err.message}`)
    process.exit(1)
  }
}

main()
