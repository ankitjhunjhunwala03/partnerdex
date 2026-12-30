import { getConfig } from '../config.js';
import { readSyncState, writeSyncState, type Db } from '../db/index.js';
import { fetchSearchPage } from '../appstore/client.js';
import { parseSearchPage, type SearchResultApp } from '../appstore/searchParse.js';
import {
  autoFollowFromTraffic,
  ensureApp,
  listKeywords,
  loadKeywordFiles,
  rankDay,
  type RankKeyword,
} from './store.js';

/**
 * The daily rank check: search the App Store for each followed keyword and
 * record the order the apps came back in.
 *
 * It rides on the ordinary sync, which runs every few minutes, and does its
 * work on the first pass of each day: a keyword that already has a complete
 * check today is skipped, so every later pass costs one query and no requests.
 * A keyword added during the day is simply one with no check yet, and is picked
 * up by the next pass rather than waiting for tomorrow.
 *
 * Search pages are the one thing this project reads that the App Store's
 * robots.txt asks crawlers not to (see `appstore/client.ts`). So the rules here
 * are about staying small and backing off early, more than about speed:
 *
 *   - once per keyword per day, and only for keywords somebody chose
 *   - a fixed number of pages, set by `KEYWORD_RANK_PAGES`
 *   - one request at a time through the client's shared spacing
 *   - a failed keyword is not retried for an hour
 *   - two failures in a row end the run, and nothing is tried again for an
 *     hour: a host that has started refusing is not asked forty more times
 *   - one check at a time, whoever started it: the daily pass and a check
 *     somebody asked for from the dashboard run in different processes, and
 *     two of them would be two requests a second
 */

/** How long a failed check, or a run that was stopped, waits before trying again. */
const RETRY_AFTER_MS = 60 * 60_000;

/**
 * How recent a check has to be for "check now" to leave it standing. Search
 * results do not reorder minute to minute, so a keyword read this recently is
 * not read again.
 */
export const RECHECK_FRESH_MS = 10 * 60_000;

/** Failures in a row that end a run. */
const MAX_CONSECUTIVE_FAILURES = 2;

/** `sync_state` key holding when a stopped run may next try. */
const BACKOFF_KEY = 'ranks:backoff';

/**
 * `sync_state` key a check holds while it is searching, as the time its claim
 * lapses.
 *
 * A lease, not a lock: it is renewed before every keyword and simply runs out
 * if the process holding it dies, so nothing has to notice a crash and clean up
 * after it. Long enough to cover one keyword at its slowest — every page of it
 * retried — and short enough that a killed check holds nobody up for long.
 */
const CLAIM_KEY = 'ranks:checking';
const CLAIM_MS = 5 * 60_000;

/** `sync_state` key holding the last day traffic was read for keywords. */
const AUTO_FOLLOW_KEY = 'ranks:autofollow';

export interface RankSyncOptions {
  /** Check every keyword again, whatever today already holds. */
  force?: boolean;
  /** Only the keywords on this own listing's list. */
  handle?: string;
  /**
   * With `force`, leave alone a keyword checked more recently than this. What
   * makes a second press of "check now" cost nothing: the answer to a search
   * made minutes ago is the one already held.
   */
  freshMs?: number;
  onProgress?: (message: string) => void;
  /** Called as each keyword finishes, with how far through the run that is. */
  onKeyword?: (progress: { done: number; total: number; keyword: string }) => void;
  /** Test seam: where a page of results comes from. */
  fetchPage?: (keyword: string, page: number) => Promise<string>;
  /** Test seam: the clock. */
  now?: () => Date;
}

export interface RankSyncResult {
  /** Keywords checked this run. */
  checked: number;
  /** Keywords whose check failed this run. */
  failed: number;
  /** Positions recorded across the keywords checked. */
  positions: number;
  /** Keywords added to a list this run without anyone asking. */
  followed: number;
  /** Why the run ended before the list did, when it did. */
  stopped: string | null;
}

interface Capture {
  organic: SearchResultApp[];
  ads: number;
  totalResults: number | null;
}

/**
 * Read a keyword's results, page by page, into one ordered list.
 *
 * Throws on anything that would make the list a guess. In particular an empty
 * first page is treated as a page we could not read, not as a keyword nobody
 * ranks for: App Store search is fuzzy enough that nonsense returns thousands
 * of apps, so "no cards" in practice means the markup moved — and recording it
 * as a result would show every followed app falling off the results at once.
 */
async function capture(
  keyword: string,
  pages: number,
  fetchPage: (keyword: string, page: number) => Promise<string>,
): Promise<Capture> {
  const organic: SearchResultApp[] = [];
  const seen = new Set<string>();
  let ads = 0;
  let totalResults: number | null = null;

  for (let page = 1; page <= pages; page += 1) {
    const parsed = parseSearchPage(await fetchPage(keyword, page));

    if (page === 1) {
      totalResults = parsed.totalResults;
      if (parsed.apps.length === 0 && parsed.totalResults !== 0) {
        throw new Error(
          'The search page came back without any results the parser recognises. ' +
            'The App Store page has probably changed.',
        );
      }
    }

    for (const app of parsed.apps) {
      if (app.sponsored) {
        ads += 1;
        continue;
      }
      // Results can shift by a place between two page requests, which shows up
      // as an app repeated across the boundary. Its first position stands.
      if (seen.has(app.handle)) continue;
      seen.add(app.handle);
      organic.push(app);
    }

    if (!parsed.hasNextPage || parsed.apps.length === 0) break;
  }

  return { organic, ads, totalResults };
}

/** Store one keyword's check for one day, replacing whatever the day held. */
function record(db: Db, keyword: RankKeyword, day: string, capturedAt: string, result: Capture): void {
  db.transaction(() => {
    db.prepare('DELETE FROM rank_positions WHERE keyword_id = ? AND day = ?').run(keyword.id, day);
    const insert = db.prepare(
      'INSERT INTO rank_positions (keyword_id, day, rank, app_id) VALUES (?, ?, ?, ?)',
    );
    result.organic.forEach((app, index) => {
      const appId = ensureApp(db, app.handle, {
        name: app.name,
        rating: app.rating,
        reviewCount: app.reviewCount,
      });
      insert.run(keyword.id, day, index + 1, appId);
    });
    db.prepare(
      `INSERT INTO rank_runs (keyword_id, day, captured_at, total_results, ranked, ads, complete, error)
       VALUES (?, ?, ?, ?, ?, ?, 1, NULL)
       ON CONFLICT(keyword_id, day) DO UPDATE SET
         captured_at   = excluded.captured_at,
         total_results = excluded.total_results,
         ranked        = excluded.ranked,
         ads           = excluded.ads,
         complete      = 1,
         error         = NULL`,
    ).run(keyword.id, day, capturedAt, result.totalResults, result.organic.length, result.ads);
  })();
}

/**
 * Note that today's check failed, without disturbing a result already held.
 *
 * A forced re-check that fails must not turn a good day into a bad one, so a
 * complete row is left exactly as it was.
 */
function recordFailure(db: Db, keyword: RankKeyword, day: string, at: string, message: string): void {
  db.prepare(
    `INSERT INTO rank_runs (keyword_id, day, captured_at, complete, error)
     VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(keyword_id, day) DO UPDATE SET
       captured_at = excluded.captured_at,
       error       = excluded.error
     WHERE rank_runs.complete = 0`,
  ).run(keyword.id, day, at, message.slice(0, 300));
}

/**
 * Check every followed keyword that has not been checked today.
 *
 * Never throws: rank tracking is an extra, and a search page that will not load
 * must not cost anyone their revenue sync. What went wrong is on each keyword's
 * row, where the dashboard shows it.
 */
export async function syncKeywordRanks(
  db: Db,
  options: RankSyncOptions = {},
): Promise<RankSyncResult> {
  const onProgress = options.onProgress ?? (() => {});
  const fetchPage = options.fetchPage ?? fetchSearchPage;
  const clock = options.now ?? (() => new Date());
  const result: RankSyncResult = { checked: 0, failed: 0, positions: 0, followed: 0, stopped: null };

  const pages = getConfig().runtime.keywordRankPages;
  if (pages === 0) return result;

  const started = clock();
  const day = rankDay(started);

  /*
   * The lists fill themselves before they are read: keyword files a deployment
   * ships, then each listing's top searches from its own traffic. Files are
   * looked at on every pass, which costs a directory read when nothing changed;
   * traffic once a day, since it is a scan and yesterday's answer barely moves.
   * Neither can fail the check — a list that did not grow is still a list.
   */
  try {
    const added = loadKeywordFiles({ db });
    if (readSyncState(db, AUTO_FOLLOW_KEY).syncedThrough !== day) {
      added.push(...autoFollowFromTraffic({ now: started, db }));
      writeSyncState(db, AUTO_FOLLOW_KEY, { syncedThrough: day });
    }
    for (const entry of added) {
      result.followed += entry.added.length;
      onProgress(`  rank: following ${entry.added.length} more keyword(s) for ${entry.handle}`);
    }
  } catch (cause) {
    onProgress(`  rank: could not extend the keyword lists — ${String(cause)}`);
  }

  const keywords = listKeywords(db, options.handle);
  if (keywords.length === 0) return result;

  if (!options.force) {
    const { syncedThrough: retryAt } = readSyncState(db, BACKOFF_KEY);
    if (retryAt && started.getTime() < new Date(retryAt).getTime()) return result;
  }

  const existing = db.prepare(
    'SELECT complete, captured_at FROM rank_runs WHERE keyword_id = ? AND day = ?',
  );
  const due = keywords.filter((keyword) => {
    const run = existing.get(keyword.id, day) as { complete: number; captured_at: string } | undefined;
    if (!run) return true;
    const age = started.getTime() - new Date(run.captured_at).getTime();
    if (options.force) return run.complete === 0 || age >= (options.freshMs ?? 0);
    if (run.complete === 1) return false;
    return age >= RETRY_AFTER_MS;
  });
  if (due.length === 0) return result;

  // Somebody else is searching. Forced or not, this run leaves them to it: a
  // daily pass finds its keywords still due on the next one, minutes away.
  const { syncedThrough: claimedUntil } = readSyncState(db, CLAIM_KEY);
  if (claimedUntil && started.getTime() < new Date(claimedUntil).getTime()) {
    result.stopped = 'Another rank check is already running, so this one left it to finish.';
    onProgress(`  rank: ${result.stopped}`);
    return result;
  }
  const claim = () =>
    writeSyncState(db, CLAIM_KEY, {
      syncedThrough: new Date(clock().getTime() + CLAIM_MS).toISOString(),
    });

  onProgress(`Checking App Store rank for ${due.length} keyword(s)...`);

  let failuresInARow = 0;
  let done = 0;
  for (const keyword of due) {
    claim();
    const at = clock().toISOString();
    try {
      const found = await capture(keyword.keyword, pages, fetchPage);
      record(db, keyword, day, at, found);
      result.checked += 1;
      result.positions += found.organic.length;
      failuresInARow = 0;
      onProgress(`  rank ("${keyword.keyword}"): ${found.organic.length} results`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      recordFailure(db, keyword, day, at, message);
      result.failed += 1;
      failuresInARow += 1;
      onProgress(`  rank ("${keyword.keyword}"): failed — ${message}`);

      if (failuresInARow >= MAX_CONSECUTIVE_FAILURES) {
        const retryAt = new Date(clock().getTime() + RETRY_AFTER_MS).toISOString();
        writeSyncState(db, BACKOFF_KEY, { syncedThrough: retryAt });
        result.stopped =
          `${failuresInARow} keyword checks failed in a row, so the rest were left for later. ` +
          `Last error: ${message}`;
        onProgress(`  rank: ${result.stopped}`);
        break;
      }
    }
    done += 1;
    options.onKeyword?.({ done, total: due.length, keyword: keyword.keyword });
  }

  writeSyncState(db, CLAIM_KEY, { syncedThrough: null });
  return result;
}
