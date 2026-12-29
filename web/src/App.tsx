import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  fetchApps,
  fetchFunnelApps,
  fetchOrganizations,
  fetchSession,
  fetchStatus,
  logout,
  SIGNED_OUT_EVENT,
  type AppSummary,
  type FunnelApp,
  type Organization,
  type Granularity,
  type QueryState,
  type Session,
  type Status,
  type SyncStatus,
} from './api';
import { useOverviewCards } from './useOverview';
import { formatCalendarDate, formatDateTime } from './format';
import { Login } from './components/Login';
import { InfoTip } from './components/InfoTip';
import { MetricCard } from './components/MetricCard';
import { Nav } from './components/Nav';
import { DEFAULT_FILTERS, metricsFor, pageById } from './pages';

/*
 * Page bodies arrive in their own chunks.
 *
 * The shell, the navigation and the metric grid are what a reader lands on, and
 * they are the only things worth downloading before the first paint. Everything
 * below is a page they may never open — the merchant list, the four settings
 * screens, the funnel and the whole affiliate section — and each was previously
 * in the one bundle every visit paid for.
 *
 * The `.then` adapters are there because these are named exports and `lazy`
 * wants a default one. Written out rather than routed through a helper: the
 * one-line form keeps each component's props inferred, which a generic wrapper
 * loses.
 */
const Customers = lazy(() =>
  import('./components/Customers').then((m) => ({ default: m.Customers })),
);
const CustomerDetail = lazy(() =>
  import('./components/CustomerDetail').then((m) => ({ default: m.CustomerDetail })),
);
const Listings = lazy(() => import('./components/Listings').then((m) => ({ default: m.Listings })));
const KeywordRanks = lazy(() =>
  import('./components/KeywordRanks').then((m) => ({ default: m.KeywordRanks })),
);
const PlanIntervals = lazy(() =>
  import('./components/PlanIntervals').then((m) => ({ default: m.PlanIntervals })),
);
const BigQuery = lazy(() => import('./components/BigQuery').then((m) => ({ default: m.BigQuery })));
const Organizations = lazy(() =>
  import('./components/Organizations').then((m) => ({ default: m.Organizations })),
);
const Segments = lazy(() => import('./components/Segments').then((m) => ({ default: m.Segments })));
const Funnel = lazy(() => import('./components/Funnel').then((m) => ({ default: m.Funnel })));
const Notifications = lazy(() =>
  import('./components/Notifications').then((m) => ({ default: m.Notifications })),
);
const UnmatchedReviews = lazy(() =>
  import('./components/Reviews').then((m) => ({ default: m.UnmatchedReviews })),
);
/* ------------------------------------------------------------ affiliates */
const AffiliatePrograms = lazy(() =>
  import('./components/AffiliatePrograms').then((m) => ({ default: m.AffiliatePrograms })),
);
const AffiliateList = lazy(() =>
  import('./components/AffiliateList').then((m) => ({ default: m.AffiliateList })),
);
const AffiliateDetail = lazy(() =>
  import('./components/AffiliateDetail').then((m) => ({ default: m.AffiliateDetail })),
);
const AffiliateReferrals = lazy(() =>
  import('./components/AffiliateReferrals').then((m) => ({ default: m.AffiliateReferrals })),
);
const AffiliateClaims = lazy(() =>
  import('./components/AffiliateClaims').then((m) => ({ default: m.AffiliateClaims })),
);
const AffiliatePayouts = lazy(() =>
  import('./components/AffiliatePayouts').then((m) => ({ default: m.AffiliatePayouts })),
);
const AffiliatePayoutDetail = lazy(() =>
  import('./components/AffiliatePayouts').then((m) => ({ default: m.AffiliatePayoutDetail })),
);
/* -------------------------------------------------------- end affiliates */

/**
 * One boundary per page body rather than one around the whole main column: the
 * reviews page carries a card grid *and* a list, and the cards should not wait
 * on the list's chunk to arrive.
 */
function Chunk({ children }: { children: ReactNode }) {
  return <Suspense fallback={<div className="skeleton">Loading…</div>}>{children}</Suspense>;
}

const PERIODS = [
  { value: 'last_24_hours', label: 'Last 24 hours' },
  { value: 'last_7_days', label: 'Last 7 days' },
  { value: 'last_30_days', label: 'Last 30 days' },
  { value: 'last_90_days', label: 'Last 90 days' },
  { value: 'last_12_months', label: 'Last 12 months' },
  { value: 'month_to_date', label: 'Month to date' },
  { value: 'year_to_date', label: 'Year to date' },
  { value: 'all_time', label: 'All time' },
  { value: 'custom', label: 'Custom range…' },
];

/** A day is too short for the charts, which draw one point a day, but not for a list of stores. */
const SEGMENTS_ONLY_PERIOD = 'last_24_hours';

/** The range as words: the preset's name, or the two dates picked. */
function rangeLabel({ period, start, end }: Pick<QueryState, 'period' | 'start' | 'end'>): string {
  if (period !== 'custom') return PERIODS.find((item) => item.value === period)?.label ?? '';
  return start === end ? formatCalendarDate(start) : `${formatCalendarDate(start)} – ${formatCalendarDate(end)}`;
}

/**
 * A `YYYY-MM-DD` local day — the only format a date input reads or writes, and
 * what the server takes to mean a whole day in `REPORTING_TIMEZONE`.
 *
 * Built from the local wall clock rather than `toISOString`, which would render
 * a late-evening date as tomorrow for anyone east of UTC.
 */
function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Calendar arithmetic, so the seeded range survives a DST boundary intact. */
function daysAgo(count: number): string {
  const now = new Date();
  return localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - count));
}

/**
 * The kinds of revenue MRR is made of, which the Revenue page lets a reader
 * read one at a time.
 *
 * The default is the dashboard's one definition of MRR, and every other page
 * always uses it. The boxes are never remembered: they used to be, on every
 * page, and a box ticked once and forgotten quietly changed MRR, customer
 * counts and churn for that reader alone — so two people never saw the same
 * dashboard, and neither matched Shopify.
 */
type RevenueComponent = 'includeSubscriptions' | 'includeUsage' | 'includeTrials';

const DEFAULT_COMPONENTS: Pick<QueryState, RevenueComponent> = {
  includeSubscriptions: true,
  includeUsage: true,
  includeTrials: false,
};

const COMPONENTS: Array<{ key: RevenueComponent; label: string; info: string }> = [
  {
    key: 'includeSubscriptions',
    label: 'Subscriptions',
    info: 'Plan prices — monthly, and yearly at a twelfth — and plan fees your app bills through usage charges on $0 plans.',
  },
  {
    key: 'includeUsage',
    label: 'Metered usage',
    info: 'Charges billed by how much a store used, on top of its plan price, as a smoothed monthly rate.',
  },
  {
    key: 'includeTrials',
    label: 'Trials',
    info: 'Stores in a free trial, counted at the price they will pay if they convert. Off by default: a trial is not paying yet.',
  },
];

/**
 * Funnel column widths.
 *
 * The last one is not a granularity in the same sense as the others — it is one
 * column covering the last seven days — so choosing it fixes the range too, and
 * the Range control beside it goes quiet rather than pretending to apply.
 */
const GRANULARITIES: Array<{ value: Granularity; label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
  { value: 'previous_7_days', label: 'Previous 7 days, grouped' },
];

/**
 * How often to ask the server whether it has synced. Well under the default
 * five-minute sync cadence, so new figures surface within a minute of landing,
 * and cheap enough that an idle tab costs nothing worth counting.
 */
const STATUS_POLL_MS = 60_000;

const THEME_KEY = 'partnerdex:theme';

/**
 * Two states, dark by default. The choice is written to the element and to
 * storage together, so the inline script in index.html can settle the theme
 * before the first paint on the next load.
 */
function useTheme(): ['dark' | 'light', () => void] {
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
  );

  const toggle = useCallback(() => {
    setTheme((current) => {
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      window.localStorage.setItem(THEME_KEY, next);
      return next;
    });
  }, []);

  return [theme, toggle];
}

/**
 * The overview opens with a greeting rather than a page title, because it is
 * the page a reader lands on. The hour is the only thing it knows about them,
 * so that is what it uses; the sentence underneath still says what the page is.
 */
/**
 * One phrase for what the sync is doing, for the footer.
 *
 * The elapsed time is the point of it. "Syncing" on its own is what the footer
 * said before, and it says the same thing at three seconds and at three hours.
 */
function describeSyncPhase(sync: SyncStatus): string {
  if (!sync.phase) return 'syncing';
  const where = sync.phaseOrg ? `${sync.phase} (${sync.phaseOrg})` : sync.phase;
  const started = sync.phaseStartedAt ? Date.parse(sync.phaseStartedAt) : NaN;
  if (!Number.isFinite(started)) return `syncing: ${where}`;
  const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
  const elapsed = seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
  return `syncing: ${where}, ${elapsed}`;
}

function greeting(): { title: string; blurb?: string } {
  const hour = new Date().getHours();

  if (hour < 5) {
    return {
      title: 'Still up? Welcome back',
      blurb: "The quiet hours are the best ones for reading numbers. Here's how the business stands.",
    };
  }
  if (hour < 12) {
    return {
      title: 'Good morning — welcome back',
      blurb: "Fresh coffee, fresh figures. Here's your business at a glance.",
    };
  }
  if (hour < 18) {
    return {
      title: 'Good afternoon — welcome back',
      blurb: "Here's where the business stands right now, in five figures.",
    };
  }
  return {
    title: 'Good evening — welcome back',
    blurb: "Winding down? Here's how the day left your business.",
  };
}

/**
 * Hash routing rather than a router: the page id lives in the URL so a report
 * can be linked and survives a reload, and the server's catch-all never has to
 * know about client routes.
 *
 * One segment deep is enough — `#/customers/12345` opens one merchant — which
 * keeps a single merchant as linkable as a report.
 */
function useRoute(): { pageId: string; param: string } {
  const read = () => {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const [pageId = 'overview', param = ''] = raw.split('/');
    return { pageId: pageId || 'overview', param: decodeURIComponent(param) };
  };
  const [route, setRoute] = useState(read);

  useEffect(() => {
    const update = () => setRoute(read());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  return route;
}

const COLLAPSE_KEY = 'partnerdex:nav-collapsed';
const FILTERS_KEY = 'partnerdex:filters';

const DEFAULT_QUERY: QueryState = {
  period: 'last_12_months',
  start: '',
  end: '',
  appId: '',
  // Empty is every organization, which is what every figure meant before this
  // selector existed and what it still means for anyone who never touches it.
  orgId: '',
  includeSubscriptions: true,
  includeTrials: false,
  includeUsage: true,
  rating: 0,
  granularity: 'day',
};

/**
 * Whether a custom range is a question yet.
 *
 * Both edges have to be in, and `start` may equal `end`: a bare day string on
 * the end edge means the whole of that day, so the two the same is a one-day
 * window rather than an empty one. ISO days sort as strings, which is the whole
 * reason the fields carry that format.
 */
function isCompleteRange(start: string, end: string): boolean {
  return Boolean(start) && Boolean(end) && start <= end;
}

/**
 * What selecting a range in the dropdown changes.
 *
 * Landing on "Custom range" with two empty fields would leave the page waiting
 * on a reader who has not yet been given anything to fill in, so a first visit
 * seeds the last thirty days — the span the shorter presets cover — and either
 * edge moves from there. Dates already picked are left exactly as they are,
 * which is what lets a reader flip to a preset to compare and come back.
 */
function periodChange(period: string, query: QueryState): Partial<QueryState> {
  if (period === 'custom' && !query.start && !query.end) {
    return { period, start: daysAgo(29), end: localDay(new Date()) };
  }
  return { period };
}

/**
 * Filters survive a reload, the way the theme and the rail already do. Reading
 * a report should not mean setting it up again every time the tab comes back.
 *
 * Merged over the defaults rather than trusted wholesale: storage written by an
 * older build is missing whatever the current one added, and storage is a place
 * a reader can reach. The values that could otherwise wedge the page are
 * pinned back to something the dashboard can render — a period with no control
 * to change it back, and a custom range with no edges.
 */
function storedQuery(): QueryState {
  try {
    const raw = window.localStorage.getItem(FILTERS_KEY);
    if (!raw) return DEFAULT_QUERY;
    // The revenue kinds always start from the whole of MRR; see DEFAULT_COMPONENTS.
    const merged = { ...DEFAULT_QUERY, ...(JSON.parse(raw) as Partial<QueryState>), ...DEFAULT_COMPONENTS };
    if (!PERIODS.some((item) => item.value === merged.period)) {
      merged.period = DEFAULT_QUERY.period;
    }
    // A stored custom range whose edges are missing or inverted is a window no
    // report can be drawn over, and the reader would land on a page waiting for
    // dates it cannot show them. Fall back to the preset the dashboard opens on.
    if (merged.period === 'custom' && !isCompleteRange(merged.start, merged.end)) {
      merged.period = DEFAULT_QUERY.period;
    }
    return merged;
  } catch {
    // Unparseable or unavailable storage is not a reason to fail to render.
    return DEFAULT_QUERY;
  }
}

/**
 * The gate.
 *
 * `Dashboard` is mounted only once we are through it, which is what keeps every
 * data effect inside it honest: none of them has to ask whether it is allowed to
 * run, and signing out unmounts the figures rather than leaving them on screen
 * behind a form.
 */
export default function App() {
  const [session, setSession] = useState<Session | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchSession()
      .then((next) => {
        if (!cancelled) setSession(next);
      })
      .catch(() => {
        // The session check is the one call that cannot fail closed: a server
        // that is briefly unreachable is not a password prompt. Assume the open
        // configuration and let the real requests report their own trouble.
        if (!cancelled) setSession({ required: false, authenticated: true });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** A session that lapses mid-read returns the reader to the form. */
  useEffect(() => {
    const signedOut = () => setSession({ required: true, authenticated: false });
    window.addEventListener(SIGNED_OUT_EVENT, signedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, signedOut);
  }, []);

  const handleLogout = useCallback(() => {
    // The cookie is the session, so a failed request leaves it live — say so by
    // staying put rather than showing a login form that a reload would skip.
    logout()
      .then(() => setSession({ required: true, authenticated: false }))
      .catch(() => undefined);
  }, []);

  if (!session) return <div className="skeleton login-wait">Loading…</div>;

  if (session.required && !session.authenticated) {
    return <Login onAuthenticated={() => setSession({ required: true, authenticated: true })} />;
  }

  return <Dashboard onLogout={session.required ? handleLogout : undefined} />;
}

function Dashboard({ onLogout }: { onLogout?: () => void }) {
  const [query, setQuery] = useState<QueryState>(storedQuery);

  useEffect(() => {
    window.localStorage.setItem(FILTERS_KEY, JSON.stringify(query));
  }, [query]);

  const route = useRoute();
  const page = useMemo(() => pageById(route.pageId), [route.pageId]);

  /*
   * A page's declared filter defaults, applied on the way in.
   *
   * During render rather than in an effect, and that is the whole point: an
   * effect runs *after* the new page has mounted and fired its own fetch, so
   * the funnel would ask for twelve months, then immediately ask again for
   * thirty days — two requests, and a first paint of the wrong report. React
   * discards this render and re-runs it before any child sees the state, which
   * is the sanctioned way to adjust state when a prop changes.
   */
  // Null rather than the current page, so a reload straight onto `#/funnel`
  // gets the same defaults a click through to it would.
  const [defaultsFor, setDefaultsFor] = useState<string | null>(null);
  if (defaultsFor !== page.id) {
    setDefaultsFor(page.id);
    if (query.period === SEGMENTS_ONLY_PERIOD && page.kind !== 'segments') {
      setQuery((current) => ({ ...current, period: 'last_7_days' }));
    }
    const defaults = page.defaults;
    if (defaults) {
      setQuery((current) => {
        const next = { ...current, ...defaults };
        // Returning the same object when nothing actually changed. The query is
        // the identity every metric request is keyed on, so a spread that
        // rewrote every field to the value it already held would re-issue the
        // whole grid on entering the page for no change in the question.
        const changed = (Object.keys(defaults) as Array<keyof typeof defaults>).some(
          (key) => current[key] !== next[key],
        );
        return changed ? next : current;
      });
    }
  }

  const isCustomers = page.kind === 'customers';
  const isNotifications = page.kind === 'notifications';
  const isReviews = page.kind === 'reviews';
  const isListings = page.kind === 'listings';
  // Read from App Store search rather than the Partner API, on its own daily
  // clock: no shared window, and not empty just because no sync has landed.
  const isRanks = page.kind === 'ranks';
  const isPlanIntervals = page.kind === 'plan-intervals';
  const isBigQuery = page.kind === 'bigquery';
  const isOrganizations = page.kind === 'organizations';
  const isFunnel = page.kind === 'funnel';
  /* ---------------------------------------------------------- affiliates */
  // Four pages over the affiliate source tables. None of them is a metric over
  // the shared window, so they take the whole main column and none of the
  // filters — and none of them is empty just because the Partner API sync has
  // not landed, so they sit outside the "no data yet" notice too.
  const isAffiliatePrograms = page.kind === 'affiliate-programs';
  const isAffiliates = page.kind === 'affiliates';
  const isReferrals = page.kind === 'referrals';
  const isClaims = page.kind === 'claims';
  const isPayouts = page.kind === 'payouts';
  const isAffiliate =
    isAffiliatePrograms || isAffiliates || isReferrals || isClaims || isPayouts;
  /* ------------------------------------------------------ end affiliates */
  // Only a grid of cards reads the shared window, so only it shows the filters
  // that drive one — and only it has figures that could go stale. Reviews
  // qualifies: it carries cards over that window, with its own list underneath.
  //
  // The funnel is the odd one: it takes the same filters but fetches its own
  // shape, so it shows the controls without joining the overview request.
  const isMetrics =
    !isCustomers &&
    !isNotifications &&
    !isListings &&
    !isRanks &&
    !isPlanIntervals &&
    !isBigQuery &&
    !isOrganizations &&
    !isAffiliate;
  const filters = page.filters ?? DEFAULT_FILTERS;

  /*
   * A grouped week carries its own span, so the range controls have nothing
   * left to choose on the funnel's last granularity.
   */
  const fixedRange = isFunnel && query.granularity === 'previous_7_days';
  const customRange = query.period === 'custom' && !fixedRange;
  /*
   * Half a custom range is not a window. Rather than send it and let the server
   * fill in an edge the reader never chose, nothing is fetched until both dates
   * are in — the figures already on screen stay, and the row says what is
   * missing.
   */
  const rangeReady = !customRange || isCompleteRange(query.start, query.end);
  /** No report can be read past the present, so neither field offers it. */
  const today = localDay(new Date());

  const [collapsed, setCollapsed] = useState(
    () => window.localStorage.getItem(COLLAPSE_KEY) === '1',
  );
  const toggleNav = useCallback(() => {
    setCollapsed((current) => {
      window.localStorage.setItem(COLLAPSE_KEY, current ? '0' : '1');
      return !current;
    });
  }, []);

  const [apps, setApps] = useState<AppSummary[]>([]);
  /**
   * Every organization, for the selector. Null until asked for.
   *
   * Fetched once per session and only when a page that could show the selector
   * is open — the same bargain the app list makes. One organization means the
   * control is not rendered at all, so an instance that has never used this
   * feature has an unchanged filter row.
   */
  const [orgs, setOrgs] = useState<Organization[] | null>(null);
  /** Null until asked for; empty means no app has a GA4 dataset configured. */
  const [funnelApps, setFunnelApps] = useState<FunnelApp[] | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [theme, toggleTheme] = useTheme();

  /*
   * The app list fills one picker, and half the dashboard does not show it —
   * the settings screens and the whole affiliate section take none of the
   * shared filters, and the funnel picks from its own shorter list below. So
   * the request waits until a page that shows the picker is open, and the ref
   * keeps it to once per session rather than once per visit.
   */
  const needsApps = isMetrics && filters.includes('app') && !isFunnel;

  /*
   * Re-fetched when the organization changes, not once per session: the picker
   * offers the apps of the selected organization, and an app list left over from
   * "all organizations" would offer apps the current scope would then 403 on.
   */
  useEffect(() => {
    if (!needsApps) return;
    let cancelled = false;
    fetchApps(query.orgId)
      .then((result) => {
        if (!cancelled) setApps(result.apps);
      })
      .catch(() => {
        if (!cancelled) setApps([]);
      });
    return () => {
      cancelled = true;
    };
  }, [needsApps, query.orgId]);

  const askedForOrgs = useRef(false);

  useEffect(() => {
    if (!isMetrics || askedForOrgs.current) return;
    askedForOrgs.current = true;
    fetchOrganizations()
      .then((result) => setOrgs(result.organizations))
      .catch(() => setOrgs([]));
  }, [isMetrics]);

  /*
   * An app selected under one organization is not necessarily in the next one.
   * Cleared rather than carried, because carrying it asks the server for an app
   * outside the scope and gets a 403 across the whole grid.
   */
  useEffect(() => {
    if (!needsApps || !query.appId) return;
    if (apps.length > 0 && !apps.some((app) => app.id === query.appId)) {
      setQuery((current) => ({ ...current, appId: '' }));
    }
  }, [apps, needsApps, query.appId]);

  /*
   * The funnel picks from its own, shorter list: the apps with a GA4 dataset
   * configured. Re-fetched whenever the page is entered, so connecting a dataset
   * in Settings and coming back finds it here without a reload.
   */
  useEffect(() => {
    if (!isFunnel) return;
    let cancelled = false;
    fetchFunnelApps(query.orgId)
      .then((result) => {
        if (!cancelled) setFunnelApps(result.apps);
      })
      .catch(() => {
        if (!cancelled) setFunnelApps([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isFunnel, query.orgId]);

  /*
   * The funnel is always about one app, so an empty or ineligible selection is
   * resolved to a real one rather than left to mean "all". Arriving from another
   * report with an app already chosen keeps it, provided it has a dataset.
   */
  useEffect(() => {
    if (!isFunnel || funnelApps === null || funnelApps.length === 0) return;
    if (!funnelApps.some((app) => app.id === query.appId)) {
      setQuery((current) => ({ ...current, appId: funnelApps[0]!.id }));
    }
  }, [isFunnel, funnelApps, query.appId]);

  /**
   * The server syncs on its own clock, so the dashboard watches for it rather
   * than waiting to be reloaded. Status is the cheap call — counts and a
   * timestamp — so it is the one that polls; the expensive metric call only
   * repeats when the timestamp says there is something new to read.
   */
  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      // Nobody is reading a background tab, and a sync that lands while it is
      // hidden is picked up by the poll on the way back. A dashboard left open
      // overnight should not be asking anything of the server.
      if (document.hidden) return;
      fetchStatus()
        .then((next) => {
          if (!cancelled) setStatus(next);
        })
        .catch(() => {
          // A failed status poll says nothing about the figures on screen;
          // leave the last known state up and try again on the next tick.
        });
    };
    poll();
    const id = window.setInterval(poll, STATUS_POLL_MS);
    // Coming back to the tab reads the state now rather than up to a minute
    // later, which is what makes skipping the hidden ticks free.
    document.addEventListener('visibilitychange', poll);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', poll);
    };
  }, []);

  /**
   * Bumped when a sync lands that we have not read yet. The first observation
   * only records the watermark: the figures on screen were fetched moments ago
   * and do not need fetching twice.
   */
  const [dataVersion, setDataVersion] = useState(0);
  const seenSyncAt = useRef<string | null>(null);

  useEffect(() => {
    const at = status?.lastSyncAt ?? null;
    if (!at) return;
    if (seenSyncAt.current === null) {
      seenSyncAt.current = at;
      return;
    }
    if (seenSyncAt.current !== at) {
      seenSyncAt.current = at;
      setDataVersion((current) => current + 1);
    }
  }, [status]);

  const wanted = useMemo(() => metricsFor(page), [page]);

  // A page without the revenue boxes always reads the whole of MRR, whatever
  // was ticked on the Revenue page a moment ago.
  const effectiveQuery = useMemo<QueryState>(
    () => (filters.includes('components') ? query : { ...query, ...DEFAULT_COMPONENTS }),
    [filters, query],
  );

  /*
   * One request per card rather than one per page.
   *
   * Changing page changes which cards exist, so the old page's figures cannot
   * stand in while the new requests are in flight — hence the page id as the
   * reset key. Changing a *filter* keeps the same cards, so that case
   * deliberately holds the previous figures and replaces each in place as its
   * own request lands. The customers and settings pages compute nothing over
   * the shared window and ask for nothing: an empty metric list means
   * "everything" to the server, so the call is skipped rather than made.
   */
  const {
    cards: cardStates,
    loading,
    outage,
    retry,
  } = useOverviewCards(effectiveQuery, wanted, page.id, dataVersion);

  const patch = useCallback((changes: Partial<QueryState>) => {
    setQuery((current) => ({ ...current, ...changes }));
  }, []);

  /** Clearing every box would leave MRR made of nothing, so the last one stays on. */
  const toggleComponent = useCallback((key: RevenueComponent, checked: boolean) => {
    setQuery((current) => {
      const next = { ...current, [key]: checked };
      return COMPONENTS.some((item) => next[item.key]) ? next : current;
    });
  }, []);

  const narrowed = COMPONENTS.some((item) => effectiveQuery[item.key] !== DEFAULT_COMPONENTS[item.key]);

  // The overview greets; every other page names itself.
  const heading = page.id === 'overview' ? greeting() : { title: page.title, blurb: page.blurb };

  const hasData = status?.hasData === true;

  return (
    <div className={collapsed ? 'shell collapsed' : 'shell'}>
      <Nav
        current={page.id}
        collapsed={collapsed}
        onToggle={toggleNav}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={onLogout}
      />

      <main className="main">
        <header className="masthead">
          <div className="masthead-title">
            <h1>{heading.title}</h1>
            {/* A page that declares no blurb gets no empty line held for one. */}
            {heading.blurb ? <p className="subtitle">{heading.blurb}</p> : null}
          </div>
        </header>

        {/* Which filters a page shows is declared on the page, because they are
            not universally meaningful: trials say nothing about a listing, and
            a star rating says nothing about revenue. */}
        {!isMetrics && (!isCustomers || route.param) ? null : (
          <div className="controls">
            {/* Absent, not disabled, on an instance with one organization: a
                control with a single option is a control that only takes up
                room and invites a click that changes nothing. */}
            {filters.includes('org') && (orgs?.length ?? 0) > 1 ? (
              <div className="control">
                <label htmlFor="org">
                  Organization
                  <InfoTip label="Organization">
                    Which Shopify Partner organization’s apps to report on. Changing it narrows the App list too.
                  </InfoTip>
                </label>
                <select
                  id="org"
                  value={query.orgId}
                  onChange={(event) => patch({ orgId: event.target.value })}
                >
                  <option value="">All organizations</option>
                  {(orgs ?? []).map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {filters.includes('app') ? (
              <div className="control">
                <label htmlFor="app">
                  App
                  <InfoTip label="App">
                    Limit every figure on the page to one app, or combine all the apps in scope.
                  </InfoTip>
                </label>
                {/* The funnel offers one app at a time, from the apps that have
                    a GA4 dataset. "All apps" is absent rather than disabled:
                    across apps, one app's visitors sit above several apps'
                    installs and the conversion exceeds 100%. */}
                <select
                  id="app"
                  value={query.appId}
                  disabled={isFunnel && (funnelApps?.length ?? 0) === 0}
                  onChange={(event) => patch({ appId: event.target.value })}
                >
                  {isFunnel ? (
                    funnelApps === null ? (
                      <option value="">Loading…</option>
                    ) : funnelApps.length === 0 ? (
                      <option value="">No app has a dataset yet</option>
                    ) : null
                  ) : (
                    <option value="">All apps in scope</option>
                  )}
                  {(isFunnel ? funnelApps ?? [] : apps).map((app) => (
                    <option key={app.id} value={app.id}>
                      {app.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {filters.includes('granularity') ? (
              <div className="control">
                <label htmlFor="granularity">
                  Granularity
                  <InfoTip label="Granularity">
                    How wide each column is: one day, one week or one month. “Previous 7 days, grouped” totals the last week into a single column.
                  </InfoTip>
                </label>
                <select
                  id="granularity"
                  value={query.granularity}
                  onChange={(event) =>
                    patch({ granularity: event.target.value as Granularity })
                  }
                >
                  {GRANULARITIES.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {filters.includes('range') ? (
              <div className="control">
                <label htmlFor="period">
                  Range
                  <InfoTip label="Range">
                    The stretch of time every card covers. Comparisons on each card are against the same length of time just before it.
                  </InfoTip>
                </label>
                <select
                  id="period"
                  value={query.period}
                  /* A grouped week carries its own span, so the range has
                     nothing left to choose and says so instead of sitting
                     there looking live. */
                  disabled={fixedRange}
                  title={fixedRange ? 'The grouped view covers the last seven days.' : undefined}
                  onChange={(event) => patch(periodChange(event.target.value, query))}
                >
                  {PERIODS.filter(
                    (item) => item.value !== SEGMENTS_ONLY_PERIOD || page.kind === 'segments',
                  ).map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {/* The two edges appear only once a reader has asked for them, so
                the row stays one control wide for the presets that need no
                dates. Both are inclusive days, and each bounds the other, so
                the pickers cannot produce a range that runs backwards. The
                dates outlive a switch to a preset and back, which is what makes
                comparing one against a fixed span a two-click move. */}
            {filters.includes('range') && customRange ? (
              <>
                <div className="control">
                  <label htmlFor="range-start">From</label>
                  <input
                    id="range-start"
                    type="date"
                    value={query.start}
                    max={query.end || today}
                    onChange={(event) => patch({ start: event.target.value })}
                  />
                </div>
                <div className="control">
                  <label htmlFor="range-end">To</label>
                  <input
                    id="range-end"
                    type="date"
                    value={query.end}
                    min={query.start || undefined}
                    max={today}
                    onChange={(event) => patch({ end: event.target.value })}
                  />
                </div>
              </>
            ) : null}

            {/* Nothing is fetched over half a range, so the row says why the
                figures below it have not moved. */}
            {filters.includes('range') && customRange && !rangeReady ? (
              <p className="control-note">
                {query.start && query.end
                  ? 'The From date has to fall on or before the To date.'
                  : 'Pick both dates to read a custom range.'}
              </p>
            ) : null}

            {filters.includes('components') ? (
              <div className="control">
                <span className="control-legend">
                  Revenue included
                  <InfoTip label="Revenue included">
                    Read MRR and the figures built on it — revenue per customer, why MRR changed, MRR by plan and by app — one kind of revenue at a time. Earnings are money received and always include everything. Only on this page, and reset every visit: everywhere else MRR is always subscriptions plus metered usage, without trials.
                  </InfoTip>
                </span>
                <div className="checks">
                  {COMPONENTS.map(({ key, label, info }) => (
                    <label key={key} className="check">
                      <input
                        type="checkbox"
                        checked={query[key]}
                        onChange={(event) => toggleComponent(key, event.target.checked)}
                      />
                      {label}
                      <InfoTip label={label}>{info}</InfoTip>
                    </label>
                  ))}
                </div>
              </div>
            ) : null}

            {filters.includes('components') && narrowed ? (
              <p className="control-note control-note-warn">
                Showing{' '}
                {COMPONENTS.filter((item) => effectiveQuery[item.key])
                  .map((item) => item.label.toLowerCase())
                  .join(' and ')}{' '}
                only — not your total MRR. Earnings always show everything paid, and other pages always show the total.
              </p>
            ) : null}

            {filters.includes('rating') ? (
              <div className="control">
                <label htmlFor="rating">
                  Rating
                  <InfoTip label="Rating">
                    Read the review cards and list for one star rating only, e.g. just the 1-star reviews.
                  </InfoTip>
                </label>
                <select
                  id="rating"
                  value={String(query.rating)}
                  onChange={(event) => patch({ rating: Number(event.target.value) })}
                >
                  <option value="0">Any rating</option>
                  {[5, 4, 3, 2, 1].map((value) => (
                    <option key={value} value={value}>
                      {value} star{value === 1 ? '' : 's'}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {/* Granularity is derived, not chosen, so it is reported rather than
              offered: daily up to 90 days, monthly beyond. */}
            {/* <p className="control-note">{interval} buckets</p> */}
          </div>
        )}

        {/* Only when *every* card failed, which is the shape a server that is
            down or a session that lapsed takes. A single card failing is that
            card's business and is reported inside it, because the rest of the
            page is still worth reading. */}
        {outage && isMetrics ? (
          <div className="notice error">
            <h2>Could not load metrics</h2>
            <p>{outage}</p>
          </div>
        ) : null}

        {/* Notifications is configuration, not a report: it is worth setting up
            before the first sync lands, so an empty store is not a reason to
            replace the page with a "no data yet" notice. */}
        {/* Reviews come from the listing, not the Partner API, so a store with
            no transactions is not a reason to tell that page it has no data —
            it may have hundreds of reviews and says so itself when it does not. */}
        {/* BigQuery is configuration, like notifications. The funnel says for
            itself which of its steps it can measure, and an install with no
            Partner API history at all still has a listing worth counting. */}
        {/* The affiliate pages read their own source tables, which arrive from
            an import rather than from the Partner API sync — so an account with
            no transactions yet still has hundreds of affiliates worth showing. */}
        {!outage &&
        !isNotifications &&
        !isListings &&
        !isRanks &&
        !isPlanIntervals &&
        !isReviews &&
        !isBigQuery &&
        !isOrganizations &&
        !isFunnel &&
        !isAffiliate &&
        status &&
        !hasData ? (
          <div className="notice">
            <h2>No data yet</h2>
            {/* With the loop running this page fills itself in, so the only
                instruction worth giving is "wait". */}
            {status.sync?.enabled ? (
              <p>
                The background sync runs every {status.sync.intervalMinutes} minute(s) and will pull
                your Partner API history into the local store. The first pass backfills from{' '}
                <code>SYNC_START_DATE</code>, so it can take a few minutes on a large account. This
                page updates itself when it lands.
              </p>
            ) : (
              <p>
                Run <code>npm run sync</code> to pull your Partner API history into the local store,
                then reload.
              </p>
            )}
          </div>
        ) : null}

        {isCustomers ? (
          <Chunk>
            {route.param ? (
              <CustomerDetail shopId={route.param} appId={query.appId} orgId={query.orgId} />
            ) : (
              <Customers appId={query.appId} orgId={query.orgId} />
            )}
          </Chunk>
        ) : null}

        {/* -------------------------------------------------- affiliates */}
        {/* Two of the five take a second path segment, on the same one-deep
            rule the customer pages follow: `#/affiliates/<id>` is one partner
            and `#/payouts/<id>` is one payment. */}
        {isAffiliatePrograms ? (
          <Chunk>
            <AffiliatePrograms />
          </Chunk>
        ) : null}

        {isAffiliates ? (
          <Chunk>
            {route.param ? (
              <AffiliateDetail affiliateId={route.param} key={route.param} />
            ) : (
              <AffiliateList />
            )}
          </Chunk>
        ) : null}

        {isReferrals ? (
          <Chunk>
            <AffiliateReferrals />
          </Chunk>
        ) : null}

        {isClaims ? (
          <Chunk>
            <AffiliateClaims />
          </Chunk>
        ) : null}

        {isPayouts ? (
          <Chunk>
            {route.param ? (
              <AffiliatePayoutDetail payoutId={route.param} key={route.param} />
            ) : (
              <AffiliatePayouts />
            )}
          </Chunk>
        ) : null}
        {/* ---------------------------------------------- end affiliates */}

        {isNotifications ? (
          <Chunk>
            <Notifications />
          </Chunk>
        ) : null}

        {isListings ? (
          <Chunk>
            <Listings />
          </Chunk>
        ) : null}

        {isRanks ? (
          <Chunk>
            <KeywordRanks />
          </Chunk>
        ) : null}

        {isPlanIntervals ? (
          <Chunk>
            <PlanIntervals />
          </Chunk>
        ) : null}

        {isBigQuery ? (
          <Chunk>
            <BigQuery />
          </Chunk>
        ) : null}

        {isOrganizations ? (
          <Chunk>
            <Organizations />
          </Chunk>
        ) : null}

        {page.kind === 'segments' && hasData && rangeReady ? (
          <Chunk>
            <Segments
              appId={query.appId}
              orgId={query.orgId}
              period={query.period}
              start={query.start}
              end={query.end}
              rangeLabel={rangeLabel(query)}
              dataVersion={dataVersion}
            />
          </Chunk>
        ) : null}

        {/* Three states, and the middle one is the point: an install with no
            dataset configured anywhere cannot draw this report for any app, and
            says where to fix it rather than showing five empty rows. */}
        {isFunnel ? (
          funnelApps === null ? (
            <div className="skeleton">Loading apps…</div>
          ) : funnelApps.length === 0 ? (
            <div className="notice">
              <h2>No app has a GA4 dataset yet</h2>
              <p>
                The funnel reads one app at a time, from the GA4 property whose measurement id is
                on that app&rsquo;s App Store listing. Add a dataset for at least one app under{' '}
                <a href="#/bigquery">Settings → BigQuery</a> and it will appear in the picker
                above.
              </p>
            </div>
          ) : /* Only once the selection is one of the apps on this list. An app
                 carried over from another report is corrected by the effect
                 above, and rendering the report against it in the meantime
                 fetches a funnel for an app the page will never show. */
          funnelApps.some((app) => app.id === query.appId) && rangeReady ? (
            <Chunk>
              <Funnel
                appId={query.appId}
                orgId={query.orgId}
                period={query.period}
                start={query.start}
                end={query.end}
                granularity={query.granularity}
                dataVersion={dataVersion}
              />
            </Chunk>
          ) : null
        ) : null}

        {/* Directly under the filters, because an unattributed review is a hole
            in every figure below it — the charts count it, no customer owns it. */}
        {isReviews ? (
          <Chunk>
            <UnmatchedReviews appId={query.appId} orgId={query.orgId} />
          </Chunk>
        ) : null}

        {/* No page-wide "Loading metrics…" any more: the grid is drawn from the
            first frame and each card carries its own state, so a fast figure is
            on screen while a slow one is still being computed. */}
        {isMetrics && !isFunnel && page.cards.length > 0 ? (
          <div className="card-grid" aria-busy={loading ? true : undefined}>
            {page.cards.map((card) => (
              <MetricCard
                key={`${page.id}:${card.metric}:${card.label}`}
                spec={card}
                state={cardStates[card.metric]}
                onRetry={retry}
              />
            ))}
          </div>
        ) : null}


        {status?.lastSyncAt ? (
          <p className="footnote">
            Last sync {formatDateTime(status.lastSyncAt)}
            {/* What the sync is doing right now, while it is doing it. A pass
                that takes minutes used to be indistinguishable here from one
                that had wedged an hour ago: both showed a timestamp going
                quietly out of date. */}
            {status.sync?.running ? <> · {describeSyncPhase(status.sync)}</> : null}
            {/* Silence while the loop is healthy. A failing sync would
                otherwise read as nothing more than a timestamp going quietly
                out of date. */}
            {status.sync?.consecutiveFailures > 0 ? (
              <span className="footnote-warn">
                {' '}
                · last attempt failed
                {status.sync.lastErrorPhase
                  ? ` in ${status.sync.lastErrorPhase}${
                      status.sync.lastErrorOrg ? `/${status.sync.lastErrorOrg}` : ''
                    }`
                  : ''}
                {status.sync.lastError ? `: ${status.sync.lastError}` : ''}
              </span>
            ) : null}
          </p>
        ) : null}
      </main>
    </div>
  );
}
