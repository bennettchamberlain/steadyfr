#!/usr/bin/env node
// Match organic Google leads to the searches that most likely brought them.
//
// Google never tells a website what an organic visitor searched for. What we do
// have: the lead's landing page + date (saved by the website in the "First
// touch" / "Last touch" columns as "google / organic · landed /path · <date>"),
// and Search Console, which reports the searches that sent clicks to each page
// per day. This script joins the two: for each organic lead it asks Search
// Console which searches clicked through to that page around that date.
//
// It's a likely match, not a certainty (Search Console is aggregate, and hides
// rare searches for privacy). Results are labelled:
//   likely   — one search got clicks to that page within ±1 day of the visit
//   one of   — several searches did; listed by clicks
//   possible — nothing that week, so we show the page's top searches over ±14 days
//
// Writes to the "Organic search (likely)" column, only with --send, and never
// overwrites a filled cell unless --force. Read-only on Search Console.
// No npm dependencies.
//
// Needs in scripts/meta-capi/.env.local:
//   NOTION_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET (same OAuth client),
//   GSC_REFRESH_TOKEN (run: node scripts/click-lookup/get-refresh-token.mjs --gsc)
//   GSC_SITE_URL (optional; auto-detected, e.g. sc-domain:steadyfnr.com)
//
// Usage:
//   node scripts/search-console/match-organic.mjs            # dry run
//   node scripts/search-console/match-organic.mjs --setup    # add the Notion column
//   node scripts/search-console/match-organic.mjs --send     # write results
//   node scripts/search-console/match-organic.mjs --send --force

import {loadSharedEnv} from '../click-lookup/googleAds.mjs'

const NOTION_VERSION = '2022-06-28'
const DEFAULT_DATABASE = '3f101274-8342-804a-b00a-d041a2867b1b'
const COLUMN = 'Organic search (likely)'
const BASE_URL = 'https://www.steadyfnr.com'
const GSC_LAG_DAYS = 3 // Search Console data usually lands 2–3 days late

const args = process.argv.slice(2)
const SEND = args.includes('--send')
const SETUP = args.includes('--setup') || SEND
const FORCE = args.includes('--force')
const argVal = (name) => {
  const i = args.indexOf(name)
  return i !== -1 ? args[i + 1] : undefined
}

function fail(msg) {
  console.error(`\nError: ${msg}\n`)
  process.exit(1)
}

// ---------------------------------------------------------------- Notion ----

async function notionFetch(path, token, init = {}) {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  return {ok: res.ok, status: res.status, data}
}

const plain = (prop) =>
  (prop?.rich_text || prop?.title || [])
    .map((r) => r.plain_text || '')
    .join('')
    .trim()

async function ensureColumn(databaseId, token) {
  const {ok, data} = await notionFetch(`/databases/${databaseId}`, token)
  if (!ok) fail(`could not read the Notion database: ${data?.message || ''}`)
  if (data.properties?.[COLUMN]) return false
  const res = await notionFetch(`/databases/${databaseId}`, token, {
    method: 'PATCH',
    body: JSON.stringify({properties: {[COLUMN]: {rich_text: {}}}}),
  })
  if (!res.ok) fail(`could not add the "${COLUMN}" column: ${res.data?.message || ''}`)
  return true
}

async function* organicRows(databaseId, token) {
  let cursor
  do {
    const {ok, status, data} = await notionFetch(`/databases/${databaseId}/query`, token, {
      method: 'POST',
      body: JSON.stringify({
        filter: {
          or: [
            {property: 'First touch', rich_text: {contains: '/ organic'}},
            {property: 'Last touch', rich_text: {contains: '/ organic'}},
          ],
        },
        page_size: 100,
        ...(cursor ? {start_cursor: cursor} : {}),
      }),
    })
    if (!ok) fail(`Notion query failed (${status}): ${data?.message || ''}`)
    for (const page of data.results || []) yield page
    cursor = data.has_more ? data.next_cursor : undefined
  } while (cursor)
}

// "google / organic · landed /posts/x · seen 2026-12-18" → {engine, page, date}
export function parseTouch(text) {
  const t = (text || '').trim()
  const m = /^(\S+) \/ organic\b/.exec(t)
  if (!m) return null
  const page = /landed (\/\S*)/.exec(t)?.[1] || ''
  const date = /(\d{4}-\d{2}-\d{2})/.exec(t)?.[1] || ''
  return {engine: m[1].toLowerCase(), page, date}
}

// -------------------------------------------------------- Search Console ----

async function gscToken(env) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      client_id: env.GOOGLE_ADS_CLIENT_ID.trim(),
      client_secret: env.GOOGLE_ADS_CLIENT_SECRET.trim(),
      refresh_token: env.GSC_REFRESH_TOKEN.trim(),
      grant_type: 'refresh_token',
    }),
  }).then((r) => r.json())
  if (!res.access_token) {
    fail(
      `Search Console auth failed: ${res.error_description || res.error || 'no token'}.\n` +
        'Re-run: node scripts/click-lookup/get-refresh-token.mjs --gsc',
    )
  }
  return res.access_token
}

async function gscFetch(token, path, body) {
  const res = await fetch(`https://www.googleapis.com/webmasters/v3${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'},
    ...(body ? {body: JSON.stringify(body)} : {}),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = data?.error?.message || res.status
    if (/has not been used|is disabled/i.test(String(msg))) {
      fail(`enable the "Google Search Console API" on the Cloud project, then retry. (${msg})`)
    }
    fail(`Search Console request failed: ${msg}`)
  }
  return data
}

async function pickSite(token, wanted) {
  if (wanted) return wanted
  const {siteEntry = []} = await gscFetch(token, '/sites')
  const usable = siteEntry
    .filter((s) => s.permissionLevel !== 'siteUnverifiedUser')
    .map((s) => s.siteUrl)
  return (
    usable.find((u) => u === 'sc-domain:steadyfnr.com') ||
    usable.find((u) => u.startsWith('https://www.steadyfnr.com')) ||
    usable.find((u) => /steadyfnr\.com/.test(u)) ||
    fail(
      `no Search Console property for steadyfnr.com on this account (found: ${usable.join(', ') || 'none'})`,
    )
  )
}

const shiftDay = (ymd, days) => {
  const d = new Date(`${ymd}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

async function queriesForPage(token, site, page, start, end) {
  const url = page === '/' ? `${BASE_URL}/` : `${BASE_URL}${page.replace(/\/+$/, '')}`
  const data = await gscFetch(token, `/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
    startDate: start,
    endDate: end,
    dimensions: ['query'],
    dimensionFilterGroups: [{filters: [{dimension: 'page', operator: 'equals', expression: url}]}],
    rowLimit: 10,
    dataState: 'all',
  })
  return (data.rows || []).map((r) => ({
    query: r.keys[0],
    clicks: r.clicks,
    impressions: r.impressions,
  }))
}

const fmt = (rows, n = 3) =>
  rows
    .slice(0, n)
    .map(
      (r) =>
        `${r.query} (${r.clicks ? `${r.clicks} click${r.clicks === 1 ? '' : 's'}` : `${r.impressions} impr`})`,
    )
    .join(', ')

async function matchLead(token, site, touch, today) {
  if (touch.engine === 'gbp') {
    return {
      skip: 'Google Business Profile visit: its searches are on the profile Performance page, not Search Console',
    }
  }
  if (touch.engine !== 'google')
    return {skip: `${touch.engine} organic: Search Console only covers Google`}
  if (!touch.page)
    return {skip: 'no landing page saved (lead came in before the website started saving it)'}
  if (!touch.date) return {skip: 'no visit date on the touch'}
  if (touch.date > shiftDay(today, -GSC_LAG_DAYS))
    return {skip: 'pending: Search Console data lags 2–3 days'}

  const near = (
    await queriesForPage(token, site, touch.page, shiftDay(touch.date, -1), shiftDay(touch.date, 1))
  )
    .filter((r) => r.clicks > 0)
    .sort((a, b) => b.clicks - a.clicks)
  const where = `landed ${touch.page} ${touch.date}`
  if (near.length === 1) return {value: `likely: ${fmt(near)} · ${where}`}
  if (near.length > 1) return {value: `one of: ${fmt(near)} · ${where}`}

  const wide = (
    await queriesForPage(
      token,
      site,
      touch.page,
      shiftDay(touch.date, -14),
      shiftDay(touch.date, 14),
    )
  ).sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
  if (wide.length)
    return {value: `possible: ${fmt(wide)} (page's top searches ±14 days) · ${where}`}
  return {
    value: `unknown: Google reported no searches for this page (rare searches are hidden) · ${where}`,
  }
}

// ------------------------------------------------------------------ main ----

async function main() {
  loadSharedEnv()
  const env = process.env
  const missing = [
    'NOTION_TOKEN',
    'GOOGLE_ADS_CLIENT_ID',
    'GOOGLE_ADS_CLIENT_SECRET',
    'GSC_REFRESH_TOKEN',
  ].filter((k) => !env[k]?.trim())
  if (missing.length) {
    fail(
      `missing ${missing.join(', ')} in scripts/meta-capi/.env.local.` +
        (missing.includes('GSC_REFRESH_TOKEN')
          ? '\nGet the Search Console token with: node scripts/click-lookup/get-refresh-token.mjs --gsc'
          : ''),
    )
  }
  const notion = env.NOTION_TOKEN.trim()
  const databaseId = argVal('--database') || DEFAULT_DATABASE
  const token = await gscToken(env)
  const site = await pickSite(token, argVal('--site') || env.GSC_SITE_URL?.trim())
  const today = new Date().toISOString().slice(0, 10)

  console.log(`${SEND ? 'WRITING' : 'DRY RUN'} · Search Console property ${site}`)
  if (SETUP && (await ensureColumn(databaseId, notion))) console.log(`Added column "${COLUMN}".`)

  let written = 0
  let skipped = 0
  for await (const page of organicRows(databaseId, notion)) {
    const p = page.properties
    const name = plain(p.Name) || page.id
    if (p['Lead Stage']?.status?.name === 'Spam / Invalid') continue
    if (plain(p[COLUMN]) && !FORCE) continue

    // Prefer the touch that converted (last), then how they first found us.
    const touches = [
      parseTouch(plain(p['Last touch'])),
      parseTouch(plain(p['First touch'])),
    ].filter(Boolean)
    let result = null
    for (const t of touches) {
      result = await matchLead(token, site, t, today)
      if (result.value) break
    }
    if (!result?.value) {
      skipped++
      console.log(`  – ${name}: ${result?.skip || 'no organic touch'}`)
      continue
    }
    console.log(`  ✓ ${name}: ${result.value}`)
    if (SEND) {
      const res = await notionFetch(`/pages/${page.id}`, notion, {
        method: 'PATCH',
        body: JSON.stringify({
          properties: {[COLUMN]: {rich_text: [{text: {content: result.value.slice(0, 1900)}}]}},
        }),
      })
      if (!res.ok) console.log(`    ! write failed: ${res.data?.message || res.status}`)
      else written++
    }
  }
  console.log(
    `\nDone. ${SEND ? `${written} written` : 'dry run, nothing written'}, ${skipped} skipped.`,
  )
}

main().catch((e) => fail(e?.message || String(e)))
