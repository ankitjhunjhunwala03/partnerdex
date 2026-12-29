/**
 * Reading the order of apps out of an App Store search results page.
 *
 * Like the reviews page, this is server-rendered HTML with no API behind it,
 * and like the reviews parser this keys on the hooks the page's own script
 * depends on rather than on layout:
 *
 *   `data-controller="app-card"`            one result
 *   `data-app-card-handle-value`            the app's listing slug
 *   `data-app-card-name-value`              its name as listed
 *   `data-app-card-app-link-value`          its link, whose `surface_type` says
 *                                           whether the slot is a result
 *                                           (`search`) or an ad (`search_ad`)
 *   `data-testid="app-count"`               "8,567 apps", the size of the result
 *   `rel="next"`                            another page exists
 *
 * The `data-app-card-*-value` attributes are Stimulus values: the card's click
 * handling reads them, so they cannot drift without the page itself breaking.
 *
 * Position is not read from the markup. `intra-position` restarts at 1 on every
 * page and counts ads, so a rank is the order organic cards arrive in — which is
 * what a merchant scrolling the results sees.
 */

export interface SearchResultApp {
  handle: string;
  name: string;
  /** An ad slot. Recorded so it can be left out of the ranking, never ranked. */
  sponsored: boolean;
  rating: number | null;
  reviewCount: number | null;
}

export interface ParsedSearchPage {
  /** Every card on the page, in the order the page shows them. */
  apps: SearchResultApp[];
  /** How many apps the search matched in all, from the page's own count. */
  totalResults: number | null;
  hasNextPage: boolean;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1]?.toLowerCase() === 'x'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** One attribute's value off a card, entities decoded. */
export function cardAttribute(markup: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(markup);
  return match ? decodeEntities(match[1]!).trim() : null;
}

/**
 * Whether a card is an ad.
 *
 * The link's `surface_type` is the App Store's own statement of which placement
 * a click came from — the same parameter the acquisition report reads off the
 * listing URL. Anything other than `search` is not an organic result. A link
 * with no `surface_type` at all is taken as organic: guessing "ad" there would
 * empty every ranking the day the parameter is renamed.
 */
function isSponsored(link: string | null): boolean {
  if (!link) return false;
  const surface = /[?&]surface_type=([^&#]*)/.exec(link)?.[1];
  return surface !== undefined && surface !== 'search';
}

function parseCard(markup: string): SearchResultApp | null {
  const handle = cardAttribute(markup, 'data-app-card-handle-value')?.toLowerCase() ?? '';
  // Same shape the listings page accepts. A card with no readable handle is
  // skipped rather than ranked under a guess.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(handle)) return null;

  const rating = /<span>\s*(\d(?:\.\d+)?)\s*<span[^>]*>\s*out of 5 stars/.exec(markup);
  const reviews = /([\d,]+)\s+total reviews/.exec(markup);
  const ratingValue = rating ? Number(rating[1]) : Number.NaN;
  const reviewCount = reviews ? Number(reviews[1]!.replace(/,/g, '')) : Number.NaN;

  return {
    handle,
    name: cardAttribute(markup, 'data-app-card-name-value') || handle,
    sponsored: isSponsored(cardAttribute(markup, 'data-app-card-app-link-value')),
    rating: Number.isFinite(ratingValue) ? ratingValue : null,
    reviewCount: Number.isFinite(reviewCount) ? reviewCount : null,
  };
}

/**
 * The markup of each app card on a page, in order.
 *
 * Search results and a developer's page are built from the same card, so both
 * parsers cut the page up here.
 */
export function cardSegments(html: string): string[] {
  const anchors = [...html.matchAll(/data-controller="app-card"/g)];
  return anchors.map((anchor, index) => {
    const start = anchor.index!;
    // Bounded by the next card so a field can never be read off a neighbour.
    const end = index + 1 < anchors.length ? anchors[index + 1]!.index! : html.length;
    return html.slice(start, end);
  });
}

export function parseSearchPage(html: string): ParsedSearchPage {
  const apps: SearchResultApp[] = [];
  for (const markup of cardSegments(html)) {
    const card = parseCard(markup);
    if (card) apps.push(card);
  }

  const count = /data-testid="app-count"[^>]*>\s*([\d,]+)/.exec(html);
  const total = count ? Number(count[1]!.replace(/,/g, '')) : Number.NaN;

  return {
    apps,
    totalResults: Number.isFinite(total) ? total : null,
    hasNextPage: /rel="next"/.test(html),
  };
}
