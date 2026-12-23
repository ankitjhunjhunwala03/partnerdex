import { useEffect, useRef, useState } from 'react';
import {
  connectPlanSource,
  fetchPlanSources,
  fetchSegmentCustomers,
  fetchSegments,
  importShopPlans,
  removePlanSource,
  type PlanSource,
  type SegmentCustomer,
  type SegmentDimension,
  type SegmentCounts,
  type SegmentMeasure,
  type SegmentPlan,
  type SegmentReport,
  type SegmentRow,
  type SegmentWindow,
} from '../api';
import { formatDateTime, formatFullDate, formatValue } from '../format';
import { useResetOnChange } from '../hooks';
import { InfoTip } from './InfoTip';

/**
 * Installs, uninstalls and conversions by segment. Every figure is a button
 * that lists the stores it counted.
 */

const DIMENSIONS: Array<{ key: SegmentDimension; label: string; heading: string }> = [
  { key: 'source', label: 'Source', heading: 'Source / medium' },
  { key: 'keyword', label: 'Keyword', heading: 'Keyword' },
  { key: 'plan', label: 'Shopify plan', heading: 'Store’s Shopify plan' },
];

const MEASURES: Array<{ key: SegmentMeasure; label: string; info: string }> = [
  {
    key: 'installs',
    label: 'Installs',
    info: 'Stores that installed in each window, once each however often they reinstalled. A store reopening is not an install.',
  },
  {
    key: 'uninstalls',
    label: 'Uninstalls',
    info: 'Stores that uninstalled in each window, whenever they installed, by what brought them in. A store closing is not an uninstall.',
  },
  {
    key: 'sameDay',
    label: 'Same-day uninstalls',
    info: 'Uninstalls in each window that came within 24 hours of the install. The percentage is their share of the row’s uninstalls.',
  },
  {
    key: 'converted',
    label: 'Conversion',
    info: 'Of the stores that installed in each window, the share that have paid since. Stores still in a free trial have not paid yet, so recent windows read low.',
  },
];

/** What each measure's percentage divides by: the row's own figure, or the whole column. */
const SHARE_OF: Partial<Record<SegmentMeasure, SegmentMeasure>> = {
  sameDay: 'uninstalls',
  converted: 'installs',
};

const FIRST_ROWS = 25;

function count(value: number): string {
  return formatValue(value, 'count', null);
}

function percent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : '—';
}

interface Selection {
  row: SegmentRow | null;
  window: SegmentWindow;
  /** The Shopify plan's column, where the table is split by plan. */
  plan: SegmentPlan | null;
}

/** A leading = + - or @ is a formula to a spreadsheet, and store names are anyone's text. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function downloadCsv(customers: SegmentCustomer[], name: string): void {
  const lines = [
    ['Store', 'Domain', 'Shop ID', 'App', 'Installed', 'Uninstalled', 'Paid', 'Source', 'Keyword', 'Shopify plan'],
    ...customers.map((row) => [
      row.name ?? '',
      row.domain ?? '',
      row.shopId,
      row.appName ?? row.appId,
      row.installedAt,
      row.uninstalledAt ?? '',
      row.paying ? 'Yes' : 'No',
      row.source,
      row.keyword,
      row.plan ?? '',
    ]),
  ];
  const url = URL.createObjectURL(
    new Blob([lines.map((line) => line.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export function Segments({ appId, orgId = '' }: { appId: string; orgId?: string }) {
  const [dimension, setDimension] = useState<SegmentDimension>('source');
  const [measure, setMeasure] = useState<SegmentMeasure>('installs');
  const [report, setReport] = useState<SegmentReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [splitByPlan, setSplitByPlan] = useState(true);
  const [splitWindow, setSplitWindow] = useState<SegmentWindow>('30d');
  const [imports, setImports] = useState(0);

  useResetOnChange(`${dimension} ${measure} ${appId} ${orgId} ${splitByPlan} ${splitWindow}`, () => {
    setSelection(null);
    setShowAll(false);
  });
  useResetOnChange(`${dimension} ${appId} ${orgId}`, () => setReport(null));

  useEffect(() => {
    let cancelled = false;
    fetchSegments({ appId, orgId, dimension })
      .then((result) => {
        if (cancelled) return;
        setReport(result);
        setError(null);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, orgId, dimension, imports]);

  const spec = MEASURES.find((entry) => entry.key === measure)!;
  const divisor = SHARE_OF[measure];

  /** Splitting plans by plan would say nothing. */
  const split = splitByPlan && dimension !== 'plan';
  const population = divisor ?? measure;
  const windowsShown = report?.windows.filter(({ key }) => !split || key === splitWindow) ?? [];
  const planColumns = split
    ? (report?.plans ?? []).filter((plan) => plan.windows[splitWindow][population] > 0)
    : [];

  // A row with nothing in the measure's population says nothing about it.
  const rows = (report?.rows ?? []).filter((row) =>
    windowsShown.some(({ key }) => row.windows[key][population] > 0),
  );
  const sortWindow = split ? splitWindow : '30d';
  const known = rows
    .filter((row) => row.known)
    .sort((a, b) => b.windows[sortWindow][population] - a.windows[sortWindow][population]);
  const rest = rows.filter((row) => !row.known);
  const visible = [...(showAll ? known : known.slice(0, FIRST_ROWS)), ...rest];

  const figure = (next: Selection, value: number) => {
    const selected =
      selection !== null &&
      selection.window === next.window &&
      selection.row?.key === next.row?.key &&
      selection.plan?.key === next.plan?.key;
    return value > 0 ? (
      <button
        type="button"
        className={selected ? 'segment-figure selected' : 'segment-figure'}
        aria-pressed={selected}
        title="List these stores"
        onClick={() => setSelection(selected ? null : next)}
      >
        {count(value)}
      </button>
    ) : (
      <span className="segment-zero">0</span>
    );
  };

  const cell = (row: SegmentRow | null, window: SegmentWindow) => {
    const counts = row ? row.windows[window] : report!.totals[window];
    const whole = divisor ? counts[divisor] : report!.totals[window][measure];
    return (
      <td key={window}>
        {figure({ row, window, plan: null }, counts[measure])}
        <span className="acquisition-share">{percent(counts[measure], whole)}</span>
      </td>
    );
  };

  /** One row on one plan. The stores it is a share of are shown, because split this far they are few. */
  const planCell = (row: SegmentRow | null, plan: SegmentPlan | null) => {
    const all: SegmentCounts = (row?.windows ?? report!.totals)[splitWindow];
    const counts = plan ? (row ? row.plans[plan.key] : plan.windows)?.[splitWindow] : all;
    const key = plan?.key ?? 'all';
    if (!counts || counts[population] === 0) {
      return (
        <td key={key} className="segment-zero">
          —
        </td>
      );
    }
    const whole = divisor ? counts[divisor] : plan ? all[measure] : report!.totals[splitWindow][measure];
    return (
      <td key={key}>
        {figure({ row, window: splitWindow, plan }, counts[measure])}
        {divisor ? <span className="segment-of"> of {count(whole)}</span> : null}
        <span className="segment-share">{percent(counts[measure], whole)}</span>
      </td>
    );
  };

  const cells = (row: SegmentRow | null) =>
    split
      ? [planCell(row, null), ...planColumns.map((plan) => planCell(row, plan))]
      : report!.windows.map((window) => cell(row, window.key));

  return (
    <>
      <div className="controls segment-controls">
        <div className="segment-switch" role="group" aria-label="Segment by">
          {DIMENSIONS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              aria-pressed={dimension === entry.key}
              onClick={() => setDimension(entry.key)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="segment-switch" role="group" aria-label="Show">
          {MEASURES.map((entry) => (
            <button
              key={entry.key}
              type="button"
              aria-pressed={measure === entry.key}
              onClick={() => setMeasure(entry.key)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        {dimension !== 'plan' ? (
          <div className="segment-switch" role="group" aria-label="Columns">
            <button type="button" aria-pressed={splitByPlan} onClick={() => setSplitByPlan(true)}>
              By Shopify plan
            </button>
            <button type="button" aria-pressed={!splitByPlan} onClick={() => setSplitByPlan(false)}>
              Over time
            </button>
          </div>
        ) : null}
        {split && report ? (
          <div className="segment-switch" role="group" aria-label="Period">
            {report.windows.map((window) => (
              <button
                key={window.key}
                type="button"
                aria-pressed={splitWindow === window.key}
                onClick={() => setSplitWindow(window.key)}
              >
                {window.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {dimension === 'plan' && report ? (
        <PlanImport
          asOf={report.plansAsOf}
          onImported={() => {
            setSelection(null);
            setImports((value) => value + 1);
          }}
        />
      ) : null}

      {error ? (
        <div className="notice error">
          <h2>Could not load segments</h2>
          <p>{error}</p>
        </div>
      ) : !report ? (
        <div className="skeleton">Loading segments…</div>
      ) : (
        <div className="card full">
          <div className="card-head">
            <span className="card-label">
              {spec.label} by {dimension === 'plan' ? 'Shopify plan' : dimension}
              {split ? ' and Shopify plan' : ''}
              <InfoTip label={spec.label}>
                {spec.info}
                {split && !divisor ? ' Under each plan, the percentage is that plan’s share of the row.' : ''}
              </InfoTip>
            </span>
          </div>
          {rows.length === 0 ? (
            <p className="acquisition-empty">
              Nothing in the {report.windows.find(({ key }) => key === sortWindow)!.label.toLowerCase()}.
            </p>
          ) : (
            <div className="table-wrap">
              <table className={split ? 'acquisition-table segment-split' : 'acquisition-table'}>
                <thead>
                  <tr>
                    <th scope="col">{DIMENSIONS.find((entry) => entry.key === dimension)!.heading}</th>
                    {split ? (
                      <>
                        <th scope="col">All plans</th>
                        {planColumns.map((plan) => (
                          <th key={plan.key} scope="col" title={plan.detail ?? undefined}>
                            {plan.known ? plan.label : 'Not known'}
                          </th>
                        ))}
                      </>
                    ) : (
                      report.windows.map((window) => (
                        <th key={window.key} scope="col">
                          {window.label}
                        </th>
                      ))
                    )}
                  </tr>
                </thead>
                <tbody>
                  <tr className="segment-total">
                    <th scope="row">
                      <span className="acquisition-source">All stores</span>
                    </th>
                    {cells(null)}
                  </tr>
                  {visible.map((row) => (
                    <tr key={row.key} className={row.known ? undefined : 'acquisition-unplaced'}>
                      <th scope="row">
                        <span className="acquisition-source">{row.label}</span>
                        {row.detail ? <span className="segment-detail">{row.detail}</span> : null}
                      </th>
                      {cells(row)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {known.length > FIRST_ROWS ? (
            <button type="button" className="segment-more" onClick={() => setShowAll((value) => !value)}>
              {showAll ? `Show the top ${FIRST_ROWS}` : `Show all ${known.length}`}
            </button>
          ) : null}
        </div>
      )}

      {report && selection ? (
        <Stores
          key={`${dimension} ${measure} ${selection.window} ${selection.row?.key ?? ''} ${selection.plan?.key ?? ''}`}
          appId={appId}
          orgId={orgId}
          dimension={dimension}
          measure={measure}
          selection={selection}
          asOf={report.asOf}
          title={`${spec.label === 'Conversion' ? 'Stores that paid' : spec.label}: ${
            selection.row?.label ?? 'All stores'
          }${selection.plan ? `, ${selection.plan.label}` : ''}, ${report.windows.find((window) => window.key === selection.window)!.label.toLowerCase()}`}
        />
      ) : null}
    </>
  );
}

/** No Partner API carries a store's plan, so it is brought in as a file. */
function PlanImport({ asOf, onImported }: { asOf: string | null; onImported: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);

  const upload = async (file: File) => {
    setBusy(true);
    setMessage(null);
    try {
      const { stores, matched } = await importShopPlans(file);
      const waiting = stores - matched;
      setMessage({
        text: `Imported ${count(stores)} stores.${
          waiting > 0 ? ` ${count(waiting)} are not synced yet and will match once they are.` : ''
        }`,
        failed: false,
      });
      onImported();
    } catch (cause) {
      setMessage({ text: (cause as Error).message, failed: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="segment-import">
      <p>
        {asOf ? `Shopify plans last updated ${formatFullDate(asOf)}. ` : 'No Shopify plans yet. '}
        Shopify’s Partner API does not include them. Connect an app below and they update themselves, or import a CSV
        from your app’s database with the columns myshopifyDomain and plan_publicDisplayName.
      </p>
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void upload(file);
        }}
      />
      <button type="button" className="segment-more" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? 'Importing…' : 'Import plans CSV'}
      </button>
      {message ? (
        <p role="status" className={message.failed ? 'segment-import-failed' : undefined}>
          {message.text}
        </p>
      ) : null}
      <PlanSources onRead={onImported} />
    </div>
  );
}

function PlanSources({ onRead }: { onRead: () => void }) {
  const [sources, setSources] = useState<PlanSource[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPlanSources()
      .then((result) => {
        if (!cancelled) setSources(result.sources);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <p className="segment-import-failed">{error}</p>;
  if (!sources) return null;
  const change = (next: PlanSource) => setSources(sources.map((old) => (old.appId === next.appId ? next : old)));
  return (
    <ul className="segment-sources">
      {sources.map((source) => (
        <PlanSourceItem key={source.appId} source={source} onChange={change} onRead={onRead} />
      ))}
    </ul>
  );
}

function PlanSourceItem({
  source,
  onChange,
  onRead,
}: {
  source: PlanSource;
  onChange: (next: PlanSource) => void;
  onRead: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState(source.url ?? '');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const connect = () =>
    run(async () => {
      onChange(await connectPlanSource(source.appId, { url, secret }));
      setSecret('');
      setOpen(false);
      onRead();
    });
  const remove = () =>
    run(async () => {
      await removePlanSource(source.appId);
      onChange({ ...source, url: null, secretHint: null, syncedAt: null, stores: null, lastError: null });
      setUrl('');
      setOpen(false);
    });

  return (
    <li>
      <strong>{source.appName ?? source.appId}</strong>{' '}
      {source.url
        ? `Connected, ${count(source.stores ?? 0)} stores. Last checked ${formatDateTime(source.syncedAt!)}; every sync picks up changes. `
        : 'Not connected. '}
      <button type="button" className="segment-more" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? 'Cancel' : source.url ? 'Edit' : 'Connect'}
      </button>
      {source.lastError ? (
        <p className="segment-import-failed">Last read failed, so older plans are shown: {source.lastError}</p>
      ) : null}
      {open ? (
        <form
          className="form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <div className="field-row">
            <div className="control control-grow">
              <label htmlFor={`plans-url-${source.appId}`}>Plans API address</label>
              <input
                id={`plans-url-${source.appId}`}
                type="url"
                required
                value={url}
                placeholder="https://your-app.com/api/partnerdex/shop-plans"
                onChange={(event) => setUrl(event.target.value)}
                autoComplete="off"
              />
            </div>
            <div className="control control-grow">
              <label htmlFor={`plans-secret-${source.appId}`}>
                Secret{source.secretHint ? ` (leave empty to keep …${source.secretHint})` : ''}
              </label>
              <input
                id={`plans-secret-${source.appId}`}
                type="password"
                required={!source.url}
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                autoComplete="new-password"
              />
            </div>
          </div>
          <div className="channel-actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Reading…' : 'Save and read plans'}
            </button>
            {source.url ? (
              <button type="button" disabled={busy} onClick={() => void remove()}>
                Disconnect
              </button>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="segment-import-failed">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}
    </li>
  );
}

function Stores({
  appId,
  orgId,
  dimension,
  measure,
  selection,
  asOf,
  title,
}: {
  appId: string;
  orgId: string;
  dimension: SegmentDimension;
  measure: SegmentMeasure;
  selection: Selection;
  asOf: string;
  title: string;
}) {
  const [customers, setCustomers] = useState<SegmentCustomer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const segment = selection.row?.key;
  const plan = selection.plan?.key;
  const { window } = selection;

  useEffect(() => {
    let cancelled = false;
    fetchSegmentCustomers({ appId, orgId, dimension, measure, window, segment, plan, asOf })
      .then((result) => {
        if (!cancelled) setCustomers(result.customers);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, orgId, dimension, measure, window, segment, plan, asOf]);

  // The table above can be longer than the screen, so the list it opens would
  // otherwise appear out of sight.
  useEffect(() => {
    if (customers) card.current?.scrollIntoView({ block: 'nearest' });
  }, [customers]);

  if (error) {
    return (
      <div className="notice error">
        <h2>Could not load the stores</h2>
        <p>{error}</p>
      </div>
    );
  }
  if (!customers) return <div className="skeleton">Loading stores…</div>;

  return (
    <div className="card full segment-stores" ref={card}>
      <div className="card-head">
        <span className="card-label">{title}</span>
        <button
          type="button"
          className="segment-more"
          onClick={() => downloadCsv(customers, `segment-${dimension}-${measure}-${window}.csv`)}
        >
          Download CSV
        </button>
      </div>
      <div className="table-wrap segment-stores-list">
        <table className="customer-table">
          <thead>
            <tr>
              <th>Store</th>
              <th>Installed</th>
              <th>Uninstalled</th>
              <th>Paid</th>
              <th className="segment-text">Source</th>
              <th className="segment-text">Keyword</th>
              <th className="segment-text">Shopify plan</th>
              {appId ? null : <th className="segment-text">App</th>}
            </tr>
          </thead>
          <tbody>
            {customers.map((row) => (
              <tr key={`${row.appId} ${row.shopId}`}>
                <td>
                  <a className="customer-link" href={`#/customers/${row.shopId}`}>
                    <span className="customer-name">{row.name ?? row.domain ?? row.shopId}</span>
                    <span className="customer-domain">{row.domain ?? row.shopId}</span>
                  </a>
                </td>
                <td>{formatFullDate(row.installedAt)}</td>
                <td>{row.uninstalledAt ? formatFullDate(row.uninstalledAt) : '—'}</td>
                <td>{row.paying ? 'Yes' : 'No'}</td>
                <td className="segment-text">{row.source}</td>
                <td className="segment-text">{row.keyword}</td>
                <td className="segment-text">{row.plan ?? '—'}</td>
                {appId ? null : <td className="segment-text">{row.appName ?? row.appId}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
