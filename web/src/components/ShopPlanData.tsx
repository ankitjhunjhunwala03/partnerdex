import { useEffect, useRef, useState } from 'react';
import { connectPlanSource, fetchPlanSources, importShopPlans, removePlanSource, type PlanSource } from '../api';
import { formatCount, formatDateTime, formatFullDate } from '../format';

/**
 * Where stores' Shopify plans come from, and how fresh they are. No Partner API
 * carries them, so an app's own API or a file does.
 */
export function ShopPlanData({ asOf, onImported }: { asOf: string | null; onImported: () => void }) {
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
        text: `Imported ${formatCount(stores)} stores.${
          waiting > 0 ? ` ${formatCount(waiting)} are not synced yet and will match once they are.` : ''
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
    <details className="card full segment-import" open={asOf === null}>
      <summary>
        Shopify plan data
        <span>{asOf ? `Last updated ${formatFullDate(asOf)}` : 'None yet'}</span>
      </summary>
      <p>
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
      <button type="button" className="link-button" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? 'Importing…' : 'Import plans CSV'}
      </button>
      {message ? (
        <p role="status" className={message.failed ? 'segment-import-failed' : undefined}>
          {message.text}
        </p>
      ) : null}
      <PlanSources onRead={onImported} />
    </details>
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
        ? `Connected, ${formatCount(source.stores ?? 0)} stores. Last checked ${formatDateTime(source.syncedAt!)}; every sync picks up changes. `
        : 'Not connected. '}
      <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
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
