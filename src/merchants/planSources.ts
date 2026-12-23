import { getDb, type Db } from '../db/index.js';
import { MetricRequestError } from '../metrics/context.js';
import { saveShopPlans, type ShopPlan } from './shopPlans.js';

/**
 * Reads store plans from an API each app serves over its own database, since
 * the Partner API has none:
 *
 *   GET <url>?cursor=…    Authorization: Bearer <secret>
 *   { "shops": [{ "domain", "plan", "uninstalled_at" }], "next_cursor" }
 *
 * A store that has left is dated by `uninstalled_at`. The app stopped hearing
 * about it then, so its plan must not pass for current where another app still
 * has the store.
 */

/** Plans move slowly; the sync runs every few minutes. */
const EVERY_MS = 60 * 60 * 1000;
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
  stores: number;
  failed: Array<{ appId: string; reason: string }>;
}

interface SourceRow {
  app_id: string;
  url: string;
  secret: string;
  attempted_at: string | null;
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

async function fetchPage(url: URL, secret: string): Promise<{ shops: ShopPlan[]; next: string | null }> {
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

  const body = (await response.json().catch(() => null)) as { shops?: unknown; next_cursor?: unknown } | null;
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
  return { shops, next: typeof body.next_cursor === 'string' && body.next_cursor ? body.next_cursor : null };
}

/** Every page, before any of it is saved, so a failure half way changes nothing. */
async function fetchPlans(address: string, secret: string): Promise<ShopPlan[]> {
  const url = checkUrl(address);
  const plans: ShopPlan[] = [];
  const seen = new Set<string>();
  for (;;) {
    const { shops, next } = await fetchPage(url, secret);
    plans.push(...shops);
    if (!next) break;
    if (seen.has(next) || seen.size >= MAX_PAGES) {
      throw new MetricRequestError('The app’s list of stores never ends.', 502);
    }
    seen.add(next);
    url.searchParams.set('cursor', next);
  }
  if (plans.length === 0) throw new MetricRequestError('The app answered with no stores.', 502);
  return plans;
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

  const plans = await fetchPlans(url.href, secret);
  const now = new Date().toISOString();
  db.transaction(() => {
    const { stores } = saveShopPlans(plans, 'app', now, db);
    db.prepare(
      `INSERT INTO shop_plan_sources (app_id, url, secret, secret_hint, attempted_at, synced_at, stores)
       VALUES (@appId, @url, @secret, @hint, @now, @now, @stores)
       ON CONFLICT (app_id) DO UPDATE SET
         url = excluded.url, secret = excluded.secret, secret_hint = excluded.secret_hint,
         attempted_at = excluded.attempted_at, synced_at = excluded.synced_at,
         stores = excluded.stores, last_error = NULL`,
    ).run({ appId, url: url.href, secret, hint: secret.slice(-4), now, stores });
  })();
  return listPlanSources([appId], db)[0]!;
}

/** Forgets the address and the secret. Plans already read are kept. */
export function removePlanSource(appId: string, db: Db = getDb()): void {
  db.prepare('DELETE FROM shop_plan_sources WHERE app_id = ?').run(appId);
}

/** Reads each connected app at most hourly. An app that fails keeps its last known plans. */
export async function syncPlanSources(
  db: Db,
  appIds: string[],
  options: { force?: boolean; onProgress?: (message: string) => void; now?: Date } = {},
): Promise<PlanSyncResult> {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const result: PlanSyncResult = { apps: [], stores: 0, failed: [] };
  const sources = (db.prepare('SELECT * FROM shop_plan_sources ORDER BY app_id').all() as SourceRow[]).filter(
    (source) =>
      appIds.includes(source.app_id) &&
      (options.force || !source.attempted_at || now.getTime() - Date.parse(source.attempted_at) >= EVERY_MS),
  );

  // Matched on the address too: the source may have been changed or removed
  // while its old address was being read.
  const record = db.prepare(
    `UPDATE shop_plan_sources
        SET attempted_at = @at, last_error = @error,
            synced_at = CASE WHEN @error IS NULL THEN @at ELSE synced_at END,
            stores = COALESCE(@stores, stores)
      WHERE app_id = @appId AND url = @url`,
  );
  for (const { app_id: appId, url, secret } of sources) {
    try {
      const plans = await fetchPlans(url, secret);
      const { stores } = saveShopPlans(plans, 'app', at, db);
      record.run({ appId, url, at, error: null, stores });
      result.apps.push(appId);
      result.stores += stores;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      record.run({ appId, url, at, error: reason, stores: null });
      result.failed.push({ appId, reason });
      options.onProgress?.(`Shopify plans (${appId}): ${reason}`);
    }
  }
  if (result.stores > 0) {
    options.onProgress?.(`Shopify plans: ${result.stores} store(s) from ${result.apps.length} app(s).`);
  }
  return result;
}
