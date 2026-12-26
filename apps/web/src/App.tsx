import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  isApiError,
  type AdminPlugin,
  type AdminPublishedModel,
  type ClientApiKey,
  type Connection,
  type ConnectionModel,
  type ConnectionModelCatalog,
  type PublicEndpointType,
  type ModelInputModality,
  type AuthMethod,
  type CredentialField,
  type ConnectionSettingField,
  type GatewayUser,
  type OAuthStart,
  type OperationLog,
  type SubscriptionView,
} from "./api";
import { balanceSummary, BalancesPage } from "./balances";
import { ChannelsPage } from "./channels";
import { ModelAliasesPanel } from "./aliases";
import { createConnectionListRefresh } from "./connection-list-refresh";
import { ConfirmDialog, useDialogDismiss } from "./dialog";
import { EditDialog, keepEditorOnPop, useRefreshAfterWrite } from "./edit-dialog";
import { formatDateTime } from "./format";
import { LocaleSwitch } from "./locale-switch";
import {
  EMPTY_MODEL_SELECTION,
  getModelSelectionState,
  pruneModelSelection,
  toggleAllVisibleSelection,
  toggleModelSelection,
} from "./model-selection";
import { OAuthClientsPage } from "./oauth-clients";
import { PageActions, PageActionsProvider, PageActionsSlot } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { OAuthLoginPage, PortalApp } from "./portal";
import { PricesPage } from "./prices";
import { RequestsPage } from "./requests";
import { actionFailure, type NoticeFn } from "./toast";
import { ToastViewport, useNotices } from "./toast-view";
import { UsersPage } from "./users";
import { isAdminPath, loginPath, useWebLogout, useWebSession, WebLoading, WebLoginPage, WebRedirect, WebSessionError } from "./web-login";

type Page = "plugins" | "connections" | "balances" | "models" | "prices" | "channels" | "users" | "oauth-clients" | "api-keys" | "requests" | "logs";

function keepaliveLabel(status: Connection["keepaliveStatus"]): string {
  if (status === "ok") return m.keepalive_ok();
  if (status === "failed") return m.keepalive_failed();
  if (status === "needs_reauth") return m.keepalive_needs_reauth();
  return status;
}

function logActionLabel(action: string): string {
  if (action === "add") return m.log_action_add();
  if (action === "update") return m.log_action_update();
  if (action === "remove") return m.log_action_remove();
  return action;
}

const PUBLIC_ENDPOINT_TYPES: PublicEndpointType[] = [
  "openai",
  "openai-response",
  "openai-embedding",
  "openai-image",
  "openai-audio",
  "openai-video",
  "google-interactions",
];
const INPUT_MODALITIES: ModelInputModality[] = ["text", "image"];

function endpointLabel(type: PublicEndpointType): string {
  if (type === "openai") return m.endpoint_chat_completions();
  if (type === "openai-response") return m.endpoint_responses();
  if (type === "openai-embedding") return m.endpoint_embeddings();
  if (type === "openai-image") return m.endpoint_images();
  if (type === "openai-audio") return m.endpoint_audio();
  if (type === "openai-video") return m.endpoint_video();
  return m.endpoint_google_interactions();
}

function implementedEndpointTypes(capabilities: AdminPlugin["capabilities"]): PublicEndpointType[] {
  const has = (name: AdminPlugin["capabilities"][number]) => capabilities.includes(name);
  const implemented: PublicEndpointType[] = [];
  if (has("chatCompletions")) implemented.push("openai");
  if (has("responses")) implemented.push("openai-response");
  if (has("embeddings")) implemented.push("openai-embedding");
  if (has("imageGenerations") || has("imageEdits")) implemented.push("openai-image");
  if (has("audioSpeech") || has("audioTranscriptions")) implemented.push("openai-audio");
  if (has("videoGenerations") || has("videoEdits") || has("videoExtensions") || has("videoResult")) {
    implemented.push("openai-video");
  }
  if (has("interactions")) implemented.push("google-interactions");
  return implemented;
}

function EndpointSourceBadge({ overridden }: { overridden: boolean }) {
  return (
    <span className={overridden ? "badge manual" : "badge neutral"}>
      {overridden ? m.plugins_endpoints_manual() : m.plugins_endpoints_auto()}
    </span>
  );
}

function endpointHintText(implemented: PublicEndpointType[]): string {
  return implemented.length > 0
    ? m.plugins_endpoints_implemented({ endpoints: implemented.map(endpointLabel).join(", ") })
    : m.plugins_endpoints_implemented_none();
}

function inputModalityLabel(modality: ModelInputModality): string {
  return modality === "image" ? m.input_image() : m.input_text();
}

function loadedPlugins(plugins: AdminPlugin[]): AdminPlugin[] {
  return plugins.filter((plugin) => plugin.id && plugin.status === "active" && !plugin.error);
}

function defaultFieldValues(method: AuthMethod | undefined): Record<string, string> {
  const next: Record<string, string> = {};
  for (const field of method?.fields ?? []) {
    if (field.defaultValue !== undefined) next[field.key] = field.defaultValue;
  }
  return next;
}

export function App() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/portal/oauth-login") return <OAuthLoginPage />;
  if (path === "/login") return <WebLoginPage />;
  return <WebConsole admin={isAdminPath(path)} />;
}

function WebConsole({ admin }: { admin: boolean }) {
  const { identity, error } = useWebSession();
  if (error) return <WebSessionError error={error} />;
  if (identity === undefined) return <WebLoading />;
  if (!identity || (admin && !identity.canAdmin)) {
    return <WebRedirect to={loginPath(location.pathname + location.search)} />;
  }
  if (admin) return <Console />;
  return <PortalApp initialUser={identity.user} canAdmin={identity.canAdmin} />;
}

const ADMIN_PAGES: Page[] = ["plugins", "connections", "balances", "models", "prices", "channels", "users", "oauth-clients", "api-keys", "requests", "logs"];
const MORE_PAGES: Page[] = ["balances", "prices", "channels", "users", "oauth-clients", "api-keys", "logs"];

function normalizePath(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

function pageFromPathname(pathname: string): Page {
  const path = normalizePath(pathname);
  if (path === "/" || path === "/admin") return "plugins";
  if (path.startsWith("/admin/")) {
    const page = path.slice("/admin/".length);
    if ((ADMIN_PAGES as readonly string[]).includes(page)) return page as Page;
  }
  return "plugins";
}

function pagePath(page: Page): string {
  return page === "plugins" ? "/admin" : `/admin/${page}`;
}

function Console() {
  const exit = useWebLogout(location.pathname + location.search);
  const [page, setPage] = useState<Page>(() => pageFromPathname(window.location.pathname));
  const notices = useNotices();
  const [moreOpen, setMoreOpen] = useState(false);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [balanceConnectionId, setBalanceConnectionId] = useState<string | null>(null);
  const [editConnectionId, setEditConnectionId] = useState<string | null>(null);

  function openPage(next: Page) {
    setPage(next);
    setMoreOpen(false);
    const target = pagePath(next);
    if (normalizePath(window.location.pathname) !== target) {
      history.pushState(null, "", target);
    }
  }

  useEffect(() => {
    function onPop() {
      if (keepEditorOnPop()) return;
      setPage(pageFromPathname(window.location.pathname));
      setMoreOpen(false);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (exit.error) notices.push(exit.error, "error");
  }, [exit.error, notices.push]);

  const wide = page === "models" || page === "requests" || page === "prices";
  return (
    <PageActionsProvider>
      <div className="app-shell">
        <aside className="sidebar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">V</span>
            <div>
              <div className="brand-name">Viate</div>
              <div className="brand-sub">{m.admin_shell_brand()}</div>
            </div>
          </div>
          <nav className="nav" aria-label={m.nav_label()}>
            <NavGroup label={m.nav_group_providers()}>
              <NavButton page="plugins" current={page} onClick={openPage}>{m.nav_plugins()}</NavButton>
              <NavButton page="connections" current={page} onClick={openPage}>{m.nav_connections()}</NavButton>
              <NavButton page="balances" current={page} onClick={openPage}>{m.nav_balances()}</NavButton>
            </NavGroup>
            <NavGroup label={m.nav_group_catalog()}>
              <NavButton page="models" current={page} onClick={openPage}>{m.nav_models()}</NavButton>
              <NavButton page="prices" current={page} onClick={openPage}>{m.nav_prices()}</NavButton>
              <NavButton page="channels" current={page} onClick={openPage}>{m.nav_channels()}</NavButton>
            </NavGroup>
            <NavGroup label={m.nav_group_access()}>
              <NavButton page="users" current={page} onClick={openPage}>{m.nav_users()}</NavButton>
              <NavButton page="oauth-clients" current={page} onClick={openPage}>{m.nav_oauth_clients()}</NavButton>
              <NavButton page="api-keys" current={page} onClick={openPage}>{m.nav_api_keys()}</NavButton>
            </NavGroup>
            <NavGroup label={m.nav_group_observe()}>
              <NavButton page="requests" current={page} onClick={openPage}>{m.nav_requests()}</NavButton>
              <NavButton page="logs" current={page} onClick={openPage}>{m.nav_logs()}</NavButton>
            </NavGroup>
          </nav>
          <div className="sidebar-footer">
            <button
              className="ghost"
              type="button"
              onClick={exit.signOut}
              disabled={exit.busy}
            >
              {m.action_log_out()}
            </button>
          </div>
        </aside>
        <main className={wide ? "main main--wide" : "main"}>
          <div className="topbar">
            <div className="page-heading">
              <h1>{pageLabel(page)}</h1>
              <p className="page-desc">{pageDescription(page)}</p>
            </div>
            <div className="topbar-actions">
              <PageActionsSlot />
              <a className="console-link" href="/portal">{m.web_open_portal()}</a>
              <LocaleSwitch />
              <button
                className="logout-mobile ghost"
                type="button"
                onClick={exit.signOut}
                disabled={exit.busy}
              >
                {m.action_log_out()}
              </button>
            </div>
          </div>
          {page === "plugins" ? <PluginsPage onNotice={notices.push} /> : null}
          {page === "connections" ? (
            <ConnectionsPage
              onNotice={notices.push}
              onManageModels={(connectionId) => {
                setSelectedConnectionId(connectionId);
                openPage("models");
              }}
              onOpenBalance={(connectionId) => {
                setBalanceConnectionId(connectionId);
                openPage("balances");
              }}
              editConnectionId={editConnectionId}
              onEditHandled={() => setEditConnectionId(null)}
            />
          ) : null}
          {page === "balances" ? (
            <BalancesPage
              focusId={balanceConnectionId}
              onNotice={notices.push}
              onConfigure={(connectionId) => {
                setEditConnectionId(connectionId);
                openPage("connections");
              }}
            />
          ) : null}
          {page === "models" ? (
            <ModelsPage
              onNotice={notices.push}
              selectedConnectionId={selectedConnectionId}
              onSelectConnection={setSelectedConnectionId}
            />
          ) : null}
          {page === "prices" ? <PricesPage onNotice={notices.push} /> : null}
          {page === "channels" ? <ChannelsPage onNotice={notices.push} /> : null}
          {page === "users" ? <UsersPage onNotice={notices.push} /> : null}
          {page === "oauth-clients" ? <OAuthClientsPage onNotice={notices.push} /> : null}
          {page === "api-keys" ? <ApiKeysPage onNotice={notices.push} /> : null}
          {page === "requests" ? <RequestsPage /> : null}
          {page === "logs" ? <LogsPage /> : null}
        </main>
        <nav className="mobile-nav" aria-label={m.nav_label()}>
          <NavButton page="plugins" current={page} onClick={openPage}>{m.nav_plugins()}</NavButton>
          <NavButton page="connections" current={page} onClick={openPage}>{m.nav_connections()}</NavButton>
          <NavButton page="models" current={page} onClick={openPage}>{m.nav_models()}</NavButton>
          <NavButton page="requests" current={page} onClick={openPage}>{m.nav_requests()}</NavButton>
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-current={MORE_PAGES.includes(page) ? "page" : undefined}
            onClick={() => setMoreOpen(true)}
          >
            {m.nav_more()}
          </button>
        </nav>
        {moreOpen ? <MobileMoreSheet page={page} onClose={() => setMoreOpen(false)} onOpen={openPage} /> : null}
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

function MobileMoreSheet({
  page,
  onClose,
  onOpen,
}: {
  page: Page;
  onClose: () => void;
  onOpen: (page: Page) => void;
}) {
  const titleId = useId();
  const panelRef = useDialogDismiss<HTMLDivElement>(onClose);
  return (
    <div
      className="mobile-more-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={panelRef} className="mobile-more-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="mobile-more-head">
          <h2 id={titleId}>{m.nav_more()}</h2>
          <button type="button" onClick={onClose}>{m.action_close()}</button>
        </div>
        <div className="mobile-more-grid">
          {MORE_PAGES.map((item) => (
            <button
              key={item}
              type="button"
              aria-current={page === item ? "page" : undefined}
              onClick={() => onOpen(item)}
            >
              {navLabel(item)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function NavButton({
  page,
  current,
  onClick,
  children,
}: {
  page: Page;
  current: Page;
  onClick: (page: Page) => void;
  children: string;
}) {
  return (
    <a
      href={pagePath(page)}
      aria-current={current === page ? "page" : undefined}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        onClick(page);
      }}
    >
      {children}
    </a>
  );
}

function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="nav-group" role="group" aria-label={label}>
      <p className="nav-group-label" aria-hidden="true">{label}</p>
      {children}
    </div>
  );
}

function navLabel(page: Page): string {
  if (page === "plugins") return m.nav_plugins();
  if (page === "connections") return m.nav_connections();
  if (page === "balances") return m.nav_balances();
  if (page === "models") return m.nav_models();
  if (page === "prices") return m.nav_prices();
  if (page === "channels") return m.nav_channels();
  if (page === "users") return m.nav_users();
  if (page === "oauth-clients") return m.nav_oauth_clients();
  if (page === "api-keys") return m.nav_api_keys();
  if (page === "requests") return m.nav_requests();
  return m.nav_logs();
}

function pageLabel(page: Page): string {
  if (page === "plugins") return m.page_plugins();
  if (page === "connections") return m.page_connections();
  if (page === "balances") return m.page_balances();
  if (page === "models") return m.page_models();
  if (page === "prices") return m.page_prices();
  if (page === "channels") return m.page_channels();
  if (page === "users") return m.page_users();
  if (page === "oauth-clients") return m.page_oauth_clients();
  if (page === "api-keys") return m.page_api_keys();
  if (page === "requests") return m.page_requests();
  return m.page_logs();
}

function pageDescription(page: Page): string {
  if (page === "plugins") return m.page_plugins_desc();
  if (page === "connections") return m.page_connections_desc();
  if (page === "balances") return m.page_balances_desc();
  if (page === "models") return m.page_models_desc();
  if (page === "prices") return m.page_prices_desc();
  if (page === "channels") return m.page_channels_desc();
  if (page === "users") return m.page_users_desc();
  if (page === "oauth-clients") return m.page_oauth_clients_desc();
  if (page === "api-keys") return m.page_api_keys_desc();
  if (page === "requests") return m.page_requests_desc();
  return m.page_logs_desc();
}

function StatusBadge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "ok" | "warn" | "error";
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

function PluginsPage({ onNotice }: { onNotice: NoticeFn }) {
  const [plugins, setPlugins] = useState<AdminPlugin[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<AdminPlugin | null>(null);
  const [editor, setEditor] = useState<{ plugin?: AdminPlugin } | null>(null);

  async function refresh() {
    const result = await api<{ plugins: AdminPlugin[] }>("/api/admin/plugins");
    setPlugins(result.plugins);
  }

  useEffect(() => {
    refresh().catch((err) => setError(isApiError(err) ? err.message : m.error_load_plugins()));
  }, []);

  const pending = useMemo(() => plugins?.some((plugin) => plugin.restartRequired) ?? false, [plugins]);

  async function applyNow() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ plugins: AdminPlugin[]; error: string | null }>("/api/admin/plugins/reload", {
        method: "POST",
      });
      setPlugins(result.plugins);
      if (result.error) {
        setError(result.error);
      } else {
        onNotice(m.plugins_applied());
      }
    } catch (err) {
      setError(isApiError(err) ? err.message : m.error_load_plugins());
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" disabled={busy || !plugins} onClick={() => {
          onNotice(null);
          setEditor({});
        }}>{m.action_install()}</button>
      </PageActions>
      {pending ? (
        <div className="banner warn banner-actions">
          <span>{m.plugins_pending()}</span>
          <button type="button" disabled={busy} onClick={() => void applyNow()}>{m.action_apply_now()}</button>
        </div>
      ) : null}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {plugins === null && !error ? <p className="empty">{m.plugins_loading()}</p> : null}
      {plugins && plugins.length === 0 ? (
        <div className="empty">
          <strong>{m.plugins_empty_title()}</strong>
          {m.plugins_empty_body()}
        </div>
      ) : null}
      {plugins && plugins.length > 0 ? <div className="resource-list">{plugins.map((plugin) => (
        <article className="resource" key={plugin.name}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{plugin.name}</h2>
              <StatusBadge tone={plugin.error ? "error" : plugin.status === "active" ? "ok" : "warn"}>
                {plugin.status === "active" ? m.status_active() : m.status_pending()}
              </StatusBadge>
            </div>
            <dl className="meta-list">
              <div><dt>{m.label_version()}</dt><dd>{plugin.version}</dd></div>
              <div><dt>{m.label_source()}</dt><dd>{plugin.source}</dd></div>
              {plugin.git?.ref ? <div><dt>{m.label_git_ref()}</dt><dd>{plugin.git.ref}</dd></div> : null}
              {plugin.git?.commit ? <div><dt>{m.label_git_commit()}</dt><dd title={plugin.git.commit}>{plugin.git.commit.slice(0, 7)}</dd></div> : null}
              {plugin.id ? <div><dt>{m.label_provider()}</dt><dd>{plugin.id}</dd></div> : null}
            </dl>
            {plugin.id ? (() => {
              const implemented = implementedEndpointTypes(plugin.capabilities);
              return (
                <>
                  <p className="meta endpoint-line">
                    {m.plugins_advertised()}
                    <EndpointSourceBadge overridden={plugin.advertisedEndpointTypesOverridden} />
                    <EndpointSummary types={plugin.advertisedEndpointTypes} />
                  </p>
                  {implemented.length > 0 || (plugin.status === "active" && !plugin.error) ? (
                    <p className="meta endpoint-hint">{endpointHintText(implemented)}</p>
                  ) : null}
                </>
              );
            })() : null}
            {plugin.error ? <div className="status error">{m.plugins_load_error({ error: plugin.error })}</div> : null}
          </div>
          <div className="row-actions">
            {plugin.id ? <button type="button" disabled={busy} onClick={() => {
              onNotice(null);
              setEditor({ plugin });
            }}>{m.edit_plugin_endpoints()}</button> : null}
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  const result = await api<{ plugins: AdminPlugin[]; log: OperationLog }>("/api/admin/plugins/update", {
                    method: "POST",
                    body: JSON.stringify({ name: plugin.name }),
                  });
                  setPlugins(result.plugins);
                  if (result.log.status === "success") {
                    onNotice(result.log.message);
                  } else {
                    actionFailure(plugins !== null, onNotice, setError, result.log.message);
                  }
                } catch (err) {
                  actionFailure(plugins !== null, onNotice, setError, isApiError(err) ? err.message : m.error_update());
                } finally {
                  setBusy(false);
                }
              }}
            >
              {m.action_update()}
            </button>
            <button className="danger" type="button" disabled={busy} onClick={() => setConfirm(plugin)}>
              {m.action_uninstall()}
            </button>
          </div>
        </article>
      ))}</div> : null}
      {editor ? editor.plugin ? (() => {
        const plugin = editor.plugin;
        const implemented = implementedEndpointTypes(plugin.capabilities);
        return (
          <EndpointEditor
            title={m.edit_plugin_endpoints()}
            target={plugin.name}
            description={
              <div className="endpoint-dialog-meta">
                <div className="endpoint-line">
                  <span>{m.plugins_advertised()}</span>
                  <EndpointSourceBadge overridden={plugin.advertisedEndpointTypesOverridden} />
                </div>
                {implemented.length > 0 || (plugin.status === "active" && !plugin.error) ? (
                  <span>{endpointHintText(implemented)}</span>
                ) : null}
              </div>
            }
            initial={plugin.advertisedEndpointTypes}
            implementedTypes={implemented}
            onCancel={() => setEditor(null)}
            onSave={async (advertisedEndpointTypes) => {
              const result = await api<{ plugins: AdminPlugin[] }>(
                `/api/admin/providers/${encodeURIComponent(plugin.id!)}/advertised-endpoints`,
                { method: "PUT", body: JSON.stringify({ advertisedEndpointTypes }) },
              );
              setPlugins(result.plugins);
              onNotice(m.edit_saved());
            }}
            onReset={plugin.advertisedEndpointTypesOverridden ? async () => {
              const result = await api<{ plugins: AdminPlugin[] }>(
                `/api/admin/providers/${encodeURIComponent(plugin.id!)}/advertised-endpoints`,
                { method: "DELETE" },
              );
              setPlugins(result.plugins);
              onNotice(m.plugins_endpoints_reset_done());
            } : undefined}
          />
        );
      })() : <InstallPlugin onCancel={() => setEditor(null)} onResult={(result) => {
        setPlugins(result.plugins);
        if (result.log.status === "success") onNotice(result.log.message);
      }} /> : null}
      {confirm ? (
        <ConfirmDialog
          title={m.plugins_uninstall_title({ name: confirm.name })}
          body={m.plugins_uninstall_body()}
          confirmLabel={m.action_uninstall()}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            setBusy(true);
            try {
              const result = await api<{ plugins: AdminPlugin[]; log: OperationLog }>("/api/admin/plugins/remove", {
                method: "POST",
                body: JSON.stringify({ name: confirm.name }),
              });
              setPlugins(result.plugins);
              if (result.log.status === "success") {
                onNotice(result.log.message);
              } else {
                actionFailure(plugins !== null, onNotice, setError, result.log.message);
              }
            } catch (err) {
              actionFailure(plugins !== null, onNotice, setError, isApiError(err) ? err.message : m.error_uninstall());
            } finally {
              setBusy(false);
              setConfirm(null);
            }
          }}
        />
      ) : null}
    </section>
  );
}

function InstallPlugin({ onCancel, onResult }: {
  onCancel: () => void;
  onResult: (result: { plugins: AdminPlugin[]; log: OperationLog }) => void;
}) {
  const [source, setSource] = useState("");
  return (
    <EditDialog
      title={m.plugins_install_title()}
      description={m.plugins_install_hint()}
      submitLabel={m.action_install()}
      disabled={!source.trim()}
      errorLabel={m.error_install}
      onCancel={onCancel}
      onSave={async () => {
        const result = await api<{ plugins: AdminPlugin[]; log: OperationLog }>("/api/admin/plugins/install", {
          method: "POST", body: JSON.stringify({ source }),
        });
        onResult(result);
        // The installer can report failure in a successful HTTP response.
        return result.log.status === "failure" ? result.log.message : undefined;
      }}
    >
      <label>
        {m.label_plugin_source()}
        <input name="source" value={source} onChange={(event) => setSource(event.target.value)} placeholder={m.plugins_source_placeholder()} required />
      </label>
    </EditDialog>
  );
}

function EndpointSummary({ types }: { types: PublicEndpointType[] }) {
  return <span className="endpoint-choices">{types.length ? types.map((type) => (
    <span className="badge neutral" key={type}>{endpointLabel(type)}</span>
  )) : <span className="meta">{m.edit_endpoints_empty()}</span>}</span>;
}

function EndpointFields({ types, implementedTypes, onChange }: {
  types: PublicEndpointType[];
  implementedTypes?: PublicEndpointType[];
  onChange: (types: PublicEndpointType[]) => void;
}) {
  return (
    <fieldset className="endpoint-fieldset">
      <legend>{m.label_endpoints()}</legend>
      <div className="endpoint-choices">
        {PUBLIC_ENDPOINT_TYPES.map((type) => (
          <label key={type} className="endpoint-choice">
            <input type="checkbox" checked={types.includes(type)} onChange={(event) => {
              const checked = event.target.checked;
              onChange(PUBLIC_ENDPOINT_TYPES.filter((id) => id === type ? checked : types.includes(id)));
            }} />
            <span>{endpointLabel(type)}</span>
            {implementedTypes?.includes(type) ? (
              <span className="endpoint-cap-tag">{m.plugins_endpoints_capability_tag()}</span>
            ) : null}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function InputModalitySummary({ modalities }: { modalities: ModelInputModality[] }) {
  return (
    <span className="endpoint-choices">
      {modalities.map((modality) => (
        <span className="badge neutral" key={modality}>{inputModalityLabel(modality)}</span>
      ))}
    </span>
  );
}

function InputModalityFields({ modalities, onChange }: {
  modalities: ModelInputModality[];
  onChange: (modalities: ModelInputModality[]) => void;
}) {
  return (
    <fieldset className="endpoint-fieldset">
      <legend>{m.label_input_modalities()}</legend>
      <div className="endpoint-choices">
        {INPUT_MODALITIES.map((modality) => (
          <label key={modality} className="endpoint-choice">
            <input
              type="checkbox"
              checked={modalities.includes(modality)}
              disabled={modalities.length === 1 && modalities.includes(modality)}
              onChange={(event) => {
                const checked = event.target.checked;
                onChange(INPUT_MODALITIES.filter((id) => id === modality ? checked : modalities.includes(id)));
              }}
            />
            {inputModalityLabel(modality)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function InputModalityEditor({ title, target, initial, onCancel, onSave }: {
  title: string;
  target: string;
  initial: ModelInputModality[];
  onCancel: () => void;
  onSave: (modalities: ModelInputModality[]) => Promise<void>;
}) {
  const [modalities, setModalities] = useState(initial);
  return (
    <EditDialog
      title={title}
      target={target}
      submitLabel={m.action_save()}
      disabled={!modalities.length}
      errorLabel={m.error_update}
      onCancel={onCancel}
      onSave={() => onSave(modalities)}
    >
      <InputModalityFields modalities={modalities} onChange={setModalities} />
    </EditDialog>
  );
}

function EndpointEditor({ title, target, description, initial, implementedTypes, requireEndpoint, resetLabel, onCancel, onSave, onReset }: {
  title: string;
  target: string;
  description?: ReactNode;
  initial: PublicEndpointType[];
  implementedTypes?: PublicEndpointType[];
  requireEndpoint?: boolean;
  resetLabel?: string;
  onCancel: () => void;
  onSave: (types: PublicEndpointType[]) => Promise<void>;
  onReset?: () => Promise<void>;
}) {
  const [types, setTypes] = useState(initial);
  return (
    <EditDialog
      title={title}
      target={target}
      description={description}
      submitLabel={m.action_save()}
      disabled={requireEndpoint && !types.length}
      errorLabel={m.error_update}
      extraAction={onReset ? { label: resetLabel ?? m.plugins_endpoints_reset(), onClick: onReset } : undefined}
      onCancel={onCancel}
      onSave={() => onSave(types)}
    >
      <EndpointFields types={types} implementedTypes={implementedTypes} onChange={setTypes} />
    </EditDialog>
  );
}

function ApiKeysPage({ onNotice }: { onNotice: NoticeFn }) {
  const [keys, setKeys] = useState<ClientApiKey[] | null>(null);
  const [users, setUsers] = useState<GatewayUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ClientApiKey | null>(null);

  async function refresh() {
    const [keyResult, userResult] = await Promise.all([
      api<{ apiKeys: ClientApiKey[] }>("/api/admin/api-keys"),
      api<{ users: GatewayUser[] }>("/api/admin/users"),
    ]);
    setKeys(keyResult.apiKeys);
    setUsers(userResult.users);
  }

  useEffect(() => {
    refresh().catch((err) => setError(isApiError(err) ? err.message : m.error_load_keys()));
  }, []);

  return (
    <section className="stack">
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {keys === null ? <p className="empty">{m.keys_loading()}</p> : null}
      {keys && keys.length === 0 ? (
        <div className="empty">
          <strong>{m.keys_empty_title()}</strong>
          {m.keys_empty_body()}
        </div>
      ) : null}
      {keys && keys.length > 0 ? <div className="resource-list">{keys.map((key) => (
        <article className="resource" key={key.id}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{key.name}</h2>
              <StatusBadge>{key.prefix}…</StatusBadge>
            </div>
            <div className="meta">{m.keys_created({ time: formatDateTime(key.createdAt) })}</div>
            {key.userId ? (
              <div className="meta">{users.find((user) => user.id === key.userId)?.email ?? key.userId}</div>
            ) : null}
          </div>
          <div className="row-actions">
            <button className="danger" type="button" onClick={() => setConfirm(key)}>
              {m.action_revoke()}
            </button>
          </div>
        </article>
      ))}</div> : null}
      {confirm ? (
        <ConfirmDialog
          title={m.keys_revoke_title({ name: confirm.name })}
          body={m.keys_revoke_body()}
          confirmLabel={m.action_revoke()}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              await api(`/api/admin/api-keys/${confirm.id}`, { method: "DELETE" });
              await refresh();
              onNotice(m.keys_revoked());
            } catch (err) {
              actionFailure(keys !== null, onNotice, setError, isApiError(err) ? err.message : m.error_revoke());
            } finally {
              setConfirm(null);
            }
          }}
        />
      ) : null}
    </section>
  );
}

function ConnectionsPage({
  onNotice,
  onManageModels,
  onOpenBalance,
  editConnectionId,
  onEditHandled,
}: {
  onNotice: NoticeFn;
  onManageModels: (connectionId: string) => void;
  onOpenBalance: (connectionId: string) => void;
  editConnectionId: string | null;
  onEditHandled: () => void;
}) {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [plugins, setPlugins] = useState<AdminPlugin[] | null>(null);
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<Connection | null>(null);
  const [listRefresh] = useState(createConnectionListRefresh);
  const editing = connections?.find((connection) => connection.id === editingId);

  async function refresh() {
    await listRefresh.run(
      () => Promise.all([
        api<{ connections: Connection[] }>("/api/admin/connections"),
        api<{ plugins: AdminPlugin[] }>("/api/admin/plugins"),
        api<{ subscriptions: SubscriptionView[] }>("/api/admin/subscriptions"),
      ]),
      ([connectionResult, pluginResult, subscriptionResult]) => {
        setConnections(connectionResult.connections);
        setPlugins(pluginResult.plugins);
        setSubscriptions(subscriptionResult.subscriptions);
      },
    );
  }

  useEffect(() => {
    refresh().catch((err) => setError(isApiError(err) ? err.message : m.error_load_connections()));
  }, []);

  useEffect(() => {
    if (!editConnectionId || !connections) {
      return;
    }
    const connection = connections.find((candidate) => candidate.id === editConnectionId);
    if (connection) {
      setEditingId(connection.id);
    }
    onEditHandled();
  }, [connections, editConnectionId, onEditHandled]);

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" onClick={() => setCreating(true)}>
          {m.connections_new()}
        </button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {connections === null ? <p className="empty">{m.connections_loading()}</p> : null}
      {connections && connections.length === 0 ? (
        <div className="empty">
          <strong>{m.connections_empty_title()}</strong>
          {m.connections_empty_body()}
        </div>
      ) : null}
      {connections && connections.length > 0 ? <div className="resource-list">{connections.map((connection) => {
        const provider = plugins?.find(
          (candidate) => candidate.id === connection.providerId && candidate.status === "active" && !candidate.error,
        );
        const orphan = !provider;
        const subscription = subscriptions?.find((candidate) => candidate.connectionId === connection.id);
        return (
        <article className="resource" key={connection.id}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{connection.displayLabel || connection.providerId}</h2>
              <StatusBadge tone={connection.active ? "ok" : "neutral"}>
                {connection.active ? m.status_active() : m.status_inactive()}
              </StatusBadge>
              <StatusBadge tone={connection.hasCredentials ? "ok" : "warn"}>
                {connection.hasCredentials ? m.status_credentials_saved() : m.status_needs_credentials()}
              </StatusBadge>
              {connection.keepaliveStatus === "ok" ? <StatusBadge tone="ok">{m.keepalive_ok()}</StatusBadge> : null}
              {connection.upstreamStatus === "unresolved" ? (
                <StatusBadge tone="warn">{m.status_upstream_unresolved()}</StatusBadge>
              ) : null}
              {orphan ? <StatusBadge tone="warn">{m.status_orphan()}</StatusBadge> : null}
            </div>
            <dl className="meta-list">
              <div><dt>{m.label_provider()}</dt><dd>{connection.providerId}</dd></div>
              {connection.upstreamStatus === "upstream" && connection.upstreamLabel ? (
                <div><dt>{m.label_upstream_provider()}</dt><dd>{connection.upstreamLabel}</dd></div>
              ) : null}
            </dl>
            {connection.keepaliveStatus === "failed" || connection.keepaliveStatus === "needs_reauth" ? (
              <div className="status warn keepalive-alert">
                {m.keepalive_status({ status: keepaliveLabel(connection.keepaliveStatus) })}{connection.keepaliveError ? ` · ${connection.keepaliveError}` : ""}
              </div>
            ) : null}
            {subscription ? (
              <button className="ghost balance-link" type="button" onClick={() => onOpenBalance(connection.id)}>
                {balanceSummary(subscription)}
              </button>
            ) : null}
          </div>
          <div className="row-actions">
            <button type="button" disabled={orphan} onClick={() => setEditingId(connection.id)}>{m.action_configure()}</button>
            <button
              type="button"
              disabled={orphan || !connection.hasCredentials}
              title={orphan ? m.connections_reinstall_before_models() : !connection.hasCredentials ? m.connections_credentials_before_models() : undefined}
              onClick={() => onManageModels(connection.id)}
            >
              {m.nav_models()}
            </button>
            <button
              type="button"
              disabled={orphan || !connection.hasCredentials}
              title={orphan ? m.connections_reinstall_before_activation() : !connection.hasCredentials ? m.connections_credentials_before_activation() : undefined}
              onClick={async () => {
                try {
                  await api(`/api/admin/connections/${connection.id}/${connection.active ? "deactivate" : "activate"}`, { method: "POST" });
                  await refresh();
                  onNotice(m.connections_now({
                    name: connection.displayLabel || connection.providerId,
                    state: connection.active ? m.status_inactive() : m.status_active(),
                  }));
                } catch (err) {
                  actionFailure(connections !== null, onNotice, setError, isApiError(err) ? err.message : m.error_activation());
                }
              }}
            >
              {connection.active ? m.connections_deactivate() : m.connections_activate()}
            </button>
            <button className="danger" type="button" onClick={() => setConfirm(connection)}>
              {m.action_delete()}
            </button>
          </div>
        </article>
        );
      })}</div> : null}
      {creating ? (
        <ConnectionDialog
          existing={null}
          plugins={plugins ?? []}
          onCancel={() => setCreating(false)}
          onSaved={async () => {
            await refresh();
            setCreating(false);
            onNotice(m.connections_saved());
          }}
        />
      ) : null}
      {editing ? (
        <ConnectionDialog
          key={editing.id}
          existing={editing}
          plugins={plugins ?? []}
          onCancel={() => setEditingId(null)}
          onSaved={async () => {
            await refresh();
            setEditingId(null);
            onNotice(m.connections_saved());
          }}
          onSettingsSaved={({ id, settings, upstreamId, upstreamLabel, upstreamStatus }) => {
            listRefresh.settingsSaved();
            setConnections((current) => current?.map((connection) =>
              connection.id === id
                ? { ...connection, settings, upstreamId, upstreamLabel, upstreamStatus }
                : connection,
            ) ?? null);
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={m.connections_delete_title({ name: confirm.displayLabel || confirm.providerId })}
          body={m.connections_delete_body()}
          confirmLabel={m.action_delete()}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              await api(`/api/admin/connections/${confirm.id}`, { method: "DELETE" });
              await refresh();
              onNotice(m.connections_deleted());
            } catch (err) {
              actionFailure(connections !== null, onNotice, setError, isApiError(err) ? err.message : m.error_delete());
            } finally {
              setConfirm(null);
            }
          }}
        />
      ) : null}
    </section>
  );
}

function ConnectionDialog({
  existing,
  plugins,
  onCancel,
  onSaved,
  onSettingsSaved,
}: {
  existing: Connection | null;
  plugins: AdminPlugin[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
  onSettingsSaved?: (connection: Connection) => void;
}) {
  const loaded = loadedPlugins(plugins);
  const initialProviderId = existing?.providerId ?? loaded[0]?.id ?? "";
  const initialPlugin = plugins.find((plugin) => plugin.id === initialProviderId);
  const initialMethod = initialPlugin?.authMethods[0];
  const [providerId, setProviderId] = useState(initialProviderId);
  const [methodId, setMethodId] = useState(initialMethod?.id ?? "");
  const [displayLabel, setDisplayLabel] = useState(
    existing && existing.displayLabel !== existing.id ? existing.displayLabel : "",
  );
  const [values, setValues] = useState<Record<string, string>>(() => defaultFieldValues(initialMethod));
  const [createSettings, setCreateSettings] = useState<Record<string, boolean | string>>(() =>
    initialSettingValues(initialPlugin?.connectionSettings ?? [], null),
  );
  const [oauth, setOAuth] = useState<OAuthStart | null>(null);
  const [pasteCode, setPasteCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connId, setConnId] = useState<string | null>(existing?.id ?? null);
  const connIdRef = useRef<string | null>(existing?.id ?? null);
  const createdHereRef = useRef(false);
  const closedRef = useRef(false);
  const busyRef = useRef(false);
  const finishingRef = useRef(false);
  const titleId = useId();
  const selectedProviderId = existing?.providerId ?? providerId;
  const plugin = plugins.find((item) => item.id === selectedProviderId) ?? null;
  const settingsFields = plugin?.connectionSettings ?? [];
  const methods = plugin?.authMethods ?? [];
  const method = methods.find((item) => item.id === methodId) ?? methods[0];
  const credentialFields = method?.type === "credentials" ? method.fields : [];
  const hasCredentialInput = credentialFields.some((field) => (values[field.key] ?? "") !== (field.defaultValue ?? ""));
  const enforceRequired = method?.type === "oauth" || !existing?.hasCredentials || hasCredentialInput;
  const title = existing
    ? m.credentials_title({
        name: (existing.displayLabel !== existing.id ? existing.displayLabel : "") || existing.providerId,
      })
    : m.connections_new();

  useEffect(() => {
    if (existing || providerId) return;
    const first = loadedPlugins(plugins)[0];
    if (!first?.id) return;
    setProviderId(first.id);
    setMethodId(first.authMethods[0]?.id ?? "");
    setValues(defaultFieldValues(first.authMethods[0]));
    setCreateSettings(initialSettingValues(first.connectionSettings ?? [], null));
  }, [existing, providerId, plugins]);

  function markBusy(value: boolean) {
    busyRef.current = value;
    setBusy(value);
  }

  async function saveSettings(connectionId: string, settings: Connection["settings"]) {
    markBusy(true);
    try {
      const { connection } = await api<{ connection: Connection }>(`/api/admin/connections/${connectionId}/settings`, {
        method: "PUT",
        body: JSON.stringify({ settings }),
      });
      onSettingsSaved?.(connection);
      return connection.settings;
    } finally {
      markBusy(false);
    }
  }

  async function dismiss() {
    if (closedRef.current || busyRef.current || finishingRef.current) return;
    closedRef.current = true;
    const id = connIdRef.current;
    if (createdHereRef.current && id) {
      try {
        await api(`/api/admin/connections/${id}?unconfigured=1`, { method: "DELETE" });
      } catch {
        // The dialog still closes if cleanup fails.
      }
    }
    onCancel();
  }

  async function finishSaved() {
    if (finishingRef.current) return;
    finishingRef.current = true;
    createdHereRef.current = false;
    await onSaved();
  }

  const panelRef = useDialogDismiss<HTMLFormElement>(() => {
    void dismiss();
  });

  function selectProvider(id: string) {
    const nextPlugin = plugins.find((item) => item.id === id);
    const nextMethod = nextPlugin?.authMethods[0];
    setProviderId(id);
    setMethodId(nextMethod?.id ?? "");
    setValues(defaultFieldValues(nextMethod));
    setCreateSettings(initialSettingValues(nextPlugin?.connectionSettings ?? [], null));
    setOAuth(null);
    setPasteCode("");
    setError(null);
  }

  function selectMethod(id: string) {
    const next = methods.find((item) => item.id === id);
    setMethodId(id);
    setValues(defaultFieldValues(next));
    setOAuth(null);
    setPasteCode("");
    setError(null);
  }

  async function saveCredentials() {
    if (busyRef.current || !selectedProviderId) return;
    const label = displayLabel.trim();
    const id = connIdRef.current;
    if (!method || method.type !== "credentials") {
      if (!id) return;
      markBusy(true);
      setError(null);
      try {
        await api(`/api/admin/connections/${id}`, {
          method: "PUT",
          body: JSON.stringify({ displayLabel: label }),
        });
        await finishSaved();
      } catch (err) {
        setError(isApiError(err) ? err.message : m.error_save());
        markBusy(false);
      }
      return;
    }
    if (existing?.hasCredentials && !hasCredentialInput) {
      if (!id) return;
      markBusy(true);
      setError(null);
      try {
        await api(`/api/admin/connections/${id}`, {
          method: "PUT",
          body: JSON.stringify({ displayLabel: label }),
        });
        await finishSaved();
      } catch (err) {
        setError(isApiError(err) ? err.message : m.error_save());
        markBusy(false);
      }
      return;
    }
    if (method.fields.some((field) => field.required && !(values[field.key] ?? "").trim())) {
      setError(m.error_credentials_required());
      return;
    }
    const credentials: Record<string, string> = {};
    for (const field of method.fields) credentials[field.key] = values[field.key] ?? "";
    markBusy(true);
    setError(null);
    try {
      if (id === null) {
        const initialSettings = nonDefaultSettings(settingsFields, createSettings);
        await api("/api/admin/connections", {
          method: "POST",
          body: JSON.stringify({
            providerId: selectedProviderId,
            ...(label ? { displayLabel: label } : {}),
            credentials,
            ...(initialSettings ? { settings: initialSettings } : {}),
          }),
        });
      } else {
        await api(`/api/admin/connections/${id}`, {
          method: "PUT",
          body: JSON.stringify({
            ...(label ? { displayLabel: label } : {}),
            credentials,
          }),
        });
      }
      await finishSaved();
    } catch (err) {
      setError(isApiError(err) ? err.message : m.error_save());
      markBusy(false);
    }
  }

  async function connect() {
    if (busyRef.current || !selectedProviderId || method?.type !== "oauth") return;
    const fields = method.fields ?? [];
    if (fields.some((field) => field.required && !(values[field.key] ?? "").trim())) {
      setError(m.error_credentials_required());
      return;
    }
    const label = displayLabel.trim();
    const input: Record<string, string> = {};
    for (const field of fields) input[field.key] = values[field.key] ?? "";
    markBusy(true);
    setError(null);
    try {
      let id = connIdRef.current;
      if (id === null) {
        const initialSettings = nonDefaultSettings(settingsFields, createSettings);
        const created = await api<{ connection: Connection }>("/api/admin/connections", {
          method: "POST",
          body: JSON.stringify({
            providerId: selectedProviderId,
            ...(label ? { displayLabel: label } : {}),
            ...(initialSettings ? { settings: initialSettings } : {}),
          }),
        });
        id = created.connection.id;
        connIdRef.current = id;
        createdHereRef.current = true;
        setConnId(id);
      }
      const started = await api<OAuthStart>(`/api/admin/connections/${id}/oauth/start`, {
        method: "POST",
        body: JSON.stringify({
          input,
          ...(label ? { displayLabel: label } : {}),
        }),
      });
      setOAuth(started);
      if (started.type === "authorization_url") {
        window.open(started.authorizationUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setError(isApiError(err) ? err.message : m.error_oauth_start());
    } finally {
      markBusy(false);
    }
  }

  async function exchange() {
    const id = connIdRef.current;
    const code = pasteCode.trim();
    if (busyRef.current || !id || !code) {
      if (!code) setError(m.error_oauth_exchange());
      return;
    }
    markBusy(true);
    setError(null);
    try {
      await api(`/api/admin/connections/${id}/oauth/exchange`, {
        method: "POST",
        body: JSON.stringify({ code }),
      });
      await finishSaved();
    } catch (err) {
      setError(isApiError(err) ? err.message : m.error_oauth_exchange());
      markBusy(false);
    }
  }

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) void dismiss();
      }}
    >
      <form
        ref={panelRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(event) => {
          event.preventDefault();
          if (method?.type === "oauth") {
            if (oauth?.type === "paste_code") void exchange();
            else if (!oauth) void connect();
            return;
          }
          void saveCredentials();
        }}
      >
        <h2 id={titleId}>{title}</h2>
        <p className="meta">{m.credentials_hint()}</p>
        <label>
          {m.connections_loaded_plugin()}
          {existing ? (
            <input value={plugin?.name ?? existing.providerId} readOnly />
          ) : (
            <select value={selectedProviderId} onChange={(event) => selectProvider(event.target.value)} required disabled={connId !== null}>
              {loaded.map((item) => (
                <option key={item.id} value={item.id ?? ""}>{item.name}</option>
              ))}
            </select>
          )}
        </label>
        <label>
          {m.connections_display_name()}
          <input
            value={displayLabel}
            onChange={(event) => setDisplayLabel(event.target.value)}
            placeholder={m.connections_display_name_hint()}
            disabled={oauth !== null}
          />
        </label>
        {loaded.length === 0 && !existing ? <p className="banner warn">{m.connections_picker_empty()}</p> : null}
        {selectedProviderId && methods.length === 0 ? <p className="banner warn">{m.connections_no_auth()}</p> : null}
        {methods.length > 1 ? (
          <div className="segmented" role="group" aria-label={m.credentials_method()}>
            {methods.map((item) => (
              <button key={item.id} type="button" aria-pressed={method?.id === item.id} onClick={() => selectMethod(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
        {method && (method.type === "credentials" || !oauth)
          ? (method.fields ?? []).map((field) => (
              <CredentialFieldInput
                key={`${method.id}:${field.key}`}
                field={field}
                value={values[field.key] ?? ""}
                required={Boolean(field.required) && enforceRequired}
                onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
              />
            ))
          : null}
        {method?.type === "oauth" && busy && !oauth ? <p className="meta">{m.oauth_starting()}</p> : null}
        {method?.type === "oauth" && oauth?.type === "device_code" && connId ? (
          <DeviceCodePanel connectionId={connId} flow={oauth} onComplete={finishSaved} onError={setError} />
        ) : null}
        {method?.type === "oauth" && oauth?.type === "authorization_url" && connId ? (
          <AuthUrlPanel
            key={`${connId}:${oauth.state}`}
            connectionId={connId}
            url={oauth.authorizationUrl}
            state={oauth.state}
            onComplete={finishSaved}
            onError={setError}
          />
        ) : null}
        {oauth?.type === "paste_code" ? (
          <label>
            {m.oauth_code()}
            <textarea value={pasteCode} onChange={(event) => setPasteCode(event.target.value)} rows={4} required />
          </label>
        ) : null}
        {!existing && settingsFields.length > 0 ? (
          <fieldset className="connection-settings">
            <legend>{m.connections_settings()}</legend>
            {settingsFields.map((field) => (
              <ConnectionSettingInput
                key={field.key}
                field={field}
                value={createSettings[field.key]}
                disabled={busy || oauth !== null}
                onChange={(value) => setCreateSettings((current) => ({ ...current, [field.key]: value }))}
              />
            ))}
          </fieldset>
        ) : null}
        {existing && settingsFields.length > 0 ? (
          <ConnectionSettingsFields
            fields={settingsFields}
            stored={existing.settings}
            busy={busy}
            onSave={(settings) => saveSettings(existing.id, settings)}
          />
        ) : null}
        {error ? <p className="banner error" role="alert">{error}</p> : null}
        <div className="row-actions">
          {method?.type === "oauth" ? (
            oauth?.type === "paste_code" ? (
              <button className="primary" type="submit" disabled={busy}>
                {busy ? m.busy_saving() : m.oauth_submit_code()}
              </button>
            ) : oauth ? null : (
              <button className="primary" type="submit" disabled={busy || !selectedProviderId}>
                {busy ? m.busy_starting() : m.action_connect()}
              </button>
            )
          ) : (
            <button className="primary" type="submit" disabled={busy || !selectedProviderId || (!existing && !method)}>
              {busy ? m.busy_saving() : existing && settingsFields.length > 0 ? m.connections_save_details() : m.action_save()}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void dismiss()}>
            {m.action_cancel()}
          </button>
        </div>
      </form>
    </div>
  );
}

function CredentialFieldInput({
  field,
  value,
  required,
  onChange,
}: {
  field: CredentialField;
  value: string;
  required: boolean;
  onChange: (value: string) => void;
}) {
  const control =
    field.kind === "textarea" ? (
      <textarea
        value={value}
        rows={field.rows ?? 4}
        placeholder={field.placeholder}
        required={required}
        onChange={(event) => onChange(event.target.value)}
      />
    ) : field.kind === "select" ? (
      <select value={value} required={required} onChange={(event) => onChange(event.target.value)}>
        {field.required && field.defaultValue ? null : <option value=""></option>}
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ) : (
      <input
        type={field.kind === "secret" ? "password" : field.kind === "url" ? "url" : "text"}
        autoComplete={field.kind === "secret" ? "new-password" : undefined}
        value={value}
        placeholder={field.placeholder}
        required={required}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  return (
    <label>
      {field.label}
      {field.description ? <span className="field-hint meta">{field.description}</span> : null}
      {control}
    </label>
  );
}

function ConnectionSettingsFields({
  fields,
  stored,
  busy,
  onSave,
}: {
  fields: ConnectionSettingField[];
  stored: Connection["settings"];
  busy: boolean;
  onSave: (settings: Connection["settings"]) => Promise<Connection["settings"]>;
}) {
  const [values, setValues] = useState(() => initialSettingValues(fields, stored));
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const configured = stored !== null;

  async function save(settings: Connection["settings"]) {
    setError(null);
    setNotice(null);
    try {
      const next = await onSave(settings);
      setValues(initialSettingValues(fields, next));
      setNotice(next === null ? m.connections_settings_restored() : m.connections_settings_saved());
    } catch (err) {
      setError(isApiError(err) ? err.message : m.error_save());
    }
  }

  return (
    <fieldset className="connection-settings">
      <legend>{m.connections_settings()}</legend>
      <p className="meta">{configured ? m.connections_settings_saved_hint() : m.connections_settings_default_hint()}</p>
      {fields.map((field) => (
        <ConnectionSettingInput
          key={field.key}
          field={field}
          value={values[field.key]}
          disabled={busy}
          onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
        />
      ))}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <div className="row-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => void save(currentSettings(fields, values))}
        >
          {busy ? m.busy_saving() : m.connections_settings_save()}
        </button>
        <button type="button" disabled={busy || !configured} onClick={() => void save(null)}>
          {m.connections_settings_restore()}
        </button>
      </div>
      {notice ? <p className="meta" role="status">{notice}</p> : null}
    </fieldset>
  );
}

function ConnectionSettingInput({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ConnectionSettingField;
  value: boolean | string | undefined;
  disabled: boolean;
  onChange: (value: boolean | string) => void;
}) {
  if (field.kind === "boolean") {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={value === true}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>
          {field.label}
          {field.description ? <span className="field-hint meta">{field.description}</span> : null}
        </span>
      </label>
    );
  }
  if (field.kind === "string") {
    return (
      <label>
        {field.label}
        {field.description ? <span className="field-hint meta">{field.description}</span> : null}
        <input
          type="text"
          value={typeof value === "string" ? value : ""}
          placeholder={field.placeholder}
          maxLength={field.maxLength}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
    );
  }
  return (
    <label>
      {field.label}
      {field.description ? <span className="field-hint meta">{field.description}</span> : null}
      <select
        value={typeof value === "string" ? value : ""}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </label>
  );
}

function initialSettingValues(
  fields: ConnectionSettingField[],
  stored: Record<string, unknown> | null,
): Record<string, boolean | string> {
  const values: Record<string, boolean | string> = {};
  for (const field of fields) {
    const storedValue = stored?.[field.key];
    if (field.kind === "boolean") {
      values[field.key] = typeof storedValue === "boolean" ? storedValue : field.defaultValue === true;
      continue;
    }
    values[field.key] = typeof storedValue === "string" ? storedValue : String(field.defaultValue);
  }
  return values;
}

function currentSettings(
  fields: ConnectionSettingField[],
  values: Record<string, boolean | string>,
): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const field of fields) {
    settings[field.key] = field.kind === "string" && typeof values[field.key] === "string"
      ? String(values[field.key]).trim()
      : values[field.key];
  }
  return settings;
}

function nonDefaultSettings(
  fields: ConnectionSettingField[],
  values: Record<string, boolean | string>,
): Record<string, unknown> | null {
  const settings: Record<string, unknown> = {};
  let changed = false;
  for (const field of fields) {
    const raw = values[field.key];
    const normalized = field.kind === "string" && typeof raw === "string" ? raw.trim() : raw;
    if (normalized !== field.defaultValue) {
      changed = true;
    }
    settings[field.key] = normalized;
  }
  return changed ? settings : null;
}

function DeviceCodePanel({
  connectionId,
  flow,
  onComplete,
  onError,
}: {
  connectionId: string;
  flow: Extract<OAuthStart, { type: "device_code" }>;
  onComplete: () => Promise<void>;
  onError: (value: string | null) => void;
}) {
  useEffect(() => {
    let cancelled = false;
    let polling = false;
    let finished = false;
    const timer = window.setInterval(async () => {
      if (cancelled || polling || finished) return;
      polling = true;
      try {
        const result = await api<{ type: "pending" | "complete" | "failed"; error?: string }>(
          `/api/admin/connections/${connectionId}/oauth/poll`,
          { method: "POST" },
        );
        if (cancelled || result.type === "pending") return;
        finished = true;
        window.clearInterval(timer);
        if (result.type === "complete") await onComplete();
        else onError(result.error ?? m.error_oauth());
      } catch (err) {
        if (cancelled || finished) return;
        window.clearInterval(timer);
        onError(isApiError(err) ? err.message : m.error_oauth_poll());
      } finally {
        polling = false;
      }
    }, flow.intervalMs ?? 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectionId, flow.intervalMs, onComplete, onError]);

  return (
    <div className="banner ok" role="status">
      <ParaglideMessage
        message={m.oauth_device}
        inputs={{ url: flow.verificationUrl, userCode: flow.userCode }}
        markup={{
          link: ({ children, options }) => (
            <a href={String(options.href)} target="_blank" rel="noreferrer">{children}</a>
          ),
          code: ({ children }) => <code>{children}</code>,
        }}
      />
    </div>
  );
}

function AuthUrlPanel({
  connectionId,
  url,
  state,
  onComplete,
  onError,
}: {
  connectionId: string;
  url: string;
  state: string;
  onComplete: () => Promise<void>;
  onError: (value: string | null) => void;
}) {
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState(false);
  const manualBusyRef = useRef(false);
  const finishedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    let polling = false;
    finishedRef.current = false;
    const statusUrl = `/api/admin/connections/${encodeURIComponent(connectionId)}/oauth/status?state=${encodeURIComponent(state)}`;
    const timer = window.setInterval(async () => {
      if (cancelled || polling || finishedRef.current || manualBusyRef.current) return;
      polling = true;
      try {
        const result = await api<{ status: "pending" | "complete" | "none" }>(statusUrl);
        if (result.status === "complete" && !cancelled && !finishedRef.current && !manualBusyRef.current) {
          finishedRef.current = true;
          window.clearInterval(timer);
          await onComplete();
        }
      } catch {
        // ignore polling errors
      } finally {
        polling = false;
      }
    }, 2_000);
    timerRef.current = timer;
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (timerRef.current === timer) timerRef.current = null;
    };
  }, [connectionId, state, onComplete]);

  return (
    <>
      <div className="banner ok" role="status">
        <ParaglideMessage
          message={m.oauth_browser}
          inputs={{ url }}
          markup={{
            link: ({ children, options }) => (
              <a href={String(options.href)} target="_blank" rel="noreferrer">{children}</a>
            ),
          }}
        />
      </div>
      <label>
        {m.oauth_callback_paste()}
        <textarea
          value={callback}
          placeholder="http://127.0.0.1:38723/callback?code=…&state=…"
          onChange={(event) => setCallback(event.target.value)}
        />
      </label>
      <div className="row-actions">
        <button
          className="primary"
          type="button"
          disabled={busy || callback.trim() === ""}
          onClick={async () => {
            if (manualBusyRef.current || finishedRef.current || callback.trim() === "") return;
            manualBusyRef.current = true;
            setBusy(true);
            onError(null);
            try {
              await api(`/api/admin/connections/${connectionId}/oauth/exchange`, {
                method: "POST",
                body: JSON.stringify({ callback }),
              });
              if (finishedRef.current) return;
              finishedRef.current = true;
              if (timerRef.current !== null) {
                window.clearInterval(timerRef.current);
                timerRef.current = null;
              }
              await onComplete();
            } catch (err) {
              onError(isApiError(err) ? err.message : m.error_oauth());
            } finally {
              manualBusyRef.current = false;
              setBusy(false);
            }
          }}
        >
          {busy ? m.busy_saving() : m.oauth_callback_finish()}
        </button>
      </div>
    </>
  );
}

function ModelsPage({
  onNotice,
  selectedConnectionId,
  onSelectConnection,
}: {
  onNotice: NoticeFn;
  selectedConnectionId: string | null;
  onSelectConnection: (connectionId: string) => void;
}) {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [plugins, setPlugins] = useState<AdminPlugin[] | null>(null);
  const [inventory, setCatalog] = useState<ConnectionModelCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [visibility, setVisibility] = useState<"all" | "enabled" | "disabled">("all");
  const [published, setPublished] = useState<AdminPublishedModel[] | null>(null);
  function fail(message: string) {
    actionFailure(connections !== null, onNotice, setError, message);
  }
  const [editor, setEditor] = useState<{ connection: Connection; model?: ConnectionModel } | null>(null);
  const [saving, setSaving] = useState(false);
  const [bulkAction, setBulkAction] = useState<"enable" | "disable" | null>(null);
  const [pendingModelIds, setPendingModelIds] = useState<string[]>([]);
  const [selectedModelIds, setSelectedModelIds] = useState<ReadonlySet<string>>(EMPTY_MODEL_SELECTION);
  const [reordering, setReordering] = useState(false);
  const [confirmModel, setConfirmModel] = useState<ConnectionModel | null>(null);
  const [inputEditor, setInputEditor] = useState<AdminPublishedModel | null>(null);
  const [inputReset, setInputReset] = useState<AdminPublishedModel | null>(null);
  const [inputBusy, setInputBusy] = useState(false);
  const writeLock = useRef(false);
  const publishedRead = useRef(0);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const selected = connections?.find((connection) => connection.id === selectedConnectionId) ?? null;
  const catalog = inventory?.connectionId === selected?.id ? inventory : null;
  const selectedPlugin = plugins?.find((plugin) => plugin.id === selected?.providerId) ?? null;
  const canSync = Boolean(selected && selected.hasCredentials && selectedPlugin?.capabilities.includes("listModels"));
  const publishedRefresh = useRefreshAfterWrite(async () => {
    const request = ++publishedRead.current;
    const result = await api<{ models: AdminPublishedModel[] }>("/api/admin/published-models");
    if (request === publishedRead.current) setPublished(result.models);
  });

  useEffect(() => {
    let active = true;
    Promise.all([
      api<{ connections: Connection[] }>("/api/admin/connections"),
      api<{ plugins: AdminPlugin[] }>("/api/admin/plugins"),
      api<{ models: AdminPublishedModel[] }>("/api/admin/published-models"),
    ])
      .then(([connectionResult, pluginResult, publishedResult]) => {
        const listed = connectionResult.connections;
        setConnections(listed);
        setPlugins(pluginResult.plugins);
        setPublished(publishedResult.models);
        if (!active) {
          return;
        }
        if (selectedConnectionId && listed.some((connection) => connection.id === selectedConnectionId)) {
          return;
        }
        const fallback = listed.find((connection) => connection.active) ?? listed[0] ?? null;
        if (fallback) {
          onSelectConnection(fallback.id);
        }
      })
      .catch((err) => {
        setError(isApiError(err) ? err.message : m.error_load_connections());
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setSelectedModelIds(EMPTY_MODEL_SELECTION);
    setBulkAction(null);
    if (!selectedConnectionId) {
      setCatalog(null);
      return;
    }
    let cancelled = false;
    setCatalog(null);
    api<ConnectionModelCatalog>(`/api/admin/connections/${selectedConnectionId}/models`)
      .then((result) => {
        if (!cancelled) {
          setCatalog(result);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCatalog(null);
          setError(isApiError(err) ? err.message : m.error_load_models());
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedConnectionId]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const models = catalog?.models ?? [];
    return models.filter((model) => {
      if (visibility === "enabled" && !model.enabled) {
        return false;
      }
      if (visibility === "disabled" && model.enabled) {
        return false;
      }
      if (!needle) {
        return true;
      }
      return model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle);
    });
  }, [catalog, query, visibility]);
  const visibleModelIds = useMemo(() => filtered.map((model) => model.id), [filtered]);
  useEffect(() => {
    setSelectedModelIds((current) => pruneModelSelection(current, visibleModelIds));
  }, [visibleModelIds]);
  const selection = useMemo(
    () => getModelSelectionState(selectedModelIds, visibleModelIds),
    [selectedModelIds, visibleModelIds],
  );
  const selectedIdSet = useMemo(() => new Set(selection.selectedIds), [selection.selectedIds]);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selection.indeterminate;
    }
  }, [selection.indeterminate, visibleModelIds.length]);
  const totals = useMemo(() => {
    const models = catalog?.models ?? [];
    const enabled = models.filter((model) => model.enabled).length;
    return { total: models.length, enabled, disabled: models.length - enabled };
  }, [catalog]);
  const filtering = query.trim().length > 0 || visibility !== "all";
  const inventoryLocked = busy || saving || pendingModelIds.length > 0 || reordering || inputBusy;

  async function movePublishedProvider(model: AdminPublishedModel, index: number, delta: number): Promise<void> {
    const next = index + delta;
    if (next < 0 || next >= model.providers.length || writeLock.current || publishedRefresh.reading || publishedRefresh.stale) {
      return;
    }
    const providerIds = model.providers.map((provider) => provider.providerId);
    const [moved] = providerIds.splice(index, 1);
    if (!moved) {
      return;
    }
    providerIds.splice(next, 0, moved);
    writeLock.current = true;
    setReordering(true);
    setError(null);
    try {
      const result = await api<{ models: AdminPublishedModel[] }>(
        `/api/admin/published-models/${encodeURIComponent(model.publicId)}/providers`,
        { method: "PUT", body: JSON.stringify({ providerIds }) },
      );
      setPublished(result.models);
      onNotice(m.edit_saved());
    } catch (err) {
      fail(isApiError(err) ? err.message : m.error_reorder());
    } finally {
      writeLock.current = false;
      setReordering(false);
    }
  }

  async function savePublishedInput(model: AdminPublishedModel, inputModalities: ModelInputModality[]): Promise<void> {
    if (writeLock.current) {
      return;
    }
    writeLock.current = true;
    setInputBusy(true);
    setError(null);
    try {
      const result = await api<{ models: AdminPublishedModel[] }>(
        `/api/admin/published-models/${encodeURIComponent(model.publicId)}/input-modalities`,
        { method: "PUT", body: JSON.stringify({ inputModalities }) },
      );
      setPublished(result.models);
      onNotice(m.edit_saved());
    } finally {
      writeLock.current = false;
      setInputBusy(false);
    }
  }

  async function resetPublishedInput(model: AdminPublishedModel): Promise<void> {
    if (writeLock.current) {
      return;
    }
    writeLock.current = true;
    setInputBusy(true);
    setError(null);
    try {
      const result = await api<{ models: AdminPublishedModel[] }>(
        `/api/admin/published-models/${encodeURIComponent(model.publicId)}/input-modalities`,
        { method: "DELETE" },
      );
      setPublished(result.models);
      onNotice(m.models_input_reset_done());
    } catch (err) {
      fail(isApiError(err) ? err.message : m.error_update());
    } finally {
      writeLock.current = false;
      setInputBusy(false);
      setInputReset(null);
    }
  }

  async function setModelEnabled(modelId: string, enabled: boolean): Promise<void> {
    if (!selected || writeLock.current) {
      return;
    }
    writeLock.current = true;
    setPendingModelIds([modelId]);
    setError(null);
    try {
      const result = await api<ConnectionModelCatalog>(
        `/api/admin/connections/${selected.id}/models/${encodeURIComponent(modelId)}`,
        { method: "PUT", body: JSON.stringify({ enabled }) },
      );
      setCatalog(result);
      onNotice(m.edit_saved());
      await publishedRefresh.read();
    } catch (err) {
      fail(isApiError(err) ? err.message : m.error_update());
    } finally {
      writeLock.current = false;
      setPendingModelIds([]);
    }
  }

  function endpointSelection(model: ConnectionModel): PublicEndpointType[] {
    if (model.endpointTypes && model.endpointTypes.length > 0) {
      return model.endpointTypes;
    }
    return selectedPlugin?.advertisedEndpointTypes ?? [];
  }

  async function removeCustomModel(modelId: string): Promise<void> {
    if (!selected || writeLock.current) {
      return;
    }
    writeLock.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await api<ConnectionModelCatalog>(
        `/api/admin/connections/${selected.id}/models/${encodeURIComponent(modelId)}`,
        { method: "DELETE" },
      );
      setCatalog(result);
      onNotice(m.models_removed({ id: modelId }));
      await publishedRefresh.read();
    } catch (err) {
      fail(isApiError(err) ? err.message : m.error_remove());
    } finally {
      writeLock.current = false;
      setSaving(false);
    }
  }

  async function setSelectedEnabled(enabled: boolean): Promise<void> {
    const modelIds = selection.selectedIds;
    if (!selected || modelIds.length === 0 || writeLock.current) {
      return;
    }
    writeLock.current = true;
    setSaving(true);
    setBulkAction(enabled ? "enable" : "disable");
    setPendingModelIds(modelIds);
    setError(null);
    try {
      const result = await api<ConnectionModelCatalog>(`/api/admin/connections/${selected.id}/models`, {
        method: "PATCH",
        body: JSON.stringify({ modelIds, enabled }),
      });
      setCatalog(result);
      setSelectedModelIds(EMPTY_MODEL_SELECTION);
      onNotice(
        enabled
          ? m.models_bulk_enabled({ count: modelIds.length })
          : m.models_bulk_disabled({ count: modelIds.length }),
      );
      await publishedRefresh.read();
    } catch (err) {
      fail(isApiError(err) ? err.message : m.error_update());
    } finally {
      writeLock.current = false;
      setSaving(false);
      setBulkAction(null);
      setPendingModelIds([]);
    }
  }

  return (
    <section className="stack">
      <ModelAliasesPanel onNotice={onNotice} />
      <div className="toolbar model-toolbar">
        <label className="connection-picker">
          {m.models_connection()}
          <select
            value={selectedConnectionId ?? ""}
            onChange={(event) => onSelectConnection(event.target.value)}
            disabled={!connections?.length || inventoryLocked}
          >
            {connections?.map((connection) => (
              <option key={connection.id} value={connection.id}>
                {connection.displayLabel && connection.displayLabel !== connection.providerId
                  ? `${connection.displayLabel} · ${connection.providerId}`
                  : connection.displayLabel || connection.providerId}
                {connection.active ? m.connections_active_suffix() : ""}
              </option>
            ))}
          </select>
        </label>
        <button
          className="primary"
          type="button"
          disabled={inventoryLocked || !canSync}
          title={!selected ? m.models_need_connection() : !selected.hasCredentials ? m.models_credentials_before_sync() : !selectedPlugin?.capabilities.includes("listModels") ? m.models_no_list_title() : undefined}
          onClick={async () => {
            if (!selectedConnectionId || writeLock.current) {
              return;
            }
            writeLock.current = true;
            setBusy(true);
            setError(null);
            try {
              const result = await api<ConnectionModelCatalog>(`/api/admin/connections/${selectedConnectionId}/models/sync`, {
                method: "POST",
              });
              setCatalog(result);
              onNotice(m.count_models({ count: result.models.length }));
              await publishedRefresh.read();
            } catch (err) {
              fail(isApiError(err) ? err.message : m.error_sync());
            } finally {
              writeLock.current = false;
              setBusy(false);
            }
          }}
        >
          {busy ? m.busy_syncing() : m.action_sync()}
        </button>
      </div>
      {publishedRefresh.warning}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {connections === null ? <p className="empty">{m.connections_loading()}</p> : null}
      {connections && connections.length === 0 ? (
        <div className="empty">
          <strong>{m.connections_empty_title()}</strong>
          {m.models_need_sync_body()}
        </div>
      ) : null}
      {selected && !selected.hasCredentials ? (
        <p className="banner warn">{m.models_clear_credentials()}</p>
      ) : null}
      {selected && selected.hasCredentials && selectedPlugin && !selectedPlugin.capabilities.includes("listModels") ? (
        <p className="banner warn">{m.models_no_list()}</p>
      ) : null}
      {connections && connections.length > 0 ? (
        <div className="models-workspace">
          <section className="models-pane" aria-labelledby="model-inventory-title">
            <div className="models-pane-head">
              <div className="models-pane-title">
                <h2 id="model-inventory-title">{m.models_inventory()}</h2>
                <button type="button" disabled={!selected || !catalog || inventoryLocked} onClick={() => {
                  if (selected) {
                    onNotice(null);
                    setEditor({ connection: selected });
                  }
                }}>{m.edit_custom_model()}</button>
                <p className="meta">
                  {!catalog ? m.models_inventory_loading() : null}
                  {catalog ? (
                    catalog.syncedAt
                      ? m.models_inventory_synced({ time: formatDateTime(catalog.syncedAt), enabled: String(totals.enabled), total: String(totals.total) })
                      : m.models_inventory_never({ enabled: String(totals.enabled), total: String(totals.total) })
                  ) : null}
                  {catalog && filtering ? m.models_inventory_showing({ count: String(filtered.length) }) : null}
                </p>
              </div>
              <div className="models-pane-tools">
                <label className="model-filter">
                  {m.label_filter()}
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={m.models_filter_placeholder()}
                    type="search"
                    disabled={inventoryLocked}
                  />
                </label>
                <div className="segmented" role="group" aria-label={m.models_status()}>
                  <button type="button" disabled={inventoryLocked} aria-pressed={visibility === "all"} onClick={() => setVisibility("all")}>
                    {m.visibility_all({ count: String(totals.total) })}
                  </button>
                  <button type="button" disabled={inventoryLocked} aria-pressed={visibility === "enabled"} onClick={() => setVisibility("enabled")}>
                    {m.visibility_enabled({ count: String(totals.enabled) })}
                  </button>
                  <button type="button" disabled={inventoryLocked} aria-pressed={visibility === "disabled"} onClick={() => setVisibility("disabled")}>
                    {m.visibility_disabled({ count: String(totals.disabled) })}
                  </button>
                </div>
              </div>
            </div>
            {catalog && catalog.models.length > 0 ? (
              <div className="model-bulk-bar" role="region" aria-label={m.models_bulk_actions()}>
                <span
                  className={selection.selectedCount > 0 ? "model-selection-pill has-selection" : "model-selection-pill"}
                  aria-live="polite"
                >
                  {selection.selectedCount > 0 ? <span className="model-selection-dot" aria-hidden="true" /> : null}
                  {m.models_selected_count({ count: String(selection.selectedCount) })}
                </span>
                <div className="model-bulk-actions">
                  <button
                    className={selection.selectedCount > 0 ? "model-bulk-btn has-selection" : "model-bulk-btn"}
                    type="button"
                    disabled={selection.selectedCount === 0 || inventoryLocked}
                    onClick={() => void setSelectedEnabled(true)}
                  >
                    <span className="model-bulk-btn-label">
                      <span className="model-bulk-btn-sizer" aria-hidden="true">{m.action_enable_selected()}</span>
                      <span className="model-bulk-btn-sizer" aria-hidden="true">{m.busy_saving()}</span>
                      <span className="model-bulk-btn-text">
                        {bulkAction === "enable" ? m.busy_saving() : m.action_enable_selected()}
                      </span>
                    </span>
                  </button>
                  <button
                    className={selection.selectedCount > 0 ? "model-bulk-btn has-selection" : "model-bulk-btn"}
                    type="button"
                    disabled={selection.selectedCount === 0 || inventoryLocked}
                    onClick={() => void setSelectedEnabled(false)}
                  >
                    <span className="model-bulk-btn-label">
                      <span className="model-bulk-btn-sizer" aria-hidden="true">{m.action_disable_selected()}</span>
                      <span className="model-bulk-btn-sizer" aria-hidden="true">{m.busy_saving()}</span>
                      <span className="model-bulk-btn-text">
                        {bulkAction === "disable" ? m.busy_saving() : m.action_disable_selected()}
                      </span>
                    </span>
                  </button>
                  <button
                    className={selection.selectedCount > 0 ? "ghost model-bulk-clear is-active" : "ghost model-bulk-clear"}
                    type="button"
                    disabled={selection.selectedCount === 0 || inventoryLocked}
                    onClick={() => setSelectedModelIds(EMPTY_MODEL_SELECTION)}
                  >
                    {m.action_clear_selection()}
                  </button>
                </div>
              </div>
            ) : null}
            <div className="model-scroll">
              {!catalog ? (
                <p className="empty">{m.models_loading()}</p>
              ) : catalog.models.length === 0 ? (
                <div className="empty">
                  <strong>{m.models_empty_title()}</strong>
                  {m.models_empty_body()}
                </div>
              ) : filtered.length === 0 ? (
                <div className="empty">
                  <strong>{m.models_no_match_title()}</strong>
                  <button
                    className="ghost"
                    type="button"
                    disabled={inventoryLocked}
                    onClick={() => {
                      setQuery("");
                      setVisibility("all");
                    }}
                  >
                    {m.action_clear_filter()}
                  </button>
                </div>
              ) : (
                <table className="model-table">
                  <caption className="visually-hidden">
                    {m.models_caption({ name: selected?.displayLabel || selected?.providerId || m.models_none() })}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">
                        <div className="model-table-head">
                          <label className="model-check">
                            <input
                              ref={selectAllRef}
                              type="checkbox"
                              checked={selection.allSelected}
                              disabled={inventoryLocked || filtered.length === 0}
                              aria-label={m.models_select_all_shown()}
                              onChange={() => {
                                setSelectedModelIds((current) => toggleAllVisibleSelection(current, visibleModelIds));
                              }}
                            />
                          </label>
                          <span>{m.label_model()}</span>
                        </div>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((model) => {
                      const isSelected = selectedIdSet.has(model.id);
                      const rowClass = [model.enabled ? "is-enabled" : "", isSelected ? "is-selected" : ""]
                        .filter(Boolean)
                        .join(" ") || undefined;
                      return (
                        <tr key={model.id} className={rowClass}>
                          <td>
                            <div className="model-line">
                              <label className="model-check">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  disabled={inventoryLocked}
                                  aria-label={m.models_select({ name: model.name })}
                                  onChange={() => {
                                    setSelectedModelIds((current) => toggleModelSelection(current, model.id));
                                  }}
                                />
                              </label>
                              <div className="model-row-main">
                                <span className="model-name">
                                  <span className={model.name === model.id ? "model-id" : undefined}>{model.name}</span>
                                  {model.name !== model.id ? <code>{model.id}</code> : null}
                                  <span className={`badge ${model.enabled ? "ok" : "neutral"}`}>{model.enabled ? m.edit_model_enabled() : m.status_disabled()}</span>
                                  {model.custom ? <span className="badge">{m.status_custom()}</span> : null}
                                </span>
                                <span className="model-input-summary" aria-label={m.models_input_for({ name: model.name })}>
                                  <InputModalitySummary modalities={model.inputModalities ?? ["text"]} />
                                  {model.inputModalities == null ? <span className="meta">{m.models_input_default()}</span> : null}
                                </span>
                                {model.custom || (model.endpointTypes && model.endpointTypes.length > 0) ? (
                                  <span className="model-endpoint-summary">
                                    <EndpointSummary types={endpointSelection(model)} />
                                    {model.endpointTypes == null ? <span className="meta">{m.status_inherited()}</span> : null}
                                  </span>
                                ) : null}
                                <span className="model-actions">
                                  <button type="button" disabled={inventoryLocked}
                                    aria-label={model.enabled ? m.models_disable({ name: model.name }) : m.models_enable({ name: model.name })}
                                    onClick={() => void setModelEnabled(model.id, !model.enabled)}
                                  >{model.enabled ? m.action_disable() : m.action_enable()}</button>
                                  <button type="button" disabled={inventoryLocked} onClick={() => {
                                    if (selected) {
                                      onNotice(null);
                                      setEditor({ connection: selected, model });
                                    }
                                  }}>{m.edit_model()}</button>
                                  {model.custom ? (
                                    <button
                                      className="danger"
                                      type="button"
                                      disabled={inventoryLocked}
                                      onClick={() => setConfirmModel(model)}
                                    >
                                      {m.action_remove()}
                                    </button>
                                  ) : null}
                                </span>
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>
          <section className="models-pane" aria-labelledby="published-models-title">
            <div className="models-pane-head">
              <div className="models-pane-title">
                <h2 id="published-models-title">{m.models_published()}</h2>
                <p className="meta">
                  {published === null
                    ? m.models_published_loading()
                    : published.length === 0
                      ? m.models_published_empty()
                      : m.count_public_ids({ count: published.length })}
                  {published?.some((model) => model.providers.length > 1)
                    ? m.models_published_default()
                    : ""}
                </p>
              </div>
            </div>
            <div className="model-scroll">
              {published === null ? (
                <p className="empty">{m.models_published_loading_rows()}</p>
              ) : published.length === 0 ? (
                <div className="empty">
                  <strong>{m.models_published_empty_title()}</strong>
                  {m.models_published_empty_body()}
                </div>
              ) : published.map((model) => (
                <article className="published-row" key={model.publicId}>
                  <div className="published-row-main">
                    <code>{model.publicId}</code>
                    <span className="meta">
                      {model.providers.length === 1 ? model.providers[0]?.providerId : model.ownedBy}
                    </span>
                  </div>
                  <div className="published-input-row">
                    <InputModalitySummary modalities={model.inputModalities} />
                    {model.inputModalitiesOverridden ? <span className="badge">{m.models_input_overridden()}</span> : null}
                    <span className="row-actions">
                      <button
                        type="button"
                        disabled={inventoryLocked || publishedRefresh.reading || publishedRefresh.stale}
                        onClick={() => {
                          onNotice(null);
                          setInputEditor(model);
                        }}
                      >
                        {m.models_input_edit()}
                      </button>
                      {model.inputModalitiesOverridden ? (
                        <button
                          type="button"
                          disabled={inventoryLocked || publishedRefresh.reading || publishedRefresh.stale}
                          onClick={() => {
                            onNotice(null);
                            setInputReset(model);
                          }}
                        >
                          {m.models_input_reset()}
                        </button>
                      ) : null}
                    </span>
                  </div>
                  {model.providers.length > 1 ? (
                    <div className="published-providers">
                      {model.providers.map((provider, index) => (
                        <div className="published-provider" key={provider.providerId}>
                          <code>{provider.providerId}/{model.publicId}</code>
                          <span className="meta">
                            {provider.connections.map((connection) => connection.displayLabel).join(", ")}
                          </span>
                          <div className="row-actions">
                            <button
                              type="button"
                              disabled={inventoryLocked || publishedRefresh.reading || publishedRefresh.stale || index === 0}
                              onClick={() => void movePublishedProvider(model, index, -1)}
                            >
                              {m.models_up()}
                            </button>
                            <button
                              type="button"
                              disabled={inventoryLocked || publishedRefresh.reading || publishedRefresh.stale || index === model.providers.length - 1}
                              onClick={() => void movePublishedProvider(model, index, 1)}
                            >
                              {m.models_down()}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        </div>
      ) : null}
      {editor ? editor.model ? (
        <EndpointEditor
          title={m.edit_model()}
          target={`${editor.model.name} · ${editor.connection.displayLabel || editor.connection.providerId}`}
          initial={endpointSelection(editor.model)}
          requireEndpoint
          resetLabel={m.models_endpoints_reset()}
          onCancel={() => setEditor(null)}
          onSave={async (endpointTypes) => {
            const result = await api<ConnectionModelCatalog>(
              `/api/admin/connections/${editor.connection.id}/models/${encodeURIComponent(editor.model!.id)}/endpoints`,
              { method: "PUT", body: JSON.stringify({ endpointTypes }) },
            );
            setCatalog(result);
            onNotice(m.edit_saved());
            void publishedRefresh.read();
          }}
          onReset={!editor.model.custom && editor.model.endpointTypes && editor.model.endpointTypes.length > 0 ? async () => {
            const result = await api<ConnectionModelCatalog>(
              `/api/admin/connections/${editor.connection.id}/models/${encodeURIComponent(editor.model!.id)}/endpoints`,
              { method: "DELETE" },
            );
            setCatalog(result);
            onNotice(m.models_endpoints_reset_done());
            void publishedRefresh.read();
          } : undefined}
        />
      ) : <CustomModelEditor connection={editor.connection} onCancel={() => setEditor(null)} onSaved={(result, id) => {
        setCatalog(result);
        onNotice(m.models_add_failed_id({ id }));
        void publishedRefresh.read();
      }} /> : null}
      {confirmModel ? (
        <ConfirmDialog
          title={m.models_remove_title({ name: confirmModel.name })}
          body={m.models_remove_body()}
          confirmLabel={m.action_remove()}
          busy={saving}
          onCancel={() => {
            if (!saving) setConfirmModel(null);
          }}
          onConfirm={async () => {
            await removeCustomModel(confirmModel.id);
            setConfirmModel(null);
          }}
        />
      ) : null}
      {inputEditor ? (
        <InputModalityEditor
          title={m.edit_input_modalities()}
          target={inputEditor.publicId}
          initial={inputEditor.inputModalities}
          onCancel={() => setInputEditor(null)}
          onSave={async (inputModalities) => {
            await savePublishedInput(inputEditor, inputModalities);
          }}
        />
      ) : null}
      {inputReset ? (
        <ConfirmDialog
          title={m.models_input_reset_title({ id: inputReset.publicId })}
          body={m.models_input_reset_body()}
          confirmLabel={m.models_input_reset()}
          busy={inputBusy}
          onCancel={() => {
            if (!inputBusy) setInputReset(null);
          }}
          onConfirm={() => resetPublishedInput(inputReset)}
        />
      ) : null}
    </section>
  );
}

function CustomModelEditor({ connection, onCancel, onSaved }: {
  connection: Connection;
  onCancel: () => void;
  onSaved: (catalog: ConnectionModelCatalog, id: string) => void;
}) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [types, setTypes] = useState<PublicEndpointType[]>([]);
  const [modalities, setModalities] = useState<ModelInputModality[]>(["text"]);
  return (
    <EditDialog
      title={m.edit_custom_model()}
      target={connection.displayLabel || connection.providerId}
      submitLabel={m.action_add()}
      disabled={!id.trim() || !types.length || !modalities.length}
      errorLabel={m.error_add}
      onCancel={onCancel}
      onSave={async () => {
        const modelId = id.trim();
        const result = await api<ConnectionModelCatalog>(`/api/admin/connections/${connection.id}/models`, {
          method: "POST",
          body: JSON.stringify({
            id: modelId,
            name: name.trim() || undefined,
            endpointTypes: types,
            inputModalities: modalities,
          }),
        });
        onSaved(result, modelId);
      }}
    >
      <label>{m.label_model_id()}<input value={id} onChange={(event) => setId(event.target.value)} placeholder={m.models_custom_placeholder()} autoComplete="off" required /></label>
      <label>{m.label_name()}<input value={name} onChange={(event) => setName(event.target.value)} placeholder={m.models_optional()} autoComplete="off" /></label>
      <EndpointFields types={types} onChange={setTypes} />
      <InputModalityFields modalities={modalities} onChange={setModalities} />
    </EditDialog>
  );
}

function LogsPage() {
  const [logs, setLogs] = useState<OperationLog[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ logs: OperationLog[] }>("/api/admin/logs")
      .then((result) => setLogs(result.logs))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_logs()));
  }, []);

  return (
    <section className="stack">
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {logs === null ? <p className="empty">{m.logs_loading()}</p> : null}
      {logs && logs.length === 0 ? (
        <div className="empty">
          <strong>{m.logs_empty_title()}</strong>
          {m.logs_empty_body()}
        </div>
      ) : null}
      {logs && logs.length > 0 ? (
        <div className="log-list">
          {logs.map((log) => (
            <article className="log-row" key={log.id}>
              <time dateTime={log.createdAt}>{formatDateTime(log.createdAt)}</time>
              <div className="resource-main">
                <div className="resource-title-row">
                  <h2>{logActionLabel(log.action)}</h2>
                  <StatusBadge tone={log.status === "success" ? "ok" : "error"}>{log.status === "success" ? m.status_success() : m.status_failure()}</StatusBadge>
                  {log.restartRequired ? <StatusBadge tone="warn">{m.status_not_applied()}</StatusBadge> : null}
                </div>
                <dl className="meta-list">
                  {log.name ? <div><dt>{m.logs_plugin()}</dt><dd>{log.name}</dd></div> : null}
                  {log.source ? <div><dt>{m.label_source()}</dt><dd>{log.source}</dd></div> : null}
                </dl>
                <div className="meta">{log.message}</div>
              </div>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}
