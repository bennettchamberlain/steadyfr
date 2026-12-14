#!/usr/bin/env node
// Daily ad status check: are Google + Meta ads actually running, and is anything
// about to stop them? Flags disapproved ads, account/billing holds, zero delivery,
// campaign budgets / spending limits that are (nearly) used up, and campaigns or
// ad sets that end soon. Read-only on both platforms. No npm dependencies.
//
// Prints a short report and ends with "STATUS: OK" or "STATUS: ATTENTION (n)".
// Run by the daily ad status check (laptop scheduled task, and the cloud morning task).
//
// Usage: node status-check.mjs

import {loadSharedEnv, getAdsCredentials, makeContext, gaqlSearch} from '../click-lookup/googleAds.mjs'
import {getMetaCredentials} from './metaAds.mjs'

loadSharedEnv()

const GRAPH_VERSION = process.env.META_GRAPH_VERSION?.trim() || 'v21.0'
const WARN_DAYS = 7 // alert when an end date or budget runway is this close
const issues = []
const lines = []
const money = (n) => `$${(Number(n) || 0).toFixed(2)}`
const cents = (n) => (Number(n) || 0) / 100 // Meta budgets are in cents
const DAY_MS = 86400000
const daysUntil = (iso) => (iso ? Math.ceil((new Date(iso) - Date.now()) / DAY_MS) : null)
const shortDate = (iso) => new Date(iso).toLocaleDateString('en-US', {month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles'})

async function checkGoogle() {
  const c = getAdsCredentials()
  if (!c.ok) return issues.push(`Google: missing credentials (${c.missing.join(', ')})`)
  const ctx = await makeContext(c.creds)

  const campaigns = await gaqlSearch(
    ctx,
    `SELECT campaign.name, campaign.status, campaign.primary_status, campaign.primary_status_reasons,
            campaign.end_date_time, campaign_budget.amount_micros
     FROM campaign WHERE campaign.status != 'REMOVED'`,
  )
  const yesterday = await gaqlSearch(
    ctx,
    `SELECT campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions
     FROM campaign WHERE segments.date DURING YESTERDAY`,
  )
  const y = Object.fromEntries(yesterday.map((r) => [r.campaign.name, r.metrics]))

  lines.push('GOOGLE ADS')
  for (const r of campaigns) {
    const {name, status, primaryStatus, primaryStatusReasons = [], endDateTime} = r.campaign
    const m = y[name] || {}
    const budget = (Number(r.campaignBudget?.amountMicros) || 0) / 1e6
    const spent = (Number(m.costMicros) || 0) / 1e6
    const left = daysUntil(endDateTime)
    lines.push(
      `  ${name}: ${status} · serving ${primaryStatus}${primaryStatusReasons.length ? ` (${primaryStatusReasons.join(', ')})` : ''}`,
      `    budget ${money(budget)}/day · ends ${endDateTime ? `${shortDate(endDateTime)} (${left} days)` : 'never'}`,
      `    yesterday ${money(spent)}, ${m.impressions || 0} impr, ${m.clicks || 0} clicks, ${Number(m.conversions || 0)} conv`,
    )
    if (status !== 'ENABLED') continue
    if (!['ELIGIBLE', 'LEARNING'].includes(primaryStatus) || primaryStatusReasons.length) {
      issues.push(`Google "${name}" is enabled but serving status is ${primaryStatus}${primaryStatusReasons.length ? ` (${primaryStatusReasons.join(', ')})` : ''}`)
    }
    if (!budget) issues.push(`Google "${name}" is enabled but has no daily budget`)
    if (!Number(m.impressions)) issues.push(`Google "${name}" is enabled but got 0 impressions yesterday`)
    if (budget && spent > 2 * budget) issues.push(`Google "${name}" spent ${money(spent)} yesterday, over 2× its ${money(budget)}/day budget`)
    if (left !== null && left <= WARN_DAYS) issues.push(`Google "${name}" ${left <= 0 ? 'has ended' : `ends in ${left} day(s) (${shortDate(endDateTime)})`}`)
  }

  const policy = await gaqlSearch(
    ctx,
    `SELECT campaign.name, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.policy_summary.approval_status,
            ad_group_ad.policy_summary.review_status
     FROM ad_group_ad
     WHERE ad_group_ad.status = 'ENABLED' AND campaign.status = 'ENABLED'
       AND ad_group_ad.policy_summary.approval_status IN ('DISAPPROVED', 'APPROVED_LIMITED', 'AREA_OF_INTEREST_ONLY')`,
  )
  for (const r of policy) {
    const p = r.adGroupAd.policySummary
    issues.push(`Google ad ${r.adGroupAd.ad.name || r.adGroupAd.ad.id} in "${r.campaign.name}": ${p.approvalStatus} (${p.reviewStatus})`)
  }
}

async function graph(token, path, params = {}) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const res = await fetch(url, {headers: {Authorization: `Bearer ${token}`}})
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.error) throw new Error(`Meta API (${res.status}): ${data.error?.message || 'unknown error'}`)
  return data
}

// https://developers.facebook.com/docs/marketing-api/reference/ad-account/ (account_status)
const META_ACCOUNT_STATUS = {1: 'ACTIVE', 2: 'DISABLED', 3: 'UNSETTLED (unpaid balance)', 7: 'PENDING RISK REVIEW',
  8: 'PENDING SETTLEMENT', 9: 'IN GRACE PERIOD', 100: 'PENDING CLOSURE', 101: 'CLOSED', 201: 'ANY ACTIVE', 202: 'ANY CLOSED'}

// Budget line for a Meta campaign or ad set: "$40.00/day" or "$500.00 lifetime ($120.00 left)".
function metaBudget(o) {
  if (Number(o.daily_budget)) return {perDay: cents(o.daily_budget), text: `${money(cents(o.daily_budget))}/day`}
  if (Number(o.lifetime_budget)) {
    return {lifetime: cents(o.lifetime_budget), remaining: cents(o.budget_remaining),
      text: `${money(cents(o.lifetime_budget))} lifetime (${money(cents(o.budget_remaining))} left)`}
  }
  return null
}

async function checkMeta() {
  const c = getMetaCredentials()
  if (!c.ok) return issues.push(`Meta: missing credentials (${c.missing.join(', ')})`)
  const {token, accountId} = c.creds
  const active = {effective_status: '["ACTIVE"]', limit: '100'}

  const acct = await graph(token, accountId, {fields: 'name,account_status,disable_reason,spend_cap,amount_spent'})
  const [campaigns, adsets, ads, ins] = await Promise.all([
    graph(token, `${accountId}/campaigns`, {...active, fields: 'name,daily_budget,lifetime_budget,budget_remaining,spend_cap,stop_time'}),
    graph(token, `${accountId}/adsets`, {...active, fields: 'name,daily_budget,lifetime_budget,budget_remaining,end_time,campaign_id'}),
    graph(token, `${accountId}/ads`, {fields: 'name,effective_status,issues_info,campaign{name}', limit: '200'}),
    graph(token, `${accountId}/insights`, {date_preset: 'yesterday', fields: 'spend,impressions,clicks'}),
  ])
  const y = ins.data?.[0] || {}

  const statusName = META_ACCOUNT_STATUS[acct.account_status] || `status ${acct.account_status}`
  lines.push('', 'META ADS')
  lines.push(`  Account ${acct.name}: ${statusName} · yesterday ${money(y.spend)}, ${y.impressions || 0} impr, ${y.clicks || 0} clicks`)
  if (acct.account_status !== 1) issues.push(`Meta ad account is ${statusName}${acct.disable_reason ? ` (reason ${acct.disable_reason})` : ''}`)
  if (Number(acct.spend_cap)) {
    const left = cents(acct.spend_cap) - cents(acct.amount_spent)
    lines.push(`  Account spending limit ${money(cents(acct.spend_cap))} · ${money(left)} left`)
    if (left <= 0.1 * cents(acct.spend_cap)) issues.push(`Meta ACCOUNT spending limit almost used up: ${money(left)} left of ${money(cents(acct.spend_cap))}`)
  }

  for (const camp of campaigns.data || []) {
    const mine = (adsets.data || []).filter((s) => s.campaign_id === camp.id)
    const dailyRate = mine.reduce((sum, s) => sum + cents(s.daily_budget), 0) + cents(camp.daily_budget)
    const cb = metaBudget(camp)
    lines.push(`  Campaign "${camp.name}": budget ${cb ? cb.text : 'set on ad sets'}` +
      (camp.stop_time ? ` · ends ${shortDate(camp.stop_time)} (${daysUntil(camp.stop_time)} days)` : ''))

    // Campaign spending limit (spend_cap): what actually stopped delivery on 2026-11-22.
    if (Number(camp.spend_cap)) {
      const lifetime = await graph(token, `${camp.id}/insights`, {date_preset: 'maximum', fields: 'spend'})
      const spent = Number(lifetime.data?.[0]?.spend) || 0
      const left = cents(camp.spend_cap) - spent
      const runway = dailyRate ? Math.floor(left / dailyRate) : null
      const runsOut = runway !== null ? new Date(Date.now() + runway * DAY_MS).toISOString() : null
      lines.push(`    spending limit ${money(cents(camp.spend_cap))} · spent ${money(spent)} · ${money(left)} left` +
        (runway !== null ? ` ≈ ${runway} days at ${money(dailyRate)}/day (runs out ~${shortDate(runsOut)})` : ''))
      if (left <= 1) issues.push(`Meta campaign "${camp.name}" has HIT its spending limit (${money(spent)} of ${money(cents(camp.spend_cap))}): ads will not deliver. Raise it in Ads Manager → campaign → Edit → Campaign spending limit`)
      else if (runway !== null && runway <= WARN_DAYS) issues.push(`Meta campaign "${camp.name}" spending limit runs out in ~${runway} day(s) (${money(left)} left at ${money(dailyRate)}/day)`)
      if (runsOut && camp.stop_time && runway > WARN_DAYS && new Date(runsOut) < new Date(camp.stop_time)) {
        lines.push(`    note: the spending limit runs out before the campaign's end date (${shortDate(camp.stop_time)})`)
      }
    }
    if (cb?.lifetime && cb.remaining <= 0) issues.push(`Meta campaign "${camp.name}" lifetime budget is used up`)
    const cLeft = daysUntil(camp.stop_time)
    if (cLeft !== null && cLeft <= WARN_DAYS) issues.push(`Meta campaign "${camp.name}" ${cLeft <= 0 ? 'has ended' : `ends in ${cLeft} day(s) (${shortDate(camp.stop_time)})`}`)

    for (const s of mine) {
      const sb = metaBudget(s)
      const sLeft = daysUntil(s.end_time)
      lines.push(`    Ad set "${s.name}": ${sb ? sb.text : 'uses campaign budget'} · ` +
        (s.end_time ? `stops ${shortDate(s.end_time)} (${sLeft} days)` : 'no end date'))
      if (!sb && !cb) issues.push(`Meta ad set "${s.name}" has no budget (neither ad set nor campaign)`)
      if (sb?.lifetime && sb.remaining <= 0) issues.push(`Meta ad set "${s.name}" lifetime budget is used up`)
      if (sLeft !== null && sLeft <= WARN_DAYS) issues.push(`Meta ad set "${s.name}" ${sLeft <= 0 ? 'has stopped' : `stops in ${sLeft} day(s) (${shortDate(s.end_time)})`}`)
    }
  }
  if (!(campaigns.data || []).length) lines.push('  No active campaigns')

  const counts = {}
  for (const a of ads.data || []) {
    counts[a.effective_status] = (counts[a.effective_status] || 0) + 1
    if (['DISAPPROVED', 'WITH_ISSUES', 'PENDING_BILLING_INFO'].includes(a.effective_status)) {
      const why = (a.issues_info || []).map((i) => i.error_summary).filter(Boolean).join('; ')
      issues.push(`Meta ad "${a.name}" (${a.campaign?.name || 'no campaign'}): ${a.effective_status}${why ? ` (${why})` : ''}`)
    }
  }
  lines.push(`  Ads by status: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}`)
  if (counts.ACTIVE && !Number(y.impressions)) issues.push('Meta has ACTIVE ads but 0 impressions yesterday (check budget / spending limit above)')
}

for (const [name, fn] of [['Google', checkGoogle], ['Meta', checkMeta]]) {
  try {
    await fn()
  } catch (err) {
    issues.push(`${name} check failed: ${err.message}`)
  }
}

console.log(`Ad status check — ${new Date().toLocaleString('en-US', {timeZone: 'America/Los_Angeles'})} PT\n`)
console.log(lines.join('\n'))
console.log(issues.length ? `\nISSUES\n${issues.map((i) => `  ! ${i}`).join('\n')}` : '\nNo issues found.')
console.log(`\nSTATUS: ${issues.length ? `ATTENTION (${issues.length})` : 'OK'}`)
