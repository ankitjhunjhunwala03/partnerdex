import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../config.js';
import { getDb, readSyncState, writeSyncState, type Db } from '../db/index.js';
import { ListingError, parseListingUrl } from '../appstore/listings.js';
import { searchTermOf } from '../bigquery/acquisition.js';
import { addDayKey, dayKeyOf } from '../metrics/time.js';

/**
 * Keyword rank tracking: what is searched for, whose position is followed, and
 * what the daily checks have found.
 *
 * The shape is a grid. Keywords are one list and followed apps are another, and
 * every followed app is read against every keyword — because one search answers
 * the question for all of them at once. A check stores the whole first few
 * pages, not only the followed apps' rows, so following a competitor next month
 * shows where they have been since the keyword was added rather than starting
 * from nothing.
 *
 * "Not ranked" needs care, and the storage is arranged around it. An app with
 * no position on a day that was checked was outside the results that were read;
 * an app with no position on a day that was not checked is simply unknown. Only
 * the first is information, so reads below work from the list of days that have
 * a complete check and never from the calendar.
 */

export class RankError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'RankError';
    this.status = status;
  }
}

/** Results on one page of App Store search. */
export const RESULTS_PER_PAGE = 24;

/**
 * The most keywords that can be followed at once.
 *
 * Not a storage limit. Every keyword is `KEYWORD_RANK_PAGES` requests a day to a
 * host that has asked crawlers not to read its search pages, so the list has a
 * ceiling instead of growing to whatever was pasted.
 */
export const MAX_ACTIVE_KEYWORDS = 200;

const MAX_KEYWORD_LENGTH = 80;

/**
 * A keyword as the search box treats it: case and spacing folded.
 *
 * The same folding `searchTermOf` applies to the terms it reads out of listing
 * traffic, so a keyword taken from there and one typed by hand are one row.
 */
export function normalizeKeyword(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export type KeywordSource = 'manual' | 'traffic';

export interface RankKeyword {
  id: number;
  keyword: string;
  source: KeywordSource;
  createdAt: string;
  /**
   * The own listings this keyword is followed for, by handle. Empty means every
   * one of them — see `keywordApps`.
   */
  apps: string[];
}

interface KeywordRow {
  id: number;
  keyword: string;
  source: string;
  active: number;
  created_at: string;
}

function toKeyword(row: KeywordRow, apps: string[]): RankKeyword {
  return {
    id: row.id,
    keyword: row.keyword,
    source: row.source === 'traffic' ? 'traffic' : 'manual',
    createdAt: row.created_at,
    apps,
  };
}

/** The handles of the partner's own listings. */
function ownHandles(db: Db): string[] {
  return (
    db.prepare('SELECT handle FROM app_listings ORDER BY handle').all() as Array<{ handle: string }>
  ).map((row) => row.handle);
}

/**
 * Which of the partner's own apps each keyword belongs to.
 *
 * Each app has its own list, because two apps are two products and a keyword
 * that matters to one is noise on the other's page. The search itself is not
 * per app — one request ranks everybody — so belonging only decides whose page
 * a keyword is shown on, and a keyword on two lists is still searched once.
 *
 * One rule covers every case: **a keyword assigned to no app belongs to all of
 * them.** That is what a keyword added before any listing was mapped is, and
 * what one added from a terminal without naming an app is. An assignment to a
 * listing that has since been unmapped is not counted, so unmapping a listing
 * hands its keywords back to everyone rather than hiding them from every page
 * while they go on being searched.
 */
function keywordApps(db: Db): Map<number, string[]> {
  const own = new Set(ownHandles(db));
  const byKeyword = new Map<number, string[]>();
  const rows = db
    .prepare('SELECT keyword_id, handle FROM rank_keyword_apps ORDER BY handle')
    .all() as Array<{ keyword_id: number; handle: string }>;
  for (const row of rows) {
    if (!own.has(row.handle)) continue;
    const list = byKeyword.get(row.keyword_id);
    if (list) list.push(row.handle);
    else byKeyword.set(row.keyword_id, [row.handle]);
  }
  return byKeyword;
}

/** Whether a keyword is on an app's list. */
export function belongsTo(keyword: Pick<RankKeyword, 'apps'>, handle: string): boolean {
  return keyword.apps.length === 0 || keyword.apps.includes(handle);
}

/**
 * The handle of one of the partner's own listings, from a handle or any URL of
 * the listing. Keyword lists hang off own listings only; an app followed by
 * link is a column to compare against, not something with keywords of its own.
 */
export function ownHandle(input: string, db: Db = getDb()): string {
  let handle: string;
  try {
    ({ handle } = parseListingUrl(input));
  } catch (cause) {
    if (cause instanceof ListingError) throw new RankError(cause.message);
    throw cause;
  }
  if (!ownHandles(db).includes(handle)) {
    throw new RankError(
      `"${handle}" is not one of your listings. Map it on the App listings page first.`,
      404,
    );
  }
  return handle;
}

/** Every followed keyword, or the ones on one app's list. */
export function listKeywords(db: Db = getDb(), handle?: string): RankKeyword[] {
  const rows = db
    .prepare('SELECT * FROM rank_keywords WHERE active = 1 ORDER BY keyword')
    .all() as KeywordRow[];
  const apps = keywordApps(db);
  const keywords = rows.map((row) => toKeyword(row, apps.get(row.id) ?? []));
  return handle ? keywords.filter((keyword) => belongsTo(keyword, handle)) : keywords;
}

export interface AddKeywordsResult {
  /** Newly on the list, including ones picked up again after being stopped. */
  added: RankKeyword[];
  /** Already on the list; nothing changed. */
  existing: string[];
}

/**
 * Follow keywords — for one app when `handle` names it, otherwise for all.
 *
 * Accepts a list in any state — duplicates, blank lines, mixed case — because
 * the common input is a pasted column.
 *
 * All or nothing: one entry that cannot be a keyword rejects the paste with the
 * reason, rather than adding nine of ten and leaving the reader to find which.
 */
export function addKeywords(
  inputs: string[],
  options: { source?: KeywordSource; handle?: string; db?: Db } = {},
): AddKeywordsResult {
  const db = options.db ?? getDb();
  const handle = options.handle ? ownHandle(options.handle, db) : null;
  const wanted = [...new Set(inputs.map(normalizeKeyword).filter(Boolean))];
  if (wanted.length === 0) throw new RankError('Enter at least one keyword.');

  const tooLong = wanted.find((keyword) => keyword.length > MAX_KEYWORD_LENGTH);
  if (tooLong) {
    throw new RankError(
      `"${tooLong.slice(0, 40)}…" is longer than ${MAX_KEYWORD_LENGTH} characters. ` +
        `A keyword is what a merchant types into App Store search.`,
    );
  }

  const find = db.prepare('SELECT * FROM rank_keywords WHERE keyword = ?');
  const known = new Map(
    wanted.map((keyword) => [keyword, find.get(keyword) as KeywordRow | undefined]),
  );
  const assigned = keywordApps(db);
  const appsOf = (keyword: string): string[] => assigned.get(known.get(keyword)?.id ?? -1) ?? [];

  // Already where it was asked to be: followed, and either for every app or for
  // this one. A keyword followed for one app and asked for with no app named is
  // not there yet — it is about to be widened to all of them.
  const onList = (keyword: string): boolean => {
    if (known.get(keyword)?.active !== 1) return false;
    const apps = appsOf(keyword);
    return apps.length === 0 || (handle !== null && apps.includes(handle));
  };
  const fresh = wanted.filter((keyword) => !onList(keyword));
  const revived = fresh.filter((keyword) => known.get(keyword)?.active !== 1);

  // The ceiling is on searches, and a keyword on two apps' lists is one search.
  const active = (
    db.prepare('SELECT COUNT(*) AS n FROM rank_keywords WHERE active = 1').get() as { n: number }
  ).n;
  if (active + revived.length > MAX_ACTIVE_KEYWORDS) {
    throw new RankError(
      `That would follow ${active + revived.length} keywords; the limit is ${MAX_ACTIVE_KEYWORDS}. ` +
        `Each one is searched on the App Store every day, so stop following some first.`,
    );
  }

  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO rank_keywords (keyword, source, active, created_at) VALUES (?, ?, 1, ?)`,
  );
  // A keyword that was stopped keeps its id, which is what its history hangs
  // off — so following it again continues the same line.
  const revive = db.prepare('UPDATE rank_keywords SET active = 1 WHERE id = ?');
  const assign = db.prepare(
    'INSERT OR IGNORE INTO rank_keyword_apps (keyword_id, handle) VALUES (?, ?)',
  );
  const unassign = db.prepare('DELETE FROM rank_keyword_apps WHERE keyword_id = ?');
  // Being added again is the end of having been removed. With an app named,
  // only for that app: the keyword may still be off another's list on purpose.
  const forgive = db.prepare(
    `DELETE FROM rank_keyword_removed WHERE keyword_id = @id AND (@handle IS NULL OR handle = @handle)`,
  );

  db.transaction(() => {
    for (const keyword of fresh) {
      const row = known.get(keyword);
      let id: number;
      if (!row) {
        id = Number(insert.run(keyword, options.source ?? 'manual', now).lastInsertRowid);
      } else {
        id = row.id;
        if (row.active !== 1) {
          revive.run(id);
          // Whose list it was on before it was stopped is not whose it is now.
          unassign.run(id);
        }
      }
      // With no app named it belongs to all, which is having no assignment.
      if (handle) assign.run(id, handle);
      else unassign.run(id);
      forgive.run({ id, handle });
    }
  })();

  const after = keywordApps(db);
  return {
    added: fresh.map((keyword) => {
      const row = find.get(keyword) as KeywordRow;
      return toKeyword(row, after.get(row.id) ?? []);
    }),
    existing: wanted.filter(onList),
  };
}

/**
 * Stop following a keyword — on one app's list when `handle` names it,
 * otherwise everywhere. Returns false when it was not on that list.
 *
 * Taking a keyword off one app's list leaves it on the others': one that
 * belonged to every app is narrowed to the rest of them. It stops being
 * searched only when no list has it any more.
 *
 * Its history is kept either way. What was recorded cannot be fetched again,
 * and "we no longer check this" is not a statement about the days it was
 * checked.
 */
export function removeKeyword(
  id: number,
  options: { handle?: string; db?: Db } = {},
): boolean {
  const db = options.db ?? getDb();
  const keyword = listKeywords(db).find((entry) => entry.id === id);
  if (!keyword) return false;

  const stop = (): void => {
    db.prepare('UPDATE rank_keywords SET active = 0 WHERE id = ?').run(id);
    db.prepare('DELETE FROM rank_keyword_apps WHERE keyword_id = ?').run(id);
  };
  // Remembered, so the automatic sources do not add it straight back.
  const remember = db.prepare(
    'INSERT OR IGNORE INTO rank_keyword_removed (keyword_id, handle) VALUES (?, ?)',
  );

  if (!options.handle) {
    db.transaction(() => {
      stop();
      remember.run(id, '');
    })();
    return true;
  }

  const handle = ownHandle(options.handle, db);
  if (!belongsTo(keyword, handle)) return false;

  const everyone = keyword.apps.length === 0 ? ownHandles(db) : keyword.apps;
  const remaining = everyone.filter((entry) => entry !== handle);

  db.transaction(() => {
    remember.run(id, handle);
    if (remaining.length === 0) {
      stop();
      return;
    }
    db.prepare('DELETE FROM rank_keyword_apps WHERE keyword_id = ?').run(id);
    const assign = db.prepare('INSERT INTO rank_keyword_apps (keyword_id, handle) VALUES (?, ?)');
    for (const entry of remaining) assign.run(id, entry);
  })();
  return true;
}

/* ------------------------------------------------------------ followed apps */

export interface TrackedApp {
  handle: string;
  name: string;
  url: string;
  /** One of the partner's own listings, from the App listings page. */
  own: boolean;
}

interface CatalogDetails {
  name?: string | null;
  rating?: number | null;
  reviewCount?: number | null;
}

/**
 * The catalog row for a handle, created or refreshed, and its id.
 *
 * Details that are absent leave what is already there: an app followed by link
 * has no name until a search returns it, and must not lose one it has.
 */
export function ensureApp(db: Db, handle: string, details: CatalogDetails = {}): number {
  const row = db
    .prepare(
      `INSERT INTO rank_apps (handle, name, rating, review_count, updated_at)
       VALUES (@handle, @name, @rating, @reviewCount, @now)
       ON CONFLICT(handle) DO UPDATE SET
         name         = COALESCE(excluded.name, rank_apps.name),
         rating       = COALESCE(excluded.rating, rank_apps.rating),
         review_count = COALESCE(excluded.review_count, rank_apps.review_count),
         updated_at   = excluded.updated_at
       RETURNING id`,
    )
    .get({
      handle,
      name: details.name ?? null,
      rating: details.rating ?? null,
      reviewCount: details.reviewCount ?? null,
      now: new Date().toISOString(),
    }) as { id: number };
  return row.id;
}

interface TrackedRow {
  id: number;
  handle: string;
  name: string | null;
  own: number;
}

/**
 * The apps whose position is followed: every mapped listing, then every link
 * added by hand.
 *
 * Own listings are read from `app_listings` rather than copied, so there is one
 * place a listing is entered and unmapping it there is all it takes to stop.
 */
function trackedRows(db: Db): TrackedRow[] {
  // A listing mapped since the last read has no catalog row yet, and the
  // positions table is keyed on that row's id.
  const listings = db.prepare('SELECT handle, listing_name FROM app_listings').all() as Array<{
    handle: string;
    listing_name: string | null;
  }>;
  for (const listing of listings) {
    const exists = db.prepare('SELECT 1 FROM rank_apps WHERE handle = ?').get(listing.handle);
    if (!exists) ensureApp(db, listing.handle, { name: listing.listing_name });
  }

  return db
    .prepare(
      `SELECT r.id AS id,
              r.handle AS handle,
              COALESCE(r.name, l.listing_name, a.name) AS name,
              CASE WHEN l.handle IS NULL THEN 0 ELSE 1 END AS own
         FROM rank_apps r
         LEFT JOIN app_listings l ON l.handle = r.handle
         LEFT JOIN apps a ON a.id = l.app_id
        WHERE r.tracked = 1 OR l.handle IS NOT NULL
        ORDER BY own DESC, COALESCE(r.tracked_at, ''), r.handle`,
    )
    .all() as TrackedRow[];
}

function toTracked(row: TrackedRow): TrackedApp {
  return {
    handle: row.handle,
    name: row.name ?? row.handle,
    url: `https://apps.shopify.com/${row.handle}`,
    own: row.own === 1,
  };
}

export function listTrackedApps(db: Db = getDb()): TrackedApp[] {
  return trackedRows(db).map(toTracked);
}

/** Follow an app by its App Store link. Any page of the listing works. */
export function trackApp(input: string, db: Db = getDb()): TrackedApp {
  let handle: string;
  try {
    ({ handle } = parseListingUrl(input));
  } catch (cause) {
    // The same parser the App listings page uses, so the same mistakes get the
    // same explanations — worded for this page's field.
    if (cause instanceof ListingError) {
      throw new RankError(cause.message.replace('for this app', 'of the app to follow'));
    }
    throw cause;
  }

  const id = ensureApp(db, handle);
  db.prepare(
    `UPDATE rank_apps SET tracked = 1, tracked_at = COALESCE(tracked_at, ?) WHERE id = ?`,
  ).run(new Date().toISOString(), id);

  return toTracked(trackedRows(db).find((row) => row.id === id)!);
}

/**
 * Stop following an app added by link.
 *
 * One of the partner's own listings cannot be dropped from here, because it was
 * never added here: it is followed for as long as it is mapped.
 */
export function untrackApp(handle: string, db: Db = getDb()): boolean {
  const slug = handle.trim().toLowerCase();
  const own = db.prepare('SELECT 1 FROM app_listings WHERE handle = ?').get(slug);
  const changed =
    db
      .prepare('UPDATE rank_apps SET tracked = 0, tracked_at = NULL WHERE handle = ? AND tracked = 1')
      .run(slug).changes > 0;
  if (own && !changed) {
    throw new RankError(
      'That is one of your own listings, which are always followed. Remove it on the App listings page to stop.',
    );
  }
  return changed;
}

/* ------------------------------------------------------------------- reads */

export interface RankRunSummary {
  day: string;
  capturedAt: string;
  totalResults: number | null;
  /** How many organic results the check recorded: the depth actually read. */
  ranked: number;
  complete: boolean;
  error: string | null;
}

export interface KeywordRanks extends RankKeyword {
  /** The most recent check of any kind, so a failing keyword says so. */
  lastRun: RankRunSummary | null;
  /** Days in the window that have a complete check, oldest first. */
  days: string[];
  /**
   * Followed app → its rank on each of `days`. Null is "checked, and outside
   * the results that were read", never "not checked".
   */
  ranks: Record<string, Array<number | null>>;
}

export interface RankOverview {
  /** Today's date in the reporting timezone: the day a check counts towards. */
  today: string;
  /** How many results a check reads. 0 when rank tracking is switched off. */
  depth: number;
  /** How many days of history `keywords[].days` reaches back. */
  windowDays: number;
  /** How many of a listing's top searches are followed automatically. 0 is off. */
  autoFollow: number;
  apps: TrackedApp[];
  keywords: KeywordRanks[];
}

interface RunRow {
  keyword_id: number;
  day: string;
  captured_at: string;
  total_results: number | null;
  ranked: number;
  complete: number;
  error: string | null;
}

function toRun(row: RunRow): RankRunSummary {
  return {
    day: row.day,
    capturedAt: row.captured_at,
    totalResults: row.total_results,
    ranked: row.ranked,
    complete: row.complete === 1,
    error: row.error,
  };
}

/** The reporting-timezone day an instant falls on. */
export function rankDay(instant: Date = new Date()): string {
  return dayKeyOf(instant, getConfig().runtime.timezone);
}

/**
 * Every followed keyword against every followed app, with enough history to
 * show which way each pair is moving.
 */
export function rankOverview(
  options: { days?: number; now?: Date; db?: Db } = {},
): RankOverview {
  const db = options.db ?? getDb();
  const windowDays = Math.min(Math.max(Math.trunc(options.days ?? 90), 2), 400);
  const today = rankDay(options.now);
  const since = addDayKey(today, -(windowDays - 1));

  const tracked = trackedRows(db);
  const keywords = listKeywords(db);

  const runs = db
    .prepare(
      `SELECT keyword_id, day, captured_at, total_results, ranked, complete, error
         FROM rank_runs WHERE day >= ? ORDER BY day`,
    )
    .all(since) as RunRow[];
  const runsByKeyword = new Map<number, RunRow[]>();
  for (const run of runs) {
    const list = runsByKeyword.get(run.keyword_id);
    if (list) list.push(run);
    else runsByKeyword.set(run.keyword_id, [run]);
  }

  // keyword → day → app id → rank, for the followed apps only.
  const positions = new Map<number, Map<string, Map<number, number>>>();
  if (tracked.length > 0) {
    const marks = tracked.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT keyword_id, day, rank, app_id FROM rank_positions
          WHERE day >= ? AND app_id IN (${marks})`,
      )
      .all(since, ...tracked.map((app) => app.id)) as Array<{
      keyword_id: number;
      day: string;
      rank: number;
      app_id: number;
    }>;
    for (const row of rows) {
      let byDay = positions.get(row.keyword_id);
      if (!byDay) positions.set(row.keyword_id, (byDay = new Map()));
      let byApp = byDay.get(row.day);
      if (!byApp) byDay.set(row.day, (byApp = new Map()));
      byApp.set(row.app_id, row.rank);
    }
  }

  return {
    today,
    depth: getConfig().runtime.keywordRankPages * RESULTS_PER_PAGE,
    windowDays,
    autoFollow: getConfig().runtime.keywordAutoFollow,
    apps: tracked.map(toTracked),
    keywords: keywords.map((keyword) => {
      const own = runsByKeyword.get(keyword.id) ?? [];
      const days = own.filter((run) => run.complete === 1).map((run) => run.day);
      const byDay = positions.get(keyword.id);
      const last = own[own.length - 1];
      return {
        ...keyword,
        lastRun: last ? toRun(last) : null,
        days,
        ranks: Object.fromEntries(
          tracked.map((app) => [
            app.handle,
            days.map((day) => byDay?.get(day)?.get(app.id) ?? null),
          ]),
        ),
      };
    }),
  };
}

export interface KeywordResult {
  rank: number;
  handle: string;
  name: string;
  rating: number | null;
  reviewCount: number | null;
  followed: boolean;
  own: boolean;
  /**
   * Rank on the day being compared with. Null is "outside the results that day",
   * and only means anything when `KeywordDetail.baselineDay` is set.
   */
  baseline: number | null;
}

export interface KeywordDetail extends RankKeyword {
  /** The latest complete check, or null when there has not been one. */
  run: RankRunSummary | null;
  /** The earlier complete check the results are compared with, if there is one. */
  baselineDay: string | null;
  results: KeywordResult[];
}

/**
 * Which earlier day a comparison reads.
 *
 * `compareDays = 0` is the check before the latest one. Otherwise it is the
 * latest check on or before that many days back — "or before" because a day
 * the sync did not run has no check, and the nearest older one is the honest
 * stand-in. A keyword not followed that long is compared with its oldest check
 * rather than with nothing, and the day returned says which that was. The
 * dashboard applies the same rule to the overview's history.
 */
export function baselineDayOf(days: string[], compareDays: number): string | null {
  if (days.length < 2) return null;
  const latest = days[days.length - 1]!;
  if (compareDays <= 0) return days[days.length - 2]!;
  const cutoff = addDayKey(latest, -compareDays);
  for (let index = days.length - 2; index >= 0; index -= 1) {
    if (days[index]! <= cutoff) return days[index]!;
  }
  return days[0]!;
}

/** Everyone in the latest results for one keyword, and where each was before. */
export function keywordDetail(
  id: number,
  options: { compareDays?: number; db?: Db } = {},
): KeywordDetail {
  const db = options.db ?? getDb();
  const row = db.prepare('SELECT * FROM rank_keywords WHERE id = ?').get(id) as KeywordRow | undefined;
  if (!row) throw new RankError(`No keyword with id ${id}.`, 404);

  const days = (
    db
      .prepare('SELECT day FROM rank_runs WHERE keyword_id = ? AND complete = 1 ORDER BY day')
      .all(id) as Array<{ day: string }>
  ).map((run) => run.day);
  const latest = days[days.length - 1];
  const keyword = toKeyword(row, keywordApps(db).get(row.id) ?? []);
  if (!latest) return { ...keyword, run: null, baselineDay: null, results: [] };

  const run = db
    .prepare(
      `SELECT keyword_id, day, captured_at, total_results, ranked, complete, error
         FROM rank_runs WHERE keyword_id = ? AND day = ?`,
    )
    .get(id, latest) as RunRow;

  const baselineDay = baselineDayOf(days, Math.trunc(options.compareDays ?? 0));
  const before = new Map<number, number>();
  if (baselineDay) {
    const rows = db
      .prepare('SELECT app_id, rank FROM rank_positions WHERE keyword_id = ? AND day = ?')
      .all(id, baselineDay) as Array<{ app_id: number; rank: number }>;
    for (const position of rows) before.set(position.app_id, position.rank);
  }

  const results = db
    .prepare(
      `SELECT p.rank AS rank, p.app_id AS appId, r.handle AS handle, r.name AS name,
              r.rating AS rating, r.review_count AS reviewCount, r.tracked AS tracked,
              CASE WHEN l.handle IS NULL THEN 0 ELSE 1 END AS own
         FROM rank_positions p
         JOIN rank_apps r ON r.id = p.app_id
         LEFT JOIN app_listings l ON l.handle = r.handle
        WHERE p.keyword_id = ? AND p.day = ?
        ORDER BY p.rank`,
    )
    .all(id, latest) as Array<{
    rank: number;
    appId: number;
    handle: string;
    name: string | null;
    rating: number | null;
    reviewCount: number | null;
    tracked: number;
    own: number;
  }>;

  return {
    ...keyword,
    run: toRun(run),
    baselineDay,
    results: results.map((result) => ({
      rank: result.rank,
      handle: result.handle,
      name: result.name ?? result.handle,
      rating: result.rating,
      reviewCount: result.reviewCount,
      followed: result.tracked === 1 || result.own === 1,
      own: result.own === 1,
      baseline: before.get(result.appId) ?? null,
    })),
  };
}

/* ----------------------------------------------------- keywords from traffic */

export interface SearchTraffic {
  /** How far back the listing visits were read. */
  days: number;
  /** False when no listing traffic has been collected at all (no BigQuery). */
  measured: boolean;
  /** Listing views each followed keyword brought in, keyed by keyword. */
  visits: Record<string, number>;
  /** The searches that brought the most visitors and are not followed yet. */
  suggestions: Array<{ keyword: string; visits: number }>;
}

/**
 * What merchants typed into App Store search before landing on a listing.
 *
 * Read off the listing URL GA4 recorded — `surface_type=search` and its
 * `surface_detail` — which is the same reading the Segments report's keyword
 * dimension uses. Ad clicks from a search count too: the merchant typed the
 * same words, and what they typed is the thing worth ranking for.
 *
 * These are the keywords an app already gets found for, which makes them the
 * obvious first list to follow and a poor complete one: a keyword the app does
 * not rank for sends no visitors and so never shows up here.
 */
/** How far back listing traffic is read for keywords, by default. */
const TRAFFIC_DAYS = 90;

/** Listing views per App Store search term since `since`, for one app or all. */
function searchCounts(db: Db, since: string, appId: string | null): Map<string, number> {
  // The LIKE only narrows what has to be parsed; `searchTermOf` is what decides.
  const rows = db
    .prepare(
      `SELECT page_location AS location, COUNT(*) AS n
         FROM listing_events
        WHERE type = 'listing_view'
          AND occurred_at >= @since
          AND page_location LIKE '%surface_type=search%'
          AND (@appId IS NULL OR app_id = @appId)
        GROUP BY page_location`,
    )
    .all({ since, appId }) as Array<{ location: string; n: number }>;

  const counts = new Map<string, number>();
  for (const row of rows) {
    const search = searchTermOf(row.location);
    if (!search?.term) continue;
    if (search.channel !== 'app_store' && search.channel !== 'app_store_ad') continue;
    const keyword = normalizeKeyword(search.term);
    if (!keyword || keyword.length > MAX_KEYWORD_LENGTH) continue;
    counts.set(keyword, (counts.get(keyword) ?? 0) + row.n);
  }
  return counts;
}

export function searchTraffic(
  options: { days?: number; limit?: number; now?: Date; handle?: string; db?: Db } = {},
): SearchTraffic {
  const db = options.db ?? getDb();

  // One listing's visits, when asked for: a search that brings merchants to one
  // app says nothing about another, and adding them together hides which.
  let appId: string | null = null;
  if (options.handle) {
    const listing = db
      .prepare('SELECT app_id FROM app_listings WHERE handle = ?')
      .get(options.handle.trim().toLowerCase()) as { app_id: string } | undefined;
    if (!listing) throw new RankError(`No listing of yours is mapped to "${options.handle}".`, 404);
    appId = listing.app_id;
  }

  const days = Math.min(Math.max(Math.trunc(options.days ?? TRAFFIC_DAYS), 1), 400);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 200);
  const since = new Date((options.now ?? new Date()).getTime() - days * 86_400_000).toISOString();

  const measured = Boolean(db.prepare('SELECT 1 FROM listing_events LIMIT 1').get());
  const counts = searchCounts(db, since, appId);

  // "Followed" is this app's list when one app was asked for: a search on
  // another app's list is still a suggestion here.
  const followed = new Set(
    listKeywords(db, options.handle?.trim().toLowerCase()).map((keyword) => keyword.keyword),
  );
  const visits: Record<string, number> = {};
  for (const keyword of followed) visits[keyword] = counts.get(keyword) ?? 0;

  const suggestions = [...counts.entries()]
    .filter(([keyword]) => !followed.has(keyword))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([keyword, count]) => ({ keyword, visits: count }));

  return { days, measured, visits, suggestions };
}

/* ------------------------------------------------- keywords nobody typed in */

/**
 * Add keywords to an app's list on its behalf, from a source that will offer
 * the same ones again tomorrow.
 *
 * The difference from `addKeywords` is what happens to a "no". A person who
 * pastes a list is told when an entry is refused. An automatic source has
 * nobody to tell, and runs daily, so here a keyword that cannot be added is
 * left out quietly: one somebody removed from this list stays removed, one too
 * long to be a search is skipped, and whatever does not fit under the ceiling
 * waits for room.
 */
function followAutomatically(
  db: Db,
  handle: string,
  candidates: string[],
  source: KeywordSource,
): string[] {
  const onList = new Set(listKeywords(db, handle).map((keyword) => keyword.keyword));
  const removed = new Set(
    (
      db
        .prepare(
          `SELECT k.keyword AS keyword
             FROM rank_keyword_removed r JOIN rank_keywords k ON k.id = r.keyword_id
            WHERE r.handle = ? OR r.handle = ''`,
        )
        .all(handle) as Array<{ keyword: string }>
    ).map((row) => row.keyword),
  );
  const active = new Set(
    (db.prepare('SELECT keyword FROM rank_keywords WHERE active = 1').all() as Array<{ keyword: string }>).map(
      (row) => row.keyword,
    ),
  );

  let room = MAX_ACTIVE_KEYWORDS - active.size;
  const wanted: string[] = [];
  for (const keyword of new Set(candidates.map(normalizeKeyword).filter(Boolean))) {
    if (onList.has(keyword) || removed.has(keyword) || keyword.length > MAX_KEYWORD_LENGTH) continue;
    // One already searched for another app costs nothing more to add here.
    if (!active.has(keyword)) {
      if (room <= 0) continue;
      room -= 1;
    }
    wanted.push(keyword);
  }
  if (wanted.length === 0) return [];

  return addKeywords(wanted, { source, handle, db }).added.map((keyword) => keyword.keyword);
}

/** A search needs this many listing views in the window to be followed unasked. */
export const AUTO_FOLLOW_MIN_VISITS = 3;

export interface AutoFollowed {
  handle: string;
  added: string[];
}

/**
 * Follow each listing's top App Store searches, from its own traffic.
 *
 * The searches that already bring merchants to a listing are the keywords it
 * most needs to know its rank for, and the listing's traffic names them without
 * anyone having to. So the `KEYWORD_AUTO_FOLLOW` most-visited ones are put on
 * that app's list. It is a floor under the list, not the list: a keyword the
 * app does not rank for sends nobody and can only ever be added by hand.
 *
 * A threshold keeps one-off typos out, and each listing is read on its own, so
 * one app's searches are never followed for another.
 */
export function autoFollowFromTraffic(options: { now?: Date; db?: Db } = {}): AutoFollowed[] {
  const db = options.db ?? getDb();
  const top = getConfig().runtime.keywordAutoFollow;
  if (top === 0) return [];

  const since = new Date(
    (options.now ?? new Date()).getTime() - TRAFFIC_DAYS * 86_400_000,
  ).toISOString();
  const listings = db.prepare('SELECT app_id, handle FROM app_listings ORDER BY handle').all() as Array<{
    app_id: string;
    handle: string;
  }>;

  const followed: AutoFollowed[] = [];
  for (const listing of listings) {
    const leading = [...searchCounts(db, since, listing.app_id).entries()]
      .filter(([, visits]) => visits >= AUTO_FOLLOW_MIN_VISITS)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, top)
      .map(([keyword]) => keyword);
    const added = followAutomatically(db, listing.handle, leading, 'traffic');
    if (added.length > 0) followed.push({ handle: listing.handle, added });
  }
  return followed;
}

/**
 * Load the keyword files a deployment ships: `<listing handle>.txt` in
 * `KEYWORD_RANK_DIR`, a keyword per line, `#` for comments.
 *
 * This is how a list survives being somewhere other than the database it was
 * typed into — a fresh volume, a second environment — without anyone running a
 * command after the deploy. Like `APP_STORE_HANDLES`, the file seeds and the
 * dashboard owns: loading only ever adds, a keyword removed in the dashboard is
 * not put back, and deleting a line from the file removes nothing.
 *
 * A file is read again only when its contents change, and a file for a listing
 * that is not mapped yet is left unread so that it loads once the listing is.
 */
export function loadKeywordFiles(options: { dir?: string; db?: Db } = {}): AutoFollowed[] {
  const db = options.db ?? getDb();
  const dir = options.dir ?? getConfig().runtime.keywordRankDir;

  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith('.txt')).sort();
  } catch {
    // No folder is the ordinary case: most installs keep their lists in the
    // dashboard and ship no files at all.
    return [];
  }

  const own = new Set(ownHandles(db));
  const loaded: AutoFollowed[] = [];
  for (const file of files) {
    const handle = path.basename(file, '.txt').toLowerCase();
    if (!own.has(handle)) continue;

    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const digest = createHash('sha256').update(text).digest('hex');
    const stateKey = `ranks:file:${handle}`;
    if (readSyncState(db, stateKey).cursor === digest) continue;

    const keywords = text.split(/\r?\n/).filter((line) => !line.trim().startsWith('#'));
    const added = followAutomatically(db, handle, keywords, 'manual');
    writeSyncState(db, stateKey, { cursor: digest });
    if (added.length > 0) loaded.push({ handle, added });
  }
  return loaded;
}
