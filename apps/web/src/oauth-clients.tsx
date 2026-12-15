import { useEffect, useState } from "react";
import { api, isApiError } from "./api";
import { ConfirmDialog } from "./dialog";
import { EditDialog, Modal } from "./edit-dialog";
import { PageActions } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { actionFailure, type NoticeFn } from "./toast";

const SERVICE_SCOPES = ["users:read", "channels:read", "keys:write", "usage:read"] as const;

type OAuthClientView = {
  id: string;
  name: string;
  redirectUris: string[];
  scopes: string[];
  firstParty: boolean;
  allowHttpRedirects: boolean;
  createdAt: string;
};

type SecretNotice = { name: string; secret: string };

export function OAuthClientsPage({ onNotice }: { onNotice: NoticeFn }) {
  const [clients, setClients] = useState<OAuthClientView[] | null>(null);
  const [editor, setEditor] = useState<{ client?: OAuthClientView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<SecretNotice | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "rotate" | "delete"; client: OAuthClientView } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    api<{ clients: OAuthClientView[] }>("/api/admin/oauth-clients")
      .then((result) => setClients(result.clients))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_oauth_clients()));
  }, []);

  function showClient(client: OAuthClientView) {
    setClients((current) => current?.some((row) => row.id === client.id)
      ? current.map((row) => row.id === client.id ? client : row)
      : [client, ...(current ?? [])]);
  }

  function openEditor(client?: OAuthClientView) {
    onNotice(null);
    setEditor({ client });
  }

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" disabled={!clients} onClick={() => openEditor()}>{m.oauth_action_create()}</button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {clients === null && !error ? <p className="meta">{m.oauth_clients_loading()}</p> : null}
      {clients && clients.length === 0 ? <p className="meta">{m.oauth_clients_empty()}</p> : null}
      {clients && clients.length > 0 ? <div className="resource-list">{clients.map((client) => (
        <article className="resource" key={client.id}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{client.name}</h2>
              {client.allowHttpRedirects ? <span className="badge warn">HTTP</span> : null}
            </div>
            <p className="meta">{m.oauth_client_id()}: <code>{client.id}</code></p>
            <p className="meta clamp-1" title={client.redirectUris.join("\n")}>
              {client.redirectUris.length === 0 ? "—" : client.redirectUris.length === 1 ? client.redirectUris[0] : `${client.redirectUris[0]} +${client.redirectUris.length - 1}`}
            </p>
            <p className="meta clamp-1" title={client.scopes.join(" ")}>{client.scopes.join(" ") || "—"}</p>
          </div>
          <div className="row-actions">
            <button type="button" onClick={() => openEditor(client)}>{m.action_edit()}</button>
            <button type="button" onClick={() => setConfirm({ kind: "rotate", client })}>{m.oauth_action_rotate()}</button>
            <button className="danger" type="button" onClick={() => setConfirm({ kind: "delete", client })}>{m.action_delete()}</button>
          </div>
        </article>
      ))}</div> : null}
      {editor ? (
        <OAuthClientEditor
          client={editor.client}
          onCancel={() => setEditor(null)}
          onSaved={(client, value) => {
            showClient(client);
            if (value) setSecret({ name: client.name, secret: value });
            onNotice(value ? m.oauth_created() : m.oauth_saved());
          }}
        />
      ) : null}
      {secret && !editor && !confirm ? <OAuthSecret notice={secret} onClose={() => setSecret(null)} /> : null}
      {confirm ? (
        <ConfirmDialog
          title={confirm.kind === "rotate" ? m.oauth_rotate_title({ name: confirm.client.name }) : m.oauth_delete_title({ name: confirm.client.name })}
          body={confirm.kind === "rotate" ? m.oauth_rotate_body() : m.oauth_delete_body()}
          confirmLabel={confirm.kind === "rotate" ? m.oauth_action_rotate() : m.action_delete()}
          busy={confirmBusy}
          onCancel={() => {
            if (!confirmBusy) setConfirm(null);
          }}
          onConfirm={async () => {
            setConfirmBusy(true);
            setError(null);
            onNotice(null);
            try {
              if (confirm.kind === "rotate") {
                const rotated = await api<{ client: OAuthClientView; secret: string }>(
                  `/api/admin/oauth-clients/${confirm.client.id}/rotate-secret`,
                  { method: "POST" },
                );
                showClient(rotated.client);
                setSecret({ name: rotated.client.name, secret: rotated.secret });
                onNotice(m.oauth_rotated());
              } else {
                await api(`/api/admin/oauth-clients/${confirm.client.id}`, { method: "DELETE" });
                setClients((current) => current?.filter((row) => row.id !== confirm.client.id) ?? null);
                onNotice(m.oauth_deleted());
              }
            } catch (err) {
              actionFailure(clients !== null, onNotice, setError, isApiError(err) ? err.message : m.error_save());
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

function OAuthClientEditor({ client, onSaved, onCancel }: {
  client?: OAuthClientView;
  onSaved: (client: OAuthClientView, secret?: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(client?.name ?? "");
  const [redirects, setRedirects] = useState(client?.redirectUris.join("\n") ?? "");
  const [scopes, setScopes] = useState(client?.scopes ?? []);
  const [allowHttp, setAllowHttp] = useState(client?.allowHttpRedirects ?? false);

  return (
    <EditDialog
      title={client ? m.oauth_clients_edit() : m.oauth_clients_create()}
      target={client ? `${client.name} · ${client.id}` : undefined}
      submitLabel={client ? m.action_save() : m.oauth_action_create()}
      disabled={!name.trim()}
      errorLabel={m.error_save}
      onCancel={onCancel}
      onSave={async () => {
        const body = JSON.stringify({
          name,
          redirectUris: redirects.split("\n").map((line) => line.trim()).filter(Boolean),
          scopes,
          allowHttpRedirects: allowHttp,
        });
        if (client) {
          const result = await api<{ client: OAuthClientView }>(`/api/admin/oauth-clients/${client.id}`, { method: "PATCH", body });
          onSaved(result.client);
        } else {
          const result = await api<{ client: OAuthClientView; secret: string }>("/api/admin/oauth-clients", { method: "POST", body });
          onSaved(result.client, result.secret);
        }
      }}
    >
      <label>{m.label_name()}<input value={name} onChange={(event) => setName(event.target.value)} required /></label>
      <label>
        {m.oauth_field_redirects()}
        <textarea value={redirects} onChange={(event) => setRedirects(event.target.value)} spellCheck={false} />
      </label>
      <p className="meta">{m.oauth_field_redirects_hint()}</p>
      <div className="protocol-toggles">
        {SERVICE_SCOPES.map((scope) => (
          <label className="toggle" key={scope}>
            <input
              type="checkbox"
              checked={scopes.includes(scope)}
              onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))}
            />
            <span>{scope}</span>
          </label>
        ))}
      </div>
      <label className="toggle">
        <input type="checkbox" checked={allowHttp} onChange={(event) => setAllowHttp(event.target.checked)} />
        <span>{m.oauth_allow_http()}</span>
      </label>
      {allowHttp ? <p className="banner warn">{m.oauth_allow_http_warning()}</p> : null}
    </EditDialog>
  );
}

function OAuthSecret({ notice, onClose }: { notice: SecretNotice; onClose: () => void }) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  return (
    <Modal title={notice.name} onCancel={onClose}>
      <p>{m.oauth_secret_once({ name: notice.name })}</p>
      <code>{notice.secret}</code>
      {copyStatus ? <p role="status">{copyStatus}</p> : null}
      <div className="row-actions">
        <button className="primary" type="button" onClick={() => {
          void navigator.clipboard.writeText(notice.secret).then(() => setCopyStatus(m.portal_copied()), () => setCopyStatus(m.error_copy()));
        }}>{m.action_copy()}</button>
        <button type="button" onClick={onClose}>{m.action_close()}</button>
      </div>
    </Modal>
  );
}
