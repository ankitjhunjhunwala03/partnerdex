import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  fetchSegments,
  type SegmentCounts,
  type SegmentDimension,
  type SegmentMeasure,
  type SegmentReport,
  type SegmentRow,
} from '../api';
import { downloadCsv } from '../csv';
import { formatCount } from '../format';
import { useResetOnChange, useSessionState } from '../hooks';
import { FilterMenu } from './FilterMenu';
import { InfoTip } from './InfoTip';
import { SegmentStores } from './SegmentStores';
import { ShopPlanData } from './ShopPlanData';

/**
 * Installs, uninstalls and conversion by source, keyword and Shopify plan.
 *
 * Every store is on one plan and in one row, so a filter is a sum over what is
 * left, and every figure opens the stores it counted.
 */

const DIMENSIONS: Array<{ key: SegmentDimension; label: string; heading: string; find: string }> = [
  { key: 'source', label: 'Source', heading: 'Source / medium', find: 'google, fb, search…' },
  { key: 'keyword', label: 'Keyword', heading: 'Keyword', find: 'discount, bundle…' },
  { key: 'plan', label: 'Shopify plan', heading: 'Store’s Shopify plan', find: 'Basic, Plus…' },
];

interface MeasureSpec {
  key: SegmentMeasure;
  label: string;
  info: string;
  /** The measure this one is a rate of; absent for a plain count. */
  of?: SegmentMeasure;
}

const MEASURES: MeasureSpec[] = [
  {
    key: 'installs',
    label: 'Installs',
    info: 'Stores that installed in the range, once each however often they reinstalled. A store reopening is not an install.',
  },
  {
    key: 'uninstalls',
    label: 'Uninstalls',
    info: 'Stores that uninstalled in the range, whenever they installed, by what brought them in. A store closing is not an uninstall.',
  },
  {
    key: 'sameDay',
    label: 'Same-day uninstalls',
    info: 'Of the stores that uninstalled in the range, the share that left within 24 hours of installing.',
    of: 'uninstalls',
  },
  {
    key: 'converted',
    label: 'Conversion',
    info: 'Of the stores that installed in the range, the share that have paid since. Stores still in a free trial have not paid yet, so recent ranges read low.',
    of: 'installs',
  },
];

const UNIT: Record<SegmentMeasure, string> = {
  installs: 'installs',
  uninstalls: 'uninstalls',
  sameDay: 'left the same day',
  converted: 'paid',
};

const FIRST_ROWS = 25;
/** A rate over fewer stores than this says little, so it is not shaded. */
const ENOUGH_STORES = 10;
const NO_COUNTS: SegmentCounts = { installs: 0, uninstalls: 0, sameDay: 0, converted: 0 };
const ALL = 'all';

type Order = 'stores' | 'rate' | 'name';

interface View {
  dimension: SegmentDimension;
  measure: SegmentMeasure;
  search: string;
  plans: string[];
  order: Order;
  /** The column the order reads: a plan's key, or all of them. */
  column: string;
}

const START: View = {
  dimension: 'source',
  measure: 'installs',
  search: '',
  plans: [],
  order: 'stores',
  column: ALL,
};

interface Selection {
  segment: { key: string; label: string } | null;
  plan: { key: string; label: string } | null;
}

function add(all: Array<SegmentCounts | undefined>): SegmentCounts {
  const sum = { ...NO_COUNTS };
  for (const counts of all) {
    if (counts) for (const { key } of MEASURES) sum[key] += counts[key];
  }
  return sum;
}

function percent(part: number, whole: number): string {
  if (whole === 0) return '—';
  const share = (part / whole) * 100;
  return `${share < 10 ? Math.round(share * 10) / 10 : Math.round(share)}%`;
}

export function Segments({
  appId,
  orgId = '',
  period,
  start,
  end,
  rangeLabel,
  dataVersion,
}: {
  appId: string;
  orgId?: string;
  period: string;
  start?: string;
  end?: string;
  /** The range in words, for headings. */
  rangeLabel: string;
  /** Changes when a sync lands: read again, but keep the page as it is. */
  dataVersion: number;
}) {
  const [view, setView] = useSessionState<View>('partnerdex:segments', START);
  const { dimension, measure, search, plans: planFilter, order, column } = view;
  const patch = (next: Partial<View>) => setView((current) => ({ ...current, ...next }));

  const [report, setReport] = useState<SegmentReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [imports, setImports] = useState(0);
  useResetOnChange(`${dimension} ${appId} ${orgId}`, () => setShowAll(false));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchSegments({ appId, orgId, dimension, period, start, end })
      .then((result) => {
        if (cancelled) return;
        setReport(result);
        setError(null);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, orgId, dimension, period, start, end, imports, dataVersion]);

  const spec = MEASURES.find((entry) => entry.key === measure)!;
  /** The stores a figure is about: the measure's own, or the ones it is a rate of. */
  const population = spec.of ?? measure;

  const keep = useMemo(
    () => (plans: Record<string, SegmentCounts>) =>
      add(Object.entries(plans).map(([key, counts]) => (planFilter.length === 0 || planFilter.includes(key) ? counts : undefined))),
    [planFilter],
  );

  if (error) {
    return (
      <div className="notice error">
        <h2>Could not load segments</h2>
        <p>{error}</p>
      </div>
    );
  }
  if (!report) return <div className="skeleton">Loading segments…</div>;

  // The figures on screen stay until the next ones land, so what is drawn is
  // the report's own dimension rather than the one just asked for.
  const shown = DIMENSIONS.find((entry) => entry.key === report.dimension)!;
  const byPlan = report.dimension !== 'plan';
  const total = keep(Object.fromEntries(report.plans.map((plan) => [plan.key, plan.counts])));
  const columns = byPlan
    ? report.plans.filter(
        (plan) => plan.counts[population] > 0 && (planFilter.length === 0 || planFilter.includes(plan.key)),
      )
    : [];

  const term = search.trim().toLowerCase();
  const rows = report.rows
    .map((row) => ({ row, all: keep(row.plans) }))
    // A row with nothing in the measure's population says nothing about it.
    .filter(({ row, all }) => all[population] > 0 && (term === '' || row.label.toLowerCase().includes(term)));

  const sortColumn = columns.some((plan) => plan.key === column) ? column : ALL;
  const at = ({ row, all }: { row: SegmentRow; all: SegmentCounts }) =>
    (sortColumn === ALL ? all : row.plans[sortColumn]) ?? NO_COUNTS;
  const rate = (counts: SegmentCounts) => (counts[population] > 0 ? counts[measure] / counts[population] : -1);
  const sorted = [...rows].sort((a, b) => {
    const [left, right] = [at(a), at(b)];
    return (
      (order === 'name' ? a.row.label.localeCompare(b.row.label) : 0) ||
      (order === 'rate' && spec.of ? rate(right) - rate(left) : 0) ||
      right[population] - left[population] ||
      b.all[population] - a.all[population]
    );
  });
  const known = sorted.filter(({ row }) => row.known);
  const rest = sorted.filter(({ row }) => !row.known);
  const visible = showAll || term !== '' ? known : known.slice(0, FIRST_ROWS);

  const peak = Math.max(1, ...known.flatMap(({ row }) => columns.map((plan) => row.plans[plan.key]?.[measure] ?? 0)));
  /** Shades a cell by its count, or by its rate where enough stores stand behind it. */
  const shade = (counts: SegmentCounts): CSSProperties | undefined => {
    const strength = spec.of
      ? counts[population] >= ENOUGH_STORES
        ? rate(counts)
        : 0
      : counts[measure] / peak;
    return strength > 0 ? ({ '--shade': `${Math.round(4 + strength * 26)}%` } as CSSProperties) : undefined;
  };

  const figure = (counts: SegmentCounts, whole: number, next: Selection | null) => {
    const value = counts[measure];
    const lead = spec.of ? percent(value, counts[population]) : formatCount(value);
    const under = spec.of
      ? `${formatCount(value)} of ${formatCount(counts[population])}`
      : percent(value, whole);
    const body = (
      <>
        <span className="segment-lead">{lead}</span>
        <span className="segment-under">{under}</span>
      </>
    );
    return value > 0 && next ? (
      <button type="button" className="segment-figure" title="List these stores" onClick={() => setSelection(next)}>
        {body}
      </button>
    ) : (
      <span className={value > 0 ? 'segment-figure' : 'segment-figure segment-zero'}>{body}</span>
    );
  };

  const cells = (
    all: SegmentCounts,
    planCounts: (key: string) => SegmentCounts | undefined,
    segment: Selection['segment'],
    options: { shaded?: boolean; listed?: boolean } = {},
  ) => {
    const { shaded = false, listed = true } = options;
    return [
      <td key={ALL} className="segment-all">
        {figure(all, total[measure], listed ? { segment, plan: null } : null)}
      </td>,
      ...columns.map((plan) => {
        const counts = planCounts(plan.key);
        if (!counts || counts[population] === 0) {
          return (
            <td key={plan.key} className="segment-zero">
              –
            </td>
          );
        }
        return (
          <td key={plan.key} className={shaded ? 'segment-shaded' : undefined} style={shaded ? shade(counts) : undefined}>
            {figure(counts, all[measure], listed ? { segment, plan: { key: plan.key, label: plan.label } } : null)}
          </td>
        );
      }),
    ];
  };

  const line = ({ row, all }: { row: SegmentRow; all: SegmentCounts }) => (
    <tr key={row.key}>
      <th scope="row">
        <span className="segment-name">{row.label}</span>
        {row.detail ? <span className="segment-detail">{row.detail}</span> : null}
      </th>
      {cells(all, (key) => row.plans[key], { key: row.key, label: row.label }, { shaded: row.known })}
    </tr>
  );

  const heading = (key: string, label: string, title?: string) => {
    const active = sortColumn === key && order !== 'name';
    return (
      <th key={key} scope="col" className={key === ALL ? 'segment-all' : undefined} aria-sort={active ? 'descending' : undefined}>
        <button
          type="button"
          className="segment-sort"
          title={title ?? 'Sort by this column'}
          onClick={() => patch({ column: key, order: order === 'name' ? 'stores' : order })}
        >
          {label}
          {active ? <span aria-hidden="true"> ↓</span> : null}
        </button>
      </th>
    );
  };

  const saveTable = () =>
    downloadCsv(
      [
        [
          shown.heading,
          ...[{ key: ALL, label: 'All plans' }, ...columns].flatMap(({ label }) =>
            spec.of ? [`${label}: ${UNIT[measure]}`, `${label}: ${UNIT[population]}`] : [label],
          ),
        ],
        ...[...known, ...rest].map(({ row, all }) => [
          row.label,
          ...[all, ...columns.map((plan) => row.plans[plan.key] ?? NO_COUNTS)].flatMap((counts) =>
            spec.of ? [String(counts[measure]), String(counts[population])] : [String(counts[measure])],
          ),
        ]),
      ],
      `${report.dimension}-${measure}.csv`,
    );

  const planNames = planFilter.map(
    (key) => report.plans.find((plan) => plan.key === key)?.label ?? key.replace(/^plan:/, ''),
  );
  const filtered = term !== '' || planFilter.length > 0;
  const planTitle = (known: boolean, label: string) => (known ? label : 'Not known');

  return (
    <div className={loading ? 'segments stale' : 'segments'} aria-busy={loading}>
      <div className="segment-tiles" role="group" aria-label="Figure to show">
        {MEASURES.map((entry) => (
          <div key={entry.key} className={entry.key === measure ? 'segment-tile selected' : 'segment-tile'}>
            <button
              type="button"
              aria-pressed={entry.key === measure}
              onClick={() => patch({ measure: entry.key, order: order === 'rate' && !entry.of ? 'stores' : order })}
            >
              <span className="segment-tile-label">{entry.label}</span>
              <span className="segment-tile-value">
                {entry.of ? percent(total[entry.key], total[entry.of]) : formatCount(total[entry.key])}
              </span>
              <span className="segment-tile-note">
                {entry.of
                  ? `${formatCount(total[entry.key])} of ${formatCount(total[entry.of])} ${UNIT[entry.of]}`
                  : rangeLabel}
              </span>
            </button>
            <InfoTip label={entry.label}>{entry.info}</InfoTip>
          </div>
        ))}
      </div>

      <div className="card full">
        <div className="segment-tools">
          <div className="control">
            <span className="control-legend">Group by</span>
            <div className="segment-switch" role="group" aria-label="Group by">
              {DIMENSIONS.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  aria-pressed={dimension === entry.key}
                  onClick={() => patch({ dimension: entry.key, search: '', column: ALL })}
                >
                  {entry.label}
                </button>
              ))}
            </div>
          </div>
          <div className="control control-search">
            <label htmlFor="segment-search">Find a {shown.label === 'Shopify plan' ? 'plan' : shown.label.toLowerCase()}</label>
            <input
              id="segment-search"
              type="search"
              placeholder={shown.find}
              value={search}
              onChange={(event) => patch({ search: event.target.value })}
              autoComplete="off"
            />
          </div>
          <FilterMenu
            label="Shopify plan"
            all="All plans"
            options={report.plans.map((plan) => ({
              value: plan.key,
              label: planTitle(plan.known, plan.label),
              count: formatCount(plan.counts[population]),
            }))}
            selected={planFilter}
            onChange={(plans) => patch({ plans })}
          />
          <div className="control">
            <label htmlFor="segment-order">Order by</label>
            <select
              id="segment-order"
              value={order === 'rate' && !spec.of ? 'stores' : order}
              onChange={(event) => patch({ order: event.target.value as Order })}
            >
              <option value="stores">Most {UNIT[population]}</option>
              {spec.of ? <option value="rate">Highest rate</option> : null}
              <option value="name">Name</option>
            </select>
          </div>
          <div className="segment-actions">
            {filtered ? (
              <button type="button" className="link-button" onClick={() => patch({ search: '', plans: [] })}>
                Clear filters
              </button>
            ) : null}
            <button type="button" className="quiet-button" disabled={rows.length === 0} onClick={saveTable}>
              Download CSV
            </button>
          </div>
        </div>

        {rows.length === 0 ? (
          <p className="acquisition-empty">
            {filtered ? 'Nothing matches these filters.' : `No ${UNIT[population]} in this range.`}
          </p>
        ) : (
          <>
            <p className="segment-legend">
              {spec.of
                ? `Each cell: the share that ${measure === 'converted' ? 'paid' : UNIT[measure]}, and the stores behind it.`
                : `Each cell: stores, and ${byPlan ? 'the plan’s share of its row. Under All plans, the share of every row together.' : 'the share of all of them.'}`}{' '}
              Select a figure to see its stores.
            </p>
            <div className="table-wrap">
              <table className={byPlan ? 'segment-table' : 'segment-table segment-table-narrow'}>
                <thead>
                  <tr>
                    <th scope="col">{shown.heading}</th>
                    {heading(ALL, byPlan ? (planFilter.length > 0 ? 'Chosen plans' : 'All plans') : spec.label)}
                    {columns.map((plan) =>
                      heading(plan.key, planTitle(plan.known, plan.label), plan.detail ?? undefined),
                    )}
                  </tr>
                </thead>
                <tbody>
                  <tr className="segment-total">
                    <th scope="row">
                      <span className="segment-name">
                        {term === '' ? 'Total' : `Total of ${rows.length} matching`}
                      </span>
                    </th>
                    {term === ''
                      ? cells(total, (key) => report.plans.find((plan) => plan.key === key)?.counts, null)
                      : cells(
                          add(rows.map(({ all }) => all)),
                          (key) => add(rows.map(({ row }) => row.plans[key])),
                          null,
                          { listed: false },
                        )}
                  </tr>
                  {visible.map(line)}
                  {known.length > visible.length || (showAll && term === '' && known.length > FIRST_ROWS) ? (
                    <tr className="segment-more-row">
                      <td colSpan={columns.length + 2}>
                        <button type="button" className="link-button" onClick={() => setShowAll((value) => !value)}>
                          {showAll ? `Show the top ${FIRST_ROWS}` : `Show all ${formatCount(known.length)}`}
                        </button>
                      </td>
                    </tr>
                  ) : null}
                  {rest.length > 0 && known.length > 0 ? (
                    <tr className="segment-group">
                      <th colSpan={columns.length + 2} scope="colgroup">
                        {report.dimension === 'keyword' ? 'No keyword to show' : 'Not known'}
                      </th>
                    </tr>
                  ) : null}
                  {rest.map(line)}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <ShopPlanData asOf={report.plansAsOf} onImported={() => setImports((value) => value + 1)} />

      {selection ? (
        <SegmentStores
          appId={appId}
          orgId={orgId}
          dimension={report.dimension}
          measure={measure}
          start={report.start}
          end={report.end}
          segment={selection.segment?.key}
          plan={selection.plan?.key}
          plans={
            selection.plan
              ? []
              : planFilter.map((key) => (key.startsWith('plan:') ? key.slice('plan:'.length) : null))
          }
          title={`${measure === 'converted' ? 'Stores that paid' : spec.label}: ${selection.segment?.label ?? 'every store'}`}
          subtitle={[rangeLabel, selection.plan?.label ?? (planNames.length > 0 ? planNames.join(', ') : 'All Shopify plans')].join(' · ')}
          onClose={() => setSelection(null)}
        />
      ) : null}
    </div>
  );
}
