# Organic search → lead matching (Search Console)

Google doesn't tell a website what an organic visitor searched. `match-organic.mjs`
gets close: the website saves each lead's landing page and date in **First touch** /
**Last touch** (`google / organic · landed /posts/… · seen 2026-12-18`), and Search
Console reports which searches sent clicks to that page each day. The script joins
them and writes the result to the Notion column **Organic search (likely)**.

| Label | Meaning |
|---|---|
| `likely:` | one search got clicks to that page within ±1 day of the visit |
| `one of:` | several did (listed by clicks) |
| `possible:` | none that week; the page's top searches over ±14 days |
| `unknown:` | Google reported nothing (it hides rare searches) |

It's a likely match, not proof. Search Console data lags 2–3 days, so new leads are
skipped until it lands. Google Business Profile (`gbp / organic`) and Bing leads are
skipped: their searches aren't in Search Console.

## One-time setup
1. Cloud Console (same project as the Google Ads OAuth client) → APIs & Services →
   enable **Google Search Console API**.
2. `node scripts/click-lookup/get-refresh-token.mjs --gsc` → sign in with the Google
   account that owns the Search Console property, click Allow. Saves
   `GSC_REFRESH_TOKEN` to `scripts/meta-capi/.env.local`.
3. Optional: `GSC_SITE_URL=sc-domain:steadyfnr.com` (auto-detected otherwise).

## Run
```bash
node scripts/search-console/match-organic.mjs            # dry run
node scripts/search-console/match-organic.mjs --send     # adds the column if missing, writes
node scripts/search-console/match-organic.mjs --send --force   # overwrite filled cells
```
Read-only on Search Console. Never overwrites a filled cell without `--force`.
