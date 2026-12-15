import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, isApiError, type GatewayUser, type LedgerEntry } from "./api";
import { ConfirmDialog, useDialogDismiss } from "./dialog";
import { EditDialog, useRefreshAfterWrite } from "./edit-dialog";
import { formatDateTime } from "./format";
import { PageActions } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { type NoticeFn } from "./toast";

export function UsersPage({ onNotice }: { onNotice: NoticeFn }) {
  const [users, setUsers] = useState<GatewayUser[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const managed = users?.find((user) => user.id === openId) ?? null;

  useEffect(() => {
    api<{ users: GatewayUser[] }>("/api/admin/users")
      .then((result) => setUsers(result.users))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_users()));
  }, []);

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" disabled={!users} onClick={() => {
          onNotice(null);
          setCreating(true);
        }}>{m.action_create_customer()}</button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {users === null && !error ? <p className="empty">{m.users_loading()}</p> : null}
      {users && users.length === 0 ? (
        <div className="empty">
          <strong>{m.users_empty_title()}</strong>
          {m.users_empty_body()}
        </div>
      ) : null}
      {users && users.length > 0 ? (
        <div className="resource-list">
          {users.map((user) => (
            <article className="resource" key={user.id}>
              <div className="resource-main">
                <div className="resource-title-row">
                  <h2>{user.email}</h2>
                  <span className={`badge ${user.status === "active" ? "ok" : "warn"}`}>
                    {user.status === "active" ? m.status_active() : m.status_disabled()}
                  </span>
                </div>
                <div className="meta">{user.name} · {m.users_balance({ amount: user.balanceUsd })}</div>
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  aria-expanded={openId === user.id}
                  onClick={() => setOpenId(user.id)}
                >
                  {m.action_manage()}
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : null}
      {managed ? (
        <UserDialog
          user={managed}
          onNotice={onNotice}
          onClose={() => setOpenId(null)}
          onUser={(next) => setUsers((current) => current?.map((row) => row.id === next.id ? next : row) ?? null)}
        />
      ) : null}
      {creating ? (
        <CreateUser
          onCancel={() => setCreating(false)}
          onSaved={(user) => {
            setUsers((current) => [user, ...(current ?? [])]);
            onNotice(m.users_created());
          }}
        />
      ) : null}
    </section>
  );
}

function UserDialog({ user, onClose, onNotice, onUser }: {
  user: GatewayUser;
  onClose: () => void;
  onNotice: NoticeFn;
  onUser: (user: GatewayUser) => void;
}) {
  const titleId = useId();
  const panelRef = useDialogDismiss<HTMLDivElement>(onClose);
  return (
    <div
      className="dialog-backdrop detail-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={panelRef} className="dialog detail-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="detail-header">
          <h2 id={titleId}>{user.email}</h2>
          <button type="button" className="ghost" onClick={onClose}>{m.action_close()}</button>
        </div>
        <div className="detail-body">
          <UserDetails
            user={user}
            onNotice={onNotice}
            onUser={onUser}
          />
        </div>
      </div>
    </div>
  );
}

function CreateUser({ onSaved, onCancel }: { onSaved: (user: GatewayUser) => void; onCancel: () => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  return (
    <EditDialog
      title={m.users_create_title()}
      description={<ParaglideMessage message={m.users_create_hint} markup={{ link: ({ children }) => <a href="/portal">{children}</a> }} />}
      submitLabel={m.action_create_customer()}
      errorLabel={m.error_create}
      onCancel={onCancel}
      onSave={async () => {
        const result = await api<{ user: GatewayUser }>("/api/admin/users", {
          method: "POST",
          body: JSON.stringify({ email, name, password }),
        });
        onSaved(result.user);
      }}
    >
      <label>{m.label_email()}<input type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
      <label>{m.label_name()}<input value={name} onChange={(event) => setName(event.target.value)} required /></label>
      <label>
        {m.label_password()}
        <input type="password" autoComplete="new-password" minLength={8} value={password} onChange={(event) => setPassword(event.target.value)} required />
      </label>
    </EditDialog>
  );
}

type ChannelGrant = {
  channelIds: string[];
  channels: Array<{ id: string; name: string; ratio: string }>;
};

function UserDetails({ user, onUser, onNotice }: {
  user: GatewayUser;
  onUser: (user: GatewayUser) => void;
  onNotice: NoticeFn;
}) {
  const [access, setAccess] = useState<ChannelGrant | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [ledger, setLedger] = useState<LedgerEntry[] | null>(null);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [op, setOp] = useState<"password" | "balance" | "access" | "status" | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const ledgerRevision = useRef(0);
  const path = `/api/admin/users/${user.id}`;
  const statusLabel = user.status === "active" ? m.action_disable() : m.action_enable();
  const postGrantLedger = useRefreshAfterWrite(loadLedger);

  useEffect(() => {
    api<ChannelGrant>(`${path}/channels`)
      .then(setAccess)
      .catch((err) => setAccessError(isApiError(err) ? err.message : m.error_load_channels()));
  }, [path]);

  async function loadLedger() {
    const revision = ++ledgerRevision.current;
    setLedgerLoading(true);
    setError(null);
    try {
      const result = await api<{ ledger: LedgerEntry[] }>(`${path}/ledger`);
      if (revision === ledgerRevision.current) {
        setLedger(result.ledger);
        postGrantLedger.applied();
      }
    } catch (err) {
      if (revision === ledgerRevision.current) throw err;
    } finally {
      if (revision === ledgerRevision.current) setLedgerLoading(false);
    }
  }

  function toggleLedger() {
    setLedgerOpen(!ledgerOpen);
    if (ledgerOpen) {
      ++ledgerRevision.current;
      setLedger(null);
      setLedgerLoading(false);
      return;
    }
    void loadLedger().catch((err) => setError(isApiError(err) ? err.message : m.error_load_users()));
  }

  function open(next: NonNullable<typeof op>) {
    onNotice(null);
    setFeedback(null);
    setOp(next);
  }

  function notify(message: string, tone: "ok" | "error" = "ok") {
    if (tone === "error") {
      setError(message);
      setFeedback(null);
    } else {
      setError(null);
      setFeedback(message);
    }
    onNotice(message, tone);
  }

  return (
    <div className="stack user-editor">
      <div className="row-actions">
        <button type="button" onClick={() => open("balance")}>{m.edit_users_balance()}</button>
        <button type="button" onClick={() => open("password")}>{m.action_reset_password()}</button>
        <button type="button" onClick={() => open("status")}>{statusLabel}</button>
        <button type="button" aria-expanded={ledgerOpen} onClick={() => void toggleLedger()}>{m.users_ledger()}</button>
      </div>
      {feedback ? <p className="status ok" role="status">{feedback}</p> : null}
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <section className="stack">
        <div className="resource-section-heading">
          <h3>{m.users_channels_title()}</h3>
          <button type="button" disabled={!access} onClick={() => open("access")}>{m.edit_users_access()}</button>
        </div>
        {accessError ? <p className="banner error" role="alert">{accessError}</p> : null}
        {!access && !accessError ? <p className="meta">{m.users_channels_loading()}</p> : null}
        {access && access.channels.length === 0 ? <p className="meta">{m.users_channels_empty()}</p> : null}
        {access && access.channels.length > 0 && access.channelIds.length === 0 ? <p className="meta">{m.edit_users_access_none()}</p> : null}
        {access && access.channelIds.length > 0 ? (
          <div className="row-actions">
            {access.channels.filter((channel) => access.channelIds.includes(channel.id)).map((channel) => (
              <span className="badge neutral" key={channel.id}>{channel.name} · {channel.ratio}x</span>
            ))}
          </div>
        ) : null}
      </section>
      {ledgerOpen ? (
        <div className="stack">
          <p className="meta">{m.users_ledger_hint()}</p>
          {postGrantLedger.warning}
          {ledgerLoading && !ledger ? <p className="meta">{m.busy_loading()}</p> : null}
          {ledger?.length === 0 ? <p className="meta">{m.users_ledger_empty()}</p> : null}
          {ledger && ledger.length > 0 ? (
            <div className="ledger-scroll">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>{m.label_when()}</th>
                    <th>{m.label_balance()}</th>
                    <th>{m.label_note()}</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((entry) => (
                    <tr key={entry.id}>
                      <td>{formatDateTime(entry.createdAt)}</td>
                      <td>{entry.deltaUsd} → {entry.balanceAfterUsd}</td>
                      <td>{entry.reason}{entry.note ? ` · ${entry.note}` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
      {op === "password" ? (
        <ResetPassword user={user.email} onCancel={() => setOp(null)} onSave={async (password) => {
          const result = await api<{ user: GatewayUser }>(path, { method: "PATCH", body: JSON.stringify({ password }) });
          onUser(result.user);
          notify(m.users_password_reset());
        }} />
      ) : null}
      {op === "balance" ? (
        <AdjustBalance user={user.email} onCancel={() => setOp(null)} onSave={async (usd, note) => {
          const result = await api<{ user: GatewayUser; entry: LedgerEntry }>(`${path}/balance`, {
            method: "POST", body: JSON.stringify({ usd, note }),
          });
          onUser(result.user);
          notify(m.users_balance_updated());
          if (ledgerOpen) {
            if (ledger) {
              ++ledgerRevision.current;
              setLedgerLoading(false);
              setLedger((current) => current ? [result.entry, ...current.filter((entry) => entry.id !== result.entry.id)].slice(0, 50) : null);
            } else {
              // Supersede any read started before the grant, without retrying the grant itself.
              void postGrantLedger.read();
            }
          }
        }} />
      ) : null}
      {op === "access" && access ? (
        <EditChannelAccess access={access} user={user.email} onCancel={() => setOp(null)} onSave={async (channelIds) => {
          const result = await api<ChannelGrant>(`${path}/channels`, { method: "PUT", body: JSON.stringify({ channelIds }) });
          setAccess(result);
          notify(result.channelIds.length === 0 ? m.users_access_none() : m.users_access_saved());
        }} />
      ) : null}
      {op === "status" ? (
        <ConfirmDialog title={statusLabel} body={user.email} confirmLabel={statusLabel} busy={statusBusy} onCancel={() => setOp(null)} onConfirm={async () => {
          setStatusBusy(true);
          setError(null);
          try {
            const result = await api<{ user: GatewayUser }>(path, {
              method: "PATCH", body: JSON.stringify({ status: user.status === "active" ? "disabled" : "active" }),
            });
            onUser(result.user);
            notify(result.user.status === "active" ? m.users_enabled() : m.users_disabled());
          } catch (err) {
            notify(isApiError(err) ? err.message : m.error_update(), "error");
          } finally {
            setStatusBusy(false);
            setOp(null);
          }
        }} />
      ) : null}
    </div>
  );
}

function ResetPassword({ user, onCancel, onSave }: {
  user: string;
  onCancel: () => void;
  onSave: (password: string) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  return (
    <EditDialog title={m.action_reset_password()} target={user} description={m.users_admin_password_help()} submitLabel={m.action_reset_password()} errorLabel={m.error_update} onCancel={onCancel} onSave={() => onSave(password)}>
      <label>
        {m.label_reset_password()}
        <input type="password" autoComplete="new-password" minLength={8} value={password} onChange={(event) => setPassword(event.target.value)} required />
      </label>
    </EditDialog>
  );
}

function AdjustBalance({ user, onCancel, onSave }: {
  user: string;
  onCancel: () => void;
  onSave: (usd: string, note?: string) => Promise<void>;
}) {
  const [delta, setDelta] = useState("");
  const [note, setNote] = useState("");
  return (
    <EditDialog title={m.edit_users_balance()} target={user} submitLabel={m.action_apply_dollars()} disabled={!delta.trim()} errorLabel={m.error_update} onCancel={onCancel} onSave={() => onSave(delta.trim(), note.trim() || undefined)}>
      <label>
        {m.users_delta()}
        <input inputMode="decimal" value={delta} onChange={(event) => setDelta(event.target.value)} placeholder={m.users_delta_placeholder()} required />
      </label>
      <label>{m.label_note()}<input value={note} onChange={(event) => setNote(event.target.value)} maxLength={200} /></label>
    </EditDialog>
  );
}

function EditChannelAccess({ access, user, onCancel, onSave }: {
  access: ChannelGrant;
  user: string;
  onCancel: () => void;
  onSave: (channelIds: string[]) => Promise<void>;
}) {
  const [checked, setChecked] = useState(access.channelIds);
  return (
    <EditDialog title={m.edit_users_access()} target={user} description={m.users_access_hint()} submitLabel={m.action_save_channels()} errorLabel={m.error_save} onCancel={onCancel} onSave={() => onSave(checked)}>
      {access.channels.length === 0 ? <p className="meta">{m.users_channels_empty()}</p> : null}
      <div className="protocol-toggles">
        {access.channels.map((channel) => (
          <label className="toggle" key={channel.id}>
            <input type="checkbox" checked={checked.includes(channel.id)} onChange={(event) => {
              setChecked((current) => event.target.checked ? [...current, channel.id] : current.filter((id) => id !== channel.id));
            }} />
            {channel.name} · {channel.ratio}x
          </label>
        ))}
      </div>
    </EditDialog>
  );
}
