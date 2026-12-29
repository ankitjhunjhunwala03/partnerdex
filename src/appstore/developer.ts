import { getConfig } from '../config.js';
import { readSyncState, writeSyncState, type Db } from '../db/index.js';
import { fetchDeveloperPage, fetchListingPage } from './client.js';
import { cardAttribute, cardSegments } from './searchParse.js';

/**
 * Which of the partner's apps are public and live, read from the App Store.
 *
 * The Partner API cannot say. It knows an app by an id, a name and an api key,
 * and hands back development apps, internal test apps and published ones with
 * nothing to tell them apart. The App Store can: a developer's public page
 * (`/partners/<slug>`) lists exactly the apps they have live, and nothing else.
 *
 * The join between the two is the api key, which sits in the path of every
 * listing's icon (`…/listing_images/<api key>/icon/…`). Names would not do —
 * the same app is "Giftly ‑ Auto Add to Cart" to the Partner API and "Free
 * Giftly ‑ Auto Add to Cart" on its listing — but a key either matches or it
 * does not.
 *
 * Nobody has to say where the developer page is. Every listing links to its
 * developer, so one mapped listing is enough to find the page, and the page
 * then names every other app. `APP_STORE_DEVELOPER` covers the install that
 * has not mapped a listing yet.
 */

export interface PublicListing {
  apiKey: string;
  handle: string;
  name: string;
}

/** The developer a listing page belongs to, from its link to their page. */
export function parseDeveloperSlug(html: string): string | null {
  return /href="(?:https:\/\/apps\.shopify\.com)?\/partners\/([a-z0-9][a-z0-9-]*)"/.exec(html)?.[1] ?? null;
}

/**
 * The apps on one page of a developer's page.
 *
 * A card whose icon carries no api key is left out rather than listed without
 * one: the key is the whole reason this page is read.
 */
export function parseDeveloperPage(html: string): { listings: PublicListing[]; hasNextPage: boolean } {
  const listings: PublicListing[] = [];
  for (const markup of cardSegments(html)) {
    const handle = cardAttribute(markup, 'data-app-card-handle-value')?.toLowerCase() ?? '';
    const icon = cardAttribute(markup, 'data-app-card-icon-url-value') ?? '';
    const apiKey = /\/listing_images\/([0-9a-f]{32})\//.exec(icon)?.[1];
    if (!apiKey || !/^[a-z0-9][a-z0-9-]*$/.test(handle)) continue;
    listings.push({
      apiKey,
      handle,
      name: cardAttribute(markup, 'data-app-card-name-value') || handle,
    });
  }
  return { listings, hasNextPage: /rel="next"/.test(html) };
}

/** `sync_state` key for when the developer pages were last read. */
const REFRESH_KEY = 'appstore:developers';

/** A new listing going live is not news that cannot wait a day. */
const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;

/** Far more pages than any developer has; a guard, not a limit anyone meets. */
const MAX_PAGES = 20;

export interface PublicListingOptions {
  /** Read the developer pages now, whatever the schedule says. */
  force?: boolean;
  /** Test seams: where the two kinds of page come from. */
  fetchListing?: (handle: string) => Promise<string>;
  fetchDeveloper?: (slug: string, page: number) => Promise<string>;
}

/**
 * Bring `public_listings` up to date, at most once a day.
 *
 * Returns whether the set of public apps is known at all. False means no
 * developer page could be found — nothing mapped, nothing configured — and is
 * a different answer from "known, and empty": callers that would hide an app
 * for not being public must not hide everything because nobody could be asked.
 *
 * A developer page that fails to load leaves what was read last time in place.
 * Yesterday's list of live apps is a better answer than none.
 */
export async function refreshPublicListings(
  db: Db,
  options: PublicListingOptions = {},
): Promise<boolean> {
  const fetchListing = options.fetchListing ?? fetchListingPage;
  const fetchDeveloper = options.fetchDeveloper ?? fetchDeveloperPage;

  const known = (): boolean =>
    Boolean(db.prepare('SELECT 1 FROM public_listings LIMIT 1').get()) ||
    readSyncState(db, REFRESH_KEY).syncedThrough !== null;

  const { syncedThrough: lastRead } = readSyncState(db, REFRESH_KEY);
  if (!options.force && lastRead && Date.now() - new Date(lastRead).getTime() < REFRESH_INTERVAL_MS) {
    return true;
  }

  const developers = new Set<string>(getConfig().scope.appStoreDevelopers);
  for (const row of db.prepare('SELECT DISTINCT developer FROM public_listings').all() as Array<{
    developer: string;
  }>) {
    developers.add(row.developer);
  }

  // A mapped listing whose developer is not known yet names one. Asked once per
  // listing: after its developer's page is read, the listing is in the table.
  const unplaced = db
    .prepare(
      `SELECT handle FROM app_listings
        WHERE handle NOT IN (SELECT handle FROM public_listings)`,
    )
    .all() as Array<{ handle: string }>;
  for (const { handle } of unplaced) {
    try {
      const slug = parseDeveloperSlug(await fetchListing(handle));
      if (slug) developers.add(slug);
    } catch {
      // A listing that will not load says nothing about who its developer is.
    }
  }

  if (developers.size === 0) return known();

  let read = 0;
  for (const developer of developers) {
    try {
      const listings: PublicListing[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const parsed = parseDeveloperPage(await fetchDeveloper(developer, page));
        listings.push(...parsed.listings);
        if (!parsed.hasNextPage || parsed.listings.length === 0) break;
      }

      const seenAt = new Date().toISOString();
      db.transaction(() => {
        // Replaced whole, so an app that was unpublished stops being public.
        db.prepare('DELETE FROM public_listings WHERE developer = ?').run(developer);
        const insert = db.prepare(
          `INSERT OR REPLACE INTO public_listings (api_key, handle, name, developer, seen_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const listing of listings) {
          insert.run(listing.apiKey, listing.handle, listing.name, developer, seenAt);
        }
      })();
      read += 1;
    } catch {
      // Left as it was; see above.
    }
  }

  // Only a read that got somewhere counts, so a morning the App Store was
  // unreachable is tried again on the next pass rather than tomorrow.
  if (read > 0) writeSyncState(db, REFRESH_KEY, { syncedThrough: new Date().toISOString() });
  return known();
}

/** The api keys of the apps that are live on the App Store. */
export function publicApiKeys(db: Db): Set<string> {
  return new Set(
    (db.prepare('SELECT api_key FROM public_listings').all() as Array<{ api_key: string }>).map(
      (row) => row.api_key,
    ),
  );
}
