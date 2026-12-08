#!/usr/bin/env node
// Sync Meta + Google ad performance into two Notion databases:
//
//   "Steady - Ads"       one row per ad (lifetime totals + the Notion leads it produced)
//   "Steady - Ad Weeks"  one row per week per platform (Meta / Google / All)
//
// Spend, clicks and platform-reported leads come from the ad platforms
// (read-only). "Real leads", jobs won and revenue come from the
// "Steady - Offline Conversions" DB, matched to ads via the Source / Campaign
// column the website stamps on every lead (utm_content = ad name for Meta,
// ad id for Google). Both tables are built from the same daily pull, so the
// weekly totals always add up to the per-ad totals.
//
// "IG profile visits" is Meta's per-ad Instagram profile visit count. "Assisted
// leads / revenue" credit an ad for leads that didn't click it directly but are
// tied to it in the lead's "Assisted by ad" column (e.g. someone who saw the ad,
// visited the Instagram profile and came in through the bio link). The lead
// sweep fills that column; see scripts/ads-report/bio-assist.mjs. Only "exact"
// and "likely" verdicts are credited ("possible" is not). Assisted leads are
// kept separate from "Real leads" so direct attribution never changes.
//
// "Steady - Ad Audience" (Meta only) holds one row per week × ad × audience
// segment: age & gender, and placement (Facebook Feed, Instagram Stories, …).
// These are Meta's aggregate breakdowns, never individual people, and Meta
// models part of the conversions in them. Each run refreshes the last 2 weeks
// (--audience-weeks N, or --audience-since YYYY-MM-DD to backfill). Tiny
// segments (under $0.25 spend with no clicks, quote starts or leads) are skipped.
//
// "Bio visits (exact)" counts Instagram bio-link visits (GA4, utm_content =
// link_in_bio) whose first visit on that device was a click on the ad: a
// deterministic link, never a guess. Skipped with a warning if GA4 credentials
// are missing.
//
// Script-owned columns are overwritten whenever their values change; rows whose
// values are already current are skipped (no write), so "Last synced" is the
// last date the sync changed that row. Columns you edit by hand (Creative,
// Verdict, Notes) are never touched after a row is created.
//
// Safe by default: DRY RUN unless you pass --send. No npm dependencies.
// Needs NOTION_TOKEN, META_ADS_READ_TOKEN, META_AD_ACCOUNT_ID and the
// GOOGLE_ADS_* credentials in scripts/meta-capi/.env.local.
//
// Usage:
//   node scripts/ads-report/sync-notion.mjs            # dry run: print what would be written
//   node scripts/ads-report/sync-notion.mjs --setup    # create/extend the Notion columns + Ad Weeks DB
//   node scripts/ads-report/sync-notion.mjs --send     # write rows (also runs --setup)
//   node scripts/ads-report/sync-notion.mjs --send --audience-since 2026-02-23   # backfill Ad Audience

import {loadSharedEnv, getAdsCredentials, makeContext, gaqlSearch} from '../click-lookup/googleAds.mjs'
import {getMetaCredentials, listAds, dailyAdInsights, weeklyAdBreakdown} from './metaAds.mjs'
import {ga4Missing, ga4Report, ga4Day, BIO_LINK_FILTER, isMetaPaid, resolveMetaAd} from './ga4.mjs'

loadSharedEnv()

const NOTION_VERSION = '2022-06-28'
const ADS_DB_ID = process.env.NOTION_ADS_DB_ID?.trim() || '0e854587-4b1c-4df6-ae01-821521fb4ab9'
const LEADS_DB_ID = process.env.NOTION_DATABASE_ID?.trim() || '3f101274-8342-804a-b00a-d041a2867b1b'
const WEEKS_DB_TITLE = 'Steady - Ad Weeks'
const AUDIENCE_DB_TITLE = 'Steady - Ad Audience'
const TIMEZONE = 'America/Los_Angeles'

// Earliest dates to pull. Meta's first ads ran Feb 24 2026; Google's first
// campaign (PMax "Campaign #1") launched Jun 22 2026.
const META_SINCE = process.env.ADS_META_SINCE?.trim() || '2026-02-23'
const GOOGLE_SINCE = process.env.ADS_GOOGLE_SINCE?.trim() || '2026-06-22'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args[key] = true
    else args[key] = argv[++i]
  }
  return args
}

function fail(msg) {
  console.error(`\nError: ${msg}\n`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round2 = (n) => Math.round(n * 100) / 100

// ---------- dates ----------

// YYYY-MM-DD for "now" (or a timestamp) in Pacific time.
function pacificDate(when = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'}).format(
    new Date(when),
  )
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// Monday of the week containing ymd.
function weekStart(ymd) {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay() // 0 = Sun
  return addDays(ymd, dow === 0 ? -6 : 1 - dow)
}

// ---------- Notion ----------

// Retries rate limits (429), Notion server errors (5xx / 409 conflict) and network
// drops ("fetch failed") with backoff — one blip used to kill a ~450-write run.
async function notion(method, path, body) {
  const MAX = 6
  for (let attempt = 1; attempt <= MAX; attempt++) {
    let res
    try {
      res = await fetch(`https://api.notion.com/v1/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      })
    } catch (err) {
      const why = err.cause?.code || err.cause?.message || err.name || err.message
      if (attempt === MAX) throw new Error(`Notion ${method} ${path}: ${err.message} (${why}) after ${MAX} tries`)
      console.log(`  Notion ${method} ${path}: ${err.message} (${why}); retry ${attempt}/${MAX - 1}`)
      await sleep(2000 * attempt)
      continue
    }
    if (res.status === 429 || res.status === 409 || res.status >= 500) {
      if (attempt === MAX) throw new Error(`Notion ${method} ${path} failed (${res.status}) after ${MAX} tries`)
      const wait = Number(res.headers.get('retry-after')) * 1000 || 2000 * attempt
      await sleep(wait)
      continue
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`Notion ${method} ${path} failed (${res.status}): ${data.message || ''}`)
    return data
  }
}

async function queryAll(databaseId, filter) {
  const out = []
  let cursor
  do {
    const page = await notion('POST', `databases/${databaseId}/query`, {page_size: 100, start_cursor: cursor, filter})
    out.push(...page.results)
    cursor = page.has_more ? page.next_cursor : undefined
  } while (cursor)
  return out
}

function plainText(prop) {
  const arr = prop?.rich_text || prop?.title
  if (!Array.isArray(arr)) return ''
  return arr.map((r) => r.plain_text || '').join('').trim()
}

const text = (s) => ({rich_text: s ? [{text: {content: String(s).slice(0, 1900)}}] : []})
const title = (s) => ({title: [{text: {content: String(s).slice(0, 1900)}}]})
const num = (n) => ({number: n === null || n === undefined || Number.isNaN(n) ? null : round2(n)})
const select = (name) => ({select: name ? {name} : null})
const date = (start, end) => ({date: start ? {start, end: end || null} : null})
const relation = (ids) => ({relation: ids.map((id) => ({id}))})

// Comparable value of a property, from either a Notion page (read) or a write
// payload built with the helpers above. Unknown shapes and truncated relations
// (Notion returns at most 25 related pages) never compare equal, so they are
// always written.
function propValue(p) {
  if (!p) return undefined
  if ('title' in p || 'rich_text' in p) {
    return (p.title || p.rich_text || []).map((r) => r.plain_text ?? r.text?.content ?? '').join('')
  }
  if ('number' in p) return p.number ?? null
  if ('select' in p) return p.select?.name ?? null
  if ('date' in p) return p.date ? `${p.date.start}|${p.date.end ?? ''}` : null
  if ('relation' in p) {
    if (p.has_more) return Symbol('truncated')
    return p.relation.map((r) => r.id.replace(/-/g, '')).sort().join(',')
  }
  return Symbol('unknown')
}

// True when every script-owned column already holds the value we'd write.
// "Last synced" is ignored, so it now means "last changed by the sync".
function unchanged(page, properties) {
  return Object.entries(properties).every(
    ([key, value]) => key === 'Last synced' || propValue(page.properties[key]) === propValue(value),
  )
}

const money = {number: {format: 'dollar'}}
const count = {number: {format: 'number'}}
const options = (...names) => ({options: names.map((name) => ({name}))})

const AD_COLUMNS = {
  'Ad ID': {rich_text: {}},
  Platform: {select: options('Meta', 'Google')},
  Campaign: {rich_text: {}},
  'Ad set / group': {rich_text: {}},
  Status: {select: options('Active', 'Paused', 'In review', 'Disapproved', 'Issues', 'Removed')},
  'Launch date': {date: {}},
  'Last active': {date: {}},
  Spend: money,
  Impressions: count,
  Clicks: count,
  'Quote starts': count,
  'Platform leads': count,
  'Real leads': count,
  'Spam taps': count,
  'Cost per real lead': money,
  'Jobs won': count,
  Revenue: money,
  'IG profile visits': count,
  'Bio visits (exact)': count,
  'Assisted leads': count,
  'Assisted revenue': money,
  'Leads (Notion)': {relation: {database_id: LEADS_DB_ID, type: 'single_property', single_property: {}}},
  Creative: {rich_text: {}},
  Verdict: {select: options('Testing', 'Keep', 'Iterate', 'Kill')},
  Notes: {rich_text: {}},
  'Last synced': {date: {}},
}

const weekColumns = () => ({
  Name: {title: {}},
  Week: {date: {}},
  Platform: {select: options('All', 'Meta', 'Google')},
  Spend: money,
  Impressions: count,
  Clicks: count,
  'Quote starts': count,
  'Platform leads': count,
  'Real leads': count,
  'Spam taps': count,
  'Cost per real lead': money,
  'Jobs won': count,
  Revenue: money,
  'IG profile visits': count,
  'Bio visits (exact)': count,
  'Assisted leads': count,
  'Assisted revenue': money,
  'Best ad': {relation: {database_id: ADS_DB_ID, type: 'single_property', single_property: {}}},
  Notes: {rich_text: {}},
  'Last synced': {date: {}},
})

const audienceColumns = () => ({
  Name: {title: {}},
  Week: {date: {}},
  Ad: {relation: {database_id: ADS_DB_ID, type: 'single_property', single_property: {}}},
  'Ad name': {rich_text: {}},
  'Ad set': {rich_text: {}},
  Breakdown: {select: options('Age & gender', 'Placement')},
  Segment: {rich_text: {}},
  Age: {select: options('18-24', '25-34', '35-44', '45-54', '55-64', '65+', 'unknown')},
  Gender: {select: options('Men', 'Women', 'unknown')},
  'App': {select: options('Facebook', 'Instagram', 'Messenger', 'Audience Network', 'Threads')},
  Placement: {select: {}},
  Spend: money,
  Impressions: count,
  Clicks: count,
  'Quote starts': count,
  'Platform leads': count,
  'Cost per quote start': money,
  'Last synced': {date: {}},
})

// Find a database by exact title (adding any missing columns), or create it in
// the same page as Steady - Ads. Returns its id.
async function findOrCreateDb(dbTitle, columns, parentPageId) {
  const found = await notion('POST', 'search', {query: dbTitle, filter: {property: 'object', value: 'database'}})
  const existing = found.results.find((d) => d.title?.map((t) => t.plain_text).join('') === dbTitle)
  if (existing) {
    const missing = Object.fromEntries(Object.entries(columns).filter(([k]) => !existing.properties?.[k]))
    if (Object.keys(missing).length) {
      await notion('PATCH', `databases/${existing.id}`, {properties: missing})
      console.log(`${dbTitle}: added ${Object.keys(missing).length} columns`)
    }
    return existing.id
  }
  if (!parentPageId) fail(`Steady - Ads is not inside a page; create "${dbTitle}" by hand.`)
  const created = await notion('POST', 'databases', {
    parent: {type: 'page_id', page_id: parentPageId},
    title: [{text: {content: dbTitle}}],
    properties: columns,
  })
  console.log(`Created ${dbTitle} (${created.id})`)
  return created.id
}

// Add any missing columns to Steady - Ads and find (or create) Steady - Ad Weeks
// and Steady - Ad Audience next to it. Returns {weeksId, audienceId}.
// Column on the leads DB naming the ad that assisted a non-ad lead:
//   "<Meta ad name> (exact: …)" or "<Meta ad name> (likely: …)"
const ASSIST_COLUMN = 'Assisted by ad'

async function setupNotion() {
  const leadsDb = await notion('GET', `databases/${LEADS_DB_ID}`)
  if (!leadsDb.properties[ASSIST_COLUMN]) {
    await notion('PATCH', `databases/${LEADS_DB_ID}`, {properties: {[ASSIST_COLUMN]: {rich_text: {}}}})
    console.log(`Leads DB: added "${ASSIST_COLUMN}" column`)
  }
  const adsDb = await notion('GET', `databases/${ADS_DB_ID}`)
  const missing = Object.fromEntries(Object.entries(AD_COLUMNS).filter(([k]) => !adsDb.properties[k]))
  if (Object.keys(missing).length) {
    await notion('PATCH', `databases/${ADS_DB_ID}`, {properties: missing})
    console.log(`Steady - Ads: added ${Object.keys(missing).length} columns`)
  }

  const parentPageId = adsDb.parent?.type === 'page_id' ? adsDb.parent.page_id : null
  const weeksId = await findOrCreateDb(WEEKS_DB_TITLE, weekColumns(), parentPageId)
  const audienceId = await findOrCreateDb(AUDIENCE_DB_TITLE, audienceColumns(), parentPageId)
  return {weeksId, audienceId}
}

// ---------- audience breakdowns (Meta) ----------

const APP_NAMES = {facebook: 'Facebook', instagram: 'Instagram', messenger: 'Messenger', audience_network: 'Audience Network', threads: 'Threads'}
const POSITION_NAMES = {
  feed: 'Feed',
  stream: 'Feed',
  facebook_reels: 'Reels',
  instagram_reels: 'Reels',
  reels: 'Reels',
  facebook_reels_overlay: 'Reels overlay',
  story: 'Stories',
  facebook_stories: 'Stories',
  instagram_stories: 'Stories',
  messenger_stories: 'Stories',
  marketplace: 'Marketplace',
  instream_video: 'In-stream video',
  search: 'Search results',
  ig_search: 'Search results',
  facebook_notification: 'Notifications',
  facebook_profile_feed: 'Profile feed',
  instagram_profile_feed: 'Profile feed',
  profile_feed: 'Profile feed',
  explore: 'Explore',
  explore_home: 'Explore home',
  instagram_explore_grid_home: 'Explore home',
  right_hand_column: 'Right column',
  video_feeds: 'Video feeds',
}
const positionName = (p) =>
  POSITION_NAMES[p] || String(p).replace(/^(facebook|instagram|messenger)_/, '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
const GENDER_NAMES = {male: 'Men', female: 'Women'}

// Pull both breakdowns and turn them into labelled segment rows.
async function loadAudience(creds, since, until) {
  const [ageGender, placement] = await Promise.all([
    weeklyAdBreakdown(creds, since, until, 'age,gender'),
    weeklyAdBreakdown(creds, since, until, 'publisher_platform,platform_position'),
  ])
  const out = []
  for (const r of ageGender) {
    const gender = GENDER_NAMES[r.segment.gender] || 'unknown'
    const age = r.segment.age || 'unknown'
    out.push({...r, breakdown: 'Age & gender', label: `${gender} ${age}`, age, gender})
  }
  for (const r of placement) {
    const app = APP_NAMES[r.segment.publisher_platform] || r.segment.publisher_platform
    const pos = positionName(r.segment.platform_position)
    out.push({...r, breakdown: 'Placement', label: `${app} ${pos}`, app, placement: pos})
  }
  return out.filter((r) => r.impressions > 0 && (r.spend >= 0.25 || r.clicks || r.quoteStarts || r.platformLeads))
}

// ---------- ad platforms ----------

const META_STATUS = {
  ACTIVE: 'Active',
  PAUSED: 'Paused',
  ADSET_PAUSED: 'Paused',
  CAMPAIGN_PAUSED: 'Paused',
  PENDING_REVIEW: 'In review',
  IN_PROCESS: 'In review',
  DISAPPROVED: 'Disapproved',
  WITH_ISSUES: 'Issues',
  DELETED: 'Removed',
  ARCHIVED: 'Removed',
}

async function loadMeta(creds, until) {
  const [ads, daily] = await Promise.all([listAds(creds), dailyAdInsights(creds, META_SINCE, until)])
  return {
    ads: ads.map((a) => ({
      key: `meta:${a.id}`,
      platform: 'Meta',
      adId: a.id,
      name: a.name,
      campaign: a.campaign?.name || '',
      adGroup: a.adset?.name || '',
      status: META_STATUS[a.effective_status] || 'Paused',
      launch: a.created_time ? pacificDate(a.created_time) : '',
    })),
    daily: daily.map((d) => ({...d, key: `meta:${d.adId}`})),
  }
}

// Instagram bio-link visits whose GA4 first visit (same device) was a Meta ad
// click → zero-spend daily rows carrying only bioExact, keyed to that ad.
async function loadBioExact(m, until) {
  const missing = ga4Missing()
  if (missing.length) {
    console.log(`(Skipping "Bio visits (exact)": missing ${missing.join(', ')})`)
    return []
  }
  const spend = new Map()
  for (const d of m.daily) spend.set(d.key, (spend.get(d.key) || 0) + d.spend)
  const rows = await ga4Report({
    dateRanges: [{startDate: META_SINCE, endDate: until}],
    dimensions: [{name: 'date'}, {name: 'firstUserSourceMedium'}, {name: 'firstUserManualAdContent'}],
    metrics: [{name: 'sessions'}],
    dimensionFilter: BIO_LINK_FILTER,
  })
  const out = []
  for (const [day, firstSrc, content, n] of rows) {
    if (!isMetaPaid(firstSrc)) continue
    const ad = resolveMetaAd(content, m.ads, (a) => spend.get(a.key) || 0)
    if (!ad) continue
    out.push({key: ad.key, date: ga4Day(day), spend: 0, impressions: 0, clicks: 0, quoteStarts: 0, platformLeads: 0, profileVisits: 0, bioExact: Number(n)})
  }
  return out
}

// Effective status: active only if the ad (or asset group), its ad group and
// its campaign are all enabled.
function googleStatus(...statuses) {
  if (statuses.includes('REMOVED')) return 'Removed'
  return statuses.every((s) => s === 'ENABLED') ? 'Active' : 'Paused'
}

async function loadGoogle(creds, until) {
  const ctx = await makeContext(creds)
  const range = `segments.date BETWEEN '${GOOGLE_SINCE}' AND '${until}'`

  const searchAds = await gaqlSearch(
    ctx,
    `SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, ad_group_ad.status,
            ad_group.name, ad_group.status, campaign.id, campaign.name, campaign.status
     FROM ad_group_ad`,
  )
  const assetGroups = await gaqlSearch(
    ctx,
    `SELECT asset_group.id, asset_group.name, asset_group.status, campaign.id, campaign.name, campaign.status
     FROM asset_group`,
  )
  const adDaily = await gaqlSearch(
    ctx,
    `SELECT ad_group_ad.ad.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions
     FROM ad_group_ad WHERE ${range}`,
  )
  const agDaily = await gaqlSearch(
    ctx,
    `SELECT asset_group.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions
     FROM asset_group WHERE ${range}`,
  )

  const ads = [
    ...searchAds.map((r) => {
      const ad = r.adGroupAd.ad
      const type = ad.type === 'RESPONSIVE_SEARCH_AD' ? 'RSA' : ad.type
      return {
        key: `google:${ad.id}`,
        platform: 'Google',
        adId: ad.id,
        name: ad.name || `Search · ${r.adGroup.name} · ${type} ${ad.id}`,
        campaign: r.campaign.name,
        campaignId: r.campaign.id,
        adGroup: r.adGroup.name,
        status: googleStatus(r.adGroupAd.status, r.adGroup.status, r.campaign.status),
      }
    }),
    ...assetGroups.map((r) => ({
      key: `google:ag:${r.assetGroup.id}`,
      platform: 'Google',
      adId: `asset group ${r.assetGroup.id}`,
      name: `PMax · ${r.assetGroup.name}`,
      campaign: r.campaign.name,
      campaignId: r.campaign.id,
      adGroup: r.assetGroup.name,
      status: googleStatus(r.assetGroup.status, r.campaign.status),
    })),
  ]
  const toDaily = (key, r) => ({
    key,
    date: r.segments.date,
    spend: Number(r.metrics.costMicros || 0) / 1e6,
    impressions: Number(r.metrics.impressions || 0),
    clicks: Number(r.metrics.clicks || 0),
    quoteStarts: 0, // Google has no quote-start event; Meta only
    platformLeads: Number(r.metrics.conversions || 0),
    profileVisits: 0, // Instagram only
  })
  const daily = [
    ...adDaily.map((r) => toDaily(`google:${r.adGroupAd.ad.id}`, r)),
    ...agDaily.map((r) => toDaily(`google:ag:${r.assetGroup.id}`, r)),
  ]
  return {ads, daily}
}

// ---------- leads → ads ----------

const UNRESOLVED_TAP = /^(Email|Phone) tap ·/

// Read the Offline Conversions DB and work out which ad (if any) each lead
// came from, using the "Source / Campaign" stamp:
//   google / cpc · <campaign id> · term: <keyword> · ad: <ad id>
//   ig / paid_social · <campaign> · term: <ad set> · ad: <ad name>
function attributeLeads(pages, ads, daily) {
  const metaByName = new Map()
  for (const ad of ads.filter((a) => a.platform === 'Meta')) {
    if (!metaByName.has(ad.name)) metaByName.set(ad.name, [])
    metaByName.get(ad.name).push(ad)
  }
  const spendByKeyWeek = new Map()
  const spendByKey = new Map()
  for (const d of daily) {
    const wk = `${d.key}|${weekStart(d.date)}`
    spendByKeyWeek.set(wk, (spendByKeyWeek.get(wk) || 0) + d.spend)
    spendByKey.set(d.key, (spendByKey.get(d.key) || 0) + d.spend)
  }
  const pmaxByCampaign = new Map(
    ads.filter((a) => a.key.startsWith('google:ag:')).map((a) => [String(a.campaignId), a.key]),
  )

  return pages.map((p) => {
    const props = p.properties
    const src = plainText(props['Source / Campaign'])
    const name = plainText(props.Name)
    const stage = props['Lead Stage']?.status?.name || props['Lead Stage']?.select?.name || ''
    const leadDate = props.Date?.date?.start ? pacificDate(props.Date.date.start) : pacificDate(p.created_time)
    const lead = {
      pageId: p.id,
      name,
      date: leadDate,
      week: weekStart(leadDate),
      spam: stage === 'Spam / Invalid',
      real: stage !== 'Spam / Invalid' && !UNRESOLVED_TAP.test(name),
      won: stage === 'Finished',
      revenue: props['Sold at']?.number || 0,
      platform: null,
      key: null,
      assistKey: null,
    }

    const parts = src.split('·').map((s) => s.trim())
    const adPart = src.match(/ad:\s*(.+)$/)?.[1]?.trim()
    const termPart = src.match(/term:\s*(.+?)\s*(·|$)/)?.[1]?.trim()

    if (/^google\s*\/\s*cpc/i.test(src) || (!src && plainText(props.Gclid))) {
      lead.platform = 'Google'
      if (adPart && /^\d+$/.test(adPart) && ads.some((a) => a.key === `google:${adPart}`)) lead.key = `google:${adPart}`
      else if (parts[1] && pmaxByCampaign.has(parts[1])) lead.key = pmaxByCampaign.get(parts[1])
    } else if (/^(ig|fb|facebook|instagram|an|msg|th)\s*\/\s*paid/i.test(src) || (!src && plainText(props['Meta click ID']))) {
      lead.platform = 'Meta'
      const candidates = (adPart && metaByName.get(adPart)) || []
      // Several ads can share a name (duplicated ad sets): prefer the one in the
      // stamped ad set, then whichever spent most that week, then lifetime.
      const inAdSet = candidates.filter((a) => a.adGroup === termPart)
      const pool = inAdSet.length ? inAdSet : candidates
      const best = [...pool].sort(
        (a, b) =>
          (spendByKeyWeek.get(`${b.key}|${lead.week}`) || 0) - (spendByKeyWeek.get(`${a.key}|${lead.week}`) || 0) ||
          (spendByKey.get(b.key) || 0) - (spendByKey.get(a.key) || 0),
      )[0]
      if (best) lead.key = best.key
    }

    // Not a direct ad lead, but tied to a Meta ad via "Assisted by ad".
    // Only "exact" and "likely" verdicts count; "possible" is for reference.
    const assistText = plainText(props[ASSIST_COLUMN])
    if (!lead.platform && /\((exact|likely)\b/i.test(assistText)) {
      const assistName = assistText.replace(/\s*\(.*$/, '').trim()
      const pool = (assistName && metaByName.get(assistName)) || []
      const best = [...pool].sort(
        (a, b) =>
          (spendByKeyWeek.get(`${b.key}|${lead.week}`) || 0) - (spendByKeyWeek.get(`${a.key}|${lead.week}`) || 0) ||
          (spendByKey.get(b.key) || 0) - (spendByKey.get(a.key) || 0),
      )[0]
      if (best) lead.assistKey = best.key
    }
    return lead
  })
}

// ---------- aggregation ----------

const emptyTotals = () => ({
  spend: 0,
  impressions: 0,
  clicks: 0,
  quoteStarts: 0,
  platformLeads: 0,
  profileVisits: 0,
  bioExact: 0,
  real: 0,
  spam: 0,
  won: 0,
  revenue: 0,
  assisted: 0,
  assistedRevenue: 0,
})

function addDaily(t, d) {
  t.spend += d.spend
  t.impressions += d.impressions
  t.clicks += d.clicks
  t.quoteStarts += d.quoteStarts
  t.platformLeads += d.platformLeads
  t.profileVisits += d.profileVisits || 0
  t.bioExact += d.bioExact || 0
}

function addLead(t, l) {
  if (l.real) t.real += 1
  if (l.spam) t.spam += 1
  if (l.won) {
    t.won += 1
    t.revenue += l.revenue
  }
}

function addAssist(t, l) {
  if (l.real) t.assisted += 1
  if (l.won) t.assistedRevenue += l.revenue
}

const costPerReal = (t) => (t.real ? t.spend / t.real : null)

function totalsColumns(t) {
  return {
    Spend: num(t.spend),
    Impressions: num(t.impressions),
    Clicks: num(t.clicks),
    'Quote starts': num(t.quoteStarts),
    'Platform leads': num(t.platformLeads),
    'Real leads': num(t.real),
    'Spam taps': num(t.spam),
    'Cost per real lead': num(costPerReal(t)),
    'Jobs won': num(t.won),
    Revenue: num(t.revenue),
    'IG profile visits': num(t.profileVisits),
    'Bio visits (exact)': num(t.bioExact),
    'Assisted leads': num(t.assisted),
    'Assisted revenue': num(t.assistedRevenue),
  }
}

// Best ad of a week: most real leads, then most platform leads, then most
// clicks. Only ads that spent that week; none if nothing produced a lead.
function bestAd(perAd) {
  const ranked = perAd
    .filter((x) => x.t.spend > 0 && (x.t.real > 0 || x.t.platformLeads > 0))
    .sort((a, b) => b.t.real - a.t.real || b.t.platformLeads - a.t.platformLeads || b.t.clicks - a.t.clicks)
  return ranked[0]?.key || null
}

// ---------- main ----------

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const send = Boolean(args.send)

  if (!process.env.NOTION_TOKEN?.trim()) fail('NOTION_TOKEN is not set (scripts/meta-capi/.env.local).')
  const meta = getMetaCredentials()
  if (!meta.ok) fail(`Missing ${meta.missing.join(', ')} (scripts/meta-capi/.env.local).`)
  const google = getAdsCredentials()
  if (!google.ok) fail(`Missing ${google.missing.join(', ')} (scripts/meta-capi/.env.local).`)

  if (args.setup && !send) {
    const {weeksId, audienceId} = await setupNotion()
    console.log(`Setup done. Ad Weeks DB: ${weeksId}  Ad Audience DB: ${audienceId}`)
    return
  }

  const today = pacificDate()
  console.log(`Pulling Meta (${META_SINCE} → ${today}) and Google (${GOOGLE_SINCE} → ${today})…`)
  const [m, g, leadPages] = await Promise.all([
    loadMeta(meta.creds, today),
    loadGoogle(google.creds, today),
    queryAll(LEADS_DB_ID),
  ])
  const daily = [...m.daily, ...g.daily]
  const bioDaily = await loadBioExact(m, today)
  const spendKeys = new Set(daily.filter((d) => d.spend > 0 || d.impressions > 0).map((d) => d.key))
  // Keep ads that ever ran, plus anything currently live (e.g. just launched).
  const ads = [...m.ads, ...g.ads].filter((a) => spendKeys.has(a.key) || a.status === 'Active' || a.status === 'In review')
  const leads = attributeLeads(leadPages, ads, daily)
  daily.push(...bioDaily) // after attribution: zero-spend rows, only bioExact

  // Per-ad lifetime totals.
  const byAd = new Map(ads.map((a) => [a.key, {ad: a, t: emptyTotals(), leadIds: [], first: '', last: ''}]))
  for (const d of daily) {
    const row = byAd.get(d.key)
    if (!row) continue
    addDaily(row.t, d)
    if (d.impressions > 0 && (!row.first || d.date < row.first)) row.first = d.date
    if (d.spend > 0 && d.date > row.last) row.last = d.date
  }
  for (const l of leads) {
    const row = l.key && byAd.get(l.key)
    if (!row) continue
    addLead(row.t, l)
    row.leadIds.push(l.pageId)
  }
  for (const l of leads) {
    const row = l.assistKey && byAd.get(l.assistKey)
    if (row) addAssist(row.t, l)
  }

  // Per-week totals by platform (+ All), and per-ad per-week for "Best ad".
  const weeks = new Map() // week -> {Meta, Google, All, perAd: Map(key -> totals)}
  const weekOf = (wk) => {
    if (!weeks.has(wk)) weeks.set(wk, {Meta: emptyTotals(), Google: emptyTotals(), All: emptyTotals(), perAd: new Map()})
    return weeks.get(wk)
  }
  const adTotalsInWeek = (w, key) => {
    if (!w.perAd.has(key)) w.perAd.set(key, emptyTotals())
    return w.perAd.get(key)
  }
  const platformOf = (key) => (key.startsWith('meta:') ? 'Meta' : 'Google')
  for (const d of daily) {
    if (!byAd.has(d.key)) continue
    const w = weekOf(weekStart(d.date))
    addDaily(w[platformOf(d.key)], d)
    addDaily(w.All, d)
    addDaily(adTotalsInWeek(w, d.key), d)
  }
  for (const l of leads) {
    if (!l.platform) continue // organic / affiliate / unknown: not an ad lead
    const w = weekOf(l.week)
    addLead(w[l.platform], l)
    addLead(w.All, l)
    if (l.key && byAd.has(l.key)) addLead(adTotalsInWeek(w, l.key), l)
  }
  for (const l of leads) {
    if (!l.assistKey || !byAd.has(l.assistKey)) continue
    const w = weekOf(l.week)
    addAssist(w[platformOf(l.assistKey)], l)
    addAssist(w.All, l)
    addAssist(adTotalsInWeek(w, l.assistKey), l)
  }

  // ---- report ----
  const adRows = [...byAd.values()].sort((a, b) => b.t.spend - a.t.spend)
  console.log(`\n${adRows.length} ads (${leads.filter((l) => l.platform).length} ad-attributed Notion leads)`)
  for (const r of adRows) {
    const t = r.t
    console.log(
      `  ${r.ad.platform.padEnd(6)} ${r.ad.status.padEnd(9)} $${t.spend.toFixed(2).padStart(8)}  clicks ${String(t.clicks).padStart(4)}  ` +
        `quote starts ${String(t.quoteStarts).padStart(3)}  platform leads ${String(round2(t.platformLeads)).padStart(4)}  ` +
        `real ${t.real}  spam ${t.spam}  won ${t.won}  ig profile ${t.profileVisits}  bio exact ${t.bioExact}  assisted ${t.assisted}  ${r.ad.name}`,
    )
  }
  const assistedLeads = leads.filter((l) => l.assistKey)
  if (assistedLeads.length) {
    console.log(`\n${assistedLeads.length} assisted lead(s) (credited separately from real leads):`)
    for (const l of assistedLeads) console.log(`  ${l.date}  ${byAd.get(l.assistKey)?.ad.name || l.assistKey}  ${l.name}`)
  }
  const unmatched = leads.filter((l) => l.platform && !l.key)
  if (unmatched.length) {
    console.log(`\n${unmatched.length} ad lead(s) whose ad couldn't be identified (counted in weekly platform totals only):`)
    for (const l of unmatched) console.log(`  ${l.date} ${l.platform}  ${l.name}`)
  }
  const weekKeys = [...weeks.keys()].sort()
  console.log(`\n${weekKeys.length} weeks (${weekKeys[0]} → ${weekKeys.at(-1)}); last 4:`)
  for (const wk of weekKeys.slice(-4)) {
    for (const p of ['Meta', 'Google', 'All']) {
      const t = weeks.get(wk)[p]
      console.log(
        `  ${wk} ${p.padEnd(6)} $${t.spend.toFixed(2).padStart(8)}  clicks ${String(t.clicks).padStart(4)}  ` +
          `platform leads ${String(round2(t.platformLeads)).padStart(4)}  real ${t.real}  spam ${t.spam}  ig profile ${t.profileVisits}  assisted ${t.assisted}`,
      )
    }
  }

  // ---- audience breakdowns (Meta) ----
  const audienceWeeks = Math.max(1, Number(args['audience-weeks']) || 2)
  const audienceSince = weekStart(
    typeof args['audience-since'] === 'string' ? args['audience-since'] : addDays(weekStart(today), -7 * (audienceWeeks - 1)),
  )
  const metaAdByKey = new Map(ads.filter((a) => a.platform === 'Meta').map((a) => [a.key, a]))
  const audience = (await loadAudience(meta.creds, audienceSince, today)).filter((r) => metaAdByKey.has(`meta:${r.adId}`))
  console.log(`\nAd Audience (Meta, weeks from ${audienceSince}): ${audience.length} segment rows`)
  const latestWeek = audience.reduce((mx, r) => (r.weekStart > mx ? r.weekStart : mx), '')
  for (const b of ['Age & gender', 'Placement']) {
    const agg = new Map()
    for (const r of audience.filter((x) => x.weekStart === latestWeek && x.breakdown === b)) {
      const t = agg.get(r.label) || {spend: 0, clicks: 0, qs: 0, leads: 0}
      t.spend += r.spend
      t.clicks += r.clicks
      t.qs += r.quoteStarts
      t.leads += r.platformLeads
      agg.set(r.label, t)
    }
    const top = [...agg].sort((a, c) => c[1].spend - a[1].spend).slice(0, 5)
    console.log(`  week ${latestWeek} · ${b}: ` + top.map(([k, t]) => `${k} $${t.spend.toFixed(0)}/${t.qs}qs`).join(', '))
  }

  if (!send) {
    console.log('\nDry run — nothing written. Re-run with --send to update Notion.')
    return
  }

  // ---- write ----
  const {weeksId: weeksDbId, audienceId} = await setupNotion()
  const syncedOn = date(today)

  const existingAds = new Map()
  for (const p of await queryAll(ADS_DB_ID)) {
    const id = plainText(p.properties['Ad ID'])
    if (id) existingAds.set(id, p)
  }
  const pageIdByKey = new Map()
  let created = 0
  let updated = 0
  let same = 0
  for (const r of adRows) {
    const a = r.ad
    const properties = {
      Name: title(a.name),
      'Ad ID': text(a.adId),
      Platform: select(a.platform),
      Campaign: text(a.campaign),
      'Ad set / group': text(a.adGroup),
      Status: select(a.status),
      'Launch date': date(a.launch || r.first),
      'Last active': date(r.last),
      ...totalsColumns(r.t),
      'Leads (Notion)': relation(r.leadIds.slice(0, 100)),
      'Last synced': syncedOn,
    }
    const existing = existingAds.get(a.adId)
    if (existing) {
      pageIdByKey.set(a.key, existing.id)
      if (unchanged(existing, properties)) {
        same++
        continue
      }
      await notion('PATCH', `pages/${existing.id}`, {properties})
      updated++
    } else {
      const page = await notion('POST', 'pages', {
        parent: {database_id: ADS_DB_ID},
        properties: {...properties, Verdict: select('Testing')},
      })
      pageIdByKey.set(a.key, page.id)
      created++
    }
    await sleep(350)
  }
  console.log(`\nSteady - Ads: ${created} created, ${updated} updated, ${same} unchanged`)

  const existingWeeks = new Map()
  for (const p of await queryAll(weeksDbId)) existingWeeks.set(plainText(p.properties.Name), p)
  created = 0
  updated = 0
  same = 0
  for (const wk of weekKeys) {
    const w = weeks.get(wk)
    for (const p of ['Meta', 'Google', 'All']) {
      const t = w[p]
      if (!t.spend && !t.real && !t.spam && !t.platformLeads && !t.profileVisits && !t.bioExact && !t.assisted) continue
      const inPlatform = [...w.perAd.entries()]
        .filter(([key]) => p === 'All' || platformOf(key) === p)
        .map(([key, totals]) => ({key, t: totals}))
      const best = bestAd(inPlatform)
      const name = `${wk} · ${p}`
      const properties = {
        Name: title(name),
        Week: date(wk, addDays(wk, 6)),
        Platform: select(p),
        ...totalsColumns(t),
        'Best ad': relation(best && pageIdByKey.has(best) ? [pageIdByKey.get(best)] : []),
        'Last synced': syncedOn,
      }
      const existing = existingWeeks.get(name)
      if (existing) {
        if (unchanged(existing, properties)) {
          same++
          continue
        }
        await notion('PATCH', `pages/${existing.id}`, {properties})
        updated++
      } else {
        await notion('POST', 'pages', {parent: {database_id: weeksDbId}, properties})
        created++
      }
      await sleep(350)
    }
  }
  console.log(`${WEEKS_DB_TITLE}: ${created} created, ${updated} updated, ${same} unchanged`)

  // Ad Audience: upsert by Name, only within the refreshed weeks.
  const existingAudience = new Map()
  for (const p of await queryAll(audienceId, {property: 'Week', date: {on_or_after: audienceSince}})) {
    existingAudience.set(plainText(p.properties.Name), p)
  }
  created = 0
  updated = 0
  same = 0
  for (const r of audience) {
    const ad = metaAdByKey.get(`meta:${r.adId}`)
    const name = `${r.weekStart} · ${ad.name} · ${r.label}`
    const properties = {
      Name: title(name),
      Week: date(r.weekStart, addDays(r.weekStart, 6)),
      Ad: relation(pageIdByKey.has(ad.key) ? [pageIdByKey.get(ad.key)] : []),
      'Ad name': text(ad.name),
      'Ad set': text(ad.adGroup),
      Breakdown: select(r.breakdown),
      Segment: text(r.label),
      Age: select(r.age || null),
      Gender: select(r.gender || null),
      App: select(r.app || null),
      Placement: select(r.placement || null),
      Spend: num(r.spend),
      Impressions: num(r.impressions),
      Clicks: num(r.clicks),
      'Quote starts': num(r.quoteStarts),
      'Platform leads': num(r.platformLeads),
      'Cost per quote start': num(r.quoteStarts ? r.spend / r.quoteStarts : null),
      'Last synced': syncedOn,
    }
    const existing = existingAudience.get(name)
    if (existing) {
      if (unchanged(existing, properties)) {
        same++
        continue
      }
      await notion('PATCH', `pages/${existing.id}`, {properties})
      updated++
    } else {
      await notion('POST', 'pages', {parent: {database_id: audienceId}, properties})
      created++
    }
    await sleep(350)
  }
  console.log(`${AUDIENCE_DB_TITLE}: ${created} created, ${updated} updated, ${same} unchanged`)
}

main().catch((err) => fail(err.message))
