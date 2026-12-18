// Ad click-ID + campaign (UTM) capture for attribution and offline conversions.
//
// When someone arrives from an ad or a tagged link, the landing URL can carry:
//   - a click identifier — Google/YouTube `gclid` (or `gbraid`/`wbraid` for
//     iOS/privacy-safe campaigns), or Meta (FB/Instagram) `fbclid`; and
//   - UTM campaign tags — utm_source/medium/campaign/term/content — which say
//     which source, campaign, keyword (term) and specific ad (content) sent them.
//
// We stash whatever is present in localStorage on landing (last touch wins) and
// read it back when a lead form is submitted, so a lead can be tied to its
// campaign/ad and, when it closes, reported to the ad platform as an offline
// conversion.
//
// The pixels (gtag / Meta Pixel) already handle *online* attribution; this is
// about persisting the raw values so we can attribute conversions that happen
// offline (a lead that closes later by phone).

const STORAGE_KEY = 'steady_ad_click_ids'

// Click-ID attribution windows run up to ~90 days; after that a stored value is
// no longer useful for a conversion upload, so we treat it as expired.
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

export type LeadUtm = {
  source?: string
  medium?: string
  campaign?: string
  term?: string
  content?: string
}

export type AdClickIds = {
  gclid?: string
  gbraid?: string
  wbraid?: string
  fbclid?: string
  utm?: LeadUtm
}

const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid'] as const
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const
const ALL_KEYS = [...CLICK_ID_KEYS, ...UTM_KEYS] as const

type StoredTracking = Partial<Record<(typeof ALL_KEYS)[number], string>> & {capturedAt: number}

/**
 * Read click ids and UTM tags from the current URL and, if any are present,
 * persist them (overwriting any older values — last touch wins). Safe to call on
 * every page load; a no-op when there are no tracking params or when storage is
 * unavailable (private mode, SSR, blocked cookies).
 */
export function captureAdClickIds(): void {
  if (typeof window === 'undefined') return

  const found: Partial<Record<(typeof ALL_KEYS)[number], string>> = {}
  try {
    const params = new URLSearchParams(window.location.search)
    for (const key of ALL_KEYS) {
      const value = params.get(key)?.trim()
      if (value) found[key] = value.slice(0, 512)
    }
  } catch {
    return
  }

  if (Object.keys(found).length === 0) return

  const record: StoredTracking = {...found, capturedAt: Date.now()}
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(record))
  } catch {
    // Storage blocked — nothing more we can do; online attribution still works.
  }
}

/**
 * Return the stored click ids and UTMs, or an empty object if none are stored,
 * storage is unavailable, or the stored touch is older than the 90-day window.
 */
export function getAdClickIds(): AdClickIds {
  if (typeof window === 'undefined') return {}

  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return {}
  }
  if (!raw) return {}

  try {
    const parsed = JSON.parse(raw) as Partial<StoredTracking>
    if (typeof parsed.capturedAt === 'number' && Date.now() - parsed.capturedAt > MAX_AGE_MS) {
      return {}
    }

    const out: AdClickIds = {}
    for (const key of CLICK_ID_KEYS) {
      const value = parsed[key]
      if (typeof value === 'string' && value) out[key] = value
    }

    const utm: LeadUtm = {}
    for (const key of UTM_KEYS) {
      const value = parsed[key]
      if (typeof value === 'string' && value) utm[key.slice(4) as keyof LeadUtm] = value
    }
    if (Object.keys(utm).length) out.utm = utm

    return out
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------------------
// First-touch / last-touch channel attribution
// ---------------------------------------------------------------------------
//
// The click ids above answer "which ad click converted." These answer the
// broader journey question: how a visitor FIRST found us (first touch) vs. what
// brought them back to convert (last touch) — including organic, referral and
// direct, which carry no click id. We keep a short channel label for the first
// touch (for the life of the browser) and the latest touch (overwritten each
// real visit). Internal page-to-page navigation is not counted as a new touch.

const FIRST_TOUCH_KEY = 'steady_first_touch'
const LAST_TOUCH_KEY = 'steady_last_touch'

export type TouchAttribution = {
  firstTouch?: string
  lastTouch?: string
}

type StoredTouch = {label: string; at: string; page?: string}

/** Classify the current landing into a channel label, or null for internal navigation. */
function classifyCurrentTouch(): string | null {
  if (typeof window === 'undefined') return null
  let params: URLSearchParams
  try {
    params = new URLSearchParams(window.location.search)
  } catch {
    return null
  }
  const gclid = params.get('gclid') || params.get('gbraid') || params.get('wbraid')
  const fbclid = params.get('fbclid')
  const utmSource = params.get('utm_source')?.trim()
  const utmMedium = params.get('utm_medium')?.trim()
  const utmCampaign = params.get('utm_campaign')?.trim()

  let refHost = ''
  try {
    const ref = document.referrer || ''
    refHost = ref ? new URL(ref).hostname.replace(/^www\./, '') : ''
  } catch {
    refHost = ''
  }
  const selfHost = window.location.hostname.replace(/^www\./, '')

  const hasCampaign = !!(gclid || fbclid || utmSource)
  // Same-site navigation with no campaign tags isn't a new touch.
  if (!hasCampaign && refHost && refHost === selfHost) return null

  let source = ''
  let medium = ''
  if (gclid) {
    source = 'google'
    medium = 'cpc'
  } else if (fbclid) {
    source = 'meta'
    medium = 'paid'
  } else if (utmSource) {
    source = utmSource.toLowerCase()
    medium = (utmMedium || 'referral').toLowerCase()
  } else if (refHost && refHost !== selfHost) {
    if (/(^|\.)google\./.test(refHost)) {
      source = 'google'
      medium = 'organic'
    } else if (/(^|\.)bing\./.test(refHost)) {
      source = 'bing'
      medium = 'organic'
    } else if (/(^|\.)(facebook|instagram|fb)\./.test(refHost)) {
      source = 'meta'
      medium = 'organic social'
    } else if (/(^|\.)linkedin\./.test(refHost)) {
      source = 'linkedin'
      medium = 'social'
    } else if (/(^|\.)(duckduckgo|yahoo|ecosia)\./.test(refHost)) {
      source = refHost.split('.')[0]
      medium = 'organic'
    } else {
      source = refHost
      medium = 'referral'
    }
  } else {
    return 'direct'
  }
  return utmCampaign ? `${source} / ${medium} · ${utmCampaign}` : `${source} / ${medium}`
}

/**
 * Record the current landing as a touch: set the first touch once (kept), and
 * overwrite the last touch. Safe to call on every page load; a no-op for internal
 * navigation or when storage is unavailable.
 */
export function captureTouch(): void {
  if (typeof window === 'undefined') return
  const label = classifyCurrentTouch()
  if (!label) return
  const now = new Date().toISOString()
  // Landing page path (no query string) — lets us match organic leads to the
  // Search Console queries that sent clicks to that page that day.
  const page = window.location.pathname || '/'
  try {
    if (!window.localStorage.getItem(FIRST_TOUCH_KEY)) {
      window.localStorage.setItem(
        FIRST_TOUCH_KEY,
        JSON.stringify({label, at: now, page} satisfies StoredTouch),
      )
    }
    window.localStorage.setItem(
      LAST_TOUCH_KEY,
      JSON.stringify({label, at: now, page} satisfies StoredTouch),
    )
  } catch {
    // Storage blocked — online attribution still works.
  }
}

/** First- and last-touch channel labels for attaching to a lead on submit. */
export function getTouchAttribution(): TouchAttribution {
  if (typeof window === 'undefined') return {}
  const read = (key: string): StoredTouch | null => {
    try {
      const raw = window.localStorage.getItem(key)
      return raw ? (JSON.parse(raw) as StoredTouch) : null
    } catch {
      return null
    }
  }
  const first = read(FIRST_TOUCH_KEY)
  const last = read(LAST_TOUCH_KEY)
  const out: TouchAttribution = {}
  // "<channel> · landed <path> · <date>". Older stored touches have no page.
  const describe = (t: StoredTouch, datePrefix: string) =>
    [t.label, t.page && `landed ${t.page}`, t.at && `${datePrefix}${t.at.slice(0, 10)}`]
      .filter(Boolean)
      .join(' · ')
  if (first?.label) out.firstTouch = describe(first, 'first seen ')
  if (last?.label) out.lastTouch = describe(last, 'seen ')
  return out
}
