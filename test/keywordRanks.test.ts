import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, it } from 'node:test';
import { getDb } from '../src/db/index.js';
import { searchPageUrl } from '../src/appstore/client.js';
import { removeListing, setListing } from '../src/appstore/listings.js';
import { parseSearchPage } from '../src/appstore/searchParse.js';
import {
  addKeywords,
  autoFollowFromTraffic,
  baselineDayOf,
  keywordDetail,
  listKeywords,
  listTrackedApps,
  loadKeywordFiles,
  MAX_ACTIVE_KEYWORDS,
  RankError,
  rankOverview,
  removeKeyword,
  searchTraffic,
  trackApp,
  untrackApp,
} from '../src/ranks/store.js';
import { RECHECK_FRESH_MS, syncKeywordRanks } from '../src/ranks/sync.js';
import { createApp } from '../src/server/index.js';
import {
  awaitRankCheck,
  rankCheckJob,
  resetRankCheckJob,
  setRankCheckRunner,
} from '../src/sync/rankCheckJob.js';
import { APP_ID, resetEnvironment } from './helpers.js';

/**
 * Keyword ranks come from a page nobody promised us, like reviews, and the
 * tests split the same way: the parser is pinned against a real results page
 * captured verbatim, and everything downstream runs on synthetic pages built
 * from the same hooks.
 *
 * What is worth being sure of is the quiet failures. A half-read search that
 * records everyone on the missing pages as "not ranked"; an ad counted as a
 * position; a day that was never checked read as a day the app fell out of the
 * results; a host that is refusing us being asked again every five minutes.
 */

const FIXTURE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/app-store-search-page.html'),
  'utf8',
);

interface FakeCard {
  handle: string;
  ad?: boolean;
  name?: string;
}

/** A results page carrying only the hooks the parser reads. */
function fakePage(cards: Array<FakeCard | string>, options: { hasNext?: boolean; total?: number } = {}): string {
  const markup = cards
    .map((entry) => (typeof entry === 'string' ? { handle: entry } : entry))
    .map(
      (card, index) => `
<div data-controller="app-card"
  data-app-card-handle-value="${card.handle}"
  data-app-card-name-value="${card.name ?? `App ${card.handle}`}"
  data-app-card-app-link-value="https://apps.shopify.com/${card.handle}?surface_detail=x&amp;surface_intra_position=${index + 1}&amp;surface_type=${card.ad ? 'search_ad' : 'search'}"
  data-app-card-intra-position-value="${index + 1}">
  <span>4.8<span class="tw-sr-only"> out of 5 stars</span></span>
  <span class="tw-sr-only">1234 total reviews</span>
</div>`,
    )
    .join('\n');
  return `<turbo-frame id="search_page">
<div data-testid="app-count"> ${(options.total ?? 5000).toLocaleString('en-US')} apps</div>
${markup}
${options.hasNext ? '<a rel="next" href="/search?q=x&amp;page=2">2</a>' : ''}
</turbo-frame>`;
}

/** A fetcher over a fixed set of pages, recording what was asked for. */
function fetcher(pages: Record<string, string[]>) {
  const calls: string[] = [];
  const fetchPage = async (keyword: string, page: number): Promise<string> => {
    calls.push(`${keyword}#${page}`);
    const html = pages[keyword]?.[page - 1];
    if (html === undefined) throw new Error(`no page ${page} for "${keyword}"`);
    return html;
  };
  return { calls, fetchPage };
}

const at = (iso: string) => () => new Date(iso);

// Set explicitly: an override from one test stays in the environment for the next.
beforeEach(() => resetEnvironment({ KEYWORD_RANK_PAGES: '4' }));

describe('search page parser', () => {
  it('reads every result off a real page, in order', () => {
    const page = parseSearchPage(FIXTURE);

    assert.equal(page.apps.length, 24);
    assert.equal(page.totalResults, 8567);
    assert.equal(page.hasNextPage, true);
    assert.deepEqual(page.apps[0], {
      handle: 'judgeme',
      name: 'Judge.me Product Reviews App',
      sponsored: false,
      rating: 5,
      reviewCount: 52010,
    });
    assert.equal(page.apps[23]!.handle, 'star-review');
    // Nothing on an organic page is mistaken for an ad.
    assert.equal(page.apps.filter((app) => app.sponsored).length, 0);
    assert.equal(new Set(page.apps.map((app) => app.handle)).size, 24);
  });

  it('tells an ad from a result by the placement in its link', () => {
    const page = parseSearchPage(fakePage(['one', { handle: 'paid', ad: true }, 'two']));
    assert.deepEqual(
      page.apps.map((app) => [app.handle, app.sponsored]),
      [['one', false], ['paid', true], ['two', false]],
    );
  });

  it('decodes names and returns nothing it cannot read', () => {
    const page = parseSearchPage(fakePage([{ handle: 'a-b', name: 'Tom &amp; Co' }]));
    assert.equal(page.apps[0]!.name, 'Tom & Co');
    assert.deepEqual(parseSearchPage('<html><body>redesigned</body></html>'), {
      apps: [],
      totalResults: null,
      hasNextPage: false,
    });
  });

  it('asks for a keyword the way the search box does', () => {
    assert.equal(searchPageUrl('free gift & more', 1), 'https://apps.shopify.com/search?q=free+gift+%26+more');
    assert.equal(searchPageUrl('bogo', 3), 'https://apps.shopify.com/search?q=bogo&page=3');
  });
});

describe('keyword list', () => {
  it('folds case and spacing, and skips what is already followed', () => {
    const first = addKeywords(['  Free   Gift ', 'BOGO', '', 'bogo']);
    assert.deepEqual(first.added.map((keyword) => keyword.keyword), ['free gift', 'bogo']);

    const second = addKeywords(['Free gift', 'discount']);
    assert.deepEqual(second.added.map((keyword) => keyword.keyword), ['discount']);
    assert.deepEqual(second.existing, ['free gift']);
    assert.deepEqual(listKeywords().map((keyword) => keyword.keyword), ['bogo', 'discount', 'free gift']);
  });

  it('keeps a stopped keyword and its id, so following it again continues its history', () => {
    const [keyword] = addKeywords(['bogo']).added;
    assert.equal(removeKeyword(keyword!.id), true);
    assert.equal(removeKeyword(keyword!.id), false);
    assert.deepEqual(listKeywords(), []);

    const again = addKeywords(['bogo']);
    assert.equal(again.added[0]!.id, keyword!.id);
  });

  it('refuses nothing, too long and too many', () => {
    assert.throws(() => addKeywords(['  ', '']), RankError);
    assert.throws(() => addKeywords(['x'.repeat(81)]), /longer than 80/);

    addKeywords(Array.from({ length: MAX_ACTIVE_KEYWORDS }, (_, index) => `keyword ${index}`));
    assert.throws(() => addKeywords(['one more']), /limit is 200/);
    // Nothing from the refused paste was added.
    assert.equal(listKeywords().length, MAX_ACTIVE_KEYWORDS);
  });
});

describe('a keyword list per app', () => {
  const OTHER_APP = '222';
  const names = (handle?: string) => listKeywords(getDb(), handle).map((keyword) => keyword.keyword);

  beforeEach(() => {
    setListing(APP_ID, 'our-app');
    setListing(OTHER_APP, 'other-app');
  });

  it('keeps each app to its own keywords', () => {
    addKeywords(['bogo', 'free gift'], { handle: 'our-app' });
    addKeywords(['free shipping'], { handle: 'https://apps.shopify.com/other-app' });

    assert.deepEqual(names('our-app'), ['bogo', 'free gift']);
    assert.deepEqual(names('other-app'), ['free shipping']);
    assert.deepEqual(names(), ['bogo', 'free gift', 'free shipping']);
    assert.throws(() => addKeywords(['x'], { handle: 'not-ours' }), /not one of your listings/);
  });

  it('lets one keyword sit on two lists, and still searches it once', async () => {
    addKeywords(['bogo'], { handle: 'our-app' });
    const again = addKeywords(['bogo'], { handle: 'other-app' });
    // New to this app's list, though the keyword itself already existed.
    assert.deepEqual(again.added.map((keyword) => keyword.apps), [['other-app', 'our-app']]);
    assert.deepEqual(addKeywords(['bogo'], { handle: 'other-app' }).existing, ['bogo']);

    const { calls, fetchPage } = fetcher({ bogo: [fakePage(['our-app', 'other-app'])] });
    await syncKeywordRanks(getDb(), { fetchPage });
    assert.deepEqual(calls, ['bogo#1']);
  });

  it('treats a keyword with no app as on every list', () => {
    addKeywords(['discount']);
    assert.deepEqual(names('our-app'), ['discount']);
    assert.deepEqual(names('other-app'), ['discount']);
    // Already there for this app, so naming the app adds nothing and narrows nothing.
    assert.deepEqual(addKeywords(['discount'], { handle: 'our-app' }).existing, ['discount']);
    assert.deepEqual(names('other-app'), ['discount']);

    // And a keyword on one list is widened by adding it with no app named.
    addKeywords(['bogo'], { handle: 'our-app' });
    assert.deepEqual(addKeywords(['bogo']).added.map((keyword) => keyword.apps), [[]]);
    assert.deepEqual(names('other-app'), ['bogo', 'discount']);
  });

  it('takes a keyword off one list without touching the other', () => {
    const [shared] = addKeywords(['discount']).added;
    assert.equal(removeKeyword(shared!.id, { handle: 'other-app' }), true);
    assert.deepEqual(names('other-app'), []);
    assert.deepEqual(names('our-app'), ['discount']);
    assert.equal(removeKeyword(shared!.id, { handle: 'other-app' }), false);

    // Off the last list it was on, it stops being followed at all.
    assert.equal(removeKeyword(shared!.id, { handle: 'our-app' }), true);
    assert.deepEqual(names(), []);

    // Picked up again by the other app, it keeps its id and not its old owner.
    const [back] = addKeywords(['discount'], { handle: 'other-app' }).added;
    assert.equal(back!.id, shared!.id);
    assert.deepEqual(back!.apps, ['other-app']);
    assert.deepEqual(names('our-app'), []);
  });

  it('hands a keyword back to everyone when its listing is unmapped', () => {
    addKeywords(['free shipping'], { handle: 'other-app' });
    removeListing(OTHER_APP);
    // Still searched, so it must still be on a page somewhere.
    assert.deepEqual(names('our-app'), ['free shipping']);
  });

  it('reports each keyword with the apps it is listed for', () => {
    addKeywords(['bogo'], { handle: 'our-app' });
    addKeywords(['discount']);
    assert.deepEqual(
      rankOverview().keywords.map((keyword) => [keyword.keyword, keyword.apps]),
      [['bogo', ['our-app']], ['discount', []]],
    );
  });

  it('suggests a search to one app even when another already follows it', () => {
    addKeywords(['bogo'], { handle: 'other-app' });
    getDb()
      .prepare(
        `INSERT INTO listing_events (event_id, app_id, type, occurred_at, page_location)
         VALUES ('1', ?, 'listing_view', '2026-03-05T00:00:00Z', ?)`,
      )
      .run(APP_ID, 'https://apps.shopify.com/our-app?surface_type=search&surface_detail=bogo');

    const now = new Date('2026-03-10T00:00:00Z');
    assert.deepEqual(searchTraffic({ now, handle: 'our-app' }).suggestions, [{ keyword: 'bogo', visits: 1 }]);
    addKeywords(['bogo'], { handle: 'our-app' });
    const after = searchTraffic({ now, handle: 'our-app' });
    assert.deepEqual(after.suggestions, []);
    assert.deepEqual(after.visits, { bogo: 1 });
  });
});

describe('keywords nobody typed in', () => {
  const OTHER_APP = '222';
  const names = (handle: string) => listKeywords(getDb(), handle).map((keyword) => keyword.keyword);
  const now = new Date('2026-03-10T00:00:00Z');

  /** `count` listing views of an app's listing from one App Store search. */
  function visits(appId: string, term: string, count: number): void {
    const insert = getDb().prepare(
      `INSERT INTO listing_events (event_id, app_id, type, occurred_at, page_location)
       VALUES (?, ?, 'listing_view', '2026-03-05T00:00:00Z', ?)`,
    );
    for (let index = 0; index < count; index += 1) {
      insert.run(
        `${appId}:${term}:${index}`,
        appId,
        `https://apps.shopify.com/x?surface_type=search&surface_detail=${encodeURIComponent(term)}`,
      );
    }
  }

  beforeEach(() => {
    setListing(APP_ID, 'our-app');
    setListing(OTHER_APP, 'other-app');
  });

  it("follows each listing's top searches, for that listing only", () => {
    resetEnvironment({ KEYWORD_RANK_PAGES: '4', KEYWORD_AUTO_FOLLOW: '2' });
    setListing(APP_ID, 'our-app');
    setListing(OTHER_APP, 'other-app');
    visits(APP_ID, 'bogo', 9);
    visits(APP_ID, 'free gift', 5);
    visits(APP_ID, 'third place', 4);
    visits(APP_ID, 'typo once', 1);
    visits(OTHER_APP, 'free shipping', 3);
    visits(OTHER_APP, 'too few', 2);

    assert.deepEqual(autoFollowFromTraffic({ now }), [
      { handle: 'other-app', added: ['free shipping'] },
      { handle: 'our-app', added: ['bogo', 'free gift'] },
    ]);
    assert.deepEqual(names('our-app'), ['bogo', 'free gift']);
    assert.deepEqual(names('other-app'), ['free shipping']);
    assert.equal(rankOverview().keywords.find((keyword) => keyword.keyword === 'bogo')!.source, 'traffic');
    // Nothing new the second time.
    assert.deepEqual(autoFollowFromTraffic({ now }), []);
  });

  it('does not add back a keyword somebody removed, until they add it themselves', () => {
    visits(APP_ID, 'bogo', 9);
    autoFollowFromTraffic({ now });
    const bogo = listKeywords(getDb(), 'our-app')[0]!;
    removeKeyword(bogo.id, { handle: 'our-app' });

    assert.deepEqual(autoFollowFromTraffic({ now }), []);
    assert.deepEqual(names('our-app'), []);

    addKeywords(['bogo'], { handle: 'our-app' });
    removeKeyword(bogo.id);
    assert.deepEqual(autoFollowFromTraffic({ now }), []);
  });

  it('is switched off by zero', () => {
    resetEnvironment({ KEYWORD_RANK_PAGES: '4', KEYWORD_AUTO_FOLLOW: '0' });
    setListing(APP_ID, 'our-app');
    visits(APP_ID, 'bogo', 9);
    assert.deepEqual(autoFollowFromTraffic({ now }), []);
    resetEnvironment({ KEYWORD_AUTO_FOLLOW: '20' });
  });

  it('loads keyword files named after a listing, once per change', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'partnerdex-keywords-'));
    try {
      fs.writeFileSync(path.join(dir, 'our-app.txt'), '# a comment\nBOGO\n\nfree gift\n');
      fs.writeFileSync(path.join(dir, 'stranger.txt'), 'not ours\n');
      fs.writeFileSync(path.join(dir, 'notes.md'), 'ignored\n');

      assert.deepEqual(loadKeywordFiles({ dir }), [{ handle: 'our-app', added: ['bogo', 'free gift'] }]);
      assert.deepEqual(names('our-app'), ['bogo', 'free gift']);
      assert.deepEqual(names('other-app'), []);

      // Unchanged, so not read again — and a removal in the dashboard stands
      // even when the file changes.
      removeKeyword(listKeywords(getDb(), 'our-app')[0]!.id, { handle: 'our-app' });
      assert.deepEqual(loadKeywordFiles({ dir }), []);
      fs.appendFileSync(path.join(dir, 'our-app.txt'), 'volume discount\n');
      assert.deepEqual(loadKeywordFiles({ dir }), [{ handle: 'our-app', added: ['volume discount'] }]);
      assert.deepEqual(names('our-app'), ['free gift', 'volume discount']);

      // A file for a listing mapped later loads once the listing is there.
      setListing('333', 'stranger');
      assert.deepEqual(loadKeywordFiles({ dir }), [{ handle: 'stranger', added: ['not ours'] }]);
      assert.deepEqual(loadKeywordFiles({ dir: path.join(dir, 'missing') }), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extends the lists as part of the daily check, traffic once a day', async () => {
    visits(APP_ID, 'bogo', 9);
    const { calls, fetchPage } = fetcher({ bogo: [fakePage(['our-app'])], later: [fakePage(['our-app'])] });
    const db = getDb();

    const first = await syncKeywordRanks(db, { fetchPage, now: () => new Date('2026-03-10T08:00:00Z') });
    assert.equal(first.followed, 1);
    assert.equal(first.checked, 1);
    assert.deepEqual(calls, ['bogo#1']);

    // New traffic later the same day waits for tomorrow's read.
    visits(APP_ID, 'later', 9);
    const second = await syncKeywordRanks(db, { fetchPage, now: () => new Date('2026-03-10T09:00:00Z') });
    assert.equal(second.followed, 0);
    const third = await syncKeywordRanks(db, { fetchPage, now: () => new Date('2026-03-11T08:00:00Z') });
    assert.equal(third.followed, 1);
    assert.deepEqual(names('our-app'), ['bogo', 'later']);
  });
});

describe('followed apps', () => {
  it('follows own listings without being told, and links added by hand', () => {
    setListing(APP_ID, 'https://apps.shopify.com/our-app');
    const rival = trackApp('https://apps.shopify.com/rival-app/reviews?page=2');
    assert.equal(rival.handle, 'rival-app');
    assert.equal(rival.own, false);

    assert.deepEqual(
      listTrackedApps().map((app) => [app.handle, app.own]),
      [['our-app', true], ['rival-app', false]],
    );

    assert.equal(untrackApp('rival-app'), true);
    assert.equal(untrackApp('rival-app'), false);
    assert.throws(() => untrackApp('our-app'), /always followed/);
    assert.throws(() => trackApp('https://example.com/nope'), RankError);
    assert.deepEqual(listTrackedApps().map((app) => app.handle), ['our-app']);
  });
});

describe('daily rank check', () => {
  it('ranks organic results across pages, leaving ads and repeats out', async () => {
    setListing(APP_ID, 'our-app');
    addKeywords(['bogo']);
    const { calls, fetchPage } = fetcher({
      bogo: [
        fakePage([{ handle: 'paid', ad: true }, 'alpha', 'beta'], { hasNext: true, total: 321 }),
        // "beta" slid onto page two between the requests; "our-app" is 3rd.
        fakePage(['beta', 'our-app', 'gamma']),
      ],
    });

    const result = await syncKeywordRanks(getDb(), { fetchPage, now: at('2026-03-10T08:00:00Z') });
    assert.deepEqual(result, { checked: 1, failed: 0, positions: 4, followed: 0, stopped: null });
    assert.deepEqual(calls, ['bogo#1', 'bogo#2']);

    const [keyword] = rankOverview({ now: new Date('2026-03-10T09:00:00Z') }).keywords;
    assert.deepEqual(keyword!.days, ['2026-03-10']);
    assert.deepEqual(keyword!.ranks['our-app'], [3]);
    assert.equal(keyword!.lastRun!.totalResults, 321);
    assert.equal(keyword!.lastRun!.ranked, 4);

    const detail = keywordDetail(keyword!.id);
    assert.deepEqual(
      detail.results.map((row) => [row.rank, row.handle, row.own]),
      [[1, 'alpha', false], [2, 'beta', false], [3, 'our-app', true], [4, 'gamma', false]],
    );
    assert.equal(detail.results[0]!.name, 'App alpha');
    assert.equal(detail.results[0]!.reviewCount, 1234);
  });

  it('checks a keyword once a day, and a new keyword on the next pass', async () => {
    addKeywords(['bogo']);
    const { calls, fetchPage } = fetcher({
      bogo: [fakePage(['alpha'])],
      discount: [fakePage(['alpha'])],
    });
    const db = getDb();

    await syncKeywordRanks(db, { fetchPage, now: at('2026-03-10T08:00:00Z') });
    await syncKeywordRanks(db, { fetchPage, now: at('2026-03-10T08:05:00Z') });
    assert.deepEqual(calls, ['bogo#1']);

    addKeywords(['discount']);
    await syncKeywordRanks(db, { fetchPage, now: at('2026-03-10T08:10:00Z') });
    assert.deepEqual(calls, ['bogo#1', 'discount#1']);

    await syncKeywordRanks(db, { fetchPage, now: at('2026-03-11T08:00:00Z') });
    assert.deepEqual(calls, ['bogo#1', 'discount#1', 'bogo#1', 'discount#1']);
  });

  it('stops at the configured depth and does nothing at zero', async () => {
    resetEnvironment({ KEYWORD_RANK_PAGES: '2' });
    addKeywords(['bogo']);
    const deep = fetcher({
      bogo: [
        fakePage(['a'], { hasNext: true }),
        fakePage(['b'], { hasNext: true }),
        fakePage(['c']),
      ],
    });
    await syncKeywordRanks(getDb(), { fetchPage: deep.fetchPage });
    assert.deepEqual(deep.calls, ['bogo#1', 'bogo#2']);

    resetEnvironment({ KEYWORD_RANK_PAGES: '0' });
    addKeywords(['bogo']);
    const off = fetcher({ bogo: [fakePage(['a'])] });
    const result = await syncKeywordRanks(getDb(), { fetchPage: off.fetchPage });
    assert.deepEqual(off.calls, []);
    assert.equal(result.checked, 0);
  });

  it('records nothing from a search that failed part-way, and waits before retrying', async () => {
    setListing(APP_ID, 'our-app');
    addKeywords(['bogo']);
    const db = getDb();
    // Page two does not exist, so the second request throws.
    const broken = fetcher({ bogo: [fakePage(['our-app'], { hasNext: true })] });

    const failed = await syncKeywordRanks(db, { fetchPage: broken.fetchPage, now: at('2026-03-10T08:00:00Z') });
    assert.equal(failed.failed, 1);
    assert.equal(failed.checked, 0);

    let [keyword] = rankOverview({ now: new Date('2026-03-10T08:01:00Z') }).keywords;
    // Not a day the app was "outside the results": not a day at all.
    assert.deepEqual(keyword!.days, []);
    assert.equal(keyword!.lastRun!.complete, false);
    assert.match(keyword!.lastRun!.error!, /no page 2/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM rank_positions').get() as { n: number }).n, 0);

    const working = fetcher({ bogo: [fakePage(['our-app'])] });
    await syncKeywordRanks(db, { fetchPage: working.fetchPage, now: at('2026-03-10T08:30:00Z') });
    assert.deepEqual(working.calls, []);

    await syncKeywordRanks(db, { fetchPage: working.fetchPage, now: at('2026-03-10T09:01:00Z') });
    assert.deepEqual(working.calls, ['bogo#1']);
    [keyword] = rankOverview({ now: new Date('2026-03-10T09:02:00Z') }).keywords;
    assert.deepEqual(keyword!.ranks['our-app'], [1]);
    assert.equal(keyword!.lastRun!.error, null);
  });

  it('treats a page with no recognisable results as unreadable, not as empty', async () => {
    addKeywords(['bogo']);
    const { fetchPage } = fetcher({ bogo: ['<html><body>redesigned</body></html>'] });
    const result = await syncKeywordRanks(getDb(), { fetchPage });
    assert.equal(result.failed, 1);
    assert.match(rankOverview().keywords[0]!.lastRun!.error!, /parser recognises/);
  });

  it('gives up for an hour once the host keeps refusing', async () => {
    addKeywords(['a', 'b', 'c', 'd']);
    const db = getDb();
    const calls: string[] = [];
    const refuse = async (keyword: string): Promise<string> => {
      calls.push(keyword);
      throw new Error('App Store returned 429');
    };

    const first = await syncKeywordRanks(db, { fetchPage: refuse, now: at('2026-03-10T08:00:00Z') });
    assert.equal(first.failed, 2);
    assert.match(first.stopped!, /failed in a row/);
    assert.deepEqual(calls, ['a', 'b']);

    // Five minutes later the untried keywords are still left alone.
    await syncKeywordRanks(db, { fetchPage: refuse, now: at('2026-03-10T08:05:00Z') });
    assert.deepEqual(calls, ['a', 'b']);

    const { fetchPage, calls: later } = fetcher({
      a: [fakePage(['x'])],
      b: [fakePage(['x'])],
      c: [fakePage(['x'])],
      d: [fakePage(['x'])],
    });
    const recovered = await syncKeywordRanks(db, { fetchPage, now: at('2026-03-10T09:01:00Z') });
    assert.equal(recovered.checked, 4);
    assert.deepEqual(later, ['a#1', 'b#1', 'c#1', 'd#1']);
  });

  it('does not let a failed forced re-check spoil a day that was good', async () => {
    setListing(APP_ID, 'our-app');
    addKeywords(['bogo']);
    const db = getDb();
    const good = fetcher({ bogo: [fakePage(['our-app'])] });
    await syncKeywordRanks(db, { fetchPage: good.fetchPage, now: at('2026-03-10T08:00:00Z') });

    const bad = fetcher({});
    await syncKeywordRanks(db, { fetchPage: bad.fetchPage, force: true, now: at('2026-03-10T10:00:00Z') });

    const [keyword] = rankOverview({ now: new Date('2026-03-10T11:00:00Z') }).keywords;
    assert.deepEqual(keyword!.days, ['2026-03-10']);
    assert.deepEqual(keyword!.ranks['our-app'], [1]);
  });
});

describe('checking again on request', () => {
  const OTHER = '222';

  it("re-reads one app's keywords and replaces the day's reading", async () => {
    setListing(APP_ID, 'our-app');
    setListing(OTHER, 'other-app');
    addKeywords(['bogo'], { handle: 'our-app' });
    addKeywords(['bundle'], { handle: 'other-app' });
    const db = getDb();
    const morning = fetcher({
      bogo: [fakePage(['x', 'y', 'our-app'])],
      bundle: [fakePage(['other-app'])],
    });
    await syncKeywordRanks(db, { fetchPage: morning.fetchPage, now: at('2026-03-10T08:00:00Z') });

    const seen: Array<[number, number, string]> = [];
    const noon = fetcher({ bogo: [fakePage(['our-app', 'x', 'y'])] });
    const result = await syncKeywordRanks(db, {
      fetchPage: noon.fetchPage,
      force: true,
      handle: 'our-app',
      freshMs: RECHECK_FRESH_MS,
      now: at('2026-03-10T12:00:00Z'),
      onKeyword: ({ done, total, keyword }) => seen.push([done, total, keyword]),
    });

    // The other app's keyword was not searched, though it is just as old.
    assert.deepEqual(noon.calls, ['bogo#1']);
    assert.equal(result.checked, 1);
    assert.deepEqual(seen, [[1, 1, 'bogo']]);

    // Still one check for the day, and it is the later one.
    const [keyword] = rankOverview({ now: new Date('2026-03-10T13:00:00Z') }).keywords;
    assert.deepEqual(keyword!.days, ['2026-03-10']);
    assert.deepEqual(keyword!.ranks['our-app'], [1]);
    assert.equal(keyword!.lastRun!.capturedAt, '2026-03-10T12:00:00.000Z');
  });

  it('leaves alone what was read minutes ago, and still reads what never was', async () => {
    setListing(APP_ID, 'our-app');
    addKeywords(['bogo']);
    const db = getDb();
    const pages = { bogo: [fakePage(['our-app'])], fresh: [fakePage(['our-app'])] };
    await syncKeywordRanks(db, { fetchPage: fetcher(pages).fetchPage, now: at('2026-03-10T08:00:00Z') });

    addKeywords(['fresh']);
    const again = fetcher(pages);
    const result = await syncKeywordRanks(db, {
      fetchPage: again.fetchPage,
      force: true,
      freshMs: RECHECK_FRESH_MS,
      now: at('2026-03-10T08:05:00Z'),
    });
    assert.deepEqual(again.calls, ['fresh#1']);
    assert.equal(result.checked, 1);

    const later = fetcher(pages);
    await syncKeywordRanks(db, {
      fetchPage: later.fetchPage,
      force: true,
      freshMs: RECHECK_FRESH_MS,
      now: at('2026-03-10T08:11:00Z'),
    });
    // Ten minutes on from the first read, not yet from the second.
    assert.deepEqual(later.calls, ['bogo#1']);
  });

  it('never searches while another check is searching', async () => {
    setListing(APP_ID, 'our-app');
    addKeywords(['bogo', 'gift']);
    const db = getDb();
    const page = fakePage(['our-app']);

    // A check that starts a second one part-way through its own run.
    const inner = fetcher({ bogo: [page], gift: [page] });
    let overlapped: Awaited<ReturnType<typeof syncKeywordRanks>> | null = null;
    const outer = fetcher({ bogo: [page], gift: [page] });
    const result = await syncKeywordRanks(db, {
      now: at('2026-03-10T08:00:00Z'),
      fetchPage: async (keyword, number) => {
        overlapped ??= await syncKeywordRanks(db, {
          fetchPage: inner.fetchPage,
          force: true,
          now: at('2026-03-10T08:00:30Z'),
        });
        return outer.fetchPage(keyword, number);
      },
    });

    assert.equal(result.checked, 2);
    assert.deepEqual(inner.calls, []);
    assert.match(overlapped!.stopped ?? '', /already running/);

    // Finished, so the next one is free to go; and a check that died holding
    // its claim stops nobody once the claim has run out.
    const after = fetcher({ bogo: [page], gift: [page] });
    await syncKeywordRanks(db, { fetchPage: after.fetchPage, force: true, now: at('2026-03-10T08:01:00Z') });
    assert.equal(after.calls.length, 2);

    db.prepare("UPDATE sync_state SET synced_through = ? WHERE key = 'ranks:checking'").run(
      '2026-03-10T09:05:00.000Z',
    );
    const blocked = fetcher({ bogo: [page], gift: [page] });
    await syncKeywordRanks(db, { fetchPage: blocked.fetchPage, force: true, now: at('2026-03-10T09:04:00Z') });
    assert.deepEqual(blocked.calls, []);
    const lapsed = fetcher({ bogo: [page], gift: [page] });
    await syncKeywordRanks(db, { fetchPage: lapsed.fetchPage, force: true, now: at('2026-03-10T09:06:00Z') });
    assert.equal(lapsed.calls.length, 2);
  });
});

describe('rank history', () => {
  it('separates "outside the results" from "not checked", and compares against real checks', async () => {
    setListing(APP_ID, 'our-app');
    trackApp('rival');
    addKeywords(['bogo']);
    const db = getDb();
    const day = async (date: string, cards: string[]) =>
      syncKeywordRanks(db, {
        fetchPage: fetcher({ bogo: [fakePage(cards)] }).fetchPage,
        now: at(`${date}T08:00:00Z`),
      });

    await day('2026-03-01', ['rival', 'x', 'our-app']);
    // The 2nd was never checked. On the 3rd we are outside what was read.
    await day('2026-03-03', ['rival', 'x']);
    await day('2026-03-09', ['our-app', 'rival', 'newcomer']);

    const overview = rankOverview({ now: new Date('2026-03-09T12:00:00Z') });
    const [keyword] = overview.keywords;
    assert.deepEqual(overview.apps.map((app) => app.handle), ['our-app', 'rival']);
    assert.deepEqual(keyword!.days, ['2026-03-01', '2026-03-03', '2026-03-09']);
    assert.deepEqual(keyword!.ranks['our-app'], [3, null, 1]);
    assert.deepEqual(keyword!.ranks.rival, [1, 1, 2]);

    // Previous check, then a week back: the 2nd has no check, so the 1st stands in.
    assert.equal(baselineDayOf(keyword!.days, 0), '2026-03-03');
    assert.equal(baselineDayOf(keyword!.days, 7), '2026-03-01');
    // Not followed for thirty days yet, so the oldest check stands in.
    assert.equal(baselineDayOf(keyword!.days, 30), '2026-03-01');
    assert.equal(baselineDayOf(['2026-03-09'], 0), null);

    const weekly = keywordDetail(keyword!.id, { compareDays: 7 });
    assert.equal(weekly.baselineDay, '2026-03-01');
    assert.deepEqual(
      weekly.results.map((row) => [row.handle, row.rank, row.baseline, row.followed]),
      [['our-app', 1, 3, true], ['rival', 2, 1, true], ['newcomer', 3, null, false]],
    );

    // A window that ends before the first check sees none of it.
    assert.deepEqual(rankOverview({ days: 2, now: new Date('2026-03-20T00:00:00Z') }).keywords[0]!.days, []);
  });

  it('shows a competitor followed later where they have been all along', async () => {
    addKeywords(['bogo']);
    const db = getDb();
    await syncKeywordRanks(db, {
      fetchPage: fetcher({ bogo: [fakePage(['a', 'latecomer'])] }).fetchPage,
      now: at('2026-03-01T08:00:00Z'),
    });

    trackApp('https://apps.shopify.com/latecomer');
    const overview = rankOverview({ now: new Date('2026-03-01T09:00:00Z') });
    assert.deepEqual(overview.keywords[0]!.ranks.latecomer, [2]);
    // The name came from the search result, not from the link.
    assert.equal(overview.apps[0]!.name, 'App latecomer');
  });
});

describe('keywords from listing traffic', () => {
  function visit(id: string, location: string, occurredAt = '2026-03-05T00:00:00Z', type = 'listing_view') {
    getDb()
      .prepare(
        `INSERT INTO listing_events (event_id, app_id, type, occurred_at, page_location)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, APP_ID, type, occurredAt, location);
  }
  const listing = (query: string) => `https://apps.shopify.com/our-app?${query}`;

  it('counts the searches that brought visitors, and suggests the ones not followed', () => {
    addKeywords(['free gift']);
    visit('1', listing('surface_type=search&surface_detail=Free+Gift'));
    visit('2', listing('surface_detail=free%20gift&surface_type=search_ad'));
    visit('3', listing('surface_type=search&surface_detail=bogo'));
    visit('4', listing('surface_type=search&surface_detail=bogo'));
    visit('5', listing('surface_type=search&surface_detail=volume+discount'));
    // Not searches, not views, or too old to count.
    visit('6', listing('surface_type=category&surface_detail=discounts'));
    visit('7', listing('surface_type=search&surface_detail=bogo'), '2026-03-05T00:00:00Z', 'add_app_click');
    visit('8', listing('surface_type=search&surface_detail=ancient'), '2025-01-01T00:00:00Z');

    const traffic = searchTraffic({ now: new Date('2026-03-10T00:00:00Z') });
    assert.equal(traffic.measured, true);
    assert.deepEqual(traffic.visits, { 'free gift': 2 });
    assert.deepEqual(traffic.suggestions, [
      { keyword: 'bogo', visits: 2 },
      { keyword: 'volume discount', visits: 1 },
    ]);
  });

  it('reads one listing at a time when asked', () => {
    setListing(APP_ID, 'our-app');
    setListing('222', 'other-app');
    visit('1', listing('surface_type=search&surface_detail=bogo'));
    getDb()
      .prepare(
        `INSERT INTO listing_events (event_id, app_id, type, occurred_at, page_location)
         VALUES ('2', '222', 'listing_view', '2026-03-05T00:00:00Z', ?)`,
      )
      .run('https://apps.shopify.com/other-app?surface_type=search&surface_detail=free+shipping');

    const now = new Date('2026-03-10T00:00:00Z');
    const keywords = (handle?: string) =>
      searchTraffic({ now, handle }).suggestions.map((entry) => entry.keyword);
    assert.deepEqual(keywords(), ['bogo', 'free shipping']);
    assert.deepEqual(keywords('our-app'), ['bogo']);
    assert.deepEqual(keywords('other-app'), ['free shipping']);
    assert.throws(() => searchTraffic({ handle: 'nobody' }), /No listing of yours/);
  });

  it('says so when no traffic has been collected', () => {
    const traffic = searchTraffic();
    assert.equal(traffic.measured, false);
    assert.deepEqual(traffic.suggestions, []);
  });
});

describe('rank API', () => {
  it('keeps the two lists and serves the grid', async () => {
    const server = createApp().listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ranks`;
      const send = (method: string, url: string, body?: unknown) =>
        fetch(`${base}${url}`, {
          method,
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });

      const added = await send('POST', '/keywords', { keywords: 'BOGO\nfree gift, bogo' });
      assert.equal(added.status, 200);
      const { added: keywords } = (await added.json()) as { added: Array<{ id: number; keyword: string }> };
      assert.deepEqual(keywords.map((keyword) => keyword.keyword), ['bogo', 'free gift']);
      assert.equal((await send('POST', '/keywords', { keywords: 7 })).status, 400);
      assert.equal((await send('POST', '/keywords', { keywords: [] })).status, 400);

      assert.equal((await send('POST', '/apps', { url: 'apps.shopify.com/rival' })).status, 200);
      assert.equal((await send('POST', '/apps', { url: 'https://example.com/x' })).status, 400);

      await syncKeywordRanks(getDb(), {
        fetchPage: fetcher({ bogo: [fakePage(['rival'])], 'free gift': [fakePage(['x', 'rival'])] }).fetchPage,
      });

      const overview = (await (await send('GET', '/')).json()) as {
        apps: Array<{ handle: string }>;
        keywords: Array<{ keyword: string; ranks: Record<string, Array<number | null>> }>;
        depth: number;
      };
      assert.equal(overview.depth, 96);
      assert.deepEqual(overview.apps.map((app) => app.handle), ['rival']);
      assert.deepEqual(
        overview.keywords.map((keyword) => [keyword.keyword, keyword.ranks.rival]),
        [['bogo', [1]], ['free gift', [2]]],
      );

      const detail = await send('GET', `/keywords/${keywords[1]!.id}?compare=7`);
      assert.equal(((await detail.json()) as { results: unknown[] }).results.length, 2);
      assert.equal((await send('GET', '/keywords/999')).status, 404);
      assert.equal((await send('GET', '/keywords/nope')).status, 400);
      assert.equal((await send('GET', '/traffic')).status, 200);
      assert.equal((await send('GET', '/traffic?handle=nobody')).status, 404);

      // Per app: on a list, off it again, and gone once no list has it.
      setListing(APP_ID, 'our-app');
      const mine = await send('POST', '/keywords', { keywords: ['volume discount'], handle: 'our-app' });
      const [listed] = ((await mine.json()) as { added: Array<{ id: number; apps: string[] }> }).added;
      assert.deepEqual(listed!.apps, ['our-app']);
      assert.equal((await send('POST', '/keywords', { keywords: ['x'], handle: 'nobody' })).status, 404);
      assert.equal((await send('DELETE', `/keywords/${listed!.id}?handle=our-app`)).status, 204);
      assert.equal((await send('DELETE', `/keywords/${listed!.id}?handle=our-app`)).status, 404);

      assert.equal((await send('DELETE', `/keywords/${keywords[0]!.id}`)).status, 204);
      assert.equal((await send('DELETE', `/keywords/${keywords[0]!.id}`)).status, 404);
      assert.equal((await send('DELETE', '/apps/rival')).status, 204);
      assert.equal((await send('DELETE', '/apps/rival')).status, 404);
    } finally {
      server.close();
    }
  });

  it('starts a check as a job, one at a time, and says how it went', async () => {
    resetRankCheckJob();
    setListing(APP_ID, 'our-app');
    const server = createApp().listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ranks`;
      const start = (body: unknown) =>
        fetch(`${base}/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const job = async () => (await (await fetch(`${base}/check`)).json()) as ReturnType<typeof rankCheckJob>;

      const asked: Array<string | null> = [];
      let finish = (): void => {};
      setRankCheckRunner((handle, onProgress) => {
        asked.push(handle);
        onProgress({ done: 3, total: 9, keyword: 'bogo' });
        return new Promise((resolve) => {
          finish = () => resolve({ checked: 9, failed: 0, positions: 800, followed: 0, stopped: null });
        });
      });

      assert.equal((await job()).running, false);
      // Somebody else's listing is not a list to check.
      assert.equal((await start({ handle: 'nobody' })).status, 404);

      const started = await start({ handle: 'https://apps.shopify.com/our-app' });
      assert.equal(started.status, 202, 'a started check is accepted, not awaited');
      assert.deepEqual(asked, ['our-app']);
      const running = await job();
      assert.deepEqual([running.running, running.handle, running.done, running.total], [true, 'our-app', 3, 9]);

      // A second press, or a second person, joins the one running.
      const second = await start({});
      assert.equal(second.status, 409);
      assert.equal(((await second.json()) as { job: { running: boolean } }).job.running, true);
      assert.equal(asked.length, 1);

      finish();
      await awaitRankCheck();
      const finished = await job();
      assert.equal(finished.running, false);
      assert.equal(finished.result?.checked, 9);
      assert.equal(finished.error, null);

      // A run that dies is reported, and does not hold the next one up.
      setRankCheckRunner(() => Promise.reject(new Error('worker exited')));
      assert.equal((await start({})).status, 202);
      await awaitRankCheck();
      assert.equal((await job()).error, 'worker exited');
      assert.deepEqual(asked, ['our-app']);

      // Switched off means no searches, asked for or not.
      resetEnvironment({ KEYWORD_RANK_PAGES: '0' });
      setListing(APP_ID, 'our-app');
      assert.equal((await start({})).status, 409);
    } finally {
      server.close();
      resetRankCheckJob();
    }
  });
});
