# PartnerDex

Self-hosted analytics for your Shopify apps. Pulls your Partner API history into a local SQLite store and reconstructs **MRR, ARR, gross earnings, ARPU, LTV, trials, churn, and active subscribers as of any past date**.

Nothing leaves your machine, and no app IDs, app names, or organization IDs live in the code — everything is configuration.

<!-- Add a screenshot here once you have one you're happy with. -->

---

## 1. Introduction

PartnerDex provides a privacy-first, fully customizable, self-hosted analytics dashboard designed specifically for Shopify app developers. Instead of relying on external services or static pre-computed snapshots, PartnerDex builds its entire reporting suite directly from raw event history. Every historical point in every timeseries is reconstructed dynamically by determining subscription statuses at that specific instant.

### Key Features
- **Deterministic Historical Metrics:** MRR, ARR, and subscriber counts as of any past date remain perfectly consistent. Late-arriving cancellations or retroactively issued refunds automatically correct historical calculations on the subsequent sync.
- **Self-Hosted & Private:** All fetched data is stored in a local SQLite database on your own infrastructure. No third-party servers are involved.
- **Comprehensive Lifecycle Insights:** Reconstructs detailed customer lifecycles, uninstall timelines, trials, churn, App Store reviews, and revenue analytics.
- **Install Funnel:** Listing page view → Add app click → install → trial → conversion, with the count and step-over-step conversion for every period. The two pre-install steps are read from the GA4 BigQuery export; where that is not connected they are reported as unmeasurable rather than as zero.
- **Keyword Ranks:** Where your apps, and any others you follow, sit in App Store search for each keyword you choose, recorded once a day so you can see which way each one is moving.
- **Slack Notifications:** Real-time, deduplicated alerts for subscription events (starts, upgrades, churn) and App Store review changes.
- **CLI & HTTP API:** Query metrics directly from the command line, export custom intervals, or connect your own reporting tools.

---

## 2. Get started locally

### Prerequisites
- Node.js 20+
- A Shopify Partner API client with **View financials** and **Manage apps** permissions (located in the Shopify Partners Dashboard → Settings → Partner API clients).

### Setup and Installation

1. **Clone the repository and install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Fill in the following variables in `.env`:
   - `PARTNER_API_TOKEN`: The access token of your Partner API client.
   - `PARTNER_ORGANIZATION_ID`: Your Shopify Partners Dashboard Organization ID (found in the URL: `partners.shopify.com/<id>/...`).
   - `PARTNER_API_VERSION`: A supported Shopify API version (e.g., `2026-07`).
   - `DASHBOARD_PASSWORD`: Set a password (at least 8 characters) to secure the dashboard. If left empty, no login is required (localhost default).

3. **Verify API connectivity and pull your history:**
   - Run the diagnostic utility to verify setup:
     ```bash
     npm run doctor
     ```
   - Sync your historical data:
     ```bash
     npm run sync
     ```
     *Note: The first sync backfills historical data starting from `SYNC_START_DATE` and may take a few minutes. Subsequent syncs are incremental and fast.*

4. **Build and start the application:**
   ```bash
   npm run build
   npm start
   ```
   Open your browser and navigate to `http://localhost:8787`.

### Local Development
To run the server with hot-reloading for both the API and the frontend dashboard (using Vite):
```bash
npm run dev
```

### Running Tests
To run the automated test suite:
```bash
npm test
```

---

## 3. Deploy on production

PartnerDex is designed to run as a single-node process on a single machine with a persistent volume for the SQLite database.

For quick and easy production deployment using Fly.io, refer to the detailed guide in [DEPLOY.md](DEPLOY.md).

---

## 4. Details and customizations

### Sync Cadence
When running `npm start`, the background loop syncs the SQLite database every 5 minutes by default.
- You can change this interval by setting `SYNC_INTERVAL_MINUTES` in your `.env`. Set it to `0` to disable background syncing and run syncs manually.
- Failed syncs implement a geometric backoff up to a maximum of 30 minutes, with the status reported in the dashboard footer.
- Sync operations are designed with file locking to ensure runs never overlap.

### Scope and Filtering (Choosing Apps)
To configure which Shopify apps are included in the reports, set the `PARTNER_APP_IDS` variable in `.env`:
- **When set:** Includes only the comma-separated list of specified Shopify App IDs. Useful for separating production apps from development or test instances.
- **When empty:** Every app that has appeared on a transaction, plus every app that is public and live on the App Store and was installed in the last 90 days — so a free app, or one that bills outside Shopify, is included. Development and internal test apps are left out: an app found only through installs is admitted when its API key matches a listing on your App Store developer page. That page is found from any listing you have mapped; set `APP_STORE_DEVELOPER` to its slug or URL if none is mapped yet.
- *Note: Test charges and test shops are automatically excluded from metrics.*

### The Reading Window (Range)

Every metric page is a grid of cards over one shared window, set by the **Range** filter and carried between reports so that moving from MRR to churn keeps the question fixed. The presets — last 7/30/90 days, last 12 months, year to date, all time — are measured backwards from now.

**Custom range.** The last entry in the dropdown opens two date fields, **From** and **To**. Both edges are inclusive days in `REPORTING_TIMEZONE`, so `From` and `To` on the same date is a one-day window, and each field bounds the other so the pair cannot run backwards. Neither offers a date past today. Nothing is fetched until both are in — a half-filled range would otherwise be answered with an edge nobody chose — and the dates survive a switch to a preset and back, which makes comparing a fixed span against an arbitrary one a two-click move.

Granularity stays derived rather than chosen: daily columns up to 90 days, monthly beyond, for a custom range exactly as for a preset. The same window drives the funnel, and the `To` date doubles as the as-of instant, so a custom range reconstructs the series as it stood on that date rather than merely slicing the present one.

### Dashboard Security and Lockout
If `DASHBOARD_PASSWORD` is configured (minimum 8 characters), the application secures the web UI and JSON endpoints behind a cookie-based login.
- **Session Lifetimes:** Selecting "Remember me" creates a persistent cookie lasting 30 days. Otherwise, the session expires in 12 hours or when the browser closes.
- **Throttling:** Brute-force protection locks out client IPs for 1 minute after 5 failed login attempts, with increasing delays for subsequent attempts.
- **SSL/TLS:** The auth mechanism relies on plain HTTP cookies for simplicity. Always terminate TLS/SSL in front of PartnerDex when deploying to an untrusted network.

### The dashboard

Four reports, each answering one question, in one vocabulary: a **store** has the app installed, paying or not; a **paying customer** is a store paying something — a plan price, a plan fee billed as usage, or metered usage — counted once per app; **MRR** is what paying customers pay per month; **Earnings** is what was paid in a period after Shopify's share, the same figure as Earnings on Shopify's own dashboard.

| Page | Cards |
|---|---|
| **Overview** | MRR · Earnings · Paying customers · Merchant growth (same as Shopify's) · Plan signups · On trial |
| **Revenue** | MRR by component · Earnings · Revenue per customer · Why MRR changed · MRR by plan · Earnings by plan · MRR by app |
| **Growth** | Merchant growth · Plan signups · On trial · Trial conversion · New paying customers · Paying customers · by plan |
| **Churn** | Revenue churn · Customer churn · Uninstall rate — each over the 30 days before each point |
| **Retention** | New installs by plan · Still installed |

MRR always means plan prices, plan fees and metered usage, with trials left out until they pay, so everyone reading the dashboard sees the same figures. The **Revenue** page alone has a *Revenue included* control to read MRR one kind at a time — subscriptions, metered usage, or trials at the price they would pay; it says so on the page whenever something is switched off, is never remembered between visits, and never changes any other page. Ranges: last 7 / 30 / 90 days (whole days, today included), last 12 months, month to date, year to date, all time, or custom. The API still accepts `includeSubscriptions`, `includeTrials`, `includeUsage` and `byShop` for other uses, and still serves ARR, MRR growth, LTV and gross earnings.

### Metric Definitions

| Metric | Definition |
|---|---|
| **MRR** | Monthly run rate, composed of four parts the card shows separately: **Monthly plans** and **Annual plans** (normalized subscription prices — annual plans at 1/12), **Plan fees billed as usage** (the price of a zero-priced plan that bills its fee through usage charges, which is subscription revenue in everything but the billing mechanism), and **Metered usage** (consumption on top of a price, as a monthly rate — see *Usage Revenue Recognition* below). Active trials contribute zero until the first paid charge settles. Frozen subscriptions contribute zero. The **Subscription** filter governs the first three, **Metered usage** the last; the fees band appears only when an app bills fees that way |
| **ARR** | MRR × 12. Represents an instantaneous run rate. |
| **Gross earnings** | Actual cash collected inside the period, less refunds and credits. Includes subscription, one-time, and usage charges. Before Shopify's revenue share; the figure after it — what Shopify's own dashboard calls Earnings — is shown beneath the headline. |
| **ARPU** | MRR divided by the paying population — the same paying shops **Subscribers** counts, so a free plan is in neither the numerator nor the denominator. `METRICS_BY_SHOP` determines whether population is counted by subscribers or individual subscriptions |
| **LTV** | ARPU divided by the monthly subscription churn rate. Represents an instantaneous, forward-looking cohort value. |
| **MRR growth** | Percentage change in MRR compared to the start of the period. |
| **MRR contribution by app** | MRR as of the end of the range, split by the app earning it, with each app's share of the total. Every app gets its own row, ordered largest first. Metered usage is included wherever the MRR card includes it, so the parts sum to the MRR headline by construction. |
| **MRR contribution by plan** | MRR as of the end of the range, split by the plan each subscription is on, with each plan's share of the total. The plan is the charge name Shopify recorded, so the rows are keyed on app *and* plan — two apps both selling a "BASIC" stay two plans, labelled by app whenever more than one is in scope. Annual plans contribute a twelfth of their price, as everywhere else. Usage charges — plan fees, and metered usage when it is on — carry no charge of their own, so they are credited to the plan their shop was on at the end of each bucket — the same shop-and-app attribution churn uses — and usage from a shop the store holds no subscription for gets its own row rather than being folded into a plan that did not earn it. The parts therefore sum to the **MRR** headline under whatever component filters are set. |
| **Money added by plan** | What merchants paid in each bucket — subscription charges, usage, one-time sales, credits and adjustments, before Shopify's share — split by plan, from every customer, new or existing. Each bucket's rows add up to **Gross earnings**. A subscription sale goes to its own charge's plan; usage and the rest carry no charge, so they go to the plan the shop held when it paid, or the last one it held (usage is billed in arrears, often after a cancellation). Money from a shop that never held a plan is **Payments without a plan**. |
| **Installs by plan** | Installs in each bucket, on the first plan the shop activated during that install; installs that never subscribed are **No plan**. A reinstall after an uninstall is a new install; a shop reopening is not. |
| **How long installs stayed, by plan** | The installs made in the range, one row per plan, split into bands that do not overlap by how long each stayed before uninstalling — within a day, 1–15 days, 15–90 days, after 90 days, or still installed — as counts and as a share of the row's installs. Read as of today, so a range ending last month still shows what those installs went on to do. Recent installs have not had 90 days yet and sit in **Still installed** until they leave. A shop closing ends an install and counts as an uninstall. |
| **Subscriptions by plan** | The same split, counting live paying contracts instead of money (a zero-priced plan counts while its shop is billed through usage). Subscriptions rather than subscribers: one shop can hold charges on two plans, and counting merchants would produce rows adding to more than the subscriber headline. The parts sum to **Active subscriptions** exactly. |
| **New subscriptions by plan** | Only the subscriptions added in each bucket of the range, split by the plan they started on, stacked per bucket. The headline is the total added over the range. Plan changes are not new, as on **New subscriptions**, so each bucket's rows add up to that card's bar. Every plan gets its own band and legend entry. |
| **MRR movement** | Why MRR changed inside each bucket, built shop by shop: each shop-and-app pair's MRR (plan price + plan fees billed as usage, and metered usage) is read at the bucket's start and end, and every pair whose MRR changed is placed in one column. **New** — paying for the first time (a first subscription, a trial's first charge, a fee plan's first fee). **Reactivated** — paid before, left, paying again. **Plan upgrades / downgrades** — a shop that stayed and now pays a different plan price or fee tier (including moving to or from a free plan). **Usage expansion / contraction** — a shop that stayed and was billed more or less metered usage (shown when usage is on). **Unfrozen / Frozen** — Shopify resuming or pausing a store's billing. **Churned** — everything a shop was paying, usage included, when it cancelled or uninstalled. Losses are negative, so each row adds across to **Net**, and Net equals the change in the **MRR** card over the same bucket under every filter, trials included. `meta.shops` counts the shops behind each column over the range |
| **Trials** | Count of trials started in the period, split into converted and cancelled. A trial resolves to `converted` (a payment landed), `canceled` (ended before any payment), `in_trial` (still inside the free window), `awaiting_usage` (a usage-priced plan whose free window closed with nothing consumed — nothing forces a decision on a metered plan, so the outcome is still open and stays outside the conversion ratio) or `unknown` (a data gap). |
| **On trial** | Instantaneous count of active trials at that exact point in time, on priced and usage-priced plans alike. A free window is only recognised when the first billing date sits *less* than a full billing cycle after activation: a first bill a whole cycle out is the plan's own rhythm, not a trial. A trial as long as the cycle it precedes (a 30-day trial on 30-day billing) is therefore indistinguishable from an ordinary cycle while it is still in flight, and is only labelled once it resolves. |
| **Trialing** | The MRR current trials would add if they convert, grouped by each expected trial end date — a monthly rate, as the MRR card reads it, so an annual plan counts at a twelfth rather than the year it bills up front. A plan priced at $0 has no price to forecast, so it is valued at the mean *first* plan fee of its plan's shops — the tier a subscription starts on, with later automatic tier upgrades and metered usage left out — falling back to the app's $0 plans together for a plan with no paying shop yet. Shops still trialling and shops never billed a fee stay out of that mean, so the estimate is what a trial becomes if it converts, not a conversion rate in disguise. `meta.estimatedTrials` and `meta.estimateSample` report how much of the forecast rests on it. |
| **New subscriptions** | Subscriptions starting their first paid cycle in the period, excluding plan upgrades or downgrades. A zero-priced plan starts when its shop is first billed through usage during it — its first fee — not when it is approved |
| **Subscription growth** | Percentage change in live paid subscriptions over the period. |
| **Churn** | Rolling 30-day loss rate. The denominator is the live population at the start of the window. |
| **Revenue / subscription churn** | MRR lost versus subscription contracts lost. |
| **Logo churn** | Uninstalls net of reinstalls divided by active installs at the start of the window. Includes free installs. |
| **Subscribers** | Unique shop-and-app pairs paying something: a priced subscription, or a zero-priced plan whose shop is being billed through usage (its fee, or metered spend when usage is counted). An approved free plan, or a fee plan whose first fee has not landed, is not a subscriber; the same rule decides who enters and leaves the churn base |
| **Active subscriptions / installs** | Live counts at that instant. Installs includes all active merchant shops (paying and non-paying). |
| **Funnel — listing page view** | Distinct *people* who fired the listing-view event in the period — never a raw event count. Identity resolves in a fixed order: the shop the event named, else GA4's User-ID, else the browser (`user_pseudo_id`). |
| **Funnel — add app clicked** | Distinct people who fired the Add-app-click event in the period, resolved the same way. |
| **Funnel — installed** | Distinct shops whose install interval began in the period. |
| **Funnel — trial started** | Distinct shops that began a free period. Plan changes carry a nominal trial window they never sat through and are excluded. |
| **Funnel — trial converted** | Of the trials *started* in the period, those that reached a paid charge. Credited to the cohort that produced them, which is why the newest columns are provisional. |

### Under-the-Hood Inferences
1. **Inferred Trials:** Trial periods are detected based on the gap between subscription activation and the merchant's first payment. `TRIAL_MIN_GAP_DAYS` (default `2`) defines this threshold. What counts as the first payment depends on how the plan bills: a priced plan is paid by an `AppSubscriptionSale` on its own charge, while a **usage-priced plan** — recurring amount of zero, billed entirely through metered usage — is paid by the shop's first `AppUsageSale` after that charge activated. A usage plan never raises a subscription sale, so keying the inference on price alone made every merchant on one invisible to every trial report. Shopify records a trial only on the charge itself, though, and a $0 plan's first billing date is a full cycle out whatever the app does, so a trial the *app* runs on its $0 plans is invisible to it: set `USAGE_PLAN_TRIAL_DAYS` to its length and every first subscription to a paid $0 plan is on trial for that many days from approval — `FREE_PLAN_PATTERN` names the plans that are free outright and never trial. A change to either, or to `ANNUAL_PLAN_PATTERN` or `TRIAL_MIN_GAP_DAYS`, re-derives every subscription on the next sync.
2. **Billing Dates as Fallbacks:** Late-settling payout transactions are accounted for dynamically. Subscriptions with active billing dates that have not received cancellation events are assumed active to prevent artificial drops.
3. **Usage Revenue Recognition:** A usage charge is recognized as a monthly rate across the term it paid for, not summed inside a fixed window, and what it paid for depends on the plan. On a plan whose recurring price is zero, the usage charge *is* the plan's fee — a flat price or a revenue tier, billed as a base charge plus top-ups — so it is recognized at its full amount for the 30-day cycle it pays for, running to the shop's next fee when that lands within five days either side, so a charge settled a day late leaves no gap. Metered consumption on top of a priced plan is recognized at half its amount for 60 days, so each dollar still counts as exactly one month of run rate. A 30-day window would be the obvious choice and is the noisy one: most metered shops are billed whenever their balance crosses Shopify's threshold, every ten to sixteen days, so a 30-day window catches one of those bills on some days and two on others, and MRR swings by the difference without consumption changing. The 60-day term halves that; a new level of spend takes one extra cycle to be read at its full weight. A charge that bought a *year* is recognized at a twelfth of itself for 365 days, the same normalization an annual subscription price gets. That applies where the shop's plan bills annually **and** carries a recurring price of zero, meaning the usage charge is how the plan is paid at all; metered spend on top of a plan that already has a price stays in the month it was consumed. Because a zero-priced plan gives Shopify's feeds nothing to state an interval with, you say which plans bill yearly on **Settings → Plan intervals**, which lists every plan the sync has seen; a plan left unset is yearly where `ANNUAL_PLAN_PATTERN` matches its name (see `.env.example`) and monthly otherwise. MRR follows a change at once, and every other report after the next sync. The same page lists every **usage charge name** your app has used ("Monthly BASIC base fee", "Annual STARTER base fee", …), read from the Partner API's `USAGE_CHARGE_APPLIED` events. Every name follows its plan; mark one only when it is an exception the plan cannot express — a yearly fee billed on a monthly plan, metered spend on a fee plan, or a **one-off** such as custom work, which is left out of MRR and stays in gross earnings. The wording's own reading is shown beside each name and never applied on its own. Without any of this, a year collected in one charge reads as one month of run rate and then vanishes. Each recognized charge is tagged with what it paid for — a **fee** (or an **annual** fee) on a zero-priced plan, which counts as subscription revenue, or **metered** spend, which is usage — and the MRR card, the movement table and every split read that tag. Recognition stops when the shop stops being a customer: when its subscription is cancelled or frozen with nothing taking over within a plan change's minute, or when it uninstalls. A final bill that settles after that is earnings, not run rate, so it is never recognized — and a cancelled shop's MRR leaves in one piece, as churn, on the day it cancels.
4. **Store deactivation vs. uninstall:** an uninstall is the merchant removing the app and ends the subscription (`churn_reason = uninstalled`). A *deactivation* is the shop itself pausing, closing or being suspended, and Shopify answers it by **freezing** the charge rather than cancelling it — so where a freeze follows, the subscription reads as `subscription_frozen` and is not churned at all, because the store can reopen. A deactivation with no freeze does end the subscription, under `churn_reason = deactivated`, kept apart from `uninstalled` so a churn-reason breakdown is not polluted by store closures the app had no part in.
5. **Plan Upgrades/Downgrades:** Shopify models plan changes by cancelling the old subscription and creating a new one, in a single operation. PartnerDex pairs a cancel with an activation that lands within 60 seconds of it — forward only, since an activation cannot replace a charge cancelled after it — so an upgrade is not reported as churn. A merchant who cancels and comes back later is a cancellation followed by a win-back (`resubscribed`), however soon they return.

### Customer Lifecycles and Events
The Partner API event stream is compiled into a high-level customer lifecycle state machine in the `customer_events` table:
- **Account:** `installed`, `reinstalled`, `uninstalled`, `deactivated`, `reactivated`
- **Subscription:** `subscribed`, `resubscribed`, `upgraded`, `downgraded`, `unsubscribed`, `subscription_frozen`, `subscription_unfrozen`, `charge_abandoned`
- **Trial:** `trial_started`, `trial_converted`, `trial_expired`
- **Money:** `payment`, `refund`

The delta change in monthly MRR is recorded in the `net_change` field, ensuring that the sum of all historical events perfectly matches the reconstructed state:
$$\sum \text{net\_change} = \text{MRR reconstructed as of now}$$

You can rebuild the derived event tables from scratch at any time:
```bash
npm run rebuild
```

### App Store Reviews Tracking
Since the Partner API does not include review data, PartnerDex crawls the public Shopify App Store listing.
- **Setup:** Map your apps to their listing URLs in the **App listings** settings page in the dashboard.
- **Syncing:** Crawling of listing and review pages is sequential, rate-limited, and obeys `robots.txt`. Gaps in reviews (indicating a deleted or removed review) are detected via daily deep sweeps (`REVIEW_SWEEP_HOURS`).
- **Attribution:** Reviews are matched to customer database entries by unique installer store name. Unmatched reviews can be linked manually via the UI.

### Keyword Rank Tracking
The **Keyword ranks** page records where apps sit in App Store search, once a day, for the keywords you choose.
- **Apps:** Your own listings (from **App listings**) are always followed. Add any other app by pasting its App Store link. With more than one listing of your own, the page shows one at a time — pick it with the **App** control — beside the apps you follow by link.
- **Keywords:** Each of your apps has its own list, filled three ways. The same keyword can be on two apps' lists and is still searched once. Up to 200 keywords in all.
  - *By hand:* type or paste keywords, one per line, into the list of the app chosen at the top.
  - *From traffic, automatically:* with BigQuery connected, the `KEYWORD_AUTO_FOLLOW` (default 20) App Store searches that brought the most merchants to a listing in the last 90 days are added to that app's list once a day. A search needs at least 3 visits. The page lists the rest as one-click suggestions.
  - *From files:* `config/rank-keywords/<listing handle>.txt`, a keyword per line and `#` for comments, is loaded into that app's list on every sync, so a list ships with a deploy. Set `KEYWORD_RANK_DIR` to keep the files elsewhere.
- **Removing:** A keyword you stop following is not added back by traffic or by a file. Adding it again yourself brings it back, with its history.
- **What is stored:** The whole first `KEYWORD_RANK_PAGES` pages of results (24 per page, 4 pages by default), ads left out. So an app you start following later has a history going back to when each keyword was first checked.
- **Reading it:** A rank is the position a signed-out visitor sees. `>96` means the keyword was checked and the app was not in the results read; `…` means not checked yet. The arrow compares with the previous check, 7 days ago or 30 days ago.
- **When it runs:** On the first sync of each day in `REPORTING_TIMEZONE`, after everything else. A keyword added later in the day is checked by the next sync. A failed check is retried after an hour, and two failures in a row stop the run for an hour.
- **Checking now:** **Check ranks now** on the page searches again for the chosen app's keywords straight away, and the grid fills in as each one lands. It replaces today's reading rather than adding a second one: history stays one check a day, and the day shows whichever check was made last. A keyword checked in the last 10 minutes is left alone, and only one check runs at a time.
- **robots.txt:** Search result pages (`/search?q=…`) are covered by the `*q=*` rule in `apps.shopify.com/robots.txt`, unlike the listing and review pages above. Following keywords is therefore a choice you make. The cost to the App Store is `KEYWORD_RANK_PAGES` requests per keyword per day, one at a time and a second apart, and the same again for each keyword every time somebody presses **Check ranks now**. Set `KEYWORD_RANK_PAGES=0` to switch it off.

From a terminal:
```bash
npx partnerdex ranks add --app=your-app-handle "free gift" "volume discount"   # or --file=keywords.txt, one per line
npx partnerdex ranks remove --app=your-app-handle "volume discount"
npx partnerdex ranks follow https://apps.shopify.com/another-app
npx partnerdex ranks check                                # today's check, without a full sync
npx partnerdex ranks list
```

### Shopify Plans
The Partner API does not include a store's own Shopify plan, so **Segments → Shopify plan data** reads it from your apps. Segments and Customers can both be filtered by it.
- **From an app's API:** connect each app there with an address and a secret. Every sync asks for the stores that changed since the last one, and once a day for all of them. If an app cannot be reached, its last known plans stay. The endpoint answers:
  ```
  GET <address>?updated_since=<as_of>&cursor=<next_cursor>      Authorization: Bearer <secret>
  { "shops": [{ "domain": "example.myshopify.com", "plan": "Grow", "uninstalled_at": null }],
    "as_of": "2026-12-23T10:00:00Z", "next_cursor": null }
  ```
  `as_of` is the server's time before it read, and PartnerDex sends it back as `updated_since`. Without it, every sync reads every store. Include stores that have uninstalled, or uninstalls cannot be split by plan. The secret needs at least 16 characters, and the address must be `https://`.
- **From a file:** a CSV of your app's database with the columns `myshopifyDomain` and `plan_publicDisplayName`, or the Partner Dashboard's *Export current merchants* file, which leaves out stores that have uninstalled.

### Install Funnel and BigQuery
The funnel spans five steps, and it is deliberately fed by two different stores:

| Step | Source | Unit |
| --- | --- | --- |
| 1. Listing page view | GA4 BigQuery export | browser |
| 2. Add app clicked | GA4 BigQuery export | browser |
| 3. Installed | Partner API | shop |
| 4. Trial started | Partner API | shop |
| 5. Trial converted | Partner API | shop |

**Why the split.** Nothing before the install exists in the Partner API. Shopify emits `page_view` when a merchant opens your listing and `Add App button` — spaces and capitals included, a name it kept from Universal Analytics — when they click Install, but only into the Google Analytics property whose measurement id is on the listing. Installs, trials and conversions, on the other hand, are *complete* in the Partner API and are only partially observable in GA4 — so each step is taken from the store that actually knows it.

**Reading the 2 → 3 rate.** It crosses a seam: GA4 counts browsers, the Partner API counts shops. A merchant who browses on a laptop and installs on a desktop is two visitors and one install; one whose browser blocks analytics is no visitor and one install. The rate is therefore directional — useful for "is this improving", not for "what fraction of clickers installed" — and the UI draws the seam rather than hiding it. Where a step exceeds the one above it the report **warns and leaves the counts alone**; capping installs to fit GA4's coverage would delete real installs to make a chart look tidy.

#### Setup, once

Do these in order — each one produces something the next step needs. Steps 1 and 2 are what make the data exist at all; nothing before them can be backfilled, so a listing instrumented today has no history from yesterday.

1. **Put a GA4 measurement id on the listing.** Partner Dashboard → **Apps** → your app → **Distribution** → **Manage listing** → the listing you want → **Tracking information** → *Google analytics code* → paste the measurement id → **Save**.
   You do **not** need the Measurement Protocol API secret that the same page asks for. Shopify sends its server-side `shopify_app_install` event without it; PartnerDex reads that event only to tie a listing visit to a shop (see *Where installs came from* below) and never counts installs from it — those come from the Partner API, where they are complete.
2. **Turn on the BigQuery export.** In that GA4 property: **Admin** → **Product links** → **BigQuery links** → **Link** → choose a Google Cloud project → pick a data location → under *Data streams and events* include the web stream → choose **Daily** frequency → **Submit**.
   Daily is what PartnerDex reads. Streaming is optional and costs extra; leaving it off changes nothing here.
3. **Wait for the first export.** The first `events_YYYYMMDD` table appears roughly 24 hours later. Until it does, step 5's connection test will correctly report that the dataset holds no export tables.
4. **Create a service account and download its key.** Google Cloud console → **IAM & Admin** → **Service Accounts** → **Create service account** → name it (`partnerdex`) → **Done**. Then open it → **Keys** → **Add key** → **Create new key** → **JSON** → **Create**. The file downloads once and cannot be re-downloaded.
   Grant it exactly two roles: **BigQuery Job User** on the project (IAM & Admin → IAM → Grant access), and **BigQuery Data Viewer** on the export dataset (BigQuery → the dataset → **Sharing** → **Permissions** → **Add principal**). Nothing it reads needs write access.
5. **Connect it.** In PartnerDex: **Settings → BigQuery** → fill the fields below → **Save** → **Test connection**.

#### Where to find each value

The settings page is two cards, because the data is at two levels. **A Google Cloud project and a service account are things you have one of. A GA4 export dataset belongs to a GA4 property**, and if you put a separate measurement id on each listing you have one dataset per app — so the dataset sits with the app.

**Card 1 — Google Cloud account.** Shared by every app. The two GA4 event names are not settings: the funnel always reads `page_view` and `Add App button`, which is what Shopify sends. (Note the lowercase *button* — GA4 names are case-sensitive, and `Add App Button` silently matches nothing.)

| Field | Where it comes from | Looks like |
| --- | --- | --- |
| **Google Cloud project ID** | GA4 → **Admin** → **Product links** → **BigQuery links** → click the link → *Project ID*. Or the top-left project picker in the Google Cloud console — use the **ID**, not the display name; they differ. | `my-analytics-project`, `acme-web-402118` |
| **Default location** | BigQuery console → click the dataset → **Details** → *Data location*. This is what you chose in step 2 and cannot be changed afterwards. A job sent to the wrong location reports "dataset not found", not a location error — which is why it is worth getting right here. Apps whose export sits elsewhere override it in card 2. | `US`, `EU`, `asia-south1` |
| **Service-account key** | The JSON file from step 4. Open it in a text editor and paste the whole thing, braces included. Do not retype or reformat it — the `\n` escapes inside `private_key` must survive, and that is the single most common reason a connection fails. | `{"type": "service_account", …}` |

**Card 2 — GA4 export per app.** One row per app in reporting scope.

| Field | Where it comes from | Looks like |
| --- | --- | --- |
| **GA4 export dataset** | BigQuery console → **Explorer** → expand the project → the dataset named `analytics_<property id>`. Or build it yourself: GA4 → **Admin** → **Property settings** → **Property details** → *Property ID*, prefixed with `analytics_`. Use the property whose measurement id is on **this** app's listing. After **Test connection** in card 1, this field autocompletes from the datasets the account can actually see. | `analytics_123456789` |
| **Location** | Leave empty to use the default from card 1. Fill it in only when this app's export sits in a different region: BigQuery → the dataset → **Details** → *Data location*. | `EU` |
| **Listing handle** | The slug in your listing URL: `apps.shopify.com/`**`your-app`**. Prefilled from **Settings → App listings**. Used **only** when two apps here share one dataset, to tell their events apart. With a dataset of its own, an app counts everything in it — and that is deliberate: a listing addresses some of its own pages by numeric id (`apps.shopify.com/reviews/1384570` is its reviews tab), so filtering on the handle would drop real views. | `stock-sync` |

There is **no fallback for the dataset**. An app without one is skipped by the sync and its funnel reports the first two steps as unmeasured — deliberately, because guessing which GA4 property belongs to an app is the one mistake that would quietly fill one listing's funnel with another listing's traffic.

**Match `REPORTING_TIMEZONE` to the GA4 property.** GA4 stamps each row with `event_date` in the *property's* timezone; the funnel buckets by `REPORTING_TIMEZONE`. If they differ, every daily column is a different slice of time from the one Google shows and the two disagree by a few visitors a day for no visible reason. **Test dataset** infers the property's offset from where its days begin and says so when the two disagree.

**Checking it worked.** Both checks read `INFORMATION_SCHEMA` only — they cost nothing and scan no event data.

- **Test connection** (card 1) proves the credential, the project and that the BigQuery API is on, then lists the datasets the account can see. Those become the autocomplete for the dataset fields below.
- **Test dataset** (card 2, per app) proves that dataset really is a GA4 export, and reports how many daily tables it holds and the dates they span.

Then **Sync now**, and the Funnel page's first two steps stop reading `—`.

Traffic is then pulled on the normal sync loop into `listing_events`, incrementally, with a six-hour lookback overlap (GA4 backfills its daily tables for hours after they appear) and a one-year ceiling on the first backfill. Today's traffic arrives a day late: GA4's `events_intraday_*` tables are deliberately not read, because they are rewritten into the daily table afterwards.

**One app at a time.** The App filter on this page lists only apps with a GA4 dataset configured, and has no "all apps" entry. Both restrictions are deliberate: an app without a dataset has no top to its funnel, and summing across apps puts one app's visitors above several apps' installs — which reads as a conversion rate over 100%. (`GET /api/funnel` still accepts several apps for callers that want them, and warns when their instrumentation is uneven.)

**Granularity.** Daily, weekly, monthly, or the previous seven days as a single column. The first three set the column width inside whatever range is selected; the last carries its own range and disables the range control.

#### Where installs came from

Under the funnel, the Funnel page breaks the range's installs down by **source / medium**, with how many of those shops went on to pay and the MRR they carry now (plan prices plus counted usage, the same way the MRR card adds them up). The rows add up to the funnel's *Installed* step: every install appears in exactly one row.

Each install is placed by the first match that works:

1. **GA4**: Shopify's `shopify_app_install` event carries the shop and the browser's GA4 cookie. Where GA4 gave the install's session a real channel, that is the source, exactly as GA4's *Traffic acquisition* report shows it (session source / medium, which is GA4's `cross_channel_campaign`: the only field that reads Google Ads auto-tagging). Where GA4 says `(direct)` or `(not set)`, which is most App Store traffic, the browser's listing visits in the 30 days before refine it: App Store search, autocomplete and category visits read as `shopify app store / <surface>` with the search term as the campaign, the Shopify admin's app search as `shopify admin / search`, and a visit with no referrer and no parameters stays `(direct) / (none)`.
2. **GA4, by timing**: the one *Add app* click in the 60 seconds before the install, when exactly one browser clicked. It is used only when the cookie match fails.
3. Anything left over is reported in two rows of its own: *No listing visit recorded* (GA4 saw the install, but that browser sent nothing else) and *Installed outside the tracked listing* (no GA4 activity around the install at all, which is what installing from inside the Shopify admin looks like). Shopify does not expose where those installs came from per shop, so they cannot be placed passively.

**Reconciling with GA4.** Under the table, *Compare with Google Analytics* lists GA4's own Traffic acquisition rows for the install event, with where each row's installs sit here. Named channels match one to one; GA4's `(direct)` and `(not set)` split into the App Store surfaces behind them. GA4 counts install events in the property's timezone and counts a merchant who installs twice as two, so its totals can differ from these by a few at the edges of a range.

The service-account key is stored in the local database and is never sent back to the browser — the dashboard identifies it by the account email and the tail of the key id. Disconnecting deletes the key and keeps the traffic already collected.

### Slack Notifications
Configure an incoming Slack webhook under the **Notifications** tab to receive alerts for subscription and review changes.
- **Subscription events:** Subscriptions started, restarted, upgraded, downgraded, frozen, and cancelled.
- **Review events:** New reviews, updated ratings, and removals.
- **Deduplication:** Alerts are tracked in `notification_deliveries` to ensure no notification is sent twice, even after full database rebuilds.

### Querying from the Command Line
Use the built-in CLI to pull raw metrics:
```bash
# Query MRR for the last 12 months in monthly intervals
npx partnerdex query mrr --period=last_12_months --interval=month

# Query MRR as it stood on a specific historical date
npx partnerdex query mrr --period=last_12_months --asOf=2024-06-30
```

### HTTP JSON API
The server exposes several endpoints (requires session authentication if `DASHBOARD_PASSWORD` is set).

**Read-only token.** To let a script or another tool read reports without giving it the dashboard password, set `API_READ_TOKEN` (at least 32 characters, for example `openssl rand -hex 32`) and send it as `Authorization: Bearer <token>`:

```bash
curl -H "Authorization: Bearer $API_READ_TOKEN" \
  "https://your-host/api/funnel?period=last_30_days"
```

The token opens `GET /api/apps`, `/api/overview`, `/api/metrics`, `/api/metrics/:metric`, `/api/funnel` and `/api/funnel/apps`. Every other route, including customers, affiliates, settings and all writes, answers `403` to it. Leave the variable empty and no token is accepted.

Endpoints:
- `GET /api/overview`: Retrieve configured metrics. Takes `metrics` (a comma-separated list) plus the shared window: `period` (`last_7_days`, `last_30_days`, `last_90_days`, `last_12_months`, `year_to_date`, `all_time`, `custom`) or an explicit `start`/`end` pair, which implies `custom`. A bare `YYYY-MM-DD` on `end` means the whole of that day.
- `GET /api/metrics/:metric`: Retrieve details and historical timeseries for a specific metric.
- `GET /api/customers`: Search and list customer profiles and timelines.
- `GET /api/reviews`: List reviews, ratings, and linking statuses.
- `GET /api/ranks`: Every followed keyword against every followed app, with each pair's daily history. `GET /api/ranks/keywords/:id` lists everyone in the latest results for one keyword (`compare` is how many days back to compare with; 0 is the previous check). `POST /api/ranks/keywords` (`{ "keywords": [...], "handle": "your-app-handle" }`) adds to one app's keyword list, and `DELETE /api/ranks/keywords/:id?handle=` takes one off it; leave `handle` out to act on every app's list. `POST /api/ranks/apps` (`{ "url": "..." }`) and `DELETE /api/ranks/apps/:handle` follow and unfollow an app. `GET /api/ranks/traffic` gives listing visits per keyword and the searches worth following next. `POST /api/ranks/check` (`{ "handle": "your-app-handle" }`, or no handle for every keyword) starts a check now and answers at once; `GET /api/ranks/check` says how far it has got and how the last one went.
- `GET /api/funnel`: The five funnel steps with per-period counts and conversions. Takes `granularity` (`day`, `week`, `month`, `previous_7_days`), plus the usual `period`/`start`/`end`/`appIds`. With BigQuery connected, `acquisition.channels[]` gives installs, paying shops and current MRR per source / medium, and each channel's `byCampaign[]` gives the same three figures per campaign. Installs whose visit named no campaign count toward the channel only.
- `GET /api/funnel/apps`: Apps the funnel can be read for — those with a GA4 dataset configured. This is what the page's App filter offers.
- `GET /api/bigquery`: BigQuery account state and per-app sources. The service-account key is write-only and never appears in a response. `POST /api/bigquery/check` verifies the account and lists visible datasets; `POST /api/bigquery/apps/:appId/check` verifies one app's dataset.
- `GET /api/status`: System counts, sync logs, and background worker state.

### Codebase Organization
```
Partner API ──┬── app.events ─────┐
              └── transactions ───┤
                                  ▼
                         raw tables (append-only, idempotent)
                                  │  write-time normalization
                                  ▼
                   subscriptions + install_intervals
                                  │            │  per-install fold
                                  │            ▼
                                  │      customer_events ──► Slack notifications
                                  │            │
                                  │  one as-of predicate
                                  ▼            ▼
                      reports ──► HTTP API ──► dashboard
```

- `src/partner/`: GraphQL client and API integration.
- `src/sync/`: Ingestion, pagination, and write-time normalization.
- `src/metrics/`: Core metric reports and timeseries range calculations.
- `src/appstore/`: Web scraper for App Store listings, reviews and search results.
- `src/ranks/`: Keyword rank tracking: the keyword and app lists, the daily check, and its history.
- `src/bigquery/`: GA4 export connection, credential handling, and listing-traffic ingest.
- `src/notifications/`: Slack webhook dispatcher and templates.
- `web/`: Frontend dashboard single page application (Vite/React).

### Database Validation and Integrity
Run the built-in integrity validator to cross-examine and reconcile internal datasets:
```bash
npm run validate
```
This utility checks source transaction parity, cross-foots reconstructed metrics against database sums, and detects retroactive history drift.

### Limitations
- **Single Currency:** Transactions are summed as-is. Mixed currency billing is not converted.
- **App Store Redesigns:** The review crawler parses raw HTML. Structural modifications by Shopify can affect review collection.
- **Keyword Ranks:** Read from the search page as a signed-out visitor at the server's location, so a merchant who is signed in or elsewhere may see a slightly different order. Ads are left out of the ranking. A day the sync did not run has no rank and cannot be filled in later.
- **Store Name Matching:** Matching App Store review authors with Shopify merchants is a best-effort heuristic based on store names.
- **LTV Calculation:** Periods with zero churn will report an LTV of zero.
- **Funnel Identity:** Steps 1–2 count browsers and steps 3–5 count shops; there is no per-merchant join across that seam, so the conversion between them is directional rather than a true per-visitor rate.
- **Funnel Freshness:** GA4 intraday tables are not read, so the top two steps lag the bottom three by up to a day.
- **Cross-device Identity:** Pre-install events carry no shop, so a merchant is usually a browser. One person on a laptop and a desktop counts as two, and the same person after clearing cookies counts as two.

---

## Sponsors

PartnerDex is free, GPL-3.0, and built in evenings. Sponsorship covers the
hosting it's tested against and buys time to review pull requests.

Sponsors at $25/month:

- [Affilitrak](https://affilitrak.com/)

Want to be on this list? [Sponsor the project](https://github.com/sponsors/AdityaMalani).
Sponsorship is thanks, not leverage. It doesn't buy roadmap influence or a
merged pull request.

---

## License

PartnerDex is licensed under the GNU General Public License v3.0. See the [LICENSE](LICENSE) file for details.
