import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { useEffect, useState, type ReactNode } from "react";
import {
  api,
  isApiError,
  type ClientApiKey,
  type GatewayUser,
  type LedgerEntry,
  type ModelInputModality,
  type PaymentCatalog,
  type PaymentNext,
  type PaymentOrderView,
  type PortalChannel,
  type PortalEndpointType,
  type UserUsageRequest,
} from "./api";
import { ConfirmDialog } from "./dialog";
import { EditDialog, keepEditorOnPop, Modal } from "./edit-dialog";
import { formatCount, formatDateTime } from "./format";
import {
  BudgetFields,
  BudgetHelpModal,
  EditKeyBudgetDialog,
  formatDollars,
  isBudgetEditable,
  keyBudgetNumbers,
  keyBudgetState,
  keyBudgetStateLabel,
  validateBudgetAmount,
  type BudgetMode,
  type KeyBudgetState,
} from "./key-budget";
import { LocaleSwitch } from "./locale-switch";
import { PageActions, PageActionsProvider, PageActionsSlot } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { PlaygroundPage } from "./playground";
import { actionFailure, type NoticeFn } from "./toast";
import { ToastViewport, useNotices } from "./toast-view";
import { loginPath, useWebLogout, WebRedirect } from "./web-login";

type PortalUsage = {
  user: GatewayUser;
  ledger: LedgerEntry[];
  requests: UserUsageRequest[];
};

const ENDPOINT_ORDER: PortalEndpointType[] = [
  "openai",
  "openai-response",
  "openai-embedding",
  "openai-image",
  "openai-audio",
  "openai-video",
  "google-interactions",
];

function endpointLabel(endpoint: PortalEndpointType): string {
  if (endpoint === "openai") return m.endpoint_chat();
  if (endpoint === "openai-response") return m.endpoint_responses();
  if (endpoint === "openai-embedding") return m.endpoint_embeddings();
  if (endpoint === "openai-image") return m.endpoint_image();
  if (endpoint === "openai-audio") return m.endpoint_audio();
  if (endpoint === "openai-video") return m.endpoint_video();
  return m.endpoint_google_interactions();
}

function inputModalityLabel(modality: ModelInputModality): string {
  return modality === "image" ? m.input_image() : m.input_text();
}

const LATEST_ROWS = 5;

const PORTAL_PAGES = ["keys", "playground", "activity", "account"] as const;

type PortalPage = (typeof PORTAL_PAGES)[number];

function pageFromLocation(): PortalPage {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/portal/playground") return "playground";
  if (path === "/portal/activity") return "activity";
  if (path === "/portal/account") return "account";
  return "keys";
}

function pagePath(page: PortalPage): string {
  if (page === "playground") return "/portal/playground";
  if (page === "activity") return "/portal/activity";
  if (page === "account") return "/portal/account";
  return "/portal";
}

function pageLabel(page: PortalPage): string {
  if (page === "playground") return m.portal_playground();
  if (page === "activity") return m.portal_activity();
  if (page === "account") return m.portal_account();
  return m.portal_keys();
}

function pageDescription(page: PortalPage): string {
  if (page === "playground") return m.portal_playground_desc();
  if (page === "activity") return m.portal_activity_desc();
  if (page === "account") return m.portal_account_desc();
  return m.portal_keys_hint();
}

export function PortalApp({ initialUser, canAdmin }: { initialUser: GatewayUser; canAdmin: boolean }) {
  const [user, setUser] = useState(initialUser);
  return <PortalHome user={user} onUser={setUser} canAdmin={canAdmin} />;
}

export function OAuthLoginPage() {
  const requested = new URLSearchParams(window.location.search).get("return") ?? "";
  const clientId = requested.startsWith("/oauth/authorize?")
    ? new URLSearchParams(requested.slice("/oauth/authorize?".length)).get("client_id") ?? ""
    : "";
  const [clientName, setClientName] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;
    api<{ name: string }>(`/oauth/client-info?client_id=${encodeURIComponent(clientId)}`)
      .then((result) => {
        if (!cancelled) setClientName(result.name);
      })
      .catch(() => {
        if (!cancelled) setClientName(null);
      });
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  return (
    <div className="login-screen">
      <main className="login">
        <div className="login-locale"><LocaleSwitch /></div>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">V</span>
          <div>
            <div className="brand-name">Viate</div>
            <div className="brand-sub">{m.portal_brand()}</div>
          </div>
        </div>
        <h1>{clientName ? m.oauth_login_title({ name: clientName }) : m.oauth_login_unknown()}</h1>
        <p className="meta">{m.oauth_login_subtitle()}</p>
        <form
          className="form"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setError(null);
            try {
              const result = await api<{ ok: true; redirect: string }>(
                `/oauth/login?return=${encodeURIComponent(requested)}`,
                { method: "POST", body: JSON.stringify({ email, password }) },
              );
              const next = result.redirect === "/portal" || result.redirect.startsWith("/oauth/authorize?")
                ? result.redirect
                : "/portal";
              window.location.assign(next);
            } catch (err) {
              setError(isApiError(err) ? err.message : m.error_login());
              setBusy(false);
            }
          }}
        >
          <label>
            {m.label_email()}
            <input type="email" name="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            {m.label_password()}
            <input type="password" name="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error ? <p className="banner error" role="alert">{error}</p> : null}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? m.busy_signing_in() : m.action_sign_in()}
          </button>
        </form>
      </main>
    </div>
  );
}

function PortalHome({
  user,
  onUser,
  canAdmin,
}: {
  user: GatewayUser;
  onUser: (user: GatewayUser) => void;
  canAdmin: boolean;
}) {
  const [page, setPage] = useState<PortalPage>(pageFromLocation);
  const notices = useNotices();

  useEffect(() => {
    const sync = () => {
      if (!keepEditorOnPop()) setPage(pageFromLocation());
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  function openPage(next: PortalPage) {
    const path = pagePath(next);
    if ((window.location.pathname.replace(/\/+$/, "") || "/") !== path) {
      history.pushState(null, "", path);
    }
    setPage(next);
  }

  const exit = useWebLogout(location.pathname + location.search);

  useEffect(() => {
    if (exit.error) notices.push(exit.error, "error");
  }, [exit.error, notices.push]);

  const narrow = page === "account" || page === "activity";
  const mainClass = narrow ? "main main--narrow" : page === "playground" ? "main main--wide" : "main";
  return (
    <PageActionsProvider>
      <div className="app-shell portal-shell">
        <aside className="sidebar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">V</span>
            <div>
              <div className="brand-name">Viate</div>
              <div className="brand-sub">{m.portal_brand()}</div>
              <p className="sidebar-user">{user.email}</p>
            </div>
          </div>
          <nav className="nav" aria-label={m.portal_login_title()}>
            <PortalNav page={page} onNavigate={openPage} />
          </nav>
          <div className="sidebar-footer">
            <button className="ghost" type="button" disabled={exit.busy} onClick={exit.signOut}>
              {m.action_log_out()}
            </button>
          </div>
        </aside>
        <main className={mainClass}>
          <div className="topbar">
            <div className="page-heading">
              <h1>{pageLabel(page)}</h1>
              <p className="meta portal-identity">{user.email}</p>
              <p className="page-desc">
                {pageDescription(page)}
              </p>
            </div>
            <div className="topbar-actions">
              <PageActionsSlot />
              {page === "account" ? null : <BalanceChip balance={user.balanceUsd} />}
              {canAdmin ? <a className="console-link" href="/admin">{m.web_open_admin()}</a> : null}
              <LocaleSwitch />
              <button className="logout-mobile ghost" type="button" disabled={exit.busy} onClick={exit.signOut}>
                {m.action_log_out()}
              </button>
            </div>
          </div>
          {page === "keys" ? <KeysPanel onNotice={notices.push} /> : null}
          {page === "playground" ? <PlaygroundPage onNotice={notices.push} onUser={onUser} /> : null}
          {page === "activity" ? <ActivityPage onUser={onUser} /> : null}
          {page === "account" ? <AccountPage user={user} onUser={onUser} /> : null}
        </main>
        <nav className="mobile-nav" aria-label={m.portal_login_title()}>
          <PortalNav page={page} onNavigate={openPage} />
        </nav>
        <ToastViewport
          items={notices.items}
          onDismiss={notices.dismiss}
          onPause={notices.pause}
          onResume={notices.resume}
        />
      </div>
    </PageActionsProvider>
  );
}

function PortalNav({ page, onNavigate }: { page: PortalPage; onNavigate: (page: PortalPage) => void }) {
  return PORTAL_PAGES.map((item) => (
    <a
      key={item}
      href={pagePath(item)}
      aria-current={page === item ? "page" : undefined}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
          return;
        }
        event.preventDefault();
        onNavigate(item);
      }}
    >
      {pageLabel(item)}
    </a>
  ));
}

function BalanceChip({ balance }: { balance: string }) {
  return (
    <p className="portal-balance-chip">
      <span className="visually-hidden">{m.portal_balance_label()} </span>
      {balance} USD
    </p>
  );
}

function AccountPage({ user, onUser }: { user: GatewayUser; onUser: (user: GatewayUser) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordChanged, setPasswordChanged] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api<PortalUsage>("/api/portal/usage")
      .then((result) => {
        if (!cancelled) onUser(result.user);
      })
      .catch((err) => {
        if (!cancelled) setError(isApiError(err) ? err.message : m.error_load_account());
      });
    return () => {
      cancelled = true;
    };
  }, [onUser]);

  // Wait for the editor to close and remove its unsaved-draft navigation guard.
  if (passwordChanged && !changingPassword) {
    return <WebRedirect to={`${loginPath(location.pathname + location.search)}&passwordChanged=1`} />;
  }

  return (
    <section className="stack">
      <PageActions>
        <button type="button" onClick={() => setChangingPassword(true)}>{m.portal_change_password()}</button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <section className="panel account-summary">
        <p className="portal-balance">
          <span className="visually-hidden">{m.portal_balance_label()} </span>
          <span className="portal-balance-amount">{user.balanceUsd}</span>
          <span className="portal-balance-unit">USD</span>
        </p>
        <p className="meta">{user.email} · {user.name}</p>
      </section>
      <PaymentPanel onUser={onUser} />
      {changingPassword ? (
        <PasswordPanel user={user.email} onCancel={() => setChangingPassword(false)} onSaved={() => setPasswordChanged(true)} />
      ) : null}
    </section>
  );
}

function ActivityPage({ onUser }: { onUser: (user: GatewayUser) => void }) {
  const [usage, setUsage] = useState<PortalUsage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<PortalUsage>("/api/portal/usage")
      .then((result) => {
        if (cancelled) return;
        setUsage(result);
        onUser(result.user);
      })
      .catch((err) => {
        if (!cancelled) setError(isApiError(err) ? err.message : m.error_load_account());
      });
    return () => {
      cancelled = true;
    };
  }, [onUser]);

  const ledger = usage?.ledger ?? null;
  const requests = usage?.requests ?? null;
  const summary = ledger && requests
    ? m.count_activity({ charges: String(ledger.length), requests: String(requests.length) })
    : m.busy_loading();

  return (
    <section className="stack portal-activity">
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <p className="meta">{summary}</p>
      <div className="panel">
        <LogBlock
          title={m.portal_charges()}
          rows={ledger}
          empty={m.portal_no_charges()}
          table={(rows) => <ChargeTable rows={rows} />}
          cards={(rows) => <ChargeCards rows={rows} />}
        />
      </div>
      <div className="panel">
        <LogBlock
          title={m.portal_recent()}
          rows={requests}
          empty={m.portal_no_requests()}
          table={(rows) => <RequestTable rows={rows} />}
          cards={(rows) => <RequestCards rows={rows} />}
        />
      </div>
    </section>
  );
}

function LogBlock<T>({
  title,
  rows,
  empty,
  table,
  cards,
}: {
  title: string;
  rows: T[] | null;
  empty: string;
  table: (rows: T[]) => ReactNode;
  cards: (rows: T[]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const visible = rows === null ? null : open ? rows : rows.slice(0, LATEST_ROWS);
  return (
    <div className="portal-log-block">
      <div className="portal-log-head">
        <h3>{title}</h3>
        {rows && rows.length > LATEST_ROWS ? (
          <button
            className="portal-show-all"
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
          >
            {open ? m.action_show_less() : m.action_show_all()}
          </button>
        ) : null}
      </div>
      {rows === null ? <p className="meta">{m.busy_loading()}</p> : null}
      {rows && rows.length === 0 ? <p className="meta">{empty}</p> : null}
      {visible && visible.length > 0 ? (
        <>
          <div className="portal-log-table-wrap">{table(visible)}</div>
          <div className="portal-log-cards">{cards(visible)}</div>
        </>
      ) : null}
    </div>
  );
}

function reasonLabel(reason: LedgerEntry["reason"]): string {
  if (reason === "topup") return m.portal_reason_topup();
  return reason;
}

function paymentStatus(order: PaymentOrderView): string {
  if (order.displayStatus === "paid") return m.portal_pay_paid({ usd: order.creditUsd });
  if (order.displayStatus === "failed") return order.lastError || m.portal_pay_failed();
  if (order.displayStatus === "expired") return m.portal_pay_expired();
  return m.portal_pay_waiting();
}

function PaymentPanel({ onUser }: { onUser: (user: GatewayUser) => void }) {
  const [catalog, setCatalog] = useState<PaymentCatalog | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [order, setOrder] = useState<PaymentOrderView | null>(null);
  const [payload, setPayload] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const focus = new URLSearchParams(window.location.search).get("payment");

  useEffect(() => {
    let cancelled = false;
    api<PaymentCatalog>("/api/portal/payments")
      .then((result) => {
        if (cancelled) return;
        setCatalog(result);
        const current = result.orders.find((item) => item.id === focus) ?? null;
        setOrder(current);
        setPayload(current?.status === "pending" ? current.payPayload : null);
        setLink(current?.status === "pending" ? current.payUrl : null);
      })
      .catch((err) => {
        if (!cancelled) setError(isApiError(err) ? err.message : m.error_load_account());
      });
    return () => {
      cancelled = true;
    };
  }, [focus]);

  useEffect(() => {
    if (!order || (order.displayStatus !== "pending" && order.displayStatus !== "expired")) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api<{ order: PaymentOrderView }>(`/api/portal/payments/${order.id}`)
        .then(async (result) => {
          if (cancelled) return;
          setOrder(result.order);
          if (result.order.displayStatus === "paid") {
            const usage = await api<PortalUsage>("/api/portal/usage");
            if (!cancelled) onUser(usage.user);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [onUser, order]);

  async function pay(): Promise<void> {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ order: PaymentOrderView; next: PaymentNext }>("/api/portal/payments", {
        method: "POST",
        body: JSON.stringify({ usd: selected }),
      });
      setOrder(result.order);
      if (result.next.kind === "payload") {
        setPayload(result.next.value);
        setLink(null);
        return;
      }
      const url = new URL(result.next.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        setError(m.portal_pay_failed());
        return;
      }
      setPayload(null);
      setLink(url.href);
      window.location.assign(url.href);
    } catch (err) {
      setError(isApiError(err) ? err.message : m.portal_pay_failed());
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel portal-pay">
      <h2>{m.portal_pay_title()}</h2>
      <p className="meta">{m.portal_pay_desc()}</p>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {catalog && !catalog.enabled ? (
        <p className="banner warn" role="status">
          {m.portal_pay_disabled()}
          {catalog.problems.length > 0 ? ` ${catalog.problems.join(" ")}` : ""}
        </p>
      ) : null}
      {catalog?.enabled ? (
        <>
          <div className="portal-pay-offers" role="group" aria-label={m.portal_pay_title()}>
            {catalog.offers.map((offer) => (
              <button key={offer.usd} type="button" aria-pressed={selected === offer.usd} onClick={() => setSelected(offer.usd)}>
                <span>{offer.usd} USD</span>
                <span className="meta">{m.portal_pay_money({ money: offer.money, currency: offer.currency })}</span>
              </button>
            ))}
          </div>
          <button className="primary" type="button" disabled={!selected || busy} onClick={() => void pay()}>
            {selected ? m.portal_pay_action({ usd: selected }) : m.portal_pay_continue()}
          </button>
        </>
      ) : null}
      {order ? <p className={order.displayStatus === "paid" ? "banner ok" : "banner"} role="status">{paymentStatus(order)}</p> : null}
      {payload ? (
        <div>
          <p className="meta">{m.portal_pay_payload()}</p>
          <pre className="portal-pay-payload">{payload}</pre>
        </div>
      ) : null}
      {link ? <a href={link} rel="noreferrer">{m.portal_pay_continue()}</a> : null}
    </section>
  );
}

function ChargeTable({ rows }: { rows: LedgerEntry[] }) {
  return (
    <table className="portal-log-table">
      <caption className="visually-hidden">{m.portal_charges()}</caption>
      <thead>
        <tr>
          <th scope="col">{m.label_when()}</th>
          <th scope="col">{m.label_reason()}</th>
          <th scope="col">{m.label_delta()}</th>
          <th scope="col">{m.label_balance_after()}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((entry) => (
          <tr key={entry.id}>
            <td>{formatDateTime(entry.createdAt)}</td>
            <td>
              {reasonLabel(entry.reason)}
              {entry.note ? <span className="meta"> {entry.note}</span> : null}
            </td>
            <td>{entry.deltaUsd} USD</td>
            <td>{entry.balanceAfterUsd} USD</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ChargeCards({ rows }: { rows: LedgerEntry[] }) {
  return (
    <>
      {rows.map((entry) => (
        <article className="portal-log-card" key={entry.id}>
          <div>{formatDateTime(entry.createdAt)}</div>
          <div>
            {reasonLabel(entry.reason)}
            {entry.note ? <span className="meta"> {entry.note}</span> : null}
          </div>
          <div>
            {m.portal_usd_after({ delta: entry.deltaUsd, after: entry.balanceAfterUsd })}
          </div>
        </article>
      ))}
    </>
  );
}

function RequestTable({ rows }: { rows: UserUsageRequest[] }) {
  return (
    <table className="portal-log-table">
      <caption className="visually-hidden">{m.portal_recent()}</caption>
      <thead>
        <tr>
          <th scope="col">{m.label_when()}</th>
          <th scope="col">{m.label_model()}</th>
          <th scope="col">{m.label_status()}</th>
          <th scope="col">{m.label_tokens()}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((request) => (
          <tr key={request.id}>
            <td>{formatDateTime(request.startedAt)}</td>
            <td>
              {request.requestModel ?? "—"}
              <span className="meta"> {request.endpoint}</span>
            </td>
            <td>{request.status}</td>
            <td>{m.tokens_in_out({ input: formatCount(request.inputTokens ?? 0), output: formatCount(request.outputTokens ?? 0) })}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RequestCards({ rows }: { rows: UserUsageRequest[] }) {
  return (
    <>
      {rows.map((request) => (
        <article className="portal-log-card" key={request.id}>
          <div>{formatDateTime(request.startedAt)}</div>
          <div>
            {request.requestModel ?? "—"}
            <span className="meta"> {request.endpoint}</span>
          </div>
          <div>
            {request.status} · {m.tokens_in_out({ input: formatCount(request.inputTokens ?? 0), output: formatCount(request.outputTokens ?? 0) })}
          </div>
        </article>
      ))}
    </>
  );
}

const KEY_BUDGET_STATES: KeyBudgetState[] = ["open", "held", "spent", "over", "free", "bot"];

function KeysPanel({ onNotice }: { onNotice: NoticeFn }) {
  const [channels, setChannels] = useState<PortalChannel[] | null>(null);
  const [channelId, setChannelId] = useState("");
  const [keys, setKeys] = useState<ClientApiKey[] | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | KeyBudgetState>("");
  const [creating, setCreating] = useState(false);
  const [editingBudget, setEditingBudget] = useState<ClientApiKey | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [receipt, setReceipt] = useState<{ apiKey: ClientApiKey; secret: string; channel?: PortalChannel } | null>(null);
  const [confirm, setConfirm] = useState<ClientApiKey | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channelError, setChannelError] = useState<string | null>(null);
  const selected = channels?.find((channel) => channel.id === channelId) ?? null;

  function loadKeys() {
    setError(null);
    setKeys(null);
    api<{ apiKeys: ClientApiKey[] }>("/api/portal/keys")
      .then((result) => setKeys(result.apiKeys))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_keys()));
  }

  useEffect(() => {
    loadKeys();
    api<{ channels: PortalChannel[] }>("/api/portal/channels")
      .then((result) => {
        setChannels(result.channels);
        setChannelId((current) =>
          result.channels.some((channel) => channel.id === current) ? current : result.channels[0]?.id ?? "",
        );
      })
      .catch((err) => setChannelError(isApiError(err) ? err.message : m.error_load_channels()));
  }, []);

  const searchLower = query.trim().toLowerCase();
  const filteredKeys = (keys ?? []).filter((key) => {
    if (statusFilter && keyBudgetState(key) !== statusFilter) return false;
    if (searchLower && !`${key.name} ${key.prefix}`.toLowerCase().includes(searchLower)) return false;
    return true;
  });

  const countLabel =
    filteredKeys.length === 1
      ? m.portal_keys_count_one({ count: "1" })
      : m.portal_keys_count_other({ count: String(filteredKeys.length) });

  return (
    <section className="stack portal-keys">
      <PageActions>
        <button type="button" className="primary" disabled={!keys || !channels?.length} onClick={() => setCreating(true)}>
          {m.action_create_key()}
        </button>
      </PageActions>
      {error ? (
        <div className="panel key-empty" role="alert">
          <p className="banner error">{error}</p>
          <button type="button" onClick={loadKeys}>{m.portal_keys_retry()}</button>
        </div>
      ) : null}
      {keys === null && !error ? <p className="meta">{m.portal_keys_loading()}</p> : null}
      {keys !== null ? (
        <section className="key-section">
          {keys.length > 0 ? (
            <div className="key-toolbar">
              <label className="key-search">
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <circle cx="10.5" cy="10.5" r="6.8" />
                  <path d="m16 16 5 5" />
                </svg>
                <input
                  type="search"
                  aria-label={m.portal_keys_search_label()}
                  placeholder={m.portal_keys_search_placeholder()}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <select
                className="key-filter-select"
                aria-label={m.portal_keys_filter_label()}
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value as "" | KeyBudgetState)}
              >
                <option value="">{m.portal_keys_filter_all()}</option>
                {KEY_BUDGET_STATES.map((state) => (
                  <option key={state} value={state}>{keyBudgetStateLabel(state)}</option>
                ))}
              </select>
              <span className="meta key-count" role="status">{countLabel}</span>
              <button
                type="button"
                className="ghost key-help-btn"
                aria-label={m.portal_budget_help()}
                onClick={() => setHelpOpen(true)}
              >
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M9.5 9a2.55 2.55 0 1 1 4.2 2c-1 .7-1.7 1-1.7 2.5M12 17h.01" />
                </svg>
                <span>{m.portal_budget_help()}</span>
              </button>
            </div>
          ) : null}
          <div className="key-list">
            {filteredKeys.length > 0 ? (
              <>
                <div className="key-row key-row-header" aria-hidden="true">
                  <span>{m.portal_keys_col_identity()}</span>
                  <span>{m.portal_keys_col_budget()}</span>
                  <span>{m.portal_keys_col_spent()}</span>
                  <span>{m.portal_keys_col_reserved()}</span>
                  <span>{m.portal_keys_col_available()}</span>
                  <span>{m.portal_keys_col_actions()}</span>
                </div>
                {filteredKeys.map((key) => {
                  const channel = channels?.find((item) => item.id === key.channelId);
                  const editable = isBudgetEditable(key);
                  const state = keyBudgetState(key);
                  const nums = keyBudgetNumbers(key);
                  const displayVals = [
                    nums.limit !== null ? formatDollars(nums.limit) : null,
                    nums.tracked ? formatDollars(nums.spent) : null,
                    nums.tracked ? formatDollars(nums.reserved) : null,
                    nums.available !== null ? formatDollars(nums.available) : null,
                  ];
                  const wideRow = editable && displayVals.some((val) => val !== null && val.length > 10);
                  const statusFlag =
                    state === "held"
                      ? m.portal_budget_state_held()
                      : state === "spent"
                        ? m.portal_budget_state_spent()
                        : state === "over" && nums.limit !== null
                          ? m.portal_budget_over_by({ amount: formatDollars(nums.spent - nums.limit) })
                          : null;
                  const metricLabels = [
                    m.portal_keys_col_budget(),
                    m.portal_keys_col_spent(),
                    m.portal_keys_col_reserved(),
                    m.portal_keys_col_available(),
                  ];
                  return (
                    <article
                      className={`key-row${wideRow ? " key-row--wide" : ""}`}
                      key={key.id}
                      data-key-id={key.id}
                      aria-label={key.name}
                    >
                      <div className="key-identity">
                        <div className="resource-title-row">
                          <h2>{key.name}</h2>
                          {key.kind === "bot" ? <span className="badge">{m.portal_key_bot()}</span> : null}
                          <code className="key-prefix">{key.prefix}…</code>
                        </div>
                        <p className="meta">
                          {channel ? `${channel.name} · ${channel.ratio}x` : m.portal_no_channel()} · {m.portal_created({ time: formatDateTime(key.createdAt) })}
                        </p>
                      </div>
                      {!editable ? (
                        key.managed ? (
                          <span className="key-managed-label">{m.portal_key_managed()}</span>
                        ) : (
                          <>
                            <span className="key-managed-label key-managed-label--with-actions">{m.portal_key_managed()}</span>
                            <div className="row-actions key-row-actions">
                              <button className="danger" type="button" onClick={() => setConfirm(key)}>
                                {m.action_revoke()}
                              </button>
                            </div>
                          </>
                        )
                      ) : (
                        <>
                          <dl className="key-budget-summary">
                            {displayVals.map((val, index) => {
                              const flag = index === 3 ? statusFlag : null;
                              const fallbackText = index === 0 ? m.portal_budget_state_free() : "—";
                              const numClass = val
                                ? `key-money-num${val.length > 8 ? " key-money-num--long" : ""}${val.length > 18 ? " key-money-num--xlong" : ""}`
                                : "";
                              return (
                                <div className="key-money" key={metricLabels[index]}>
                                  <dt>{metricLabels[index]}</dt>
                                  <dd aria-label={`${metricLabels[index]} ${val ?? fallbackText}${flag ? ` ${flag}` : ""}`}>
                                    {val !== null ? (
                                      <span className={numClass}>{val}</span>
                                    ) : (
                                      <span className="key-money-neutral">{fallbackText}</span>
                                    )}
                                    {flag ? (
                                      <small className={`key-money-status ${state === "held" ? "budget-tone-warn" : "budget-tone-danger"}`}>
                                        {flag}
                                      </small>
                                    ) : null}
                                  </dd>
                                </div>
                              );
                            })}
                          </dl>
                          <div className="row-actions key-row-actions">
                            <button type="button" onClick={() => setEditingBudget(key)}>
                              {nums.limit === null ? m.portal_budget_action_set() : m.portal_budget_action_edit()}
                            </button>
                            <button className="danger" type="button" onClick={() => setConfirm(key)}>
                              {m.action_revoke()}
                            </button>
                          </div>
                        </>
                      )}
                    </article>
                  );
                })}
              </>
            ) : (
              <div className="key-empty" role="status">
                <h2>{keys.length > 0 ? m.portal_keys_no_match_title() : m.portal_keys_empty()}</h2>
                <p className="meta">{keys.length > 0 ? m.portal_keys_no_match_body() : m.portal_keys_empty_body()}</p>
                {keys.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery("");
                      setStatusFilter("");
                    }}
                  >
                    {m.portal_keys_clear_filters()}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary"
                    disabled={!channels?.length}
                    onClick={() => setCreating(true)}
                  >
                    {m.action_create_key()}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      ) : null}
      <section className="panel portal-access">
        <div className="portal-access-models">
          <h2>{m.edit_portal_channels()}</h2>
        {channelError ? <p className="banner error" role="alert">{channelError}</p> : null}
        {channels === null && !channelError ? <p className="meta">{m.busy_loading()}</p> : null}
        {channels?.length === 0 ? <p className="meta">{m.portal_channel_empty()}</p> : null}
        {channels?.length ? (
          <label className="connection-picker">
            {m.label_channel()}
            <select value={channelId} onChange={(event) => setChannelId(event.target.value)}>
              {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} · {channel.ratio}x</option>)}
            </select>
          </label>
        ) : null}
        {selected ? <ChannelModels key={`models-${selected.id}`} channel={selected} /> : null}
        </div>
        {selected ? <CallExample key={`example-${selected.id}`} channel={selected} token="YOUR_API_KEY" onNotice={onNotice} /> : null}
      </section>
      {creating && channels ? (
        <CreateKey channels={channels} defaultChannelId={channelId} onCancel={() => setCreating(false)} onSaved={(key, secret) => {
          setKeys((current) => [key, ...(current ?? [])]);
          setQuery("");
          setStatusFilter("");
          setReceipt({ apiKey: key, secret, channel: channels.find((channel) => channel.id === key.channelId) });
          onNotice(m.edit_portal_key_created());
        }} />
      ) : null}
      {editingBudget ? (
        <EditKeyBudgetDialog
          apiKey={editingBudget}
          onCancel={() => setEditingBudget(null)}
          onSaved={(updated) => {
            setKeys((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? null);
            const nums = keyBudgetNumbers(updated);
            onNotice(
              nums.limit === null
                ? m.portal_budget_toast_removed()
                : m.portal_budget_toast_saved({ amount: formatDollars(nums.available ?? 0n) }),
            );
          }}
        />
      ) : null}
      {helpOpen ? <BudgetHelpModal onClose={() => setHelpOpen(false)} /> : null}
      {receipt && !creating ? <KeyReceipt {...receipt} onClose={() => setReceipt(null)} /> : null}
      {confirm ? (
        <ConfirmDialog
          title={m.keys_revoke_title({ name: confirm.name })}
          body={m.portal_revoke_body()}
          confirmLabel={m.action_revoke()}
          busy={confirmBusy}
          onCancel={() => {
            if (!confirmBusy) setConfirm(null);
          }}
          onConfirm={async () => {
            setConfirmBusy(true);
            setError(null);
            try {
              await api(`/api/portal/keys/${confirm.id}`, { method: "DELETE" });
              setKeys((current) => current?.filter((key) => key.id !== confirm.id) ?? null);
              onNotice(m.portal_revoked());
            } catch (err) {
              actionFailure(keys !== null, onNotice, setError, isApiError(err) ? err.message : m.error_revoke());
            } finally {
              setConfirmBusy(false);
              setConfirm(null);
            }
          }}
        />
      ) : null}
    </section>
  );
}

function CreateKey({ channels, defaultChannelId, onSaved, onCancel }: {
  channels: PortalChannel[];
  defaultChannelId: string;
  onSaved: (key: ClientApiKey, secret: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [channelId, setChannelId] = useState(defaultChannelId);
  const [mode, setMode] = useState<BudgetMode>("free");
  const [amount, setAmount] = useState("");
  const [touched, setTouched] = useState(false);

  const validation = mode === "limit" ? validateBudgetAmount(amount) : { nano: null, error: null };
  const submitDisabled = !name.trim() || !channelId || Boolean(validation.error);

  return (
    <EditDialog
      title={m.action_create_key()}
      submitLabel={m.action_create_key()}
      disabled={submitDisabled}
      errorLabel={m.error_create}
      onCancel={onCancel}
      onSave={async () => {
        if (mode === "limit") {
          const checked = validateBudgetAmount(amount);
          if (checked.error) {
            setTouched(true);
            return checked.error;
          }
        }
        const payload: { name: string; channelId: string; budgetLimitUsd?: string } = { name, channelId };
        if (mode === "limit") {
          payload.budgetLimitUsd = amount.trim();
        }
        const result = await api<{ apiKey: ClientApiKey; secret: string }>("/api/portal/keys", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onSaved(result.apiKey, result.secret);
      }}
    >
      <label>{m.label_key_name()}<input value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required /></label>
      <label>
        {m.label_channel()}
        <select value={channelId} onChange={(event) => setChannelId(event.target.value)} required>
          {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} · {channel.ratio}x</option>)}
        </select>
      </label>
      <BudgetFields
        mode={mode}
        amount={amount}
        touched={touched}
        existingKey={null}
        onModeChange={(nextMode) => {
          setMode(nextMode);
          setTouched(false);
        }}
        onAmountChange={(value) => {
          setAmount(value);
          setTouched(true);
        }}
        onAmountBlur={() => {
          if (mode === "limit") setTouched(true);
        }}
      />
    </EditDialog>
  );
}

function KeyReceipt({ apiKey, secret, channel, onClose }: { apiKey: ClientApiKey; secret: string; channel?: PortalChannel; onClose: () => void }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const nums = keyBudgetNumbers(apiKey);
  const budgetSummary =
    nums.limit === null
      ? m.portal_budget_state_free()
      : m.portal_budget_receipt_limit({ amount: formatDollars(nums.limit) });
  return (
    <Modal title={m.edit_portal_key_created()} onCancel={onClose}>
      <p className="meta">
        {apiKey.name}
        {channel ? ` · ${channel.name} · ${channel.ratio}x` : ""} · {budgetSummary}
      </p>
      <p>{m.portal_copy_once()}</p>
      <ParaglideMessage message={m.portal_copy_secret} inputs={{ name: apiKey.name, secret }} markup={{ code: ({ children }) => <code>{children}</code> }} />
      {copyStatus ? <p className="meta" role="status">{copyStatus === "copied" ? m.portal_copied() : m.error_copy()}</p> : null}
      <div className="row-actions">
        <button type="button" className="primary" onClick={() => {
          void navigator.clipboard.writeText(secret).then(() => setCopyStatus("copied"), () => setCopyStatus("failed"));
        }}>{copyStatus === "copied" ? m.action_copied() : m.action_copy()}</button>
        <button type="button" onClick={onClose}>{m.action_close()}</button>
      </div>
      {channel ? <CallExample channel={channel} token={secret} /> : null}
    </Modal>
  );
}

function ChannelModels({ channel }: { channel: PortalChannel }) {
  const [filter, setFilter] = useState("");
  if (channel.models.length === 0) {
    return <p className="meta">{m.portal_models_empty()}</p>;
  }
  const query = filter.trim().toLowerCase();
  const visible = query
    ? channel.models.filter((model) => model.id.toLowerCase().includes(query))
    : channel.models;
  return (
    <div className="portal-models">
      {channel.models.length > 8 ? (
        <label>
          {m.portal_filter_models()}
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
        </label>
      ) : null}
      <ul className="portal-model-list">
        {visible.map((model) => (
          <li key={model.id}>
            <span className="model-id">{model.id}</span>
            <span className="portal-endpoint-badges">
              {model.endpoints.map((endpoint) => (
                <span className="badge neutral" key={endpoint}>{endpointLabel(endpoint)}</span>
              ))}
              {model.inputModalities.map((modality) => (
                <span className="badge neutral" key={`input-${modality}`}>{inputModalityLabel(modality)}</span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {visible.length === 0 ? <p className="meta">{m.portal_models_match()}</p> : null}
    </div>
  );
}

function CallExample({ channel, token, onNotice }: { channel: PortalChannel; token: string; onNotice?: NoticeFn }) {
  const endpoints = presentEndpoints(channel);
  const [endpoint, setEndpoint] = useState<PortalEndpointType | null>(endpoints[0] ?? null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const selected = endpoint && endpoints.includes(endpoint) ? endpoint : endpoints[0];

  useEffect(() => {
    if (copyStatus !== "copied") return;
    const timer = window.setTimeout(() => setCopyStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  if (!selected) return null;
  const model = channel.models.find((item) => item.endpoints.includes(selected))?.id;
  if (!model) return null;
  const text = exampleText(selected, window.location.origin, model, token);

  return (
    <div className="portal-example-block">
      <div className="portal-example-toolbar">
        <div className="segmented" role="group" aria-label={m.portal_calls()}>
          {endpoints.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={item === selected}
              onClick={() => {
                setEndpoint(item);
                setCopyStatus(null);
              }}
            >
              {endpointLabel(item)}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(text).then(
              () => {
                setCopyStatus("copied");
                onNotice?.(m.portal_copied());
              },
              () => {
                setCopyStatus("failed");
                onNotice?.(m.error_copy(), "error");
              },
            );
          }}
        >
          {copyStatus === "copied" ? m.action_copied() : copyStatus === "failed" ? m.error_copy() : m.action_copy_example()}
        </button>
      </div>
      <pre className="portal-example">{text}</pre>
      {copyStatus && !onNotice ? <p className="meta" role="status">{copyStatus === "copied" ? m.portal_copied() : m.error_copy()}</p> : null}
      {selected === "openai-audio" ? (
        <p className="meta">{m.portal_audio_hint()}</p>
      ) : null}
    </div>
  );
}

function PasswordPanel({ user, onCancel, onSaved }: { user: string; onCancel: () => void; onSaved: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  return (
    <EditDialog
      title={m.portal_change_password()}
      target={user}
      description={m.portal_password_sign_out()}
      submitLabel={m.portal_change_password()}
      errorLabel={m.error_password}
      onCancel={onCancel}
      onSave={async () => {
        await api("/api/portal/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
        onSaved();
      }}
    >
      <label>
        {m.label_current_password()}
        <input
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
          required
        />
      </label>
      <label>
        {m.label_new_password()}
        <input
          type="password"
          autoComplete="new-password"
          minLength={8}
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
          required
        />
      </label>
    </EditDialog>
  );
}

function presentEndpoints(channel: PortalChannel): PortalEndpointType[] {
  const seen = new Set<string>();
  for (const model of channel.models) {
    for (const endpoint of model.endpoints) seen.add(endpoint);
  }
  return ENDPOINT_ORDER.filter((endpoint) => seen.has(endpoint));
}

function exampleText(endpoint: PortalEndpointType, origin: string, model: string, token: string): string {
  const auth = `Authorization: Bearer ${token}`;
  const body = (value: unknown) => JSON.stringify(value, null, 2);
  if (endpoint === "openai") {
    return requestExample(
      "POST",
      `${origin}/v1/chat/completions`,
      auth,
      body({ model, messages: [{ role: "user", content: "Hello" }] }),
    );
  }
  if (endpoint === "openai-response") {
    return requestExample("POST", `${origin}/v1/responses`, auth, body({ model, input: "Hello" }));
  }
  if (endpoint === "openai-embedding") {
    return requestExample("POST", `${origin}/v1/embeddings`, auth, body({ model, input: "Hello" }));
  }
  if (endpoint === "openai-image") {
    return requestExample("POST", `${origin}/v1/images/generations`, auth, body({ model, prompt: "A lighthouse" }));
  }
  if (endpoint === "openai-audio") {
    return requestExample(
      "POST",
      `${origin}/v1/audio/speech`,
      auth,
      body({ model, input: "Hello", voice: "alloy" }),
    );
  }
  if (endpoint === "google-interactions") {
    return requestExample(
      "POST",
      `${origin}/v1beta/interactions:createPerUserQuota`,
      auth,
      body({
        model,
        store: false,
        input: [{ type: "user_input", content: [{ type: "text", text: "Hello" }] }],
      }),
    );
  }
  return `${requestExample(
    "POST",
    `${origin}/v1/videos/generations`,
    auth,
    body({ model, prompt: "A lighthouse" }),
  )}\n\nGET ${origin}/v1/videos/REQUEST_ID\n${auth}`;
}

function requestExample(method: string, url: string, auth: string, body: string): string {
  return `${method} ${url}\n${auth}\nContent-Type: application/json\n\n${body}`;
}

