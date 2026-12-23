import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchSegmentCustomers, type SegmentCustomer, type SegmentDimension, type SegmentMeasure } from '../api';
import { downloadCsv } from '../csv';
import { formatCount, formatFullDate } from '../format';
import { useResetOnChange } from '../hooks';

const PAGE = 100;

type Show = 'all' | 'paid' | 'unpaid' | 'left';
const SHOW: Array<{ value: Show; label: string }> = [
  { value: 'all', label: 'All stores' },
  { value: 'paid', label: 'Paid' },
  { value: 'unpaid', label: 'Never paid' },
  { value: 'left', label: 'Uninstalled' },
];

/** The stores behind one figure, in a panel over the page so the table keeps its place. */
export function SegmentStores({
  appId,
  orgId,
  dimension,
  measure,
  start,
  end,
  segment,
  plan,
  plans,
  title,
  subtitle,
  onClose,
}: {
  appId: string;
  orgId: string;
  dimension: SegmentDimension;
  measure: SegmentMeasure;
  /** The report's own instants, so the list is cut where the figure was. */
  start: string;
  end: string;
  segment?: string;
  plan?: string;
  /** The plan names the page is filtered to, null among them for not known. Empty for all. */
  plans: Array<string | null>;
  title: string;
  subtitle: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [customers, setCustomers] = useState<SegmentCustomer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [limit, setLimit] = useState(PAGE);
  useResetOnChange(`${search} ${show}`, () => setLimit(PAGE));

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchSegmentCustomers({ appId, orgId, dimension, measure, start, end, segment, plan })
      .then((result) => {
        if (cancelled) return;
        setCustomers(result.customers);
        setError(null);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, [appId, orgId, dimension, measure, start, end, segment, plan]);

  const inPlans = useMemo(
    () => (customers ?? []).filter((row) => plans.length === 0 || plans.includes(row.plan)),
    [customers, plans],
  );
  const term = search.trim().toLowerCase();
  const found = inPlans.filter(
    (row) =>
      (show === 'all' ||
        (show === 'paid' && row.paying) ||
        (show === 'unpaid' && !row.paying) ||
        (show === 'left' && row.uninstalledAt !== null)) &&
      (term === '' ||
        [row.name, row.domain, row.shopId, row.source, row.keyword, row.plan].some((value) =>
          value?.toLowerCase().includes(term),
        )),
  );

  const save = () =>
    downloadCsv(
      [
        ['Store', 'Domain', 'Shop ID', 'App', 'Installed', 'Uninstalled', 'Paid', 'Source', 'Keyword', 'Shopify plan'],
        ...found.map((row) => [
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
      ],
      `stores-${dimension}-${measure}.csv`,
    );

  return (
    <dialog
      ref={dialog}
      className="drawer"
      aria-label={title}
      onClose={onClose}
      onClick={(event) => {
        // The backdrop belongs to the dialog itself; anything inside has its own target.
        if (event.target === dialog.current) dialog.current?.close();
      }}
    >
      <div className="drawer-body">
        <header className="drawer-head">
          <div>
            <h2>{title}</h2>
            <p>{subtitle}</p>
          </div>
          <button type="button" className="quiet-button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </header>

        <div className="drawer-tools">
          <div className="control control-search">
            <label htmlFor="stores-search">Search these stores</label>
            <input
              id="stores-search"
              type="search"
              placeholder="Name, domain, source, keyword"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              autoComplete="off"
            />
          </div>
          <div className="control">
            <label htmlFor="stores-show">Show</label>
            <select id="stores-show" value={show} onChange={(event) => setShow(event.target.value as Show)}>
              {SHOW.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <button type="button" className="quiet-button" disabled={found.length === 0} onClick={save}>
            Download CSV
          </button>
        </div>

        {error ? (
          <div className="notice error">
            <h2>Could not load the stores</h2>
            <p>{error}</p>
          </div>
        ) : !customers ? (
          <div className="skeleton">Loading stores…</div>
        ) : (
          <>
            <p className="drawer-count" role="status">
              {found.length === inPlans.length
                ? `${formatCount(found.length)} store${found.length === 1 ? '' : 's'}`
                : `${formatCount(found.length)} of ${formatCount(inPlans.length)} stores`}
            </p>
            <div className="drawer-list">
              <table className="customer-table">
                <thead>
                  <tr>
                    <th scope="col">Store</th>
                    <th scope="col">Shopify plan</th>
                    <th scope="col">Source and keyword</th>
                    <th scope="col">Installed</th>
                    <th scope="col">Uninstalled</th>
                    <th scope="col">Paid</th>
                  </tr>
                </thead>
                <tbody>
                  {found.slice(0, limit).map((row) => (
                    <tr key={`${row.appId} ${row.shopId}`}>
                      <td>
                        {/* A new tab, so the list and its filters are still here afterwards. */}
                        <a className="customer-link" href={`#/customers/${row.shopId}`} target="_blank" rel="noopener">
                          <span className="customer-name">{row.name ?? row.domain ?? row.shopId}</span>
                          <span className="customer-domain">
                            {row.domain ?? row.shopId}
                            {appId ? '' : ` · ${row.appName ?? row.appId}`}
                          </span>
                        </a>
                      </td>
                      <td>{row.plan ?? <span className="segment-zero">Not known</span>}</td>
                      <td>
                        <span className="cell-main">{row.source}</span>
                        {row.keyword !== row.source ? <span className="cell-sub">{row.keyword}</span> : null}
                      </td>
                      <td>{formatFullDate(row.installedAt)}</td>
                      <td>{row.uninstalledAt ? formatFullDate(row.uninstalledAt) : '—'}</td>
                      <td>{row.paying ? 'Yes' : 'No'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {found.length === 0 ? <p className="acquisition-empty">No stores match.</p> : null}
              {found.length > limit ? (
                <button type="button" className="link-button" onClick={() => setLimit((value) => value + PAGE)}>
                  Show {Math.min(PAGE, found.length - limit)} more
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
