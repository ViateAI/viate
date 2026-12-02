import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { useEffect, useState, type ReactNode } from "react";
import {
  api,
  isApiError,
  setCsrf,
  type ClientApiKey,
  type GatewayUser,
  type LedgerEntry,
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
import { LocaleSwitch } from "./locale-switch";
import { m } from "./paraglide/messages.js";
import { PlaygroundPage } from "./playground";

type PortalUsage = {
  user: GatewayUser;
  ledger: LedgerEntry[];
  requests: UserUsageRequest[];
};

const ENDPOINT_ORDER: PortalEndpointType[] = [
  "openai",
  "openai-response",
  "openai-image",
  "openai-audio",
  "openai-video",
];

function endpointLabel(endpoint: PortalEndpointType): string {
  if (endpoint === "openai") return m.endpoint_chat();
  if (endpoint === "openai-response") return m.endpoint_responses();
  if (endpoint === "openai-image") return m.endpoint_image();
  if (endpoint === "openai-audio") return m.endpoint_audio();
  return m.endpoint_video();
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

export function PortalApp() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/portal/oauth-login") {
    return <OAuthLoginPage />;
  }
  return <PortalSession />;
}

function PortalSession() {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<GatewayUser | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ authenticated: boolean; csrf: string; user: GatewayUser }>("/api/portal/session")
      .then((result) => {
        if (cancelled) return;
        setCsrf(result.csrf);
        setUser(result.user);
        setReady(true);
      })
      .catch((error) => {
        if (cancelled) return;
        setCsrf(null);
        if (isApiError(error) && error.status === 401) {
          setUser(null);
        } else {
          setBootError(isApiError(error) ? error.message : m.error_load_session());
        }
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!ready) {
    return <p className="empty">{m.portal_loading()}</p>;
  }
  if (bootError) {
    return (
      <div className="login-screen">
        <main className="login">
          <div className="login-locale"><LocaleSwitch /></div>
          <h1>{m.portal_boot_title()}</h1>
          <p className="banner error">{bootError}</p>
        </main>
      </div>
    );
  }
  if (!user) {
    return <PortalLogin onLoggedIn={setUser} />;
  }
  return <PortalHome user={user} onUser={setUser} onLoggedOut={() => setUser(null)} />;
}

function PortalLogin({ onLoggedIn }: { onLoggedIn: (user: GatewayUser) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        <h1>{m.portal_login_title()}</h1>
        <p className="meta">{m.portal_login_subtitle()}</p>
        <form
          className="form"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setError(null);
            try {
              const result = await api<{ csrf: string; user: GatewayUser }>("/api/portal/login", {
                method: "POST",
                body: JSON.stringify({ email, password }),
              });
              setCsrf(result.csrf);
              onLoggedIn(result.user);
            } catch (err) {
              setError(isApiError(err) ? err.message : m.error_login());
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            {m.label_email()}
            <input
              type="email"
              name="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </label>
          <label>
            {m.label_password()}
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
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

function OAuthLoginPage() {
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
  onLoggedOut,
}: {
  user: GatewayUser;
  onUser: (user: GatewayUser) => void;
  onLoggedOut: () => void;
}) {
  const [page, setPage] = useState<PortalPage>(pageFromLocation);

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

  async function logout() {
    try {
      await api("/api/portal/logout", { method: "POST" });
    } catch {
      // A disabled account still leaves the console.
    }
    setCsrf(null);
    onLoggedOut();
  }

  return (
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
          <button className="ghost" type="button" onClick={() => void logout()}>
            {m.action_log_out()}
          </button>
        </div>
      </aside>
      <main className="main">
        <div className="topbar">
          <div className="page-heading">
            <h1>{pageLabel(page)}</h1>
            <p className="meta portal-identity">{user.email}</p>
            <p className="page-desc">
              {pageDescription(page)}
            </p>
          </div>
          <div className="topbar-actions">
            {page === "account" ? null : <BalanceChip balance={user.balanceUsd} />}
            <LocaleSwitch />
            <button className="logout-mobile ghost" type="button" onClick={() => void logout()}>
              {m.action_log_out()}
            </button>
          </div>
        </div>
        {page === "keys" ? <KeysPanel /> : null}
        {page === "playground" ? <PlaygroundPage /> : null}
        {page === "activity" ? <ActivityPage onUser={onUser} /> : null}
        {page === "account" ? <AccountPage user={user} onUser={onUser} /> : null}
      </main>
      <nav className="mobile-nav" aria-label={m.portal_login_title()}>
        <PortalNav page={page} onNavigate={openPage} />
      </nav>
    </div>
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
  const [notice, setNotice] = useState<string | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);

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

  return (
    <section className="stack">
      {notice ? <p className="banner ok" role="status">{notice}</p> : null}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <p className="portal-balance">
        <span className="visually-hidden">{m.portal_balance_label()} </span>
        <span className="portal-balance-amount">{user.balanceUsd}</span>
        <span className="portal-balance-unit">USD</span>
      </p>
      <p className="meta">{user.email} · {user.name}</p>
      <div className="row-actions">
        <button type="button" onClick={() => {
          setNotice(null);
          setChangingPassword(true);
        }}>{m.portal_change_password()}</button>
      </div>
      <PaymentPanel onUser={onUser} />
      {changingPassword ? <PasswordPanel user={user.email} onCancel={() => setChangingPassword(false)} onSaved={() => setNotice(m.portal_changed())} /> : null}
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

function KeysPanel() {
  const [channels, setChannels] = useState<PortalChannel[] | null>(null);
  const [channelId, setChannelId] = useState("");
  const [keys, setKeys] = useState<ClientApiKey[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [receipt, setReceipt] = useState<{ name: string; secret: string; channel?: PortalChannel } | null>(null);
  const [confirm, setConfirm] = useState<ClientApiKey | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channelError, setChannelError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selected = channels?.find((channel) => channel.id === channelId) ?? null;

  useEffect(() => {
    api<{ apiKeys: ClientApiKey[] }>("/api/portal/keys")
      .then((result) => setKeys(result.apiKeys))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_keys()));
    api<{ channels: PortalChannel[] }>("/api/portal/channels")
      .then((result) => {
        setChannels(result.channels);
        setChannelId((current) =>
          result.channels.some((channel) => channel.id === current) ? current : result.channels[0]?.id ?? "",
        );
      })
      .catch((err) => setChannelError(isApiError(err) ? err.message : m.error_load_channels()));
  }, []);

  return (
    <section className="stack portal-keys">
      {notice ? <p className="banner ok" role="status">{notice}</p> : null}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <div className="row-actions">
        <button type="button" className="primary" disabled={!keys || !channels?.length} onClick={() => {
          setNotice(null);
          setCreating(true);
        }}>{m.action_create_key()}</button>
      </div>
      {keys === null && !error ? <p className="meta">{m.portal_keys_loading()}</p> : null}
      {keys && keys.length === 0 ? <p className="meta">{m.portal_keys_empty()}</p> : null}
      {keys?.map((key) => {
        const channel = channels?.find((item) => item.id === key.channelId);
        return (
          <article className="resource" key={key.id}>
            <div className="resource-main">
              <div className="resource-title-row">
                <h2>{key.name}</h2>
                {key.kind === "bot" ? <span className="badge">{m.portal_key_bot()}</span> : null}
                <span className="badge">{key.prefix}…</span>
              </div>
              <div className="meta">
                {channel ? `${channel.name} · ${channel.ratio}x` : m.portal_no_channel()} · {m.portal_created({ time: formatDateTime(key.createdAt) })}
              </div>
              {key.managed ? <div className="meta">{m.portal_key_managed()}</div> : null}
            </div>
            <div className="row-actions">
            {key.managed ? null : (
              <button className="danger" type="button" onClick={() => setConfirm(key)}>
                {m.action_revoke()}
              </button>
            )}
            </div>
          </article>
        );
      })}
      <section className="panel">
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
        {selected ? <CallExample key={`example-${selected.id}`} channel={selected} token="YOUR_API_KEY" /> : null}
      </section>
      {creating && channels ? (
        <CreateKey channels={channels} defaultChannelId={channelId} onCancel={() => setCreating(false)} onSaved={(key, secret) => {
          setKeys((current) => [key, ...(current ?? [])]);
          setReceipt({ name: key.name, secret, channel: channels.find((channel) => channel.id === key.channelId) });
          setNotice(m.edit_portal_key_created());
        }} />
      ) : null}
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
            setNotice(null);
            try {
              await api(`/api/portal/keys/${confirm.id}`, { method: "DELETE" });
              setKeys((current) => current?.filter((key) => key.id !== confirm.id) ?? null);
              setNotice(m.portal_revoked());
            } catch (err) {
              setError(isApiError(err) ? err.message : m.error_revoke());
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
  return (
    <EditDialog
      title={m.action_create_key()}
      submitLabel={m.action_create_key()}
      disabled={!name.trim() || !channelId}
      errorLabel={m.error_create}
      onCancel={onCancel}
      onSave={async () => {
        const result = await api<{ apiKey: ClientApiKey; secret: string }>("/api/portal/keys", {
          method: "POST", body: JSON.stringify({ name, channelId }),
        });
        onSaved(result.apiKey, result.secret);
      }}
    >
      <label>{m.label_key_name()}<input value={name} onChange={(event) => setName(event.target.value)} required /></label>
      <label>
        {m.label_channel()}
        <select value={channelId} onChange={(event) => setChannelId(event.target.value)} required>
          {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} · {channel.ratio}x</option>)}
        </select>
      </label>
    </EditDialog>
  );
}

function KeyReceipt({ name, secret, channel, onClose }: { name: string; secret: string; channel?: PortalChannel; onClose: () => void }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  return (
    <Modal title={m.edit_portal_key_created()} onCancel={onClose}>
      <p>{m.portal_copy_once()}</p>
      <ParaglideMessage message={m.portal_copy_secret} inputs={{ name, secret }} markup={{ code: ({ children }) => <code>{children}</code> }} />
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
            </span>
          </li>
        ))}
      </ul>
      {visible.length === 0 ? <p className="meta">{m.portal_models_match()}</p> : null}
    </div>
  );
}

function CallExample({ channel, token }: { channel: PortalChannel; token: string }) {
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
              () => setCopyStatus("copied"),
              () => setCopyStatus("failed"),
            );
          }}
        >
          {m.action_copy_example()}
        </button>
      </div>
      <pre className="portal-example">{text}</pre>
      {copyStatus ? <p className="meta" role="status">{copyStatus === "copied" ? m.portal_copied() : m.error_copy()}</p> : null}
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

