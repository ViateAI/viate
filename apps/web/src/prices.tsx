import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, isApiError } from "./api";
import { ConfirmDialog } from "./dialog";
import { EditDialog } from "./edit-dialog";
import { PageActions } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { actionFailure, type NoticeFn } from "./toast";

type PriceOverride = {
  modelId: string;
  mode: "tokens" | "request";
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  usdPerRequest: string | null;
  updatedAt: string;
};

type PriceView = {
  overrides: PriceOverride[];
  unpriced: string[];
  prices: CatalogPrice[];
  pricesTotal: number;
  pricesOffset: number;
  pricesLimit: number;
};

type CatalogPrice = {
  modelId: string;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheReadUsdPerMillion: string | null;
  tiers: CatalogTier[];
  overridden: boolean;
};

type CatalogTier = {
  atTokens: number;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheReadUsdPerMillion: string | null;
};

export function PricesPage({ onNotice }: { onNotice: NoticeFn }) {
  const [view, setView] = useState<PriceView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const catalogRefresh = useRef<() => void>(() => {});
  const needsPostWriteRead = useRef(false);
  const [refreshState, setRefreshState] = useState<"reading" | "failed" | null>(null);
  const stale = refreshState !== null;
  const [confirm, setConfirm] = useState<PriceOverride | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [editor, setEditor] = useState<{ row?: PriceOverride } | null>(null);
  const manualPricesHeading = useRef<HTMLHeadingElement>(null);
  const restoreResultFocus = useRef(false);

  useLayoutEffect(() => {
    if (!restoreResultFocus.current || editor || confirm) return;
    restoreResultFocus.current = false;
    // Saving locks the trigger; retry removes its own button. Focus the stable results heading.
    manualPricesHeading.current?.focus();
  }, [editor, confirm, refreshState]);

  function readAfterWrite() {
    restoreResultFocus.current = true;
    needsPostWriteRead.current = true;
    catalogRefresh.current();
  }

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" disabled={stale} onClick={() => {
          onNotice(null);
          setEditor({});
        }}>{m.edit_price_add()}</button>
      </PageActions>
      <div className="resource-section-heading">
        <h2 className="prices-result-heading" tabIndex={-1} ref={manualPricesHeading}>{m.prices_title()}</h2>
      </div>
      {refreshState === "failed" ? (
        <div className="banner warn edit-refresh">
          <p role="status">{m.edit_saved_refresh_failed()}</p>
          <button type="button" onClick={readAfterWrite}>{m.edit_refresh()}</button>
        </div>
      ) : null}
      {error ? (
        <p className="banner error" role="alert">
          {error}
        </p>
      ) : null}
      {view === null && !error && refreshState !== "failed" ? <p className="empty">{m.prices_loading()}</p> : null}
      {!stale && view && view.unpriced.length > 0 ? (
        <p className="meta">{m.prices_unpriced({ ids: view.unpriced.join(", ") })}</p>
      ) : null}
      {!stale && view && view.overrides.length === 0 ? (
        <div className="empty">
          <strong>{m.prices_empty_title()}</strong>
          {m.prices_empty_body()}
        </div>
      ) : null}
      {view && view.overrides.length > 0 ? <div className="resource-list">{view.overrides.map((row) => (
        <article className="resource" key={row.modelId}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{row.modelId}</h2>
            </div>
            <div className="meta">
              {row.mode === "request"
                ? m.prices_per_request({ amount: row.usdPerRequest ?? "" })
                : m.prices_in_out({ input: row.inputUsdPerMillion, output: row.outputUsdPerMillion })}
            </div>
          </div>
          <div className="row-actions">
            <button type="button" disabled={stale} onClick={() => { onNotice(null); setEditor({ row }); }}>
              {m.action_edit()}
            </button>
            <button className="danger" type="button" disabled={stale} onClick={() => setConfirm(row)}>
              {m.action_remove()}
            </button>
          </div>
        </article>
      ))}</div> : null}
      {editor ? (
        <PriceEditor
          row={editor.row}
          unpriced={view?.unpriced ?? []}
          onCancel={() => setEditor(null)}
          onSaved={() => {
            onNotice(m.prices_saved());
            readAfterWrite();
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={m.prices_remove_title({ model: confirm.modelId })}
          body={m.prices_remove_body()}
          confirmLabel={m.action_remove()}
          busy={confirmBusy}
          onCancel={() => {
            if (!confirmBusy) setConfirm(null);
          }}
          onConfirm={async () => {
            setConfirmBusy(true);
            setError(null);
            onNotice(null);
            try {
              await api(`/api/admin/model-prices/${encodeURIComponent(confirm.modelId)}`, { method: "DELETE" });
              onNotice(m.prices_removed());
              readAfterWrite();
            } catch (err) {
              actionFailure(view !== null, onNotice, setError, isApiError(err) ? err.message : m.error_remove());
            } finally {
              setConfirmBusy(false);
              setConfirm(null);
            }
          }}
        />
      ) : null}
      <CatalogPrices
        refreshRef={catalogRefresh}
        onRead={() => {
          if (needsPostWriteRead.current) setRefreshState("reading");
        }}
        onLoaded={(next) => {
          setView(next);
          setError(null);
          needsPostWriteRead.current = false;
          setRefreshState(null);
        }}
        onError={(message) => {
          if (needsPostWriteRead.current) setRefreshState("failed");
          else setError(message);
        }}
      />
    </section>
  );
}

function PriceEditor({ row, unpriced, onCancel, onSaved }: {
  row?: PriceOverride;
  unpriced: string[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [modelId, setModelId] = useState(row?.modelId ?? "");
  const [mode, setMode] = useState<"tokens" | "request">(row?.mode ?? "request");
  const [inputUsd, setInputUsd] = useState(row?.mode === "tokens" ? row.inputUsdPerMillion : "");
  const [outputUsd, setOutputUsd] = useState(row?.mode === "tokens" ? row.outputUsdPerMillion : "");
  const [usdPerRequest, setUsdPerRequest] = useState(row?.usdPerRequest ?? "");
  return (
    <EditDialog
      title={row ? m.edit_price_edit() : m.edit_price_add()}
      target={row?.modelId}
      description={m.prices_hint()}
      submitLabel={m.action_save_price()}
      errorLabel={m.error_save}
      onCancel={onCancel}
      onSave={async () => {
        await api("/api/admin/model-prices", {
          method: "PUT",
          body: JSON.stringify({
            modelId,
            inputUsdPerMillion: mode === "tokens" ? inputUsd.trim() : "0",
            outputUsdPerMillion: mode === "tokens" ? outputUsd.trim() : "0",
            usdPerRequest: mode === "request" ? usdPerRequest.trim() : "",
          }),
        });
        onSaved();
      }}
    >
      {row ? null : (
        <label>
          {m.label_model()}
          <input list="unpriced-models" value={modelId} onChange={(event) => setModelId(event.target.value)} required />
          <datalist id="unpriced-models">
            {unpriced.map((id) => <option key={id} value={id} />)}
          </datalist>
        </label>
      )}
      <label>
        {m.label_billing()}
        <select value={mode} onChange={(event) => setMode(event.target.value === "request" ? "request" : "tokens")}>
          <option value="request">{m.billing_request()}</option>
          <option value="tokens">{m.billing_tokens()}</option>
        </select>
      </label>
      {mode === "request" ? (
        <label>
          {m.label_usd_per_request()}
          <input inputMode="decimal" value={usdPerRequest} onChange={(event) => setUsdPerRequest(event.target.value)} required />
        </label>
      ) : (
        <>
          <label>{m.label_input_usd()}<input inputMode="decimal" value={inputUsd} onChange={(event) => setInputUsd(event.target.value)} required /></label>
          <label>{m.label_output_usd()}<input inputMode="decimal" value={outputUsd} onChange={(event) => setOutputUsd(event.target.value)} required /></label>
        </>
      )}
    </EditDialog>
  );
}

const CATALOG_PAGE_SIZE = 50;

function CatalogPrices({
  refreshRef,
  onRead,
  onLoaded,
  onError,
}: {
  refreshRef: { current: () => void };
  onRead: () => void;
  onLoaded: (view: PriceView) => void;
  onError: (message: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [applied, setApplied] = useState({ q: "", offset: 0 });
  const [page, setPage] = useState<{
    q: string;
    rows: CatalogPrice[];
    total: number;
    offset: number;
    limit: number;
  } | null>(null);
  const appliedRef = useRef(applied);
  const requestSeq = useRef(0);
  appliedRef.current = applied;

  async function refresh() {
    const current = appliedRef.current;
    const request = ++requestSeq.current;
    const params = new URLSearchParams({
      q: current.q,
      offset: String(current.offset),
      limit: String(CATALOG_PAGE_SIZE),
    });
    onRead();
    try {
      const result = await api<PriceView>(`/api/admin/model-prices?${params}`);
      if (request !== requestSeq.current) return;
      setPage({
        q: current.q,
        rows: result.prices,
        total: result.pricesTotal,
        offset: result.pricesOffset,
        limit: result.pricesLimit,
      });
      onLoaded(result);
    } catch (err) {
      if (request !== requestSeq.current) return;
      onError(isApiError(err) ? err.message : m.error_load_prices());
    }
  }
  refreshRef.current = () => void refresh();

  useEffect(() => {
    const handle = window.setTimeout(() => {
      const next = filter.trim();
      setApplied((current) => (current.q === next ? current : { q: next, offset: 0 }));
    }, 200);
    return () => window.clearTimeout(handle);
  }, [filter]);

  useEffect(() => {
    refreshRef.current();
  }, [applied]);

  if (!page) {
    return null;
  }

  const pending = page.q !== applied.q || page.offset !== applied.offset;
  const start = page.total === 0 || page.offset >= page.total ? 0 : page.offset + 1;
  const end = start === 0 ? 0 : Math.min(page.offset + page.rows.length, page.total);
  const previousDisabled = pending || page.offset <= 0;
  const nextDisabled = pending || page.offset + page.rows.length >= page.total;

  return (
    <section className="panel">
      <div className="panel-header">
        <h2>{m.prices_catalog_title()}</h2>
        <p>{m.prices_catalog_hint()}</p>
      </div>
      <label className="model-filter">
        {m.label_filter()}
        <input
          type="search"
          value={filter}
          placeholder={m.prices_filter_placeholder()}
          onChange={(event) => setFilter(event.target.value)}
        />
      </label>
      <div className="price-pager">
        <button
          className="ghost"
          type="button"
          disabled={previousDisabled}
          onClick={() =>
            setApplied((current) =>
              current.q !== page.q || current.offset !== page.offset
                ? current
                : { ...current, offset: Math.max(0, page.offset - page.limit) },
            )
          }
        >
          {m.prices_previous()}
        </button>
        <button
          className="ghost"
          type="button"
          disabled={nextDisabled}
          onClick={() =>
            setApplied((current) =>
              current.q !== page.q || current.offset !== page.offset
                ? current
                : { ...current, offset: page.offset + page.limit },
            )
          }
        >
          {m.prices_next()}
        </button>
        <span className="meta">{m.prices_page_range({ start: String(start), end: String(end), total: String(page.total) })}</span>
      </div>
      {page.total === 0 && page.q.length === 0 ? <p className="empty">{m.prices_catalog_empty()}</p> : null}
      {page.total === 0 && page.q.length > 0 ? <p className="empty">{m.prices_filter_empty()}</p> : null}
      {page.rows.length > 0 ? (
        <div className="model-scroll">
          <table className="model-table req-table">
            <caption className="visually-hidden">{m.prices_catalog_title()}</caption>
            <thead>
              <tr>
                <th>{m.prices_col_model()}</th>
                <th>{m.prices_col_input()}</th>
                <th>{m.prices_col_cache()}</th>
                <th>{m.prices_col_output()}</th>
                <th>{m.prices_col_tiers()}</th>
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row) => (
                <tr key={row.modelId} className={row.overridden ? "is-overridden" : undefined}>
                  <td>
                    <span className="model-name">
                      <span className="model-id">{row.modelId}</span>
                      {row.overridden ? <span className="badge neutral">{m.prices_overridden()}</span> : null}
                    </span>
                  </td>
                  <td>{row.inputUsdPerMillion}</td>
                  <td>{row.cacheReadUsdPerMillion ?? ""}</td>
                  <td>{row.outputUsdPerMillion}</td>
                  <td>
                    {row.tiers.map((tier) => (
                      <span className="price-tier" key={tier.atTokens}>
                        {tier.cacheReadUsdPerMillion == null
                          ? m.prices_tier({
                              tokens: String(tier.atTokens),
                              input: tier.inputUsdPerMillion,
                              output: tier.outputUsdPerMillion,
                            })
                          : m.prices_tier_cache({
                              tokens: String(tier.atTokens),
                              input: tier.inputUsdPerMillion,
                              cache: tier.cacheReadUsdPerMillion,
                              output: tier.outputUsdPerMillion,
                            })}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
