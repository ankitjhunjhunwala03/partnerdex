import { getConfig } from '../config.js';
import { getDb, type Db } from '../db/index.js';
import { usageKinds } from '../metrics/asof.js';
import { asOfPredicate, PRICED } from '../metrics/predicate.js';

/**
 * Where a merchant came from: the source, medium and campaign of the listing
 * visit that led to their install.
 *
 * Two collected tables, joined on the browser cookie they share. A listing
 * event knows its session's source but not the shop; GA4's install event knows
 * the shop but not the source. Nothing else in the export has both.
 *
 * **What this cannot see.** The same seam the affiliate join has to cross, and
 * the same price: a merchant who reads the listing on one device and installs
 * on another is two cookies and cannot be joined, and a browser that blocks
 * analytics leaves no visit at all. Both come back with no source — they look
 * like an install nobody can explain, which is what they are. Read the result
 * as a sample of installs, not a census; the Partner API's install count is the
 * denominator.
 */

/**
 * How long a visit stays eligible to explain an install.
 *
 * Matches the affiliate referral window, so the two answers to "where did this
 * merchant come from" are measured over the same span.
 */
export const ACQUISITION_WINDOW_DAYS = 30;

/**
 * GA4's two spellings of "no source". `(direct)` is a visit with no UTMs and no
 * referrer; `(not set)` is a session GA4 could not attribute at all. Both are
 * kept apart from a real source so they lose to one, which is GA4's own last
 * non-direct click rule carried across sessions.
 */
const DIRECT_SOURCE = '(direct)';
const NOT_SET = '(not set)';

/** What the App Store's own traffic is credited to when GA4 has no answer. */
export const APP_STORE_SOURCE = 'shopify app store';

/** Traffic from the App Store built into the Shopify admin. */
export const ADMIN_SOURCE = 'shopify admin';

/**
 * The `utm_source` Shopify stamps on its own links into a listing. Not a
 * channel by itself — the admin and the store both send it — so the store's
 * own `st_*` parameters beside it are read for the real answer.
 */
const SHOPIFY_UTM_SOURCE = 'shopify';

export interface ShopAcquisition {
  appId: string;
  /** The Shopify shop id, the same value as `shops.id`. */
  shopId: string;
  shopDomain: string | null;
  /** GA4's account of the first install in range, not the Partner API's. */
  installedAt: string;
  /** Null when no listing visit could be joined to the install. */
  source: string | null;
  medium: string | null;
  campaign: string | null;
  /** When the credited visit happened. */
  visitedAt: string | null;
  /**
   * The label GA4's own Traffic acquisition report gives this install —
   * its session's source / medium, `(not set)` where it has none.
   */
  ga4Label: string;
  /** The latest search among this install's visits, credited or not. */
  search: SearchTerm | null;
}

export interface Touch {
  occurredAt: string;
  source: string | null;
  medium: string | null;
  campaign: string | null;
}

/** Where a search was made. */
export type SearchChannel = 'app_store' | 'app_store_ad' | 'google_ads' | 'admin';

/** A search that led to the listing. `term` is null where Shopify withholds it. */
export interface SearchTerm {
  channel: SearchChannel;
  term: string | null;
}

/**
 * What a listing URL says the merchant searched for.
 *
 * `surface_detail` is the merchant's own query only when `surface_type` is a
 * search; on every other surface it is a category or a section handle, so the
 * type is checked first. Autocomplete and the Shopify admin's search box say a
 * search happened and not what was typed. `utm_term` is read only on a Google
 * ad click, because Meta campaigns put ad names in the same parameter.
 *
 * Case and spacing are folded: "AIOD" and "aiod" are one keyword.
 */
export function searchTermOf(pageLocation: string | null | undefined): SearchTerm | null {
  if (!pageLocation) return null;
  let params: URLSearchParams;
  try {
    params = new URL(pageLocation).searchParams;
  } catch {
    return null;
  }
  const clean = (value: string | null): string | null =>
    value?.trim().replace(/\s+/g, ' ').toLowerCase() || null;

  const surface = params.get('surface_type');
  if (surface === 'search') return { channel: 'app_store', term: clean(params.get('surface_detail')) };
  if (surface === 'search_ad') return { channel: 'app_store_ad', term: clean(params.get('surface_detail')) };

  if (params.get('st_campaign') === 'admin-search') return { channel: 'admin', term: null };
  if (params.get('st_source') === 'autocomplete') return { channel: 'app_store', term: null };

  if (params.get('utm_source')?.toLowerCase() === 'google' || params.has('gclid')) {
    const term = clean(params.get('utm_term'));
    // `{keyword}` is a tracking template Google never filled in.
    if (term && !/^\{.*\}$/.test(term)) return { channel: 'google_ads', term };
  }
  return null;
}

/** The latest visit that names a keyword, else the latest that was a search at all. */
function latestSearch(
  visits: Array<{ occurredAt: string; pageLocation: string | null }>,
): SearchTerm | null {
  let best: { at: string; search: SearchTerm } | null = null;
  for (const visit of visits) {
    const search = searchTermOf(visit.pageLocation);
    if (!search) continue;
    const named = search.term !== null;
    const bestNamed = best !== null && best.search.term !== null;
    if (!best || (named && !bestNamed) || (named === bestNamed && visit.occurredAt > best.at)) {
      best = { at: visit.occurredAt, search };
    }
  }
  return best?.search ?? null;
}

function isDirect(touch: Touch): boolean {
  return !touch.source || touch.source === DIRECT_SOURCE || touch.source === NOT_SET;
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A visit's source, filling in where GA4 has none.
 *
 * GA4 answers `(not set)` for most traffic that moves *inside* the App Store —
 * a merchant searching the store, picking from autocomplete, or arriving from
 * their Shopify admin — because none of it starts a fresh attributed session.
 * On a real listing that was the single largest "source", hiding the store's
 * own search behind a label that means "unknown". The URL and referrer still
 * say where the visit came from, so they are read instead:
 *
 *   - `st_source=admin-web` is the App Store inside the Shopify admin, and
 *     `st_campaign` says where in it (`admin-search` is its search box).
 *     Shopify also tags these links `utm_source=shopify`, which GA4 reports as
 *     a source with no medium — so that one source is read through too.
 *   - `surface_type` / `surface_detail` are the App Store's own placement
 *     parameters. The type is the medium (search, category, collection…) and
 *     the detail — for a search, what the merchant typed — is the campaign.
 *   - otherwise the referrer's host, as GA4 itself would have named it.
 *   - and with no referrer and no parameters at all, the visit is direct, which
 *     is GA4's own definition of it.
 *
 * Any other source GA4 gave is never second-guessed.
 */
export function resolveTouch(
  touch: Touch & { pageLocation?: string | null; pageReferrer?: string | null },
): Touch {
  const base = {
    occurredAt: touch.occurredAt,
    source: touch.source,
    medium: touch.medium,
    campaign: touch.campaign,
  };
  const shopifyTagged = touch.source === SHOPIFY_UTM_SOURCE;
  // GA4 calls the App Store's internal navigation `(direct)` in its
  // cross-channel field and `(not set)` in the older ones. Either way the URL
  // can say more, and a placement parameter is harder evidence than GA4's guess.
  if (touch.source && !isDirect(touch) && !shopifyTagged) return base;

  let params: URLSearchParams | null = null;
  try {
    params = touch.pageLocation ? new URL(touch.pageLocation).searchParams : null;
  } catch {
    params = null;
  }
  const surfaceType = params?.get('surface_type')?.trim();
  const surfaceDetail = params?.get('surface_detail')?.trim();
  const storeSource = params?.get('st_source')?.trim();
  const storeCampaign = params?.get('st_campaign')?.trim();

  if (storeSource === 'admin-web') {
    return {
      ...base,
      source: ADMIN_SOURCE,
      medium: storeCampaign === 'admin-search' ? 'search' : storeCampaign || 'browse',
      campaign: surfaceDetail || null,
    };
  }
  if (shopifyTagged) return base;

  if (surfaceType || storeSource || surfaceDetail) {
    return {
      ...base,
      source: APP_STORE_SOURCE,
      medium: surfaceType || storeSource || 'browse',
      campaign: surfaceDetail || null,
    };
  }

  const referrer = hostOf(touch.pageReferrer);
  if (referrer === 'apps.shopify.com') return { ...base, source: APP_STORE_SOURCE, medium: 'browse' };
  if (referrer && referrer !== hostOf(touch.pageLocation)) {
    return { ...base, source: referrer, medium: 'referral', campaign: null };
  }
  if (!referrer && !hasCampaignParams(params)) {
    return { ...base, source: DIRECT_SOURCE, medium: '(none)', campaign: null };
  }
  return base;
}

/** Whether a URL carries anything that names where its visitor came from. */
function hasCampaignParams(params: URLSearchParams | null): boolean {
  if (!params) return false;
  for (const key of params.keys()) {
    if (key.startsWith('utm_') || key.startsWith('st_') || key.startsWith('surface_')) return true;
    if (key === 'gclid' || key === 'fbclid' || key === 'mref' || key === 'ref') return true;
  }
  return false;
}

/**
 * The visit an install is credited to: the latest one with a real source, and
 * only if there is none, the latest visit at all.
 *
 * Last touch because GA4's own session field already applies last click, and
 * crediting across sessions any other way would disagree with Google's reports
 * for the same merchant. Direct loses to anything, because a merchant typing
 * the URL back in a week after clicking an ad is still the ad's merchant.
 */
export function creditedTouch(touches: Touch[]): Touch | null {
  let best: Touch | null = null;
  for (const touch of touches) {
    if (!best) {
      best = touch;
      continue;
    }
    const bestDirect = isDirect(best);
    const direct = isDirect(touch);
    if (direct !== bestDirect) {
      if (bestDirect) best = touch;
      continue;
    }
    if (touch.occurredAt > best.occurredAt) best = touch;
  }
  return best;
}

interface CandidateRow {
  app_id: string;
  shop_id: string;
  shop_domain: string | null;
  installed_at: string;
  install_source: string | null;
  install_medium: string | null;
  install_campaign: string | null;
  occurred_at: string | null;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  page_location: string | null;
  page_referrer: string | null;
}

export interface AcquisitionOptions {
  /** Earliest install to consider. Inclusive. */
  from: string;
  /** Latest install to consider. Exclusive. */
  to: string;
  windowDays?: number;
  /** Only this shop's installs. */
  shopId?: string;
}

/**
 * One row per shop that GA4 saw install in the range, with the source it is
 * credited to.
 *
 * GA4's own answer comes first: the source it gave the install's session,
 * which is what its Traffic acquisition report shows for the install, so the
 * two agree wherever GA4 named a real channel. Only where it says `(direct)`
 * or `(not set)` — most App Store traffic, which GA4 cannot attribute — do the
 * browser's listing visits refine it, through `resolveTouch`, into App Store
 * search, admin search and the rest.
 *
 * SQL narrows to the visits that could qualify; the rule above picks among
 * them. A shop installed more than once in range is credited from its first
 * install — the reinstall is a returning merchant, not a new acquisition.
 *
 * The `+` keeps SQLite off the index on app and time, which reads every visit
 * to the app in the window for each install. One browser's visits are few.
 */
export function shopAcquisitions(
  appIds: string[],
  options: AcquisitionOptions,
  db: Db = getDb(),
): ShopAcquisition[] {
  if (appIds.length === 0) return [];
  const windowDays = options.windowDays ?? ACQUISITION_WINDOW_DAYS;
  const placeholders = appIds.map(() => '?').join(',');

  /*
   * Window bounds are compared as ISO strings. Both columns are written by
   * `toISOString()`, so the string order is the time order, and the window's
   * start is computed with the same format via `strftime`.
   */
  const rows = db
    .prepare(
      `WITH earliest AS (
         SELECT app_id, shop_id, MAX(shop_domain) AS shop_domain, MIN(installed_at) AS installed_at
           FROM listing_installs
          WHERE app_id IN (${placeholders})
            AND installed_at >= ? AND installed_at < ?
            ${options.shopId ? 'AND shop_id = ?' : ''}
          GROUP BY app_id, shop_id
       ),
       first_install AS (
         SELECT f.*,
                (SELECT i.source FROM listing_installs i
                  WHERE i.app_id = f.app_id AND i.shop_id = f.shop_id AND i.installed_at = f.installed_at
                  ORDER BY i.event_id LIMIT 1) AS install_source,
                (SELECT i.medium FROM listing_installs i
                  WHERE i.app_id = f.app_id AND i.shop_id = f.shop_id AND i.installed_at = f.installed_at
                  ORDER BY i.event_id LIMIT 1) AS install_medium,
                (SELECT i.campaign FROM listing_installs i
                  WHERE i.app_id = f.app_id AND i.shop_id = f.shop_id AND i.installed_at = f.installed_at
                  ORDER BY i.event_id LIMIT 1) AS install_campaign
           FROM earliest f
       ),
       browsers AS (
         SELECT DISTINCT f.app_id, f.shop_id, f.installed_at, i.anonymous_id
           FROM first_install f
           JOIN listing_installs i
             ON i.app_id = f.app_id AND i.shop_id = f.shop_id AND i.installed_at = f.installed_at
       )
       SELECT f.app_id, f.shop_id, f.shop_domain, f.installed_at,
              f.install_source, f.install_medium, f.install_campaign,
              e.occurred_at, e.source, e.medium, e.campaign, e.page_location, e.page_referrer
         FROM first_install f
         LEFT JOIN browsers b
           ON b.app_id = f.app_id AND b.shop_id = f.shop_id
         LEFT JOIN listing_events e
           ON +e.app_id = b.app_id
          AND e.anonymous_id = b.anonymous_id
          AND e.occurred_at <= b.installed_at
          AND e.occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', b.installed_at, ?)
        ORDER BY f.installed_at, f.shop_id`,
    )
    .all(
      ...appIds,
      options.from,
      options.to,
      ...(options.shopId ? [options.shopId] : []),
      `-${windowDays} days`,
    ) as CandidateRow[];

  type Visit = { occurredAt: string; pageLocation: string | null };
  const byShop = new Map<string, { row: CandidateRow; touches: Touch[]; visits: Visit[] }>();
  for (const row of rows) {
    const key = `${row.app_id}:${row.shop_id}`;
    let entry = byShop.get(key);
    if (!entry) {
      entry = { row, touches: [], visits: [] };
      byShop.set(key, entry);
    }
    if (row.occurred_at) {
      entry.visits.push({ occurredAt: row.occurred_at, pageLocation: row.page_location });
      entry.touches.push(
        resolveTouch({
          occurredAt: row.occurred_at,
          source: row.source,
          medium: row.medium,
          campaign: row.campaign,
          pageLocation: row.page_location,
          pageReferrer: row.page_referrer,
        }),
      );
    }
  }

  return [...byShop.values()].map(({ row, touches, visits }) => {
    // GA4's `(not set)` on the install is no answer at all; `(direct)` is an
    // answer, but one the listing visits can usually say more about.
    const installTouch: Touch | null =
      row.install_source && row.install_source !== NOT_SET
        ? {
            occurredAt: row.installed_at,
            source: row.install_source,
            medium: row.install_medium,
            campaign: row.install_campaign,
          }
        : null;
    // A real channel on the install is final. Shopify's own `shopify` tag is a
    // real channel too, but the visit can say which part of Shopify it was.
    const final = installTouch && !isDirect(installTouch) && installTouch.source !== SHOPIFY_UTM_SOURCE;
    const touch = final ? installTouch : creditedTouch(touches) ?? installTouch;
    return {
      appId: row.app_id,
      shopId: row.shop_id,
      shopDomain: row.shop_domain,
      installedAt: row.installed_at,
      source: touch?.source ?? null,
      medium: touch?.medium ?? null,
      campaign: touch?.campaign ?? null,
      visitedAt: touch?.occurredAt ?? null,
      ga4Label: `${row.install_source ?? NOT_SET} / ${row.install_medium ?? NOT_SET}`,
      search: latestSearch(visits),
    };
  });
}

/**
 * How a channel row's installs were placed.
 *
 *   - `traced`        credited to a listing visit, by cookie or by timing
 *   - `no_visit`      GA4 recorded the install, but no listing visit could be
 *                     tied to it
 *   - `not_recorded`  GA4 has no record of the install at all
 *
 * The last two are rows rather than a footnote so the table adds up to the
 * Partner API's installs: a reader sees how big the unknown is, and what those
 * merchants are worth, instead of a sample that quietly reads as the whole.
 *
 * Both were checked against the full GA4 export, every event type and not just
 * the two the funnel reads, and they are what they say. Of the installs GA4
 * never recorded, three in four had no GA4 activity at all in the two minutes
 * before — the merchant never passed through the tracked listing page, which
 * is what installing from inside the Shopify admin looks like. Of the ones it
 * recorded with no visit, most browsers sent the install event and nothing
 * else, ever. There is nothing further in the export to match them on.
 */
export type ChannelKind = 'traced' | 'no_visit' | 'not_recorded';

/** What placed an install: the cookie match, else the timing of the click. */
export type MatchMethod = 'ga4' | 'timing';

export type MatchCounts = Record<MatchMethod, number>;

function noMatches(): MatchCounts {
  return { ga4: 0, timing: 0 };
}

/** One source / medium pair, and what the shops it brought in became. */
export interface AcquisitionChannel {
  kind: ChannelKind;
  source: string;
  medium: string;
  installs: number;
  /** How this row's installs were placed. Sums to `installs` for placed rows. */
  matchedBy: MatchCounts;
  /** Shops that paid something after installing — a priced plan or a usage charge. */
  paying: number;
  /** MRR those shops carry right now, composed the way the MRR card composes it. */
  mrr: number;
  /** Campaign names seen on the credited visits, most installs first. */
  campaigns: string[];
  /**
   * The same campaigns with what each one brought, in the same order.
   *
   * `campaigns` says which campaigns a channel ran; this says which of them
   * earned anything, which is the question a paid channel is actually asked —
   * two campaigns under `google / cpc` can share the channel's installs evenly
   * and its paying shops not at all.
   *
   * Counted the way the channel itself is: a shop is in the campaign of the
   * visit it was credited to, paying by the same rule, MRR as it stands now.
   * Installs whose credited visit named no campaign are in the channel's totals
   * and in no row here, so these rows sum to the channel or to less than it.
   */
  byCampaign: AcquisitionCampaign[];
}

/** One campaign inside a channel, and what the shops it brought in became. */
export interface AcquisitionCampaign {
  campaign: string;
  installs: number;
  paying: number;
  mrr: number;
}

/**
 * One row of GA4's own Traffic acquisition report for the install event, and
 * where its installs sit in this card.
 *
 * The two use different rules on purpose, so without this they cannot be read
 * against each other. GA4 labels most App Store traffic `(direct)` or `(not
 * set)`; this card reads the listing URL behind it. Laid side by side, every
 * install GA4 counted is accounted for in a named row here.
 */
export interface Ga4Comparison {
  /** GA4's label, as its report prints it. */
  ga4: string;
  installs: number;
  /** The rows here those installs landed in, most first. */
  here: Array<{ label: string; installs: number }>;
}

export interface AcquisitionSummary {
  /** The Partner API's installs in the range — every row below sums to this. */
  installs: number;
  /** Installs GA4 has an install event for. */
  recorded: number;
  /** Installs credited to a listing visit, by either match. */
  traced: number;
  /** How every placed install was placed. */
  matchedBy: MatchCounts;
  channels: AcquisitionChannel[];
  /** GA4's report for these installs, row by row, and where each landed here. */
  ga4: Ga4Comparison[];
}

/**
 * How close before an install an Add app click has to land to claim it.
 *
 * Measured, not chosen. On a real listing, where the cookie match already
 * knows the answer, the click precedes GA4's install event by 11 seconds at the
 * median and 27 at the 90th percentile, and the Partner API's install time
 * sits within two seconds of GA4's. A minute takes in essentially every real
 * pair while a listing with a few clicks a day almost never has two in it —
 * and when it does, the install is left unplaced rather than guessed. Checked
 * against the cookie match on the same data, the timing match picked the same
 * browser 143 times and a different one 3 times.
 */
export const CLICK_MATCH_SECONDS = 60;

/** Slack after the install, for the two clocks disagreeing by a second or two. */
const CLICK_MATCH_AFTER_SECONDS = 5;

/**
 * A payment this long before the install still counts as following it.
 *
 * The clocks are different systems, and a merchant on a plan with no trial can
 * accept the charge in the same minute as installing. Without the slack, the
 * fastest converters would be the ones reported as never paying.
 */
const PAYMENT_SLACK_MS = 86_400_000;

interface ShopOutcomeRow {
  app_id: string;
  shop_id: string;
  /** The latest payment the view counts: a priced plan converting, or a usage charge. */
  last_paid: string | null;
  mrr: number;
}

export interface PartnerInstallRow {
  app_id: string;
  shop_id: string;
  installed_at: string;
}

interface TimingRow {
  app_id: string;
  shop_id: string;
  browsers: number;
  anonymous_id: string | null;
}

interface TouchRow {
  occurred_at: string;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  page_location: string | null;
  page_referrer: string | null;
}

/** ISO instant shifted by a number of seconds, in the format the tables store. */
function shiftIso(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

/**
 * What each shop has paid and carries now, from the same two sources the MRR
 * card composes: priced subscriptions under its live predicate, and the
 * recognized usage rows of the kinds the reporting settings count. Reading
 * subscriptions alone reported zero for every channel of an app whose plans are
 * zero-priced and billed through usage.
 */
export function shopOutcomes(db: Db, keys: string[], now: Date): Map<string, ShopOutcomeRow> {
  const outcomes = new Map<string, ShopOutcomeRow>();
  if (keys.length === 0) return outcomes;

  const { reporting } = getConfig();
  const view = {
    appIds: [],
    includeAnnual: reporting.includeAnnual,
    includeTrials: false,
    includeUsage: reporting.includeUsage,
  };
  const live = asOfPredicate(view, '@asOf');
  const rows = db
    .prepare(
      `WITH wanted AS (SELECT value AS key FROM json_each(@keys)),
       plans AS (
         SELECT s.app_id, s.shop_id,
                MAX(CASE WHEN ${PRICED} THEN s.conversion_at END) AS last_paid,
                COALESCE(SUM(CASE WHEN ${live.sql} THEN s.monthly_amount END), 0) AS mrr
           FROM subscriptions s
          WHERE s.is_test = 0
            AND s.app_id || ' ' || s.shop_id IN (SELECT key FROM wanted)
          GROUP BY s.app_id, s.shop_id
       ),
       usage AS (
         SELECT u.app_id, u.shop_id,
                MAX(u.created_at) AS last_paid,
                COALESCE(SUM(CASE WHEN u.created_at <= @asOf AND u.through > @asOf
                                  THEN u.monthly_amount END), 0) AS mrr
           FROM usage_recognized_rows u
          WHERE u.kind IN (SELECT value FROM json_each(@kinds))
            AND u.app_id || ' ' || u.shop_id IN (SELECT key FROM wanted)
          GROUP BY u.app_id, u.shop_id
       )
       SELECT app_id, shop_id, MAX(last_paid) AS last_paid, SUM(mrr) AS mrr
         FROM (SELECT * FROM plans UNION ALL SELECT * FROM usage)
        GROUP BY app_id, shop_id`,
    )
    .all({
      ...live.params,
      asOf: now.toISOString(),
      keys: JSON.stringify(keys),
      kinds: JSON.stringify(usageKinds(view)),
    }) as ShopOutcomeRow[];
  for (const row of rows) outcomes.set(`${row.app_id} ${row.shop_id}`, row);
  return outcomes;
}

/**
 * The browser behind each install the cookie match could not place, read off
 * the one Add app click that landed just before it.
 *
 * Keyed on the Partner API's install time, so it also reaches installs GA4
 * never recorded. A click whose browser GA4 already tied to a *different* shop
 * is not eligible: that browser's install is known, and lending it to a second
 * shop would credit one visit twice. Two eligible browsers in the window and
 * the install stays unplaced.
 */
function browsersByTiming(db: Db, installs: PartnerInstallRow[]): Map<string, string> {
  const found = new Map<string, string>();
  if (installs.length === 0) return found;

  const rows = db
    .prepare(
      `WITH wanted AS (
         SELECT json_extract(value, '$.app')  AS app_id,
                json_extract(value, '$.shop') AS shop_id,
                json_extract(value, '$.from') AS click_from,
                json_extract(value, '$.to')   AS click_to
           FROM json_each(@installs)
       )
       SELECT w.app_id, w.shop_id,
              COUNT(DISTINCT e.anonymous_id) AS browsers,
              MAX(e.anonymous_id) AS anonymous_id
         FROM wanted w
         JOIN listing_events e
           ON e.app_id = w.app_id
          AND e.type = 'add_app_click'
          AND e.anonymous_id <> ''
          AND e.occurred_at >= w.click_from
          AND e.occurred_at <= w.click_to
        WHERE NOT EXISTS (
                SELECT 1 FROM listing_installs i
                 WHERE i.app_id = w.app_id
                   AND i.anonymous_id = e.anonymous_id
                   AND i.shop_id <> w.shop_id
              )
        GROUP BY w.app_id, w.shop_id`,
    )
    .all({
      installs: JSON.stringify(
        installs.map((install) => ({
          app: install.app_id,
          shop: install.shop_id,
          from: shiftIso(install.installed_at, -CLICK_MATCH_SECONDS),
          to: shiftIso(install.installed_at, CLICK_MATCH_AFTER_SECONDS),
        })),
      ),
    }) as TimingRow[];

  for (const row of rows) {
    if (row.browsers === 1 && row.anonymous_id) found.set(`${row.app_id} ${row.shop_id}`, row.anonymous_id);
  }
  return found;
}

/** The visits one browser made in the window before an install, resolved. */
function touchesBefore(
  db: Db,
  appId: string,
  anonymousId: string,
  installedAt: string,
  windowDays: number,
): { touches: Touch[]; search: SearchTerm | null } {
  const rows = db
    .prepare(
      `SELECT occurred_at, source, medium, campaign, page_location, page_referrer
         FROM listing_events
        WHERE +app_id = ? AND anonymous_id = ?
          AND occurred_at <= ? AND occurred_at >= ?`,
    )
    .all(
      appId,
      anonymousId,
      shiftIso(installedAt, CLICK_MATCH_AFTER_SECONDS),
      shiftIso(installedAt, -windowDays * 86_400),
    ) as TouchRow[];
  return {
    touches: rows.map((row) =>
      resolveTouch({
        occurredAt: row.occurred_at,
        source: row.source,
        medium: row.medium,
        campaign: row.campaign,
        pageLocation: row.page_location,
        pageReferrer: row.page_referrer,
      }),
    ),
    search: latestSearch(
      rows.map((row) => ({ occurredAt: row.occurred_at, pageLocation: row.page_location })),
    ),
  };
}

export interface PlacedInstall {
  install: PartnerInstallRow;
  kind: ChannelKind;
  touch: Touch | null;
  by: MatchMethod | null;
  search: SearchTerm | null;
}

/** Places each install by the first match that works: GA4's cookie, then click timing. */
function placeInstalls(
  db: Db,
  installs: PartnerInstallRow[],
  ga4: Map<string, ShopAcquisition>,
  windowDays: number,
): PlacedInstall[] {
  const unplaced = installs.filter((install) => !ga4.get(`${install.app_id} ${install.shop_id}`)?.source);
  const byTiming = browsersByTiming(db, unplaced);

  return installs.map((install) => {
    const key = `${install.app_id} ${install.shop_id}`;
    const seen = ga4.get(key);
    if (seen?.source) {
      return {
        install,
        kind: 'traced',
        by: 'ga4',
        touch: { occurredAt: seen.visitedAt!, source: seen.source, medium: seen.medium, campaign: seen.campaign },
        search: seen.search,
      };
    }
    const browser = byTiming.get(key);
    const before = browser
      ? touchesBefore(db, install.app_id, browser, install.installed_at, windowDays)
      : null;
    const touch = before ? creditedTouch(before.touches) : null;
    if (touch?.source) return { install, kind: 'traced', by: 'timing', touch, search: before!.search };
    return { install, kind: seen ? 'no_visit' : 'not_recorded', by: null, touch: null, search: null };
  });
}

/**
 * Where one install came from, on its own rather than as part of a range.
 *
 * For a list of installs spread over years — the stores that uninstalled this
 * week — where "the shop's first install in the range" would credit a returning
 * merchant's old visit. GA4's record is looked for within a day of the Partner
 * API's, the same slack `acquisitionSummary` allows.
 */
export function placeInstall(
  install: PartnerInstallRow,
  db: Db = getDb(),
  windowDays = ACQUISITION_WINDOW_DAYS,
): PlacedInstall {
  const ga4 = new Map<string, ShopAcquisition>();
  for (const shop of shopAcquisitions(
    [install.app_id],
    {
      from: shiftIso(install.installed_at, -86_400),
      to: shiftIso(install.installed_at, 86_400),
      windowDays,
      shopId: install.shop_id,
    },
    db,
  )) {
    ga4.set(`${shop.appId} ${shop.shopId}`, shop);
  }
  return placeInstalls(db, [install], ga4, windowDays)[0]!;
}

/**
 * Every install in a range, by where it came from, with what each channel's
 * shops went on to pay.
 *
 * Starts from the Partner API's installs — the same count as the funnel's
 * "Installed" step — so the rows add up to it. Each is placed by the first
 * match that works:
 *
 *   1. GA4's install event, joined to that browser's listing visits by cookie
 *   2. the one Add app click in the minute before the install, and that
 *      browser's visits — for installs whose cookie had no visits, and for
 *      installs GA4 never recorded at all
 *   3. otherwise a row saying whether GA4 saw the install at all
 *
 * MRR is what the shops carry *now*; one that has since churned adds nothing.
 */
export function acquisitionSummary(
  appIds: string[],
  options: AcquisitionOptions & { now?: Date },
  db: Db = getDb(),
): AcquisitionSummary {
  const windowDays = options.windowDays ?? ACQUISITION_WINDOW_DAYS;
  const empty: AcquisitionSummary = {
    installs: 0,
    recorded: 0,
    traced: 0,
    matchedBy: noMatches(),
    channels: [],
    ga4: [],
  };
  if (appIds.length === 0) return empty;

  // The same rule as the funnel's step 3: a merchant choosing the app, first
  // time or fifth, once per shop however often in the range.
  const installs = db
    .prepare(
      `SELECT app_id, shop_id, MIN(started_at) AS installed_at
         FROM install_intervals
        WHERE app_id IN (SELECT value FROM json_each(?))
          AND started_by = 'installed'
          AND shop_id <> ''
          AND started_at >= ? AND started_at < ?
        GROUP BY app_id, shop_id`,
    )
    .all(JSON.stringify(appIds), options.from, options.to) as PartnerInstallRow[];
  if (installs.length === 0) return empty;

  // GA4's installs, read a day wider than the range: the two systems stamp the
  // same install a second or two apart, which can straddle the range's edge.
  const ga4 = new Map<string, ShopAcquisition>();
  for (const shop of shopAcquisitions(
    appIds,
    { from: shiftIso(options.from, -86_400), to: shiftIso(options.to, 86_400), windowDays },
    db,
  )) {
    ga4.set(`${shop.appId} ${shop.shopId}`, shop);
  }

  const placed = placeInstalls(db, installs, ga4, windowDays);

  const outcomes = shopOutcomes(
    db,
    installs.map((install) => `${install.app_id} ${install.shop_id}`),
    options.now ?? new Date(),
  );

  const channels = new Map<string, AcquisitionChannel & { campaignTotals: Map<string, AcquisitionCampaign> }>();
  const matchedBy = noMatches();
  for (const { install, kind, touch, by } of placed) {
    const source = touch ? touch.source! : kind;
    const medium = touch ? touch.medium ?? '(not set)' : '';
    const key = `${kind}\u0000${source}\u0000${medium}`;
    let channel = channels.get(key);
    if (!channel) {
      channel = {
        kind,
        source,
        medium,
        installs: 0,
        matchedBy: noMatches(),
        paying: 0,
        mrr: 0,
        campaigns: [],
        byCampaign: [],
        campaignTotals: new Map(),
      };
      channels.set(key, channel);
    }
    channel.installs += 1;
    if (by) {
      channel.matchedBy[by] += 1;
      matchedBy[by] += 1;
    }

    const outcome = outcomes.get(`${install.app_id} ${install.shop_id}`);
    const paid = Boolean(
      outcome?.last_paid &&
        Date.parse(outcome.last_paid) >= Date.parse(install.installed_at) - PAYMENT_SLACK_MS,
    );
    const mrr = outcome?.mrr ?? 0;
    if (paid) channel.paying += 1;
    channel.mrr += mrr;

    const campaign = touch?.campaign;
    if (campaign && campaign !== '(not set)') {
      // The shop's outcome is added to its campaign from the same two values as
      // to its channel, so the two can never disagree about one shop.
      const totals = channel.campaignTotals.get(campaign) ?? { campaign, installs: 0, paying: 0, mrr: 0 };
      totals.installs += 1;
      if (paid) totals.paying += 1;
      totals.mrr += mrr;
      channel.campaignTotals.set(campaign, totals);
    }
  }

  const comparison = new Map<string, { installs: number; here: Map<string, number> }>();
  for (const { install, kind, touch } of placed) {
    const seen = ga4.get(`${install.app_id} ${install.shop_id}`);
    if (!seen) continue;
    const label =
      kind === 'traced' ? `${touch!.source} / ${touch!.medium ?? NOT_SET}` : 'No listing visit recorded';
    const entry = comparison.get(seen.ga4Label) ?? { installs: 0, here: new Map<string, number>() };
    entry.installs += 1;
    entry.here.set(label, (entry.here.get(label) ?? 0) + 1);
    comparison.set(seen.ga4Label, entry);
  }

  // Unplaced rows last, whatever their size: they are the remainder, not a channel.
  const order: Record<ChannelKind, number> = { traced: 0, no_visit: 1, not_recorded: 2 };
  return {
    installs: installs.length,
    recorded: placed.filter(({ install }) => ga4.has(`${install.app_id} ${install.shop_id}`)).length,
    traced: placed.filter((entry) => entry.kind === 'traced').length,
    matchedBy,
    ga4: [...comparison.entries()]
      .map(([label, entry]) => ({
        ga4: label,
        installs: entry.installs,
        here: [...entry.here.entries()]
          .map(([hereLabel, installs]) => ({ label: hereLabel, installs }))
          .sort((a, b) => b.installs - a.installs || a.label.localeCompare(b.label)),
      }))
      .sort((a, b) => b.installs - a.installs || a.ga4.localeCompare(b.ga4)),
    channels: [...channels.values()]
      .map(({ campaignTotals, ...channel }) => {
        // One ordering for both fields, so `campaigns[i]` names `byCampaign[i]`.
        const byCampaign = [...campaignTotals.values()]
          .sort((a, b) => b.installs - a.installs || a.campaign.localeCompare(b.campaign))
          .map((row) => ({ ...row, mrr: Math.round(row.mrr * 100) / 100 }));
        return {
          ...channel,
          mrr: Math.round(channel.mrr * 100) / 100,
          campaigns: byCampaign.map((row) => row.campaign),
          byCampaign,
        };
      })
      .sort(
        (a, b) =>
          order[a.kind] - order[b.kind] ||
          b.installs - a.installs ||
          b.mrr - a.mrr ||
          a.source.localeCompare(b.source),
      ),
  };
}
