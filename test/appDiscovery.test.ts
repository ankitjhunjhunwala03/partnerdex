import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getDb, writeSyncState } from '../src/db/index.js';
import {
  parseDeveloperPage,
  parseDeveloperSlug,
  publicApiKeys,
  refreshPublicListings,
} from '../src/appstore/developer.js';
import { setListing } from '../src/appstore/listings.js';
import { createApp } from '../src/server/index.js';
import { runSync } from '../src/sync/index.js';
import { ORG_ID, resetEnvironment } from './helpers.js';

/**
 * Apps used to exist only once a transaction named them, so a free app was
 * invisible everywhere — including the list of apps a listing can be mapped to.
 * These tests pin the other source: the organization's install events.
 *
 * What matters is that it finds the apps transactions never will, that it lets
 * in only the ones that are live on the App Store — install events name every
 * test app an organization ever built — that it does not ask on every
 * five-minute pass, and above all that it cannot cost anyone their sync: the
 * query is new, and an API version without it must look like an organization
 * with nothing more to find.
 */

const DEVELOPER_PAGE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/app-store-developer-page.html'),
  'utf8',
);

/**
 * Say which apps are live on the App Store, as a read of the developer page
 * would have, and mark that read as just done so nothing goes to fetch one.
 */
function makePublic(ids: string[]): void {
  const insert = getDb().prepare(
    `INSERT INTO public_listings (api_key, handle, name, developer, seen_at)
     VALUES (?, ?, ?, 'dev', '2026-01-01T00:00:00Z')`,
  );
  for (const id of ids) insert.run(`key-${id}`, `listing-${id}`, `Listing ${id}`);
  writeSyncState(getDb(), 'appstore:developers', { syncedThrough: new Date().toISOString() });
}

interface Call {
  name: string;
  variables: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
let calls: Call[] = [];

function respond(body: unknown): Response {
  return new Response(JSON.stringify({ data: body }), { status: 200 });
}

const install = (id: string, name: string) => ({
  node: { subject: { id: `gid://shopify/App/${id}`, name, apiKey: `key-${id}` } },
});

/**
 * A Partner API with no transactions at all and a scripted discovery feed.
 * `discovery` is the pages to hand back, or an error to answer with instead.
 */
function fakePartnerApi(discovery: unknown[][] | 'unsupported'): void {
  calls = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    const name = /query (\w+)/.exec(body.query)?.[1] ?? '';
    calls.push({ name, variables: body.variables });

    if (name === 'PartnerdexAppDiscovery') {
      if (discovery === 'unsupported') {
        return new Response(
          JSON.stringify({ errors: [{ message: "Field 'events' doesn't exist on type 'QueryRoot'" }] }),
          { status: 200 },
        );
      }
      const page = body.variables.after ? Number(body.variables.after) : 0;
      return respond({
        events: {
          edges: discovery[page] ?? [],
          pageInfo: { hasNextPage: page + 1 < discovery.length, endCursor: String(page + 1) },
        },
      });
    }
    if (name === 'PartnerdexTransactions') {
      return respond({ transactions: { pageInfo: { hasNextPage: false }, edges: [] } });
    }
    return respond({ app: { events: { pageInfo: { hasNextPage: false }, edges: [] } } });
  }) as unknown as typeof fetch;
}

const apps = () =>
  getDb().prepare('SELECT id, name, org_id AS orgId, api_key AS apiKey FROM apps ORDER BY id').all();
const discoveryCalls = () => calls.filter((call) => call.name === 'PartnerdexAppDiscovery');

beforeEach(() => resetEnvironment({ PARTNER_APP_IDS: '' }));
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('app discovery from install events', () => {
  it('finds apps no transaction names, across pages, once each', async () => {
    makePublic(['501', '502', '503']);
    fakePartnerApi([
      [install('501', 'Free App'), install('502', 'Other App'), install('501', 'Free App')],
      [install('503', 'Third App')],
    ]);

    const lines: string[] = [];
    const result = await runSync({ onProgress: (line) => lines.push(line) });

    assert.deepEqual(apps(), [
      { id: '501', name: 'Free App', orgId: ORG_ID, apiKey: 'key-501' },
      { id: '502', name: 'Other App', orgId: ORG_ID, apiKey: 'key-502' },
      { id: '503', name: 'Third App', orgId: ORG_ID, apiKey: 'key-503' },
    ]);
    // In scope straight away, so the same pass reads their events.
    assert.deepEqual(result.apps, ['501', '502', '503']);
    assert.ok(lines.some((line) => /found 3 app\(s\) not seen before/.test(line)));
    assert.equal(discoveryCalls().length, 2);
    assert.equal(calls.filter((call) => call.name === 'PartnerdexAppEvents').length, 3);
  });

  it('lets in only the apps that are live on the App Store', async () => {
    makePublic(['501']);
    fakePartnerApi([[install('501', 'Public App'), install('502', 'Internal Testing')]]);

    const result = await runSync();
    assert.deepEqual(result.apps, ['501']);
    assert.deepEqual((apps() as Array<{ name: string }>).map((app) => app.name), ['Public App']);
    // And the test app's events were never asked for.
    assert.equal(calls.filter((call) => call.name === 'PartnerdexAppEvents').length, 1);
  });

  it('admits nothing, and says why, when there is no developer page to check against', async () => {
    fakePartnerApi([[install('501', 'Free App')]]);
    const lines: string[] = [];
    await runSync({ onProgress: (line) => lines.push(line) });

    assert.deepEqual(apps(), []);
    assert.ok(lines.some((line) => /no App Store developer page to check them against/.test(line)));
    // Not recorded as a look, so the full ninety days are read once one is known.
    assert.equal(getDb().prepare('SELECT 1 FROM sync_state WHERE key = ?').get(`org:${ORG_ID}:apps`), undefined);

    makePublic(['501']);
    await runSync();
    assert.deepEqual((apps() as Array<{ id: string }>).map((app) => app.id), ['501']);
  });

  it('offers what it found on the App listings page, with its own listing filled in', async () => {
    makePublic(['501']);
    fakePartnerApi([[install('501', 'Free App')]]);
    await runSync();

    const server = createApp().listen(0);
    // The fake stands in for the Partner API only; this request is a real one.
    globalThis.fetch = realFetch;
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/listings`);
      const body = (await response.json()) as { apps: Array<Record<string, unknown>> };
      assert.deepEqual(body.apps, [
        { id: '501', name: 'Free App', suggestedUrl: 'https://apps.shopify.com/listing-501' },
      ]);
    } finally {
      server.close();
    }
  });

  it('looks ninety days back the first time, then waits an hour and reads from the last look', async () => {
    makePublic(['501', '502']);
    fakePartnerApi([[install('501', 'Free App')]]);
    const before = Date.now();
    await runSync();

    const first = new Date(String(discoveryCalls()[0]!.variables.occurredAtMin)).getTime();
    assert.ok(Math.abs(before - 90 * 86_400_000 - first) < 60_000);
    // The end of the window is always named: without it the feed answers with
    // only the thirty days after the start.
    const until = new Date(String(discoveryCalls()[0]!.variables.occurredAtMax)).getTime();
    assert.ok(Math.abs(before - until) < 60_000);

    // Five minutes later: not asked again.
    await runSync();
    assert.equal(discoveryCalls().length, 1);

    // Once the hour is up it asks from a day before the last look.
    const key = `org:${ORG_ID}:apps`;
    const lastLook = new Date(Date.now() - 2 * 3_600_000).toISOString();
    getDb().prepare('UPDATE sync_state SET synced_through = ? WHERE key = ?').run(lastLook, key);
    fakePartnerApi([[install('502', 'Newer App')]]);
    await runSync();

    assert.equal(discoveryCalls().length, 1);
    assert.equal(
      discoveryCalls()[0]!.variables.occurredAtMin,
      new Date(new Date(lastLook).getTime() - 86_400_000).toISOString(),
    );
    assert.deepEqual(
      (apps() as Array<{ id: string }>).map((app) => app.id),
      ['501', '502'],
    );
  });

  it('leaves an explicit allowlist alone', async () => {
    resetEnvironment({ PARTNER_APP_IDS: '111' });
    fakePartnerApi([[install('501', 'Free App')]]);
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { query: string };
      calls.push({ name: /query (\w+)/.exec(body.query)?.[1] ?? '', variables: {} });
      if (body.query.includes('PartnerdexTransactions')) {
        return respond({ transactions: { pageInfo: { hasNextPage: false }, edges: [] } });
      }
      return respond({
        app: {
          id: 'gid://partners/App/111',
          name: 'Named App',
          apiKey: 'key',
          events: { pageInfo: { hasNextPage: false }, edges: [] },
        },
      });
    }) as unknown as typeof fetch;

    await runSync();
    assert.equal(discoveryCalls().length, 0);
    assert.deepEqual(
      (apps() as Array<{ id: string }>).map((app) => app.id),
      ['111'],
    );
  });

  it('does not fail the sync when the API has no such query', async () => {
    fakePartnerApi('unsupported');
    const lines: string[] = [];
    const result = await runSync({ onProgress: (line) => lines.push(line) });

    assert.deepEqual(result.apps, []);
    assert.ok(lines.some((line) => /could not look for apps without transactions/.test(line)));
    // Not recorded as a look, so a later API version gets its first one.
    assert.equal(getDb().prepare('SELECT 1 FROM sync_state WHERE key = ?').get(`org:${ORG_ID}:apps`), undefined);
  });
});

describe('public apps, from the developer page', () => {
  it('reads every live app and its api key off a real developer page', () => {
    const page = parseDeveloperPage(DEVELOPER_PAGE);
    assert.equal(page.hasNextPage, false);
    assert.deepEqual(
      page.listings.map((listing) => listing.handle),
      [
        'pro-automatic-discounts',
        'ai-auto-add-to-cart-free-gift',
        'wolfpack-product-bundles-1',
        'sf-shipping-discount',
        'blockshield',
      ],
    );
    for (const listing of page.listings) assert.match(listing.apiKey, /^[0-9a-f]{32}$/);
    assert.equal(new Set(page.listings.map((listing) => listing.apiKey)).size, 5);
    assert.deepEqual(parseDeveloperPage('<html>redesigned</html>'), { listings: [], hasNextPage: false });
  });

  it('finds the developer from a listing page', () => {
    assert.equal(
      parseDeveloperSlug('<a href="https://apps.shopify.com/partners/some-dev">Some Dev</a>'),
      'some-dev',
    );
    assert.equal(parseDeveloperSlug('<a href="/partners/other-dev">x</a>'), 'other-dev');
    assert.equal(parseDeveloperSlug('<a href="/partner/login">x</a>'), null);
  });

  const card = (handle: string, key: string) =>
    `<div data-controller="app-card" data-app-card-handle-value="${handle}" ` +
    `data-app-card-name-value="App ${handle}" ` +
    `data-app-card-icon-url-value="https://cdn.shopify.com/app-store/listing_images/${key}/icon/a.png"></div>`;
  const KEY_A = 'a'.repeat(32);
  const KEY_B = 'b'.repeat(32);

  it('follows one mapped listing to its developer, and reads the page once a day', async () => {
    const db = getDb();
    setListing('111', 'our-app');
    const asked: string[] = [];
    const fetchListing = async (handle: string) => {
      asked.push(`listing:${handle}`);
      return '<a href="https://apps.shopify.com/partners/our-dev">Our Dev</a>';
    };
    let live = [card('our-app', KEY_A), card('other-app', KEY_B)];
    const fetchDeveloper = async (slug: string, page: number) => {
      asked.push(`developer:${slug}:${page}`);
      return live.join('');
    };

    assert.equal(await refreshPublicListings(db, { fetchListing, fetchDeveloper }), true);
    assert.deepEqual(asked, ['listing:our-app', 'developer:our-dev:1']);
    assert.deepEqual([...publicApiKeys(db)].sort(), [KEY_A, KEY_B]);

    // Within the day: nothing is fetched.
    await refreshPublicListings(db, { fetchListing, fetchDeveloper });
    assert.equal(asked.length, 2);

    // An app taken off the App Store stops being public, and the developer is
    // remembered, so the listing is not asked who it belongs to again.
    live = [card('our-app', KEY_A)];
    await refreshPublicListings(db, { force: true, fetchListing, fetchDeveloper });
    assert.deepEqual(asked.slice(2), ['developer:our-dev:1']);
    assert.deepEqual([...publicApiKeys(db)], [KEY_A]);

    // A page that will not load leaves yesterday's answer standing.
    const failing = async () => {
      throw new Error('App Store returned 503');
    };
    assert.equal(await refreshPublicListings(db, { force: true, fetchListing, fetchDeveloper: failing }), true);
    assert.deepEqual([...publicApiKeys(db)], [KEY_A]);
  });

  it('says it cannot tell when no developer page can be found', async () => {
    const never = async () => {
      throw new Error('should not be asked');
    };
    assert.equal(await refreshPublicListings(getDb(), { fetchListing: never, fetchDeveloper: never }), false);
  });

  it('takes the developer from APP_STORE_DEVELOPER when nothing is mapped', async () => {
    resetEnvironment({ APP_STORE_DEVELOPER: 'https://apps.shopify.com/partners/named-dev/' });
    const asked: string[] = [];
    const fetchDeveloper = async (slug: string) => {
      asked.push(slug);
      return card('some-app', KEY_A);
    };
    try {
      assert.equal(await refreshPublicListings(getDb(), { fetchDeveloper }), true);
      assert.deepEqual(asked, ['named-dev']);
      assert.deepEqual([...publicApiKeys(getDb())], [KEY_A]);
    } finally {
      delete process.env.APP_STORE_DEVELOPER;
    }
  });
});
