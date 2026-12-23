import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, it } from 'node:test';
import { searchTermOf } from '../src/bigquery/acquisition.js';
import { getDb } from '../src/db/index.js';
import {
  buildSegments,
  segmentCustomers,
  SEGMENT_MEASURES,
  SEGMENT_WINDOWS,
  type SegmentDimension,
} from '../src/metrics/reports/segments.js';
import { importShopPlans, parseCsv, planName } from '../src/merchants/shopPlans.js';
import { createApp } from '../src/server/index.js';
import { APP_ID, resetEnvironment, seed } from './helpers.js';

const NOW = new Date('2024-06-01T00:00:00Z');
const LISTING = 'https://apps.shopify.com/app-one';

/** A listing visit and GA4's install event from the same browser. */
function visitAndInstall(shopId: string, installedAt: string, query: string) {
  const at = new Date(Date.parse(installedAt) - 60_000).toISOString();
  const db = getDb();
  db.prepare(
    `INSERT INTO listing_events (event_id, app_id, type, occurred_at, anonymous_id, page_location)
     VALUES (?, ?, 'listing_view', ?, ?, ?)`,
  ).run(`v${shopId}${at}`, APP_ID, at, `b${shopId}${at}`, `${LISTING}?${query}`);
  db.prepare(
    `INSERT INTO listing_installs (event_id, app_id, shop_id, anonymous_id, installed_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(`i${shopId}${at}`, APP_ID, shopId, `b${shopId}${at}`, new Date(installedAt).toISOString());
}

/** Marks how far GA4's export reaches, without a visit belonging to any install. */
function coverage(...instants: string[]) {
  for (const at of instants) {
    getDb()
      .prepare(
        `INSERT INTO listing_events (event_id, app_id, type, occurred_at, anonymous_id)
         VALUES (?, ?, 'listing_view', ?, 'nobody')`,
      )
      .run(`c${at}`, APP_ID, at);
  }
}

const report = (dimension: SegmentDimension) => buildSegments(getDb(), [APP_ID], dimension, NOW);
const rowOf = (dimension: SegmentDimension, key: string) =>
  report(dimension).rows.find((row) => row.key === key);

beforeEach(() => resetEnvironment());

describe('segments: keywords', () => {
  it('reads a term only where the URL holds one, folding case and spacing', () => {
    assert.deepEqual(searchTermOf(`${LISTING}?surface_type=search&surface_detail=+AIOD++App`), {
      channel: 'app_store',
      term: 'aiod app',
    });
    assert.deepEqual(searchTermOf(`${LISTING}?surface_type=search_ad&surface_detail=monk`), {
      channel: 'app_store_ad',
      term: 'monk',
    });
    assert.deepEqual(searchTermOf(`${LISTING}?st_source=autocomplete&surface_detail=autocomplete_apps`), {
      channel: 'app_store',
      term: null,
    });
    assert.deepEqual(searchTermOf(`${LISTING}?st_source=admin-web&st_campaign=admin-search`), {
      channel: 'admin',
      term: null,
    });
    assert.equal(searchTermOf(`${LISTING}?surface_type=category&surface_detail=marketing`), null);
    assert.equal(searchTermOf(`${LISTING}?utm_source=fb&utm_term=ad1`), null);
    assert.equal(searchTermOf(`${LISTING}?utm_source=google&utm_term={keyword}`), null);
    assert.equal(searchTermOf('not a url'), null);
  });

  it('groups stores by keyword and keeps unshared searches apart', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-30T10:00:00Z' },
        { shopId: '2', at: '2024-05-30T11:00:00Z' },
        { shopId: '3', at: '2024-05-30T12:00:00Z' },
      ],
    });
    visitAndInstall('1', '2024-05-30T10:00:00Z', 'surface_type=search&surface_detail=Discount');
    visitAndInstall('2', '2024-05-30T11:00:00Z', 'surface_type=search&surface_detail=discount');
    visitAndInstall('3', '2024-05-30T12:00:00Z', 'st_source=admin-web&st_campaign=admin-search');
    assert.equal(rowOf('keyword', 'keyword:app_store:discount')?.windows['7d'].installs, 2);
    assert.equal(rowOf('keyword', 'hidden')?.windows['7d'].installs, 1);
  });
});

describe('segments: counting', () => {
  it('counts a store once however often it reinstalls, and nests the windows', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-10T00:00:00Z' },
        { shopId: '1', at: '2024-05-31T12:00:00Z' },
        { shopId: '2', at: '2024-05-28T00:00:00Z' },
      ],
      uninstalls: [{ shopId: '1', at: '2024-05-20T00:00:00Z' }],
    });
    const { totals } = report('source');
    assert.equal(totals['24h'].installs, 1);
    assert.equal(totals['7d'].installs, 2);
    assert.equal(totals['30d'].installs, 2);
  });

  it('counts an uninstall by when it happened, credited to the install it ended', () => {
    seed([], {
      installs: [{ shopId: '1', at: '2024-03-01T00:00:00Z' }],
      uninstalls: [{ shopId: '1', at: '2024-05-31T00:00:01Z' }],
    });
    visitAndInstall('1', '2024-03-01T00:00:00Z', 'surface_type=search&surface_detail=discount');
    const row = rowOf('source', 'source:shopify app store / search');
    assert.deepEqual(row?.windows['24h'], { installs: 0, uninstalls: 1, sameDay: 0, converted: 0 });
  });

  it('calls an uninstall same-day within 24 hours, across midnight', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-29T23:50:00Z' },
        { shopId: '2', at: '2024-05-29T23:50:00Z' },
      ],
      uninstalls: [
        { shopId: '1', at: '2024-05-30T00:10:00Z' },
        { shopId: '2', at: '2024-05-30T23:50:00Z' },
      ],
    });
    const { totals } = report('source');
    assert.equal(totals['7d'].uninstalls, 2);
    assert.equal(totals['7d'].sameDay, 1);
  });

  it('does not call a store closing an uninstall', () => {
    seed([], {
      installs: [{ shopId: '1', at: '2024-05-30T00:00:00Z' }],
      closes: [{ shopId: '1', at: '2024-05-30T05:00:00Z' }],
    });
    assert.equal(report('source').totals['7d'].uninstalls, 0);
  });

  it('counts a store as converted once it has paid', () => {
    seed(
      [
        { chargeRef: '1', shopId: '1', amount: 10, activatedAt: '2024-05-26T00:00:00Z', firstSaleAt: '2024-05-27T00:00:00Z' },
        { chargeRef: '2', shopId: '2', amount: 10, activatedAt: '2024-05-26T00:00:00Z' },
      ],
      {
        installs: [
          { shopId: '1', at: '2024-05-26T00:00:00Z' },
          { shopId: '2', at: '2024-05-26T00:00:00Z' },
        ],
      },
    );
    const { totals } = report('source');
    assert.equal(totals['7d'].installs, 2);
    assert.equal(totals['7d'].converted, 1);
  });
});

describe('segments: installs with no source', () => {
  it('separates data that has not landed, or never existed, from an untracked install', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-05T00:00:00Z' },
        { shopId: '2', at: '2024-05-20T00:00:00Z' },
        { shopId: '3', at: '2024-05-31T20:00:00Z' },
      ],
    });
    coverage('2024-05-10T00:00:00.000Z', '2024-05-31T00:00:00.000Z');
    assert.equal(rowOf('source', 'no_data')?.windows['30d'].installs, 1);
    assert.equal(rowOf('source', 'not_recorded')?.windows['30d'].installs, 1);
    assert.equal(rowOf('source', 'pending')?.windows['30d'].installs, 1);
  });
});

const HEADER = 'Shop name,Shop domain,Shop email,Shop country,Shop plan,Install date,Attribution';
const merchants = (date: string, plans: Record<string, string>) =>
  [HEADER, ...Object.entries(plans).map(([id, plan]) => `"A, ""B"" C",S${id}.example,a@b.c,US,${plan},${date} 10:00:00 UTC,Organic`)].join('\n');

describe('segments: Shopify plan', () => {
  it('reads quoted commas, quotes and line breaks', () => {
    assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, ""y""\nz",\r\n'), [['a', 'b'], ['x, "y"\nz', '']]);
  });

  it('keeps a store’s plan after it leaves, and says when there is none', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-30T00:00:00Z' },
        { shopId: '2', at: '2024-05-30T00:00:00Z' },
      ],
      uninstalls: [{ shopId: '1', at: '2024-05-31T12:00:00Z' }],
    });
    assert.equal(report('plan').plansAsOf, null);
    assert.deepEqual(importShopPlans(merchants('2024-05-30', { 1: 'Basic', 77: 'Plus' })), {
      stores: 2,
      matched: 1,
      asOf: '2024-05-30T10:00:00.000Z',
    });
    importShopPlans(merchants('2024-05-31', { 88: 'Grow' }));
    assert.equal(rowOf('plan', 'plan:Basic')?.windows['24h'].uninstalls, 1);
    assert.equal(rowOf('plan', 'no_plan')?.windows['7d'].installs, 1);
    assert.equal(report('plan').plansAsOf, '2024-05-31T10:00:00.000Z');
  });

  it('prefers the newer export, but never lets Inactive hide a plan', () => {
    seed([], { installs: [{ shopId: '1', at: '2024-05-30T00:00:00Z' }] });
    const plan = () => report('plan').rows[0]?.label;
    importShopPlans(merchants('2024-05-20', { 1: 'Inactive' }));
    assert.equal(plan(), 'Inactive');
    importShopPlans(merchants('2024-05-10', { 1: 'Basic' }));
    assert.equal(plan(), 'Basic');
    importShopPlans(merchants('2024-05-25', { 1: 'Grow' }));
    importShopPlans(merchants('2024-05-15', { 1: 'Basic' }));
    assert.equal(plan(), 'Grow');
    importShopPlans(merchants('2024-05-28', { 1: 'Inactive' }));
    assert.equal(plan(), 'Grow');
  });
});

describe('segments: plans from the app’s own database', () => {
  const appExport = (plans: Record<string, string>) =>
    ['myshopifyDomain,plan_publicDisplayName', ...Object.entries(plans).map(([id, plan]) => `s${id}.example,${plan}`)].join('\n');
  const plan = () => report('plan').rows[0]?.label;

  it('gives one name to what the two files call differently', () => {
    const names = {
      Grow: ['Grow', 'Shopify'],
      Plus: ['Plus', 'Shopify Plus'],
      'Development store': ['Partner Test', 'Client transfer', 'Developer Preview', 'Shopify Plus App Development', 'Plus Partner Sandbox'],
      Inactive: ['Inactive', 'Frozen', 'cancelled', 'Pause and Build'],
      'Shopify trial': ['trial', 'Plus Trial'],
      Other: ['Custom', 'staff', 'NPO Full'],
      'Brand New': ['Brand New'],
    };
    for (const [name, raws] of Object.entries(names)) for (const raw of raws) assert.equal(planName(raw), name);
  });

  it('is dated by its import, and a merchants file cannot pass a development store off as a real one', () => {
    seed([], { installs: [{ shopId: '1', at: '2024-05-30T00:00:00Z' }] });
    importShopPlans(merchants('2024-05-20', { 1: 'Plus' }));
    assert.equal(plan(), 'Plus');
    importShopPlans(appExport({ 1: 'Shopify Plus App Development' }), getDb(), NOW);
    assert.equal(plan(), 'Development store');
    assert.equal(report('plan').plansAsOf, NOW.toISOString());
    importShopPlans(merchants('2024-06-20', { 1: 'Plus' }));
    assert.equal(plan(), 'Development store');
    importShopPlans(appExport({ 1: 'Basic' }), getDb(), new Date('2024-07-01T00:00:00Z'));
    assert.equal(plan(), 'Basic');
  });
});

describe('segments: customer lists', () => {
  it('lists exactly the stores each figure counted', () => {
    seed([], {
      installs: [
        { shopId: '1', at: '2024-05-30T00:00:00Z' },
        { shopId: '2', at: '2024-05-31T12:00:00Z' },
        { shopId: '3', at: '2024-05-12T00:00:00Z' },
      ],
      uninstalls: [{ shopId: '1', at: '2024-05-30T01:00:00Z' }],
    });
    visitAndInstall('1', '2024-05-30T00:00:00Z', 'surface_type=search&surface_detail=discount');
    for (const dimension of ['source', 'keyword', 'plan'] as const) {
      const built = report(dimension);
      for (const { key: window } of SEGMENT_WINDOWS) {
        for (const measure of SEGMENT_MEASURES) {
          for (const row of built.rows) {
            const listed = segmentCustomers(getDb(), [APP_ID], { dimension, measure, window, segment: row.key }, NOW);
            assert.equal(listed.length, row.windows[window][measure]);
          }
        }
      }
    }
    const [store] = segmentCustomers(getDb(), [APP_ID], { dimension: 'keyword', measure: 'sameDay', window: '7d' }, NOW);
    assert.equal(store?.shopId, '1');
    assert.equal(store?.keyword, 'discount');
  });

  it('splits every row by Shopify plan, and lists the stores behind each figure', () => {
    seed(
      [{ chargeRef: '1', shopId: '1', amount: 10, activatedAt: '2024-05-30T00:00:00Z', firstSaleAt: '2024-05-31T00:00:00Z' }],
      {
        installs: [
          { shopId: '1', at: '2024-05-30T00:00:00Z' },
          { shopId: '2', at: '2024-05-30T00:00:00Z' },
          { shopId: '3', at: '2024-05-30T00:00:00Z' },
          { shopId: '4', at: '2024-05-12T00:00:00Z' },
        ],
        uninstalls: [{ shopId: '3', at: '2024-05-30T01:00:00Z' }],
      },
    );
    for (const id of ['1', '2', '3']) {
      visitAndInstall(id, '2024-05-30T00:00:00Z', 'surface_type=search&surface_detail=discount');
    }
    importShopPlans(merchants('2024-05-31', { 1: 'Plus', 2: 'Plus', 3: 'Basic' }));

    const discount = rowOf('keyword', 'keyword:app_store:discount')!;
    assert.equal(discount.plans['plan:Plus']!['30d'].installs, 2);
    assert.equal(discount.plans['plan:Plus']!['30d'].converted, 1);
    assert.equal(discount.plans['plan:Basic']!['30d'].sameDay, 1);
    assert.equal(discount.plans['no_plan'], undefined);
    assert.deepEqual(report('source').plans.map((plan) => plan.label), ['Basic', 'Plus', 'Shopify plan not known']);

    for (const dimension of ['source', 'keyword'] as const) {
      const built = report(dimension);
      for (const { key: window } of SEGMENT_WINDOWS) {
        for (const measure of SEGMENT_MEASURES) {
          for (const row of built.rows) {
            let sum = 0;
            for (const plan of built.plans) {
              const value = row.plans[plan.key]?.[window][measure] ?? 0;
              const query = { dimension, measure, window, segment: row.key, plan: plan.key };
              assert.equal(segmentCustomers(getDb(), [APP_ID], query, NOW).length, value);
              sum += value;
            }
            assert.equal(sum, row.windows[window][measure]);
          }
          for (const plan of built.plans) {
            const down = built.rows.reduce((sum, row) => sum + (row.plans[plan.key]?.[window][measure] ?? 0), 0);
            assert.equal(down, plan.windows[window][measure]);
          }
        }
      }
    }
  });

  it('serves both routes, and refuses what it does not know', async () => {
    seed([], { installs: [{ shopId: '1', at: '2024-05-30T00:00:00Z' }] });
    const server = createApp().listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/segments`;
      assert.equal((await fetch(`${base}?dimension=keyword`)).status, 200);
      const list = await fetch(`${base}/customers?window=7d&asOf=${NOW.toISOString()}`);
      assert.equal(((await list.json()) as { customers: unknown[] }).customers.length, 1);
      const upload = (body: string) =>
        fetch(`${base}/plans`, { method: 'POST', headers: { 'content-type': 'text/csv' }, body });
      assert.equal((await upload(merchants('2024-05-30', { 1: 'Basic' }))).status, 200);
      const refused = await upload('Date,Event,Details,Shop domain\n');
      assert.equal(refused.status, 400);
      assert.match(((await refused.json()) as { error: string }).error, /plan_publicDisplayName/);
      assert.equal((await fetch(`${base}?dimension=nope`)).status, 400);
      assert.equal((await fetch(`${base}/customers?asOf=nope`)).status, 400);
      assert.equal((await fetch(`${base}?appIds=222`)).status, 403);
    } finally {
      server.close();
    }
  });
});
