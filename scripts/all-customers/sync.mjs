#!/usr/bin/env node
// One-way sync: "Steady - Offline Conversions" (Finished leads) → "All Customers".
//
// Usage (from the steadyfr repo root):
//   node scripts/all-customers/sync.mjs            # dry run: prints what it would do
//   node scripts/all-customers/sync.mjs --send     # writes to Notion
//   node scripts/all-customers/sync.mjs --target <db id>   # another customers DB (e.g. a test copy)
//
// Env: NOTION_TOKEN (read from the environment, or from scripts/meta-capi/.env.local
// on the owner's Mac; the environment wins). ALL_CUSTOMERS_DATABASE_ID optionally
// overrides the default target. Node built-ins only, no npm install needed.
//
// Rules (owner, 2026-12-11):
// - Match by: owner-approved pairs → existing "Lead row" link → email (Gmail dots / +tags
//   ignored) → name → phone. Phone is only used to match, never written.
// - Only empty fields are filled. A different non-empty value is a conflict → the whole
//   row is HELD for admin approval. Two candidate customers, or email/phone that
//   disagree → HELD.
// - Existing customers keep Finished. New / non-Finished customers become Active Deal,
//   except historical jobs (Sold on before CUTOFF), which land as Finished.
// - New customers get the lead's Notes appended to the page body.
// Safe to re-run: rows already in sync are reported as SAME.
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {dirname, join} from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
try {
  for (const line of readFileSync(join(here, '..', 'meta-capi', '.env.local'), 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
} catch {
  // No .env.local (e.g. in the cloud) — NOTION_TOKEN comes from the environment.
}
const TOKEN = process.env.NOTION_TOKEN?.trim()
if (!TOKEN) {
  console.error('NOTION_TOKEN is not set.')
  process.exit(1)
}
const H = {Authorization: `Bearer ${TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json'}
const DB = '3f101274-8342-804a-b00a-d041a2867b1b' // Steady - Offline Conversions
const DEFAULT_TARGET = '39501274-8342-807c-a560-d4bd65c517d1' // All Customers

// Notion call with retries for network drops, rate limits and server errors.
async function api(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      const resp = await fetch('https://api.notion.com/v1/' + path, {method, headers: H, body: body ? JSON.stringify(body) : undefined})
      if ((resp.status === 429 || resp.status >= 500) && attempt < 4) throw new Error(`HTTP ${resp.status}`)
      return await resp.json()
    } catch (err) {
      if (attempt >= 4) throw err
      await new Promise((r) => setTimeout(r, 2000 * attempt))
    }
  }
}
function val(v) {
  if (!v) return null
  switch (v.type) {
    case 'title': case 'rich_text': return v[v.type].map((t) => t.plain_text).join('')
    case 'select': return v.select?.name
    case 'status': return v.status?.name
    case 'multi_select': return v.multi_select.map((x) => x.name).join(', ')
    case 'date': return v.date?.start
    case 'number': return v.number
    case 'email': return v.email
    case 'phone_number': return v.phone_number
    case 'url': return v.url
    default: return null
  }
}

const args = process.argv.slice(2)
const TARGET = args.includes('--target') ? args[args.indexOf('--target') + 1] : process.env.ALL_CUSTOMERS_DATABASE_ID?.trim() || DEFAULT_TARGET
const APPLY = args.includes('--send') || args.includes('--apply')
const CUTOFF = '2026-12-01'
// Owner-approved matches that the rules can't make on their own: lead page id → customer page id
const APPROVED = {} // filled below after lookup (Olga)
let errors = 0

const rt = (s) => [{type: 'text', text: {content: s}}]
async function all(db, body = {}) {
  let out = [], c
  do {
    const r = await api('POST', `databases/${db}/query`, {page_size: 100, ...body, ...(c ? {start_cursor: c} : {})})
    if (r.object === 'error') throw new Error(r.message)
    out = out.concat(r.results); c = r.next_cursor
  } while (c)
  return out
}
const P = (p) => Object.fromEntries(Object.entries(p.properties).map(([k, v]) => [k, v]))
const email = (s) => {
  if (!s) return ''
  let [u, d] = s.toLowerCase().trim().split('@')
  if (d === 'gmail.com') u = u.replace(/\./g, '').split('+')[0]
  return `${u}@${d}`
}
const digits = (s) => (s || '').replace(/\D/g, '').slice(-10)
const cleanName = (s) => (s || '').split(/ — | – |\(/)[0].trim()
const nameKey = (s) => cleanName(s).toLowerCase().replace(/\s+/g, ' ')

const leads = (await all(DB, {filter: {property: 'Lead Stage', status: {equals: 'Finished'}}})).map((p) => ({page: p, v: P(p)}))
const custs = (await all(TARGET)).map((p) => ({page: p, v: P(p)}))
const g = (props, k) => val(props[k])

// Olga: owner confirmed the single-name "Olga" customer is Olga Kosikova
const olgaLead = leads.find((l) => /olga kosikova/i.test(g(l.v, 'Name')))
const olgaCust = custs.filter((c) => nameKey(g(c.v, 'Full Name')) === 'olga')
if (olgaLead && olgaCust.length === 1) APPROVED[olgaLead.page.id] = olgaCust[0].page.id

// Lead field → customer field (same value types)
const COPY = [
  ['Company', 'Company'], ['Street', 'Street'], ['City', 'City'], ['State', 'State'], ['Zip', 'Zip'],
  ['Client type', 'Client type'], ['Property type', 'Property type'], ['Project type', 'Job type'],
  ['Rail type', 'Rail type'], ['Infill', 'Infill'], ['Length (ft)', 'Length (ft)'],
  ['Sold at', 'Sold at'], ['Sold on', 'Sold on'], ['Source', 'Source'],
]
function toProp(type, v) {
  switch (type) {
    case 'rich_text': return {rich_text: rt(v)}
    case 'select': return {select: {name: v}}
    case 'multi_select': return {multi_select: v.split(', ').map((name) => ({name}))}
    case 'number': return {number: v}
    case 'date': return {date: {start: v}}
  }
}
const empty = (x) => x === null || x === undefined || x === ''
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
const partner = (notes) => {
  const n = notes || ''
  if (/alameda/i.test(n)) return 'Alameda Custom Railing'
  if (/san jose/i.test(n)) return 'San Jose Custom Railing'
  if (/san ramon/i.test(n)) return 'San Ramon Custom Railing'
  if (/ippei/i.test(n)) return 'Ippei Dashboard (partner unspecified)'
  return null
}

const report = {create: [], update: [], same: [], hold: []}
for (const l of leads) {
  const name = g(l.v, 'Name'), lEmail = g(l.v, 'Email'), lPhone = g(l.v, 'Phone')
  const soldOn = g(l.v, 'Sold on')
  const status = soldOn && soldOn < CUTOFF ? 'Finished' : 'Active Deal'

  // --- match ---
  let how = '', m = []
  if (APPROVED[l.page.id]) { m = custs.filter((c) => c.page.id === APPROVED[l.page.id]); how = 'owner-approved' }
  if (!m.length) { m = custs.filter((c) => g(c.v, 'Lead row') === l.page.url); if (m.length) how = 'lead link' }
  if (!m.length && lEmail) { m = custs.filter((c) => g(c.v, 'Email') && email(g(c.v, 'Email')) === email(lEmail)); if (m.length) how = 'email' }
  if (!m.length) { m = custs.filter((c) => nameKey(g(c.v, 'Full Name')) && nameKey(g(c.v, 'Full Name')) === nameKey(name)); if (m.length) how = 'name' }
  if (!m.length && digits(lPhone)) { m = custs.filter((c) => digits(g(c.v, 'Phone')) === digits(lPhone)); if (m.length) how = 'phone' }
  if (m.length > 1) { report.hold.push(`${name}: ${m.length} possible customers by ${how}`); continue }
  const c = m[0]

  // --- build properties, checking conflicts ---
  const props = {}, conflicts = []
  const set = (field, type, v) => {
    if (empty(v)) return
    const cur = c ? g(c.v, field) : null
    if (empty(cur)) props[field] = toProp(type, v)
    else if (!same(cur, type === 'date' ? String(v).slice(0, 10) : v)) conflicts.push(`${field}: "${cur}" vs "${v}"`)
  }
  if (c) {
    if (lEmail && g(c.v, 'Email') && email(lEmail) !== email(g(c.v, 'Email'))) conflicts.push(`Email: "${g(c.v, 'Email')}" vs "${lEmail}"`)
    if (digits(lPhone) && digits(g(c.v, 'Phone')) && digits(lPhone) !== digits(g(c.v, 'Phone'))) conflicts.push(`Phone: "${g(c.v, 'Phone')}" vs "${lPhone}"`)
  }
  for (const [lf, cf] of COPY) {
    const type = l.v[lf].type
    set(cf, type, type === 'date' ? g(l.v, lf)?.slice(0, 10) : g(l.v, lf))
  }
  if (lEmail && (!c || empty(g(c.v, 'Email')))) props['Email'] = {email: lEmail}
  if (!c || empty(g(c.v, 'project type'))) props['project type'] = {select: {name: 'railing'}}
  if (g(l.v, 'Source') === 'Affiliate Recommendation' && (!c || empty(g(c.v, 'Referral Partner')))) {
    const pt = partner(g(l.v, 'Notes')); if (pt) props['Referral Partner'] = {multi_select: [{name: pt}]}
  }
  if (!c || empty(g(c.v, 'Lead row'))) props['Lead row'] = {url: l.page.url}
  const curStatus = c ? g(c.v, 'Lead Status') : null
  if (!c) props['Lead Status'] = {status: {name: status}}
  else if (curStatus !== 'Finished' && curStatus !== status) props['Lead Status'] = {status: {name: status}}
  if (!c) props['Full Name'] = {title: rt(cleanName(name))}

  if (conflicts.length) { report.hold.push(`${name} ↔ "${g(c.v, 'Full Name')}" (${how}): ${conflicts.join('; ')}`); continue }
  const fields = Object.keys(props)
  const label = c ? `${name} → "${g(c.v, 'Full Name')}" (${how}${curStatus ? ', ' + curStatus : ''})` : `${name} → new "${cleanName(name)}" as ${status}`
  if (!fields.length) { report.same.push(label); continue }
  ;(c ? report.update : report.create).push(`${label}: ${fields.join(', ')}`)

  if (!APPLY) continue
  const notes = g(l.v, 'Notes') || ''
  const addBody = !c || empty(g(c.v, 'Lead row'))
  let pageId
  if (c) {
    const r = await api('PATCH', `pages/${c.page.id}`, {properties: props})
    if (r.object === 'error') { console.log('ERROR', name, r.message); errors++; continue }
    pageId = c.page.id
  } else {
    const r = await api('POST', 'pages', {parent: {database_id: TARGET}, properties: props})
    if (r.object === 'error') { console.log('ERROR', name, r.message); errors++; continue }
    pageId = r.id
  }
  if (addBody && notes) {
    const chunks = notes.match(/[\s\S]{1,1900}/g)
    await api('PATCH', `blocks/${pageId}/children`, {children: [
      {object: 'block', type: 'heading_3', heading_3: {rich_text: rt('From Steady - Offline Conversions')}},
      ...chunks.map((ch) => ({object: 'block', type: 'paragraph', paragraph: {rich_text: rt(ch)}})),
    ]})
  }
}

console.log(APPLY ? '=== APPLIED ===' : '=== DRY RUN (nothing written) ===')
for (const [k, list] of Object.entries(report)) {
  console.log(`\n${k.toUpperCase()} (${list.length})`)
  list.forEach((x) => console.log('  - ' + x))
}
if (report.hold.length) console.log(`\nATTENTION: ${report.hold.length} lead(s) held for admin approval (see HOLD).`)
if (!APPLY) console.log('\nDry run — nothing written. Re-run with --send to write.')
if (errors) {
  console.error(`\n${errors} Notion write(s) failed.`)
  process.exitCode = 1
}
