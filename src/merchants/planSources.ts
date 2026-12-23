import { getDb, type Db } from '../db/index.js';
import { MetricRequestError } from '../metrics/context.js';
import { saveShopPlans, type ShopPlan } from './shopPlans.js';

/**
 * Reads store plans from an API each app serves over its own database, since
 * the Partner API has none:
 *
 *   GET <url>?updated_since=…&cursor=…    Authorization: Bearer <secret>
 *   { "shops": [{ "domain", "plan", "uninstalled_at" }], "as_of", "next_cursor" }
 *
 * Each sync asks only for the stores that changed since the `as_of` it was last
 * given, and once a day for all of them, in case a change was missed. An app
 * that sends no `as_of` is read whole every time.
 *
 * A store that has left is dated by `uninstalled_at`. The app stopped hearing
 * about it then, so its plan must not pass for current where another app still
 * has the store.
 */

const FULL_EVERY_MS = 24 * 60 * 60 * 1000;
/** Asked for again each time, for a save that was still being committed at the last read. */
const OVERLAP_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 1_000;

export interface PlanSourceView {
  appId: string;
  appName: string | null;
  /** Null until the app is connected. */
  url: string | null;
  secretHint: string | null;
  syncedAt: string | null;
  stores: number | null;
  lastError: string | null;
}

export interface PlanSyncResult {
  apps: string[];
  /** Stores read, which on most syncs is only the ones that changed. */
  stores: number;
  failed: Array<{ appId: string; reason: string }>;
}

interface SourceRow {
  app_id: string;
  url: string;
  secret: string;
  read_to: string | null;
  full_at: string | null;
}

export function listPlanSources(appIds: string[], db: Db = getDb()): PlanSourceView[] {
  return db
    .prepare(
      `SELECT a.id AS appId, a.name AS appName, s.url, s.secret_hint AS secretHint,
              s.synced_at AS syncedAt, s.stores, s.last_error AS lastError
         FROM apps a LEFT JOIN shop_plan_sources s ON s.app_id = a.id
        WHERE a.id IN (${appIds.map(() => '?').join(',')})
        ORDER BY a.name`,
    )
    .all(...appIds) as PlanSourceView[];
}

/** HTTPS, because the secret travels with every request. */
function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new MetricRequestError('Enter the full address of the app’s plans API, starting with https://.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new MetricRequestError('The address must start with https://, because the secret is sent to it.');
  }
  if (url.username || url.password) {
    throw new MetricRequestError('Put the secret in its own field, not in the address.');
  }
  return url;
}

interface Page {
  shops: ShopPlan[];
  asOf: string | null;
  next: string | null;
}

async function fetchPage(url: URL, secret: string): Promise<Page> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${secret}`, accept: 'application/json' },
      // A redirect would carry the request somewhere nobody entered.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new MetricRequestError(
      timedOut ? 'The app did not answer in time.' : 'Could not reach that address, or it redirected elsewhere.',
      502,
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new MetricRequestError('The app refused the secret.', 502);
  }
  if (response.status === 503) {
    throw new MetricRequestError('The app answered 503. Its secret may not be set on the server yet.', 502);
  }
  if (!response.ok) throw new MetricRequestError(`The app answered ${response.status}.`, 502);

  const body = (await response.json().catch(() => null)) as {
    shops?: unknown;
    as_of?: unknown;
    next_cursor?: unknown;
  } | null;
  if (!body || !Array.isArray(body.shops)) {
    throw new MetricRequestError('That address did not answer with a list of stores.', 502);
  }
  const now = Date.now();
  const shops: ShopPlan[] = [];
  for (const shop of body.shops as Array<Record<string, unknown> | null>) {
    if (typeof shop?.domain !== 'string' || typeof shop.plan !== 'string') continue;
    const left = typeof shop.uninstalled_at === 'string' ? Date.parse(shop.uninstalled_at) : NaN;
    shops.push({
      domain: shop.domain,
      plan: shop.plan,
      ...(Number.isNaN(left) ? {} : { asOf: new Date(Math.min(left, now)).toISOString() }),
    });
  }
  const asOf = typeof body.as_of === 'string' ? Date.parse(body.as_of) : NaN;
  return {
    shops,
    asOf: Number.isNaN(asOf) ? null : new Date(asOf).toISOString(),
    next: typeof body.next_cursor === 'string' && body.next_cursor ? body.next_cursor : null,
  };
}

/**
 * Every page, before any of it is saved, so a failure half way changes nothing.
 * `readTo` is the first page's time: a change made during the rest is then asked
 * for again.
 */
async function fetchPlans(
  address: string,
  secret: string,
  since: string | null = null,
): Promise<{ plans: ShopPlan[]; readTo: string | null }> {
  const url = checkUrl(address);
  if (since) url.searchParams.set('updated_since', new Date(Date.parse(since) - OVERLAP_MS).toISOString());
  let readTo: string | null = null;
  const plans: ShopPlan[] = [];
  const seen = new Set<string>();
  for (;;) {
    const { shops, asOf, next } = await fetchPage(url, secret);
    if (seen.size === 0) readTo = asOf;
    plans.push(...shops);
    if (!next) break;
    if (seen.has(next) || seen.size >= MAX_PAGES) {
      throw new MetricRequestError('The app’s list of stores never ends.', 502);
    }
    seen.add(next);
    url.searchParams.set('cursor', next);
  }
  if (plans.length === 0 && !since) throw new MetricRequestError('The app answered with no stores.', 502);
  return { plans, readTo };
}

/**
 * Connects an app, or changes its connection, by reading it once: nothing is
 * stored unless that works. A blank secret keeps the stored one, but only for
 * the same host, so it is never sent anywhere it was not entered for.
 */
export async function connectPlanSource(
  appId: string,
  input: { url: string; secret: string },
  db: Db = getDb(),
): Promise<PlanSourceView> {
  const url = checkUrl(input.url);
  const existing = db.prepare('SELECT * FROM shop_plan_sources WHERE app_id = ?').get(appId) as SourceRow | undefined;
  const keep = existing && new URL(existing.url).origin === url.origin ? existing.secret : '';
  const secret = input.secret.trim() || keep;
  if (!secret) throw new MetricRequestError('Enter the secret set on the app’s server.');
  if (!/^[\x21-\x7e]{16,}$/.test(secret)) {
    throw new MetricRequestError('The secret must be at least 16 characters, with no spaces.');
  }

  const { plans, readTo } = await fetchPlans(url.href, secret);
  const now = new Date().toISOString();
  db.transaction(() => {
    const { stores } = saveShopPlans(plans, 'app', now, db);
    db.prepare(
      `INSERT INTO shop_plan_sources (app_id, url, secret, secret_hint, synced_at, read_to, full_at, stores)
       VALUES (@appId, @url, @secret, @hint, @now, @readTo, @now, @stores)
       ON CONFLICT (app_id) DO UPDATE SET
         url = excluded.url, secret = excluded.secret, secret_hint = excluded.secret_hint,
         synced_at = excluded.synced_at, read_to = excluded.read_to, full_at = excluded.full_at,
         stores = excluded.stores, last_error = NULL`,
    ).run({ appId, url: url.href, secret, hint: secret.slice(-4), now, readTo, stores });
  })();
  return listPlanSources([appId], db)[0]!;
}

/** Forgets the address and the secret. Plans already read are kept. */
export function removePlanSource(appId: string, db: Db = getDb()): void {
  db.prepare('DELETE FROM shop_plan_sources WHERE app_id = ?').run(appId);
}

/** Reads what changed in each connected app. One that fails keeps its last known plans. */
export async function syncPlanSources(
  db: Db,
  appIds: string[],
  options: { force?: boolean; onProgress?: (message: string) => void; now?: Date } = {},
): Promise<PlanSyncResult> {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const result: PlanSyncResult = { apps: [], stores: 0, failed: [] };
  const sources = (db.prepare('SELECT * FROM shop_plan_sources ORDER BY app_id').all() as SourceRow[]).filter((source) =>
    appIds.includes(source.app_id),
  );

  // Matched on the address too: the source may have been changed or removed
  // while its old address was being read.
  const succeeded = db.prepare(
    `UPDATE shop_plan_sources
        SET synced_at = @at, last_error = NULL, read_to = @readTo,
            full_at = CASE WHEN @full THEN @at ELSE full_at END,
            stores = CASE WHEN @full THEN @stores ELSE stores END
      WHERE app_id = @appId AND url = @url`,
  );
  const failed = db.prepare('UPDATE shop_plan_sources SET last_error = @reason WHERE app_id = @appId AND url = @url');
  for (const { app_id: appId, url, secret, read_to: lastRead, full_at: fullAt } of sources) {
    const full = options.force || !lastRead || !fullAt || now.getTime() - Date.parse(fullAt) >= FULL_EVERY_MS;
    try {
      const { plans, readTo } = await fetchPlans(url, secret, full ? null : lastRead);
      const stores = plans.length > 0 ? saveShopPlans(plans, 'app', at, db).stores : 0;
      succeeded.run({ appId, url, at, readTo, full: full ? 1 : 0, stores });
      result.apps.push(appId);
      result.stores += stores;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.run({ appId, url, reason });
      result.failed.push({ appId, reason });
      options.onProgress?.(`Shopify plans (${appId}): ${reason}`);
    }
  }
  if (result.stores > 0) {
    options.onProgress?.(`Shopify plans: ${result.stores} store(s) read from ${result.apps.length} app(s).`);
  }
  return result;
}
