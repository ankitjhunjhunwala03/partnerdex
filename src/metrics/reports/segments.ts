import {
  placeInstall,
  shopOutcomes,
  type PartnerInstallRow,
  type PlacedInstall,
} from '../../bigquery/acquisition.js';
import { getDb, type Db } from '../../db/index.js';
import {
  DEVELOPMENT_PLAN,
  INACTIVE_PLAN,
  OTHER_PLAN,
  shopPlansAsOf,
  shopPlansById,
  TRIAL_PLAN,
} from '../../merchants/shopPlans.js';
import { resolveScopedAppIds } from '../../sync/index.js';
import { normalizeAppId } from '../../config.js';
import { cacheKey, readCache, writeCache } from '../cache.js';
import { MetricRequestError } from '../context.js';

/**
 * Who installed, who left, and who paid, split by where they came from, what
 * they searched for or their Shopify plan — with the stores behind every figure.
 *
 * Counts and customer lists are read from one set of records, so a figure and
 * the list it opens cannot disagree.
 */

export const SEGMENT_WINDOWS = [
  { key: '24h', label: 'Last 24 hours', hours: 24 },
  { key: '7d', label: 'Last 7 days', hours: 7 * 24 },
  { key: '30d', label: 'Last 30 days', hours: 30 * 24 },
] as const;
export type SegmentWindow = (typeof SEGMENT_WINDOWS)[number]['key'];

export const SEGMENT_DIMENSIONS = ['source', 'keyword', 'plan'] as const;
export type SegmentDimension = (typeof SEGMENT_DIMENSIONS)[number];

/**
 *   installs    stores that installed in the window, once each
 *   uninstalls  stores that uninstalled in the window, whenever they installed
 *   sameDay     of those, the ones that left within 24 hours of installing
 *   converted   of the window's installs, the stores that have paid since
 */
export const SEGMENT_MEASURES = ['installs', 'uninstalls', 'sameDay', 'converted'] as const;
export type SegmentMeasure = (typeof SEGMENT_MEASURES)[number];
export type SegmentCounts = Record<SegmentMeasure, number>;

export interface SegmentRow {
  key: string;
  label: string;
  detail: string | null;
  /** False for the remainder: installs with no answer for this dimension. */
  known: boolean;
  windows: Record<SegmentWindow, SegmentCounts>;
  /** The same counts split by the stores' Shopify plan, by plan key. Plans with none are left out. */
  plans: Record<string, Record<SegmentWindow, SegmentCounts>>;
}

export interface SegmentReport {
  dimension: SegmentDimension;
  asOf: string;
  windows: Array<{ key: SegmentWindow; label: string }>;
  rows: SegmentRow[];
  totals: Record<SegmentWindow, SegmentCounts>;
  /** Every plan the rows are split by, in the order to show them, with its own totals. */
  plans: Array<Segment & { windows: Record<SegmentWindow, SegmentCounts> }>;
  /** The moment the newest imported plan file describes; null before the first. */
  plansAsOf: string | null;
}

export interface SegmentCustomer {
  appId: string;
  appName: string | null;
  shopId: string;
  name: string | null;
  domain: string | null;
  installedAt: string;
  uninstalledAt: string | null;
  paying: boolean;
  source: string;
  keyword: string;
  plan: string | null;
}

export interface Segment {
  key: string;
  label: string;
  detail: string | null;
  known: boolean;
}

const HOUR_MS = 3_600_000;
/** Matches the "Within a day" band on Retention, so an install at 23:50 is not a next-day uninstall. */
const SAME_DAY_MS = 24 * HOUR_MS;
/** The clocks differ, and a store can accept a charge in the minute it installs. */
const PAYMENT_SLACK_MS = 24 * HOUR_MS;

const UNPLACED = {
  pending: {
    key: 'pending',
    label: 'Google Analytics data not in yet',
    detail: 'Google exports each day’s visits about a day late. These move to their real row after a later sync.',
    known: false,
  },
  no_data: {
    key: 'no_data',
    label: 'No Google Analytics data for that date',
    detail: 'Installed before listing data was collected, or on an app with no GA4 dataset.',
    known: false,
  },
  no_visit: {
    key: 'no_visit',
    label: 'No listing visit recorded',
    detail: 'Google Analytics saw the install, but no listing visit from the same browser.',
    known: false,
  },
  not_recorded: {
    key: 'not_recorded',
    label: 'Installed outside the tracked listing',
    detail: 'No Google Analytics activity around the install, typically from inside the Shopify admin.',
    known: false,
  },
} satisfies Record<string, Segment>;

const UNKNOWN_PLAN: Segment = {
  key: 'no_plan',
  label: 'Shopify plan not known',
  detail: 'Not in any connected app or imported file.',
  known: false,
};

const PLAN_DETAIL: Record<string, string> = {
  [INACTIVE_PLAN]: 'Frozen, cancelled or paused when last read, with no earlier plan on record.',
  [DEVELOPMENT_PLAN]: 'Test and partner stores. They cannot pay, so leave them out when comparing conversion.',
  [TRIAL_PLAN]: 'On Shopify’s own free trial.',
  [OTHER_PLAN]: 'Starter, nonprofit, Shopify staff and custom plans.',
};

/** Smallest plan first, then what is not a paid plan. A name not listed follows them. */
const PLAN_ORDER = [
  'Basic',
  'Grow',
  'Advanced',
  'Plus',
  TRIAL_PLAN,
  DEVELOPMENT_PLAN,
  INACTIVE_PLAN,
  OTHER_PLAN,
];

function planRank(plan: Segment): number {
  if (!plan.known) return PLAN_ORDER.length + 1;
  const at = PLAN_ORDER.indexOf(plan.label);
  return at === -1 ? PLAN_ORDER.length : at;
}

function planSegment(plan: string | undefined): Segment {
  if (!plan) return UNKNOWN_PLAN;
  return { key: `plan:${plan}`, label: plan, detail: PLAN_DETAIL[plan] ?? null, known: true };
}

const SEARCH_LABEL = {
  app_store: 'App Store search',
  app_store_ad: 'App Store search ad',
  google_ads: 'Google Ads keyword',
  admin: 'Shopify admin search',
} as const;

/** The span of time an app's GA4 data covers. */
interface Coverage {
  first: string;
  last: string;
}

function unplacedSegment(placed: PlacedInstall, coverage: Coverage | undefined): Segment {
  const at = placed.install.installed_at;
  if (placed.kind === 'no_visit') return UNPLACED.no_visit;
  if (!coverage || at < coverage.first) return UNPLACED.no_data;
  if (at > coverage.last) return UNPLACED.pending;
  return UNPLACED.not_recorded;
}

function segmentOf(
  dimension: 'source' | 'keyword',
  placed: PlacedInstall,
  coverage: Coverage | undefined,
): Segment {
  if (placed.kind !== 'traced') return unplacedSegment(placed, coverage);

  if (dimension === 'source') {
    const label = `${placed.touch!.source} / ${placed.touch!.medium ?? '(not set)'}`;
    return { key: `source:${label}`, label, detail: null, known: true };
  }

  const search = placed.search;
  if (!search) {
    return {
      key: 'no_search',
      label: 'Did not come from a search',
      detail: 'An ad, a link, a category page or a direct visit.',
      known: false,
    };
  }
  if (search.term === null) {
    return {
      key: 'hidden',
      label: 'Searched, keyword not shared',
      detail: 'Shopify does not pass on what was typed in the admin’s search or picked from autocomplete.',
      known: false,
    };
  }
  return {
    key: `keyword:${search.channel}:${search.term}`,
    label: search.term,
    detail: SEARCH_LABEL[search.channel],
    known: true,
  };
}

interface SpanRow {
  app_id: string;
  shop_id: string;
  started_at: string;
  ended_at: string | null;
  started_by: string;
  uninstalled: number;
  /** The install a reopened span resumes; the span's own start otherwise. */
  acquired_at: string;
}

interface StoreRecord {
  row: SpanRow;
  segments: Record<SegmentDimension, Segment>;
  paying: boolean;
}

function loadRecords(db: Db, appIds: string[], now: Date): StoreRecord[] {
  const widest = Math.max(...SEGMENT_WINDOWS.map((window) => window.hours));
  const from = new Date(now.getTime() - widest * HOUR_MS).toISOString();

  // A store closing also ends a span, and nobody chose to uninstall, so the
  // event that ended it is checked.
  const spans = db
    .prepare(
      `SELECT i.app_id, i.shop_id, i.started_at, i.ended_at, i.started_by,
              EXISTS (SELECT 1 FROM app_events e
                       WHERE e.app_id = i.app_id AND e.shop_id = i.shop_id
                         AND e.occurred_at = i.ended_at
                         AND e.type = 'RELATIONSHIP_UNINSTALLED') AS uninstalled,
              COALESCE((SELECT MAX(p.started_at) FROM install_intervals p
                         WHERE p.app_id = i.app_id AND p.shop_id = i.shop_id
                           AND p.started_by = 'installed'
                           AND p.started_at <= i.started_at), i.started_at) AS acquired_at
         FROM install_intervals i
        WHERE i.app_id IN (SELECT value FROM json_each(@apps))
          AND i.shop_id <> ''
          AND i.started_at < @now
          AND (i.started_at >= @from OR (i.ended_at >= @from AND i.ended_at < @now))
        ORDER BY i.started_at`,
    )
    .all({ apps: JSON.stringify(appIds), from, now: now.toISOString() }) as SpanRow[];

  const coverage = new Map<string, Coverage>();
  for (const row of db
    .prepare(
      `SELECT app_id, MIN(occurred_at) AS first, MAX(occurred_at) AS last
         FROM listing_events GROUP BY app_id`,
    )
    .all() as Array<Coverage & { app_id: string }>) {
    coverage.set(row.app_id, row);
  }

  const outcomes = shopOutcomes(db, [...new Set(spans.map((row) => `${row.app_id} ${row.shop_id}`))], now);

  const plans = shopPlansById(db);
  const placedAt = new Map<string, PlacedInstall>();
  return spans.map((row) => {
    const install: PartnerInstallRow = {
      app_id: row.app_id,
      shop_id: row.shop_id,
      installed_at: row.acquired_at,
    };
    const key = `${row.app_id} ${row.shop_id} ${row.acquired_at}`;
    const placed = placedAt.get(key) ?? placeInstall(install, db);
    placedAt.set(key, placed);

    const paid = outcomes.get(`${row.app_id} ${row.shop_id}`)?.last_paid;
    const seen = coverage.get(row.app_id);
    return {
      row,
      segments: {
        source: segmentOf('source', placed, seen),
        keyword: segmentOf('keyword', placed, seen),
        plan: planSegment(plans.get(row.shop_id)),
      },
      paying: Boolean(paid) && Date.parse(paid!) >= Date.parse(row.started_at) - PAYMENT_SLACK_MS,
    };
  });
}

/** The records one figure counts: one per store and app, the first in the window. */
function recordsFor(
  records: StoreRecord[],
  measure: SegmentMeasure,
  window: SegmentWindow,
  now: Date,
): StoreRecord[] {
  const hours = SEGMENT_WINDOWS.find((entry) => entry.key === window)!.hours;
  const from = new Date(now.getTime() - hours * HOUR_MS).toISOString();
  const to = now.toISOString();
  const unique = new Map<string, StoreRecord>();

  for (const record of records) {
    const { row } = record;
    let included: boolean;
    if (measure === 'installs' || measure === 'converted') {
      included = row.started_by === 'installed' && row.started_at >= from && row.started_at < to;
    } else {
      included = row.uninstalled === 1 && row.ended_at! >= from && row.ended_at! < to;
      if (measure === 'sameDay') {
        included &&=
          row.started_by === 'installed' &&
          Date.parse(row.ended_at!) - Date.parse(row.started_at) < SAME_DAY_MS;
      }
    }
    const key = `${row.app_id} ${row.shop_id}`;
    if (included && !unique.has(key)) unique.set(key, record);
  }

  // Filtered after the install is chosen, so a converted store sits in the
  // same segment as the install it is a share of.
  const chosen = [...unique.values()];
  return measure === 'converted' ? chosen.filter((record) => record.paying) : chosen;
}

function noCounts(): SegmentCounts {
  return { installs: 0, uninstalls: 0, sameDay: 0, converted: 0 };
}

function perWindow<T>(make: () => T): Record<SegmentWindow, T> {
  return { '24h': make(), '7d': make(), '30d': make() };
}

export function buildSegments(
  db: Db,
  appIds: string[],
  dimension: SegmentDimension,
  now: Date,
): SegmentReport {
  const records = loadRecords(db, appIds, now);
  const rows = new Map<string, SegmentRow>();
  const plans = new Map<string, SegmentReport['plans'][number]>();
  const totals = perWindow(noCounts);

  for (const { key: window } of SEGMENT_WINDOWS) {
    for (const measure of SEGMENT_MEASURES) {
      for (const record of recordsFor(records, measure, window, now)) {
        const segment = record.segments[dimension];
        let row = rows.get(segment.key);
        if (!row) {
          row = { ...segment, windows: perWindow(noCounts), plans: {} };
          rows.set(segment.key, row);
        }
        const planOf = record.segments.plan;
        let plan = plans.get(planOf.key);
        if (!plan) {
          plan = { ...planOf, windows: perWindow(noCounts) };
          plans.set(planOf.key, plan);
        }
        (row.plans[planOf.key] ??= perWindow(noCounts))[window][measure] += 1;
        plan.windows[window][measure] += 1;
        row.windows[window][measure] += 1;
        totals[window][measure] += 1;
      }
    }
  }

  return {
    dimension,
    asOf: now.toISOString(),
    windows: SEGMENT_WINDOWS.map(({ key, label }) => ({ key, label })),
    // The remainder last whatever its size: it is not a segment to compare.
    rows: [...rows.values()].sort(
      (a, b) =>
        Number(b.known) - Number(a.known) ||
        b.windows['30d'].installs - a.windows['30d'].installs ||
        b.windows['30d'].uninstalls - a.windows['30d'].uninstalls ||
        a.label.localeCompare(b.label),
    ),
    totals,
    plans: [...plans.values()].sort((a, b) => planRank(a) - planRank(b) || a.label.localeCompare(b.label)),
    plansAsOf: shopPlansAsOf(db),
  };
}

export interface SegmentCustomerQuery {
  dimension: SegmentDimension;
  measure: SegmentMeasure;
  window: SegmentWindow;
  /** A row's key, or undefined for every store in the measure. */
  segment?: string;
  /** A plan's key, to list only the row's stores on that Shopify plan. */
  plan?: string;
}

export function segmentCustomers(
  db: Db,
  appIds: string[],
  query: SegmentCustomerQuery,
  now: Date,
): SegmentCustomer[] {
  const chosen = recordsFor(loadRecords(db, appIds, now), query.measure, query.window, now).filter(
    ({ segments }) =>
      (query.segment === undefined || segments[query.dimension].key === query.segment) &&
      (query.plan === undefined || segments.plan.key === query.plan),
  );
  const shop = db.prepare('SELECT name, myshopify_domain AS domain FROM shops WHERE id = ?');
  const app = db.prepare('SELECT name FROM apps WHERE id = ?');
  const left = query.measure === 'uninstalls' || query.measure === 'sameDay';

  return chosen
    .map(({ row, segments, paying }) => {
      const found = shop.get(row.shop_id) as { name: string | null; domain: string | null } | undefined;
      return {
        appId: row.app_id,
        appName: (app.get(row.app_id) as { name: string | null } | undefined)?.name ?? null,
        shopId: row.shop_id,
        name: found?.name ?? null,
        domain: found?.domain ?? null,
        installedAt: row.started_at,
        uninstalledAt: row.uninstalled === 1 ? row.ended_at : null,
        paying,
        source: segments.source.label,
        keyword: segments.keyword.label,
        plan: segments.plan.known ? segments.plan.label : null,
      };
    })
    .sort((a, b) =>
      left
        ? b.uninstalledAt!.localeCompare(a.uninstalledAt!)
        : b.installedAt.localeCompare(a.installedAt),
    );
}

/* ------------------------------------------------------------- requests */

export interface RawSegmentQuery {
  dimension?: string;
  measure?: string;
  window?: string;
  segment?: string;
  plan?: string;
  appIds?: string;
  /** The report's own `asOf`, so a list is cut at the instant its figure was. */
  asOf?: string;
}

function oneOf<T extends string>(name: string, raw: string | undefined, allowed: readonly T[], fallback: T): T {
  if (!raw) return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new MetricRequestError(`Unknown ${name} "${raw}". Allowed: ${allowed.join(', ')}.`);
}

function scopeOf(db: Db, raw: string | undefined): string[] {
  const inScope = resolveScopedAppIds(db);
  if (!raw) return inScope;
  const asked = raw.split(',').map(normalizeAppId).filter(Boolean);
  const outside = asked.filter((id) => !inScope.includes(id));
  if (outside.length > 0) {
    throw new MetricRequestError(
      `Requested app id(s) outside the configured reporting scope: ${outside.join(', ')}.`,
      403,
    );
  }
  return asked;
}

export function segmentReport(query: RawSegmentQuery, now = new Date()): SegmentReport {
  const db = getDb();
  const dimension = oneOf('dimension', query.dimension, SEGMENT_DIMENSIONS, 'source');
  const appIds = scopeOf(db, query.appIds);
  const key = cacheKey('segments', { version: 2, dimension, scope: appIds.join(',') });
  const cached = readCache<SegmentReport>(db, key);
  if (cached) return cached;
  const report = buildSegments(db, appIds, dimension, now);
  writeCache(db, key, report);
  return report;
}

export function segmentCustomerList(query: RawSegmentQuery, now = new Date()): { customers: SegmentCustomer[] } {
  const db = getDb();
  const asOf = query.asOf ? new Date(query.asOf) : now;
  if (Number.isNaN(asOf.getTime())) throw new MetricRequestError(`"${query.asOf}" is not a date.`);
  return {
    customers: segmentCustomers(
      db,
      scopeOf(db, query.appIds),
      {
        dimension: oneOf('dimension', query.dimension, SEGMENT_DIMENSIONS, 'source'),
        measure: oneOf('measure', query.measure, SEGMENT_MEASURES, 'installs'),
        window: oneOf('window', query.window, SEGMENT_WINDOWS.map((entry) => entry.key), '30d'),
        segment: query.segment || undefined,
        plan: query.plan || undefined,
      },
      asOf,
    ),
  };
}
