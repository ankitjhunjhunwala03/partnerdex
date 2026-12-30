import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import {
  addRankKeywords,
  fetchKeywordDetail,
  fetchRankCheck,
  fetchRanks,
  fetchRankTraffic,
  followRankApp,
  removeRankKeyword,
  startRankCheck,
  unfollowRankApp,
  type KeywordDetail,
  type KeywordRanks as KeywordRow,
  type RankCheckJob,
  type RankedApp,
  type RankOverview,
  type SearchTraffic,
} from '../api';
import { downloadCsv } from '../csv';
import { formatCalendarDate, formatCount, formatDateTime } from '../format';
import { useSessionState } from '../hooks';
import { InfoTip } from './InfoTip';
import type { RankSeries } from './RankChart';
import '../ranks.css';

/**
 * Where each followed app sits in App Store search, keyword by keyword.
 *
 * The page is a grid — keywords down, apps across — because one search answers
 * the question for every app at once, and reading your own rank beside a
 * competitor's is most of what a rank is for. Each cell carries the position,
 * which way it has moved, and a line of where it has been.
 *
 * One of your own apps is read at a time, and each has its own keyword list.
 * Two of your own listings are two different products answering to two
 * different sets of searches, and a shared grid mostly shows where each does
 * not rank for the other's. So the page has an App control: the rows are that
 * app's keywords, and the columns are that app and whichever others are
 * followed by link.
 *
 * Two kinds of blank are kept apart throughout, because they mean opposite
 * things. "> 96" is a day that was checked and the app was not in the results
 * that were read. An ellipsis is a keyword that has not been checked yet. Only
 * the first is a fact about the app.
 */

const RankChart = lazy(() => import('./RankChart'));

/** What a rank is compared with. 0 is the check before the latest one. */
const COMPARISONS = [
  { days: 0, label: 'Previous check' },
  { days: 7, label: '7 days ago' },
  { days: 30, label: '30 days ago' },
] as const;

type Sort = 'keyword' | 'rank' | 'gain' | 'drop' | 'visits';

/**
 * Chart colours by followed app, in the order the apps are listed. The colour
 * belongs to the app, so a keyword where only two of five rank still draws each
 * in its own. Eight slots, which is as many lines as one plot can carry.
 */
const SERIES_COLORS = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
  'var(--series-6)',
  'var(--series-7)',
  'var(--series-8)',
];

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

/**
 * Which earlier check a comparison reads, as an index into `days`, or -1.
 *
 * The same rule the server applies to a keyword's results: the check before the
 * latest, or the latest one on or before N days back. "Or before" because a day
 * the sync did not run has no check, and the nearest older one stands in.
 *
 * A keyword followed for three days has no check from a week ago. Rather than
 * show no change at all for its first week — which reads as "nothing moved" —
 * the oldest check it has stands in, and `short` says so, so the date it was
 * really measured from is shown beside the figure.
 */
function baselineOf(days: string[], compareDays: number): { index: number; short: boolean } {
  if (days.length < 2) return { index: -1, short: false };
  if (compareDays <= 0) return { index: days.length - 2, short: false };
  const cutoff = addDays(days[days.length - 1]!, -compareDays);
  for (let index = days.length - 2; index >= 0; index -= 1) {
    if (days[index]! <= cutoff) return { index, short: false };
  }
  return { index: 0, short: true };
}

type MoveKind = 'up' | 'down' | 'same' | 'entered' | 'dropped' | 'none';

interface Movement {
  /** False until the keyword has a complete check. */
  checked: boolean;
  rank: number | null;
  /** Undefined when there is no earlier check to compare with. */
  baseline: number | null | undefined;
  /** The day `baseline` was read on. */
  baselineDay?: string;
  /** The history is shorter than the comparison asked for; see `baselineOf`. */
  short?: boolean;
  kind: MoveKind;
  /** Places gained; negative is places lost. Zero unless both ranks are known. */
  delta: number;
}

function movementOf(keyword: KeywordRow, handle: string, compareDays: number): Movement {
  const ranks = keyword.ranks[handle] ?? [];
  if (keyword.days.length === 0) {
    return { checked: false, rank: null, baseline: undefined, kind: 'none', delta: 0 };
  }
  const rank = ranks[ranks.length - 1] ?? null;
  const { index: at, short } = baselineOf(keyword.days, compareDays);
  if (at < 0) return { checked: true, rank, baseline: undefined, kind: 'none', delta: 0 };

  const baseline = ranks[at] ?? null;
  const from = { checked: true, rank, baseline, baselineDay: keyword.days[at]!, short };
  if (rank !== null && baseline !== null) {
    const delta = baseline - rank;
    return { ...from, delta, kind: delta > 0 ? 'up' : delta < 0 ? 'down' : 'same' };
  }
  if (rank !== null) return { ...from, delta: 0, kind: 'entered' };
  if (baseline !== null) return { ...from, delta: 0, kind: 'dropped' };
  return { ...from, delta: 0, kind: 'none' };
}

/** How deep the latest check of a keyword read: what "not ranked" is short of. */
function limitOf(keyword: KeywordRow, depth: number): number {
  return keyword.lastRun?.complete && keyword.lastRun.ranked > 0 ? keyword.lastRun.ranked : depth;
}

/**
 * The direction of a move, in a symbol and a word as well as a colour.
 *
 * Up is good here even though the number got smaller, so the arrow follows the
 * position on the page — towards the top — and never the arithmetic.
 */
function Move({ movement }: { movement: Movement }) {
  switch (movement.kind) {
    case 'up':
      return (
        <span className="rank-move up" title={`Up ${movement.delta} from #${movement.baseline}`}>
          ▲{movement.delta}
        </span>
      );
    case 'down':
      return (
        <span className="rank-move down" title={`Down ${-movement.delta} from #${movement.baseline}`}>
          ▼{-movement.delta}
        </span>
      );
    case 'entered':
      return (
        <span className="rank-move up" title="Was not in the results before">
          new
        </span>
      );
    case 'dropped':
      return (
        <span className="rank-move down" title={`Was #${movement.baseline}`}>
          out
        </span>
      );
    case 'same':
      return (
        <span className="rank-move" title="No change">
          –
        </span>
      );
    default:
      // An empty slot, so a rank with nothing to compare against still lines
      // up with the ranks above and below it.
      return <span className="rank-move" />;
  }
}

/**
 * Where a rank has been, small enough to sit in a cell.
 *
 * Drawn upside down like the chart: higher on the page is a better position.
 * A day outside the results breaks the line, so a gap reads as a gap.
 */
function Sparkline({ ranks, limit }: { ranks: Array<number | null>; limit: number }) {
  const points = ranks.slice(-30);
  const known = points.filter((rank): rank is number => rank !== null);
  // Nothing to draw until there are two checks, and no row height held for it.
  if (points.length < 2 || known.length === 0) return null;

  const width = 64;
  const height = 18;
  const best = Math.min(...known);
  const worst = Math.max(...known, best + 1);
  // A line that never moved sits in the middle rather than on an edge.
  const y = (rank: number) =>
    known.every((value) => value === best)
      ? height / 2
      : 2 + ((rank - best) / (worst - best)) * (height - 4);
  const x = (index: number) => (index / (points.length - 1)) * (width - 4) + 2;

  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((rank, index) => {
    if (rank === null) {
      if (current.length > 0) segments.push(current.join(' '));
      current = [];
    } else {
      current.push(`${x(index).toFixed(1)},${y(rank).toFixed(1)}`);
    }
  });
  if (current.length > 0) segments.push(current.join(' '));

  const last = points[points.length - 1];
  return (
    <svg
      className="rank-spark"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={`Best #${best}, worst ${known.length < points.length ? `outside top ${limit}` : `#${Math.max(...known)}`} over ${points.length} checks`}
    >
      {segments.map((segment, index) =>
        segment.includes(' ') ? (
          <polyline key={index} points={segment} fill="none" />
        ) : (
          // One ranked day between two gaps has no length to draw as a line.
          <circle key={index} cx={segment.split(',')[0]} cy={segment.split(',')[1]} r="1.5" />
        ),
      )}
      {typeof last === 'number' ? (
        <circle className="rank-spark-end" cx={x(points.length - 1)} cy={y(last)} r="2" />
      ) : null}
    </svg>
  );
}

function RankCell({ keyword, handle, compare, depth }: {
  keyword: KeywordRow;
  handle: string;
  compare: number;
  depth: number;
}) {
  const movement = movementOf(keyword, handle, compare);
  if (!movement.checked) {
    return (
      <td className="rank-cell rank-pending" title="Not checked yet">
        …
      </td>
    );
  }
  const limit = limitOf(keyword, depth);
  return (
    <td className="rank-cell">
      <span className="rank-cell-line">
        {movement.rank === null ? (
          <span className="rank-figure rank-out" title={`Not in the first ${limit} results`}>
            &gt;{limit}
          </span>
        ) : (
          <span className="rank-figure">#{movement.rank}</span>
        )}
        <Move movement={movement} />
      </span>
      <Sparkline ranks={keyword.ranks[handle] ?? []} limit={limit} />
    </td>
  );
}

/**
 * The chosen app's row, spelled out: where it is, how far it moved, where it
 * was, and the line of where it has been — a column each.
 *
 * The compact cell above is right for an app being glanced at beside yours.
 * For the app the page is about, "which way is each keyword going" is the
 * question, so the change is its own column to read down rather than a mark
 * beside the rank.
 */
function LeadCells({ keyword, handle, compare, depth }: {
  keyword: KeywordRow;
  handle: string;
  compare: number;
  depth: number;
}) {
  const movement = movementOf(keyword, handle, compare);
  if (!movement.checked) {
    return (
      <>
        <td className="rank-pending" title="Not checked yet">
          …
        </td>
        <td className="muted-cell">—</td>
        <td className="muted-cell">—</td>
        <td />
      </>
    );
  }
  const limit = limitOf(keyword, depth);
  const compared = movement.baseline !== undefined;
  return (
    <>
      <td>
        {movement.rank === null ? (
          <span className="rank-figure rank-out" title={`Not in the first ${limit} results`}>
            &gt;{limit}
          </span>
        ) : (
          <span className="rank-figure">#{movement.rank}</span>
        )}
      </td>
      <td className="rank-change">
        {!compared ? null : movement.kind === 'none' ? (
          // Outside the results then and now: checked, and nothing to report.
          <span className="rank-move" title="Not in the results on either day">
            –
          </span>
        ) : (
          <Move movement={movement} />
        )}
      </td>
      <td className="rank-was">
        {/* Empty until there is a second check: a dash here would sit beside the
            dash that means "no change" and read the same. */}
        {!compared ? null : (
          <>
            {movement.baseline === null ? `>${limit}` : `#${movement.baseline}`}
            {movement.short && movement.baselineDay ? (
              // Not the comparison that was asked for, so say which day it is.
              <span className="rank-was-day"> on {formatDay(movement.baselineDay)}</span>
            ) : null}
          </>
        )}
      </td>
      <td>
        <Sparkline ranks={keyword.ranks[handle] ?? []} limit={limit} />
      </td>
    </>
  );
}

/** A check's day, short: "27 Dec". */
function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/* ------------------------------------------------------------ one keyword */

const FIRST_RESULTS = 20;

function KeywordPanel({
  keyword,
  overview,
  apps,
  listing,
  compare,
  columns,
  onChanged,
}: {
  keyword: KeywordRow;
  overview: RankOverview;
  /** The apps on show: the chosen own app, and those followed by link. */
  apps: RankedApp[];
  /** The own app whose keyword list this row is on, when there is one. */
  listing: RankedApp | null;
  compare: number;
  columns: number;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<KeywordDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // Re-read when a check lands, not only when the keyword or comparison changes.
  const latest = keyword.days[keyword.days.length - 1] ?? '';
  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchKeywordDetail(keyword.id, compare)
      .then((result) => {
        if (!cancelled) setDetail(result);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, [keyword.id, compare, latest, overview.apps.length]);

  // Coloured by the app's place among everything followed, not among what is
  // on show, so switching apps never repaints the ones that stay.
  const series: RankSeries[] = apps
    .map((app) => ({ app, index: overview.apps.findIndex((entry) => entry.handle === app.handle) }))
    .filter(({ index }) => index >= 0 && index < SERIES_COLORS.length)
    .map(({ app, index }) => ({
      key: app.handle,
      name: app.name,
      color: SERIES_COLORS[index]!,
      ranks: keyword.ranks[app.handle] ?? [],
    }));
  const limit = limitOf(keyword, overview.depth);

  const follow = async (handle: string) => {
    setBusy(handle);
    setError(null);
    try {
      await followRankApp(`https://apps.shopify.com/${handle}`);
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy('stop');
    setError(null);
    try {
      await removeRankKeyword(keyword.id, listing?.handle);
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
      setBusy(null);
    }
  };

  const results = detail?.results ?? [];
  const shown = showAll ? results : results.slice(0, FIRST_RESULTS);

  return (
    <tr className="rank-panel-row">
      <td colSpan={columns}>
        <div className="rank-panel">
          {keyword.days.length >= 2 ? (
            <>
              <ul className="rank-legend">
                {series.map((item) => (
                  <li key={item.key}>
                    <span className="legend-swatch" style={{ background: item.color }} />
                    {item.name}
                  </li>
                ))}
              </ul>
              <Suspense fallback={<div className="plot" style={{ height: 220 }} />}>
                <RankChart days={keyword.days} series={series} depth={limit} />
              </Suspense>
              <p className="rank-note">
                First place is at the top. A break in a line is a day the app was not in the first{' '}
                {limit} results.
                {series.length < apps.length
                  ? ` Only the first ${SERIES_COLORS.length} followed apps are drawn.`
                  : ''}
              </p>
            </>
          ) : keyword.days.length === 1 ? (
            <p className="rank-note">The chart starts with the second daily check.</p>
          ) : null}

          {error ? <p className="channel-status bad">{error}</p> : null}

          {detail?.run ? (
            <>
              <h3 className="rank-panel-title">
                Results on {formatCalendarDate(detail.run.day)}
                <span className="rank-panel-sub">
                  {detail.run.totalResults !== null
                    ? `${formatCount(detail.run.totalResults)} apps match · `
                    : ''}
                  first {detail.run.ranked} read ·{' '}
                  {detail.baselineDay
                    ? `change since ${formatCalendarDate(detail.baselineDay)}`
                    : 'no earlier check to compare with yet'}
                </span>
              </h3>
              <table className="rank-results">
                <thead>
                  <tr>
                    <th scope="col">Rank</th>
                    <th scope="col">Change</th>
                    <th scope="col">App</th>
                    <th scope="col">Rating</th>
                    <th scope="col">
                      <span className="sr-only">Follow</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((result) => {
                    const movement: Movement = !detail.baselineDay
                      ? { checked: true, rank: result.rank, baseline: undefined, kind: 'none', delta: 0 }
                      : result.baseline === null
                        ? { checked: true, rank: result.rank, baseline: null, kind: 'entered', delta: 0 }
                        : {
                            checked: true,
                            rank: result.rank,
                            baseline: result.baseline,
                            delta: result.baseline - result.rank,
                            kind:
                              result.baseline > result.rank
                                ? 'up'
                                : result.baseline < result.rank
                                  ? 'down'
                                  : 'same',
                          };
                    return (
                      <tr key={result.handle} className={result.followed ? 'rank-followed' : undefined}>
                        <td className="rank-results-rank">#{result.rank}</td>
                        <td>
                          <Move movement={movement} />
                        </td>
                        <td className="rank-results-app">
                          <a href={`https://apps.shopify.com/${result.handle}`} target="_blank" rel="noreferrer">
                            {result.name}
                          </a>
                          {result.own ? <span className="pill rank-pill">Yours</span> : null}
                          {result.followed && !result.own ? (
                            <span className="pill rank-pill">Followed</span>
                          ) : null}
                        </td>
                        <td>
                          {result.rating !== null
                            ? `${result.rating.toFixed(1)}${
                                result.reviewCount !== null ? ` (${formatCount(result.reviewCount)})` : ''
                              }`
                            : '—'}
                        </td>
                        <td>
                          {result.followed ? null : (
                            <button
                              type="button"
                              className="link-button"
                              disabled={busy !== null}
                              onClick={() => follow(result.handle)}
                            >
                              {busy === result.handle ? 'Following…' : 'Follow'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {results.length > FIRST_RESULTS ? (
                <button type="button" className="link-button" onClick={() => setShowAll((value) => !value)}>
                  {showAll ? `Show the top ${FIRST_RESULTS}` : `Show all ${results.length}`}
                </button>
              ) : null}
            </>
          ) : detail ? (
            <p className="rank-note">
              {keyword.lastRun?.error
                ? `The last check failed: ${keyword.lastRun.error}`
                : 'Not checked yet. The next sync searches for it.'}
            </p>
          ) : !error ? (
            <p className="rank-note">Loading results…</p>
          ) : null}

          <div className="rank-panel-actions">
            <a
              className="link-button"
              href={`https://apps.shopify.com/search?q=${encodeURIComponent(keyword.keyword)}`}
              target="_blank"
              rel="noreferrer"
            >
              Open this search on the App Store
            </a>
            {confirming ? (
              <>
                <span className="rank-note">
                  {listing && overview.apps.filter((app) => app.own).length > 1
                    ? `Takes it off ${listing.name}’s list only. `
                    : ''}
                  Its history is kept, it is not added back automatically, and following it
                  again continues it.
                </span>
                <button type="button" className="quiet-button" onClick={stop} disabled={busy !== null}>
                  {busy === 'stop' ? 'Stopping…' : 'Stop following'}
                </button>
                <button type="button" className="quiet-button" onClick={() => setConfirming(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className="quiet-button" onClick={() => setConfirming(true)}>
                Stop following this keyword
              </button>
            )}
          </div>
        </div>
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------- the lists */

function FollowedApps({ apps, onChanged }: { apps: RankedApp[]; onChanged: () => void }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy('add');
    setError(null);
    try {
      await followRankApp(url);
      setUrl('');
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (handle: string) => {
    setBusy(handle);
    setError(null);
    try {
      await unfollowRankApp(handle);
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className="card full channel-form" onSubmit={add}>
      <h2 className="card-label">
        Apps followed
        <InfoTip label="Apps followed">
          Every app here is ranked on every keyword. Your own listings come from the App listings
          page and are always followed. Add any other app by its App Store link — its history goes
          back to when each keyword was first checked, not to when you added it.
        </InfoTip>
      </h2>

      {apps.length > 0 ? (
        <ul className="rank-apps">
          {apps.map((app, index) => (
            <li key={app.handle}>
              <span
                className="legend-swatch"
                style={{ background: SERIES_COLORS[index] ?? 'var(--border)' }}
              />
              <a href={app.url} target="_blank" rel="noreferrer">
                {app.name}
              </a>
              {app.own ? (
                <span className="pill rank-pill">Yours</span>
              ) : (
                <button
                  type="button"
                  className="link-button"
                  disabled={busy !== null}
                  onClick={() => remove(app.handle)}
                >
                  {busy === app.handle ? 'Removing…' : 'Remove'}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="card-subtitle">
          No apps yet. Map your own on the <a href="#/listings">App listings</a> page, or paste any
          App Store link below.
        </p>
      )}

      <div className="field-row">
        <div className="control control-grow">
          <label htmlFor="rank-app-url">App Store link</label>
          <input
            id="rank-app-url"
            type="text"
            placeholder="https://apps.shopify.com/another-app"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </div>
        <button type="submit" className="primary" disabled={busy !== null}>
          {busy === 'add' ? 'Following…' : 'Follow app'}
        </button>
      </div>
      {error ? <p className="channel-status bad">{error}</p> : null}
    </form>
  );
}

const FIRST_SUGGESTIONS = 12;

function AddKeywords({
  traffic,
  listing,
  several,
  autoFollow,
  onChanged,
}: {
  traffic: SearchTraffic | null;
  /** The own app whose list is being added to, and whose traffic was read. */
  listing: RankedApp | null;
  /** More than one own app, so it is worth saying whose list this is. */
  several: boolean;
  /** How many top searches from traffic are followed without asking. */
  autoFollow: number;
  onChanged: () => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const add = async (keywords: string | string[], source: 'manual' | 'traffic', marker: string) => {
    setBusy(marker);
    setError(null);
    setNote(null);
    try {
      const result = await addRankKeywords(keywords, source, listing?.handle);
      const parts = [`Following ${result.added.length} new keyword${result.added.length === 1 ? '' : 's'}`];
      if (result.existing.length > 0) parts.push(`${result.existing.length} already followed`);
      setNote(`${parts.join('; ')}. New ones are searched by the next sync.`);
      if (source === 'manual') setText('');
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const suggestions = traffic?.suggestions ?? [];
  const shown = showAll ? suggestions : suggestions.slice(0, FIRST_SUGGESTIONS);

  return (
    <form
      className="card full channel-form"
      onSubmit={(event) => {
        event.preventDefault();
        void add(text, 'manual', 'manual');
      }}
    >
      <h2 className="card-label">
        {several && listing ? `Add keywords for ${listing.name}` : 'Add keywords'}
      </h2>
      <p className="card-subtitle">
        What a merchant would type into App Store search. One per line, or separated by commas.
        {several ? ' Each app has its own list; switch apps above to add to another.' : ''}
      </p>
      {autoFollow > 0 && traffic?.measured && listing ? (
        // Said here because it is why keywords nobody typed turn up in the list.
        <p className="card-subtitle">
          The {autoFollow} searches that bring the most merchants to this listing are followed
          automatically, once a day. One you stop following is not added back.
        </p>
      ) : null}

      <div className="field-row">
        <div className="control control-grow">
          <label htmlFor="rank-keywords">Keywords</label>
          <textarea
            id="rank-keywords"
            className="rank-textarea"
            rows={4}
            placeholder={'free shipping bar\nvolume discount'}
            value={text}
            onChange={(event) => setText(event.target.value)}
            spellCheck={false}
          />
        </div>
        <button type="submit" className="primary" disabled={busy !== null || text.trim() === ''}>
          {busy === 'manual' ? 'Adding…' : 'Follow keywords'}
        </button>
      </div>

      {error ? <p className="channel-status bad">{error}</p> : null}
      {note ? <p className="channel-status good">{note}</p> : null}

      {suggestions.length > 0 ? (
        <div className="rank-suggest">
          <h3 className="rank-panel-title">
            {listing ? `More searches that led to ${listing.name}` : 'From your listing traffic'}
            <InfoTip label="From your listing traffic">
              What merchants searched for on the App Store before opening{' '}
              {listing ? 'this listing' : 'one of your listings'} in the last {traffic?.days} days,
              with how many visits each brought. Following one adds it to this list. These are searches
              you are already found for; a keyword you do not rank for sends nobody and will not
              appear here, so add those by hand.
            </InfoTip>
          </h3>
          <ul className="rank-chips">
            {shown.map((entry) => (
              <li key={entry.keyword}>
                <button
                  type="button"
                  className="rank-chip"
                  disabled={busy !== null}
                  title={`Follow “${entry.keyword}”`}
                  onClick={() => add([entry.keyword], 'traffic', entry.keyword)}
                >
                  <span>{entry.keyword}</span>
                  <span className="rank-chip-count">{formatCount(entry.visits)}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="rank-panel-actions">
            <button
              type="button"
              className="quiet-button"
              disabled={busy !== null}
              onClick={() => add(shown.map((entry) => entry.keyword), 'traffic', 'all')}
            >
              {busy === 'all' ? 'Adding…' : `Follow these ${shown.length}`}
            </button>
            {suggestions.length > FIRST_SUGGESTIONS ? (
              <button type="button" className="link-button" onClick={() => setShowAll((value) => !value)}>
                {showAll ? `Show the top ${FIRST_SUGGESTIONS}` : `Show ${suggestions.length}`}
              </button>
            ) : null}
          </div>
        </div>
      ) : traffic && !traffic.measured ? (
        <p className="footnote">
          Connect BigQuery to see the searches that already bring merchants to your listings here.
        </p>
      ) : null}
    </form>
  );
}

/* ----------------------------------------------------------------- page */

/** How a finished "check now" went, in a line, and whether that is good news. */
function checkOutcome(job: RankCheckJob): { text: string; bad: boolean } {
  if (job.error) return { text: `The check did not finish: ${job.error}`, bad: true };
  const result = job.result;
  if (!result) return { text: 'The check ended without a result.', bad: true };
  if (result.checked === 0 && result.failed === 0) {
    return result.stopped
      ? { text: result.stopped, bad: true }
      : {
          text: 'Every keyword here was checked moments ago, so nothing was searched again.',
          bad: false,
        };
  }
  const parts = [`Searched ${result.checked} keyword${result.checked === 1 ? '' : 's'} again just now`];
  if (result.failed > 0) parts.push(`${result.failed} failed`);
  return {
    text: `${parts.join(' · ')}.${result.stopped ? ` ${result.stopped}` : ''}`,
    bad: result.failed > 0 || Boolean(result.stopped),
  };
}

export function KeywordRanks() {
  const [overview, setOverview] = useState<RankOverview | null>(null);
  const [traffic, setTraffic] = useState<SearchTraffic | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [compare, setCompare] = useState<number>(7);
  const [sort, setSort] = useState<Sort>('rank');
  // Which of your own apps is on show. Kept for the tab, so opening another
  // report and coming back does not switch apps underneath the reader.
  const [view, setView] = useSessionState('keyword-ranks', { app: '' });
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  // Bumped when the keyword list changes, which changes what traffic suggests.
  const [edits, setEdits] = useState(0);
  // The check started by the button: its progress, and whether this page has
  // watched one run — a check somebody finished yesterday is not news here.
  const [check, setCheck] = useState<RankCheckJob | null>(null);
  const [watching, setWatching] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchRanks()
      .then((result) => {
        setOverview(result);
        setError(null);
      })
      .catch((cause: Error) => setError(cause.message));
  }, []);
  const changed = useCallback(() => {
    load();
    setEdits((count) => count + 1);
  }, [load]);

  // One may already be running: started in another tab, or before a reload.
  useEffect(() => {
    fetchRankCheck()
      .then((job) => {
        setCheck(job);
        if (job.running) setWatching(true);
      })
      .catch(() => {});
  }, []);

  const checking = check?.running ?? false;
  useEffect(() => {
    if (!checking) return undefined;
    const timer = window.setInterval(() => {
      fetchRankCheck()
        .then(setCheck)
        .catch(() => {});
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [checking]);

  /*
   * The grid is read on arrival, again every few keywords while a check runs so
   * the ranks fill in as they land, and once more when it ends.
   */
  const checkStep = checking ? Math.floor((check?.done ?? 0) / 5) : -1;
  useEffect(load, [load, checkStep]);

  const followed = overview?.apps ?? [];
  const own = followed.filter((app) => app.own);
  const chosen = own.find((app) => app.handle === view.app) ?? own[0] ?? null;
  /*
   * With one own app, or none, everything followed is a column as before. With
   * several, the chosen one leads and the others drop out; apps followed by
   * link stay, since they are who the chosen app is being read against.
   */
  const apps = own.length > 1 && chosen ? [chosen, ...followed.filter((app) => !app.own)] : followed;
  const focusApp = apps[0] ?? null;
  // The chosen app's own keyword list. A keyword assigned to no app is on all.
  const chosenHandle = chosen?.handle ?? null;
  const listed = useMemo(
    () =>
      (overview?.keywords ?? []).filter(
        (keyword) =>
          chosenHandle === null || keyword.apps.length === 0 || keyword.apps.includes(chosenHandle),
      ),
    [overview, chosenHandle],
  );

  /*
   * Visits are read for the chosen listing, not across all of them: a search
   * that brings merchants to one app says nothing about the other. The grid
   * does not wait on this, and reads fine without it.
   */
  const loaded = overview !== null;
  const trafficFor = chosen?.handle ?? '';
  useEffect(() => {
    if (!loaded) return undefined;
    let cancelled = false;
    fetchRankTraffic(trafficFor || undefined)
      .then((result) => {
        if (!cancelled) setTraffic(result);
      })
      .catch(() => {
        if (!cancelled) setTraffic(null);
      });
    return () => {
      cancelled = true;
    };
  }, [loaded, trafficFor, edits]);

  /*
   * A keyword with no check today is one the next sync will search for, so the
   * page looks again until that has happened rather than asking for a reload.
   */
  const waiting = overview
    ? overview.depth > 0 &&
      listed.filter(
        (keyword) => !keyword.lastRun || keyword.lastRun.day !== overview.today,
      ).length
    : 0;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(load, 30_000);
    return () => window.clearInterval(timer);
  }, [waiting, load]);

  const rows = useMemo(() => {
    if (!overview) return [];
    const term = search.trim().toLowerCase();
    const list = listed.filter((keyword) => term === '' || keyword.keyword.includes(term));
    const handle = focusApp?.handle ?? '';
    const move = (keyword: KeywordRow) => movementOf(keyword, handle, compare);
    // Places moved, with entering and leaving the results as the largest moves.
    const score = (keyword: KeywordRow) => {
      const movement = move(keyword);
      if (movement.kind === 'entered') return 1000;
      if (movement.kind === 'dropped') return -1000;
      return movement.delta;
    };
    const rank = (keyword: KeywordRow) => move(keyword).rank ?? Number.POSITIVE_INFINITY;
    const byName = (a: KeywordRow, b: KeywordRow) => a.keyword.localeCompare(b.keyword);

    return [...list].sort((a, b) => {
      switch (sort) {
        case 'rank':
          return rank(a) - rank(b) || byName(a, b);
        case 'gain':
          return score(b) - score(a) || byName(a, b);
        case 'drop':
          return score(a) - score(b) || byName(a, b);
        case 'visits':
          return (traffic?.visits[b.keyword] ?? 0) - (traffic?.visits[a.keyword] ?? 0) || byName(a, b);
        default:
          return byName(a, b);
      }
    });
  }, [overview, listed, search, sort, compare, focusApp, traffic]);

  if (error && !overview) {
    return (
      <div className="notice error">
        <h2>Could not load keyword ranks</h2>
        <p>{error}</p>
      </div>
    );
  }
  if (!overview) return <div className="skeleton">Loading keyword ranks…</div>;

  const showVisits = Boolean(traffic?.measured);
  // The chosen app is spelled out over four columns; the rest take one each.
  const [lead, ...others] = apps;
  const columns = 1 + (showVisits ? 1 : 0) + (lead ? 4 : 0) + others.length;
  // Until some keyword has two checks there is no change to show anywhere.
  const comparable = listed.some((keyword) => keyword.days.length >= 2);
  const comparison = COMPARISONS.find((entry) => entry.days === compare) ?? COMPARISONS[0];
  const lastChecked = listed
    .map((keyword) => keyword.lastRun)
    .filter((run): run is NonNullable<typeof run> => Boolean(run?.complete))
    .map((run) => run.capturedAt)
    .sort()
    .pop();
  const failing = listed.filter((keyword) => keyword.lastRun && !keyword.lastRun.complete).length;

  const checkNow = async () => {
    setCheckError(null);
    setWatching(true);
    try {
      setCheck(await startRankCheck(chosen?.handle));
    } catch (cause) {
      setCheckError((cause as Error).message);
      // Refused because one is already running: follow that one instead.
      fetchRankCheck()
        .then((job) => {
          setCheck(job);
          if (job.running) setCheckError(null);
        })
        .catch(() => {});
    }
  };
  const outcome = watching && check && !check.running && check.finishedAt ? checkOutcome(check) : null;

  const saveCsv = () => {
    const header = ['Keyword', ...(showVisits ? [`Visits (${traffic?.days} days)`] : [])];
    for (const app of apps) {
      header.push(`${app.name} rank`, `${app.name} change`, `${app.name} was`, `${app.name} compared with`);
    }
    downloadCsv(
      [
        header,
        ...rows.map((keyword) => {
          const line = [keyword.keyword, ...(showVisits ? [String(traffic?.visits[keyword.keyword] ?? 0)] : [])];
          for (const app of apps) {
            const movement = movementOf(keyword, app.handle, compare);
            line.push(
              !movement.checked
                ? ''
                : movement.rank === null
                  ? `>${limitOf(keyword, overview.depth)}`
                  : String(movement.rank),
              movement.kind === 'up' || movement.kind === 'down'
                ? String(movement.delta)
                : movement.kind === 'entered'
                  ? 'new'
                  : movement.kind === 'dropped'
                    ? 'out'
                    : movement.kind === 'same'
                      ? '0'
                      : '',
              movement.baseline === undefined
                ? ''
                : movement.baseline === null
                  ? `>${limitOf(keyword, overview.depth)}`
                  : String(movement.baseline),
              movement.baselineDay ?? '',
            );
          }
          return line;
        }),
      ],
      `keyword-ranks-${focusApp ? `${focusApp.handle}-` : ''}${overview.today}.csv`,
    );
  };

  return (
    <>
      {overview.depth === 0 ? (
        <div className="notice">
          <h2>Rank tracking is switched off</h2>
          <p>
            <code>KEYWORD_RANK_PAGES</code> is set to 0, so no searches are made. What was recorded
            before is still shown.
          </p>
        </div>
      ) : null}

      {/* With several apps the card stays even when this one's list is empty:
          it holds the control that switches to an app whose list is not. */}
      {overview.keywords.length === 0 && own.length <= 1 ? (
        <div className="notice">
          <h2>No keywords followed yet</h2>
          <p>
            Add the searches you want to be found for below. Each one is searched on the App Store
            once a day, and the position of every app you follow is recorded from the first{' '}
            {overview.depth} results.
          </p>
        </div>
      ) : (
        <div className="card full">
          <div className="card-head">
            <span className="card-label">
              Rank by keyword
              <InfoTip label="Rank by keyword">
                Each followed app’s position in App Store search for each keyword, ads left out,
                read once a day — and again whenever you press Check ranks now, which replaces
                the day’s reading — from the first {overview.depth} results as a signed-out
                visitor sees them. The arrow is the change against the comparison chosen here, and the
                line is the last 30 checks with first place at the top. “&gt;{overview.depth}”
                means checked and not in those results; “…” means not checked yet.
              </InfoTip>
            </span>
            <span className="card-subtitle">
              {lastChecked ? `Last checked ${formatDateTime(lastChecked)}` : 'No check has finished yet'}
              {waiting ? ` · ${waiting} waiting for the next sync` : ''}
              {failing ? ` · ${failing} failed` : ''}
            </span>
          </div>

          <div className="controls rank-tools">
            {own.length > 1 ? (
              <div className="control">
                <label htmlFor="rank-app">App</label>
                <select
                  id="rank-app"
                  value={chosen?.handle ?? ''}
                  onChange={(event) => setView({ app: event.target.value })}
                >
                  {own.map((app) => (
                    <option key={app.handle} value={app.handle}>
                      {app.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <div className="control control-search">
              <label htmlFor="rank-search">Search</label>
              <input
                id="rank-search"
                type="search"
                placeholder="Keyword"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="control">
              <label htmlFor="rank-compare">Compare with</label>
              <select
                id="rank-compare"
                value={compare}
                onChange={(event) => setCompare(Number(event.target.value))}
              >
                {COMPARISONS.map((entry) => (
                  <option key={entry.days} value={entry.days}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="control">
              <label htmlFor="rank-sort">Order by</label>
              <select id="rank-sort" value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
                <option value="rank">Best rank</option>
                <option value="gain">Biggest gain</option>
                <option value="drop">Biggest drop</option>
                {showVisits ? <option value="visits">Most visits</option> : null}
                <option value="keyword">Keyword</option>
              </select>
            </div>
            <div className="segment-actions">
              {overview.depth > 0 && listed.length > 0 ? (
                <button
                  type="button"
                  className="quiet-button"
                  disabled={checking}
                  onClick={checkNow}
                  title={
                    `Search the App Store again now for ${
                      chosen && own.length > 1 ? `${chosen.name}’s` : 'these'
                    } ${listed.length} keyword${listed.length === 1 ? '' : 's'}. ` +
                    'Replaces today’s reading; takes a few seconds a keyword.'
                  }
                >
                  {!checking
                    ? 'Check ranks now'
                    : check && check.total > 0
                      ? `Checking… ${check.done} of ${check.total}`
                      : 'Checking…'}
                </button>
              ) : null}
              <button type="button" className="quiet-button" disabled={rows.length === 0} onClick={saveCsv}>
                Download CSV
              </button>
            </div>
          </div>

          {checkError && !checking ? (
            <p className="channel-status bad" role="status">
              {checkError}
            </p>
          ) : outcome ? (
            <p className={outcome.bad ? 'channel-status bad' : 'channel-status good'} role="status">
              {outcome.text}
            </p>
          ) : null}

          {apps.length === 0 ? (
            <p className="acquisition-empty">
              No apps are followed yet, so there is nobody to rank. Add one below.
            </p>
          ) : listed.length === 0 ? (
            <p className="acquisition-empty">
              No keywords on {chosen ? `${chosen.name}’s` : 'the'} list yet. Add some below.
            </p>
          ) : rows.length === 0 ? (
            <p className="acquisition-empty">No keyword matches “{search}”.</p>
          ) : (
            <div className="table-wrap">
              {!comparable ? (
                <p className="segment-legend rank-legend-note">
                  Each keyword has one check so far. Changes appear from the second daily check.
                </p>
              ) : null}
              {/* One or two apps is a few narrow columns: kept beside the
                  keywords they belong to rather than spread across the card. */}
              <table className={apps.length <= 2 ? 'rank-table rank-table-narrow' : 'rank-table'}>
                <thead>
                  <tr>
                    <th scope="col">Keyword</th>
                    {showVisits ? (
                      <th scope="col">
                        Visits
                        <InfoTip label="Visits">
                          Listing views in the last {traffic?.days} days from merchants who
                          searched this on the App Store before opening{' '}
                          {chosen ? `${chosen.name}’s listing` : 'one of your listings'}.
                        </InfoTip>
                      </th>
                    ) : null}
                    {lead ? (
                      <>
                        <th scope="col" title={lead.handle}>
                          {apps.length > 1 ? `${lead.name} rank` : 'Rank'}
                        </th>
                        <th scope="col">
                          Change
                          <InfoTip label="Change">
                            Places gained or lost on this keyword against the comparison chosen
                            above. “new” means it was not in the results then; “out” means it has
                            left them. Up is towards first place.
                          </InfoTip>
                        </th>
                        <th scope="col">
                          {compare === 0 ? 'Before' : comparison.label}
                          <InfoTip label="Earlier rank">
                            The rank the change is measured from. When a keyword has not been
                            followed that long, its oldest check is used and the date is shown.
                          </InfoTip>
                        </th>
                        <th scope="col">Trend</th>
                      </>
                    ) : null}
                    {others.map((app) => (
                      <th key={app.handle} scope="col" title={app.handle}>
                        {app.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr className="rank-summary">
                    <th scope="row">
                      Moved since {comparison.label.toLowerCase()}
                      <InfoTip label="Moved">
                        How many of the keywords shown each app went up and down on, against the
                        comparison chosen. Entering the results counts as up, leaving them as down.
                      </InfoTip>
                    </th>
                    {showVisits ? <td /> : null}
                    {apps.map((app, index) => {
                      const moves = rows.map((keyword) => movementOf(keyword, app.handle, compare).kind);
                      const up = moves.filter((kind) => kind === 'up' || kind === 'entered').length;
                      const down = moves.filter((kind) => kind === 'down' || kind === 'dropped').length;
                      const tally = (
                        <span className="rank-cell-line">
                          <span className="rank-move up" title={`${up} keywords up`}>
                            ▲{up}
                          </span>
                          <span className="rank-move down" title={`${down} keywords down`}>
                            ▼{down}
                          </span>
                        </span>
                      );
                      // Under the chosen app's Change column, which it totals.
                      return index === 0 ? (
                        <Fragment key={app.handle}>
                          <td />
                          <td className="rank-change">{tally}</td>
                          <td />
                          <td />
                        </Fragment>
                      ) : (
                        <td key={app.handle} className="rank-cell">
                          {tally}
                        </td>
                      );
                    })}
                  </tr>
                  {rows.map((keyword) => {
                    const expanded = open === keyword.id;
                    const failed = keyword.lastRun && !keyword.lastRun.complete;
                    const latest = keyword.days[keyword.days.length - 1];
                    return (
                      <Fragment key={keyword.id}>
                        <tr className={expanded ? 'rank-row rank-row-open' : 'rank-row'}>
                          <th scope="row">
                            <button
                              type="button"
                              className="rank-keyword"
                              aria-expanded={expanded}
                              onClick={() => setOpen(expanded ? null : keyword.id)}
                            >
                              <span className="rank-caret" aria-hidden="true">
                                {expanded ? '▾' : '▸'}
                              </span>
                              {keyword.keyword}
                            </button>
                            {failed ? (
                              <span className="rank-status bad">Check failed: {keyword.lastRun!.error}</span>
                            ) : !latest ? (
                              <span className="rank-status">Waiting for the next sync</span>
                            ) : latest !== overview.today && !waiting ? (
                              <span className="rank-status">Last checked {formatCalendarDate(latest)}</span>
                            ) : null}
                          </th>
                          {showVisits ? (
                            <td className={traffic?.visits[keyword.keyword] ? undefined : 'muted-cell'}>
                              {formatCount(traffic?.visits[keyword.keyword] ?? 0)}
                            </td>
                          ) : null}
                          {lead ? (
                            <LeadCells
                              keyword={keyword}
                              handle={lead.handle}
                              compare={compare}
                              depth={overview.depth}
                            />
                          ) : null}
                          {others.map((app) => (
                            <RankCell
                              key={app.handle}
                              keyword={keyword}
                              handle={app.handle}
                              compare={compare}
                              depth={overview.depth}
                            />
                          ))}
                        </tr>
                        {expanded ? (
                          <KeywordPanel
                            keyword={keyword}
                            overview={overview}
                            apps={apps}
                            listing={chosen}
                            compare={compare}
                            columns={columns}
                            onChanged={changed}
                          />
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <AddKeywords
        traffic={traffic}
        listing={chosen}
        several={own.length > 1}
        autoFollow={overview.autoFollow}
        onChanged={changed}
      />
      <FollowedApps apps={followed} onChanged={changed} />
    </>
  );
}
