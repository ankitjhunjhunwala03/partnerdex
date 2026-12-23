import { getDb, type Db } from '../db/index.js';
import { MetricRequestError } from '../metrics/context.js';

/**
 * Each store's own Shopify plan (Basic, Grow, Advanced, Plus…), which is not
 * the app's plan even where the names coincide.
 *
 * No Partner API gives this. It comes from the app's own API, read on every sync
 * (planSources.ts), or from either of two files:
 *
 *   - An export of the app's own database, one row per store with its
 *     `plan.publicDisplayName`. It keeps stores that have uninstalled.
 *   - The Partner Dashboard's "Current merchants" CSV, which lists only the
 *     stores that have the app on the day it is exported.
 *
 * What each file said is kept, so a store that leaves later still has a plan.
 * Kept by domain rather than shop id, because a file can name stores the next
 * sync has yet to bring in. No other column, emails included, is stored.
 */

export type PlanSource = 'app' | 'merchants';

const FILES: Array<{ source: PlanSource; domain: string; plan: string; installed?: string }> = [
  { source: 'merchants', domain: 'shop domain', plan: 'shop plan', installed: 'install date' },
  { source: 'app', domain: 'myshopifydomain', plan: 'plan_publicdisplayname' },
];

export const DEVELOPMENT_PLAN = 'Development store';
export const INACTIVE_PLAN = 'Inactive';
export const TRIAL_PLAN = 'Shopify trial';
export const OTHER_PLAN = 'Other';

/** Smallest plan first, then what is not a paid plan. A name not listed follows them. */
const PLAN_ORDER = ['Basic', 'Grow', 'Advanced', 'Plus', TRIAL_PLAN, DEVELOPMENT_PLAN, INACTIVE_PLAN, OTHER_PLAN];

export function comparePlans(a: string, b: string): number {
  const rank = (plan: string) => (PLAN_ORDER.includes(plan) ? PLAN_ORDER.indexOf(plan) : PLAN_ORDER.length);
  return rank(a) - rank(b) || a.localeCompare(b);
}

/**
 * One name per plan. The two files name the same plan differently, and Grow was
 * called "Shopify" until 2025, which is what stores that left before then still
 * say. A name not listed is kept as it is, so a new plan shows up as itself.
 */
export function planName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (/development|developer preview|partner sandbox|^partner test$|^client transfer$/.test(name)) {
    return DEVELOPMENT_PLAN;
  }
  if (/^(inactive|frozen|cancelled|pause and build)$/.test(name)) return INACTIVE_PLAN;
  if (/^(plus )?trial$/.test(name)) return TRIAL_PLAN;
  if (/^(custom|staff|staff_business|npo (full|lite)|shopify (starter|alumni))$/.test(name)) return OTHER_PLAN;
  if (name === 'basic') return 'Basic';
  if (name === 'grow' || name === 'shopify') return 'Grow';
  if (name === 'advanced') return 'Advanced';
  if (name === 'plus' || name === 'shopify plus' || name === 'enterprise') return 'Plus';
  return raw.trim();
}

export interface ShopPlanImport {
  /** Stores in the file. */
  stores: number;
  /** Of those, the ones already synced; the rest match once they are. */
  matched: number;
  asOf: string;
}

/** Quoted fields may hold commas, line breaks and doubled quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || field !== '') rows.push(row);
    row = [];
    field = '';
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') endRow();
    else if (char !== '\r') field += char;
  }
  endRow();
  return rows;
}

export function importShopPlans(csv: string, db: Db = getDb(), now = new Date()): ShopPlanImport {
  const [header = [], ...rows] = parseCsv(csv);
  const columns = header.map((name) => name.trim().toLowerCase());
  const file = FILES.find((entry) => columns.includes(entry.domain) && columns.includes(entry.plan));
  if (!file) {
    throw new MetricRequestError(
      'This file has no Shopify plan column. It needs either myshopifyDomain and plan_publicDisplayName, or the Partner Dashboard’s Export current merchants file.',
    );
  }
  const domainAt = columns.indexOf(file.domain);
  const planAt = columns.indexOf(file.plan);
  const installedAt = file.installed ? columns.indexOf(file.installed) : -1;

  const plans: ShopPlan[] = [];
  // Neither file carries its export date. The newest install in a merchants
  // file is the latest moment it is known to describe; an app export has no
  // dates at all and is taken as current.
  let newest = '';
  for (const row of rows) {
    const domain = row[domainAt]?.trim().toLowerCase();
    const plan = row[planAt]?.trim();
    if (!domain || !plan) continue;
    plans.push({ domain, plan });
    const installed = new Date((row[installedAt] ?? '').trim().replace(' UTC', 'Z').replace(' ', 'T'));
    if (!Number.isNaN(installed.getTime()) && installed.toISOString() > newest) newest = installed.toISOString();
  }
  if (plans.length === 0) throw new MetricRequestError('This file lists no stores.');
  const asOf = newest || now.toISOString();
  const saved = saveShopPlans(plans, file.source, asOf, db);
  db.prepare(
    `INSERT INTO shop_plan_imports (as_of, stores) VALUES (?, ?)
     ON CONFLICT (as_of) DO UPDATE SET stores = excluded.stores`,
  ).run(asOf, saved.stores);
  return { ...saved, asOf };
}

export interface ShopPlan {
  domain: string;
  /** As its source spells it. */
  plan: string;
  /** When this was last true, where that is not when it was read. */
  asOf?: string;
}

export function saveShopPlans(
  plans: ShopPlan[],
  source: PlanSource,
  asOf: string,
  db: Db = getDb(),
): Pick<ShopPlanImport, 'stores' | 'matched'> {
  // An older reading never overwrites a newer one, with two exceptions.
  // "Inactive" says a subscription lapsed, not which plan it was, so it never
  // replaces a plan and any plan replaces it. And a merchants file calls a
  // development store by the plan it simulates, so it cannot overrule the
  // app's own word.
  const save = db.prepare(
    `INSERT INTO shop_plans (domain, plan, source, as_of) VALUES (@domain, @plan, @source, @asOf)
     ON CONFLICT (domain) DO UPDATE
        SET plan = excluded.plan, source = excluded.source, as_of = excluded.as_of
      WHERE CASE
              WHEN excluded.plan = @inactive THEN shop_plans.plan = @inactive AND excluded.as_of >= shop_plans.as_of
              WHEN shop_plans.plan = @inactive THEN 1
              WHEN shop_plans.plan = @development AND shop_plans.source = 'app' AND excluded.source = 'merchants' THEN 0
              ELSE excluded.as_of >= shop_plans.as_of
            END`,
  );
  const known = db.prepare('SELECT 1 FROM shops WHERE LOWER(myshopify_domain) = ? LIMIT 1');
  const domains = new Set<string>();
  let matched = 0;
  db.transaction(() => {
    for (const entry of plans) {
      const domain = entry.domain.trim().toLowerCase();
      if (!domain || !entry.plan.trim()) continue;
      save.run({
        domain,
        plan: planName(entry.plan),
        source,
        asOf: entry.asOf ?? asOf,
        inactive: INACTIVE_PLAN,
        development: DEVELOPMENT_PLAN,
      });
      if (!domains.has(domain) && known.get(domain)) matched += 1;
      domains.add(domain);
    }
    db.prepare(`DELETE FROM metric_cache WHERE key LIKE 'segments%'`).run();
  })();

  return { stores: domains.size, matched };
}

export function shopPlansById(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT s.id, p.plan FROM shops s
         JOIN shop_plans p ON p.domain = LOWER(s.myshopify_domain)`,
    )
    .all() as Array<{ id: string; plan: string }>;
  return new Map(rows.map((row) => [row.id, row.plan]));
}

/** Every plan a synced store is on, in display order. */
export function shopPlanNames(db: Db): string[] {
  return [...new Set(shopPlansById(db).values())].sort(comparePlans);
}

/** The moment the newest file or app API reading describes. */
export function shopPlansAsOf(db: Db): string | null {
  const row = db
    .prepare(
      `SELECT MAX(at) AS at FROM (
         SELECT MAX(as_of) AS at FROM shop_plan_imports
         UNION ALL SELECT MAX(synced_at) FROM shop_plan_sources)`,
    )
    .get() as { at: string | null };
  return row.at;
}
