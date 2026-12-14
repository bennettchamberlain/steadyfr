# Meta offline conversions (Conversions API)

The Meta counterpart to `scripts/offline-conversions/` (which feeds Google Ads).
When a lead becomes a **paying job**, this sends Meta a `Purchase` conversion so
Meta ads can optimize toward clicks that turn into real revenue — matched on the
contact info and Meta click id we already store on each lead in Notion.

> Only useful while **Meta ads are running.** The data is captured regardless, so
> you can send whenever a batch of jobs closes.

## One-time setup

1. **Access token.** Events Manager → your dataset (**Steady**, id
   `767536079342741`) → **Settings → Conversions API → Generate access token**.
2. **Put your tokens in a local file** so you don't type them each run. Copy
   `.env.example` to `.env.local` (same folder) and fill in the two values:
   ```bash
   cp scripts/meta-capi/.env.example scripts/meta-capi/.env.local
   # then open scripts/meta-capi/.env.local and paste in NOTION_TOKEN + META_CAPI_TOKEN
   ```
   `.env.local` is **git-ignored** — it stays on your Mac, never committed or
   deployed. The script reads it automatically. (`NOTION_TOKEN` is the same value
   as in the website's Vercel env.)
3. Nothing to add in Notion — it reads the existing `Email`, `Phone`,
   `Meta click ID`, `IP address`, `User agent`, `Sold at`, `Sold on`, `Source`,
   `Sent to Meta` (date) and `Lead Stage` columns.

## Each upload

1. In Notion, each closed job has **`Lead Stage` = `Finished`**, **`Sold at`**, and
   **`Sold on`** (same as the Google flow — one run feeds both).
2. From the repo root (`steadyfr/`), **dry run first** to see what it would send:
   ```bash
   node scripts/meta-capi/send-conversions.mjs
   ```
3. **Validate with Meta's Test Events** (Events Manager → Test Events → copy the
   `TEST…` code), so nothing hits real reporting until you're happy:
   ```bash
   node scripts/meta-capi/send-conversions.mjs --test-event-code TESTxxxx --send
   ```
4. **Real send:**
   ```bash
   node scripts/meta-capi/send-conversions.mjs --send
   ```

(Tokens still work inline too — `META_CAPI_TOKEN=... node …` — and override the
`.env.local` values if set.)

## How it matches

Each `Finished` lead becomes a `Purchase` event (value = `Sold at`), matched on:
hashed **email** + hashed **phone** (SHA-256, normalized), the **`fbclid`** (as
Meta's `fbc`), and the **IP** + **user agent**. `event_id` = the Notion page id,
but Meta only de-dupes the same event_id within ~48 h — so the script also
keeps its own record (below) and never re-sends a lead.

## Which sales are sent (owner rules, 2026-12-14)

- **Only Meta sales:** `Source` = `Meta ad`, or the row has a `Meta click ID`.
  Organic, AI assistant, Google, referral and past-customer sales are skipped:
  Meta would claim them as view-through conversions and inflate its ROAS.
  `--all-sources` overrides this (not recommended).
- **Never re-sent:** rows with a `Sent to Meta` date are skipped. After a real
  `--send`, the script fills `Sent to Meta` with today's date on every sent row
  (a `--test-event-code` send leaves it blank).
- **No `Sold at` → skipped** (it would otherwise go as a $0 sale).

## Notes & caveats

- **Attribution window is shorter than Google's.** Meta typically attributes
  offline conversions within ~28 days of the click (vs Google's 90) — so upload
  closed jobs promptly.
- Leads with no email/phone/fbclid are skipped (nothing to match on).
- **Old sales are skipped.** Meta rejects events older than its upload window
  ("Event Timestamp Too Old": 7 days by default, up to 90 with *Allow historical
  conversion uploads* on), and one too-old event fails the **whole batch**. So any
  sale whose `Sold on` is older than `--max-age-days` (default **90**) is listed
  under *Skipped* instead of sent. If the historical-uploads extension is off
  (it auto-disables after 90 days with no uploads), run with `--max-age-days 7`.
- `action_source` defaults to `physical_store` (an offline sale); override with
  `--action-source` if another value fits your sales flow better.
- Tokens (`NOTION_TOKEN`, `META_CAPI_TOKEN`) are read from the environment and the
  script is run by you locally — they never pass through Claude.
- Privacy: sending hashed customer data to Meta is covered by the `/privacy`
  policy's advertising/sharing sections (pending attorney review).
