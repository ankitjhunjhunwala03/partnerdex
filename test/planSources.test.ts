import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getDb } from '../src/db/index.js';
import { connectPlanSource, listPlanSources, removePlanSource, syncPlanSources } from '../src/merchants/planSources.js';
import { importShopPlans } from '../src/merchants/shopPlans.js';
import { createApp } from '../src/server/index.js';
import { APP_ID, resetEnvironment, seed } from './helpers.js';

const SECRET = 'a-long-enough-secret';
type Shop = { domain: string; plan: string; uninstalled_at?: string | null };

let server: Server;
let url: string;
let requests: IncomingMessage[];
/** What the stand-in app answers, page by page. */
let pages: Shop[][];
let answer: ((response: ServerResponse) => void) | null;

beforeEach(async () => {
  resetEnvironment();
  seed([], { installs: [{ shopId: '1', at: '2024-05-30T00:00:00Z' }] });
  getDb().prepare(`INSERT INTO apps (id, name, discovered_at) VALUES (?, 'App One', '2024-01-01')`).run(APP_ID);
  requests = [];
  answer = null;
  pages = [[{ domain: 'a.myshopify.com', plan: 'Basic' }]];
  server = createServer((request, response) => {
    requests.push(request);
    if (answer) return answer(response);
    if (request.headers.authorization !== `Bearer ${SECRET}`) {
      response.writeHead(401).end('{}');
      return;
    }
    const page = Number(new URL(request.url!, 'http://x').searchParams.get('cursor') ?? 0);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ shops: pages[page], next_cursor: page + 1 < pages.length ? String(page + 1) : null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/plans`;
});
afterEach(() => server.close());

const plans = () =>
  Object.fromEntries(
    (getDb().prepare('SELECT domain, plan FROM shop_plans').all() as Shop[]).map((row) => [row.domain, row.plan]),
  );
const connect = (input = { url, secret: SECRET }) => connectPlanSource(APP_ID, input);
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

describe('plan sources: connecting', () => {
  it('reads every page and shows only a hint of the secret', async () => {
    pages.push([{ domain: 'B.myshopify.com', plan: 'Shopify Plus' }]);
    const source = await connect();
    assert.deepEqual(plans(), { 'a.myshopify.com': 'Basic', 'b.myshopify.com': 'Plus' });
    assert.equal(source.stores, 2);
    assert.equal(source.secretHint, 'cret');
    assert.ok(!JSON.stringify(listPlanSources([APP_ID])).includes(SECRET));
  });

  it('stores nothing when the app refuses, or a later page fails', async () => {
    await assert.rejects(connect({ url, secret: 'a-wrong-but-long-secret' }), /refused the secret/);
    pages.push(null as never);
    await assert.rejects(connect(), /list of stores/);
    assert.deepEqual(plans(), {});
    assert.equal(listPlanSources([APP_ID])[0]!.url, null);
  });

  it('refuses plain http off this machine, and never follows a redirect', async () => {
    await assert.rejects(connect({ url: 'http://example.com/plans', secret: SECRET }), /https/);
    answer = (response) => response.writeHead(302, { location: `${url}/elsewhere` }).end();
    await assert.rejects(connect(), /redirected/);
    assert.equal(requests.length, 1);
  });

  it('keeps the stored secret for the same host only', async () => {
    await connect();
    await connect({ url: `${url}?v=2`, secret: '' });
    const before = requests.length;
    await assert.rejects(connect({ url: url.replace('127.0.0.1', 'localhost'), secret: '' }), /Enter the secret/);
    assert.equal(requests.length, before);
  });
});

describe('plan sources: syncing', () => {
  it('reads again after an hour, and picks up a changed plan', async () => {
    await connect();
    pages = [[{ domain: 'a.myshopify.com', plan: 'Advanced' }]];
    assert.deepEqual((await syncPlanSources(getDb(), [APP_ID], { now: later(59) })).apps, []);
    assert.deepEqual((await syncPlanSources(getDb(), [APP_ID], { now: later(61) })).apps, [APP_ID]);
    assert.deepEqual(plans(), { 'a.myshopify.com': 'Advanced' });
  });

  it('keeps the last plans when the app is down, says so, and recovers', async () => {
    await connect();
    answer = (response) => response.writeHead(500).end();
    const failed = await syncPlanSources(getDb(), [APP_ID], { now: later(61) });
    assert.equal(failed.failed.length, 1);
    assert.deepEqual(plans(), { 'a.myshopify.com': 'Basic' });
    assert.match(listPlanSources([APP_ID])[0]!.lastError!, /500/);

    answer = null;
    await syncPlanSources(getDb(), [APP_ID], { now: later(122) });
    assert.equal(listPlanSources([APP_ID])[0]!.lastError, null);
  });

  it('does not let a store that left one app overwrite its plan in another', async () => {
    importShopPlans('myshopifyDomain,plan_publicDisplayName\na.myshopify.com,Plus\n', getDb(), new Date('2024-06-01'));
    pages = [[{ domain: 'a.myshopify.com', plan: 'Basic', uninstalled_at: '2024-01-01T00:00:00Z' }]];
    await connect();
    assert.deepEqual(plans(), { 'a.myshopify.com': 'Plus' });
  });

  it('stops reading an app once it is disconnected, and keeps its plans', async () => {
    await connect();
    removePlanSource(APP_ID);
    const before = requests.length;
    await syncPlanSources(getDb(), [APP_ID], { force: true });
    assert.equal(requests.length, before);
    assert.deepEqual(plans(), { 'a.myshopify.com': 'Basic' });
  });
});

describe('plan sources: routes', () => {
  it('connects, lists without the secret, and disconnects', async () => {
    const app = createApp().listen(0);
    try {
      const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/segments/plan-sources`;
      const put = (id: string, body: unknown) =>
        fetch(`${base}/${id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      assert.equal((await put('404', { url, secret: SECRET })).status, 404);
      assert.equal((await put(APP_ID, {})).status, 400);
      const saved = await put(APP_ID, { url, secret: SECRET });
      assert.equal(saved.status, 200);
      assert.ok(!(await saved.text()).includes(SECRET));
      const list = await (await fetch(base)).text();
      assert.ok(list.includes(url) && !list.includes(SECRET));
      assert.equal((await fetch(`${base}/${APP_ID}`, { method: 'DELETE' })).status, 204);
      assert.equal(listPlanSources([APP_ID])[0]!.url, null);
    } finally {
      app.close();
    }
  });
});
