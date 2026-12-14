import { useEffect, useState } from "react";
import { api, isApiError } from "./api";
import { ConfirmDialog } from "./dialog";
import { EditDialog } from "./edit-dialog";
import { m } from "./paraglide/messages.js";
import { actionFailure, type NoticeFn } from "./toast";

type ModelAlias = {
  alias: string;
  target: string;
  createdAt: string;
  updatedAt: string;
};

const aliasesPath = "/api/admin/model-aliases";

function aliasPath(alias: string): string {
  return `${aliasesPath}?${new URLSearchParams({ alias })}`;
}

export function ModelAliasesPanel({ onNotice }: { onNotice: NoticeFn }) {
  const [aliases, setAliases] = useState<ModelAlias[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ row?: ModelAlias } | null>(null);
  const [confirm, setConfirm] = useState<ModelAlias | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    api<{ aliases: ModelAlias[] }>(aliasesPath)
      .then((result) => setAliases(result.aliases))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_aliases()));
  }, []);

  function openEditor(row?: ModelAlias) {
    onNotice(null);
    setEditor({ row });
  }

  return (
    <section className="stack" aria-labelledby="model-aliases-title">
      <div className="resource-section-heading">
        <h2 id="model-aliases-title">{m.aliases_title()}</h2>
        <button type="button" disabled={!aliases} onClick={() => openEditor()}>{m.aliases_add()}</button>
      </div>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {aliases === null && !error ? <p className="meta">{m.aliases_loading()}</p> : null}
      {aliases && aliases.length === 0 ? <p className="meta">{m.aliases_empty()}</p> : null}
      {aliases && aliases.length > 0 ? (
        <div className="resource-list alias-scroll">
          {aliases.map((row) => (
        <article className="resource" key={row.alias}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2><code>{row.alias}</code></h2>
              <span className="meta" aria-hidden="true">→</span>
              <span className="badge">{row.target}</span>
            </div>
          </div>
          <div className="row-actions">
            <button type="button" onClick={() => openEditor(row)}>
              {m.action_edit()}
            </button>
            <button className="danger" type="button" onClick={() => setConfirm(row)}>
              {m.action_delete()}
            </button>
          </div>
        </article>
          ))}
        </div>
      ) : null}
      {editor ? (
        <AliasEditor
          row={editor.row}
          onCancel={() => setEditor(null)}
          onSaved={(alias) => {
            setAliases((current) => current?.some((row) => row.alias === alias.alias)
              ? current.map((row) => row.alias === alias.alias ? alias : row)
              : [...(current ?? []), alias].sort((a, b) => a.alias.localeCompare(b.alias)));
            onNotice(m.aliases_saved());
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={m.aliases_delete_title({ alias: confirm.alias })}
          body={m.aliases_delete_body()}
          confirmLabel={m.action_delete()}
          busy={confirmBusy}
          onCancel={() => {
            if (!confirmBusy) setConfirm(null);
          }}
          onConfirm={async () => {
            setConfirmBusy(true);
            setError(null);
            onNotice(null);
            try {
              await api(aliasPath(confirm.alias), { method: "DELETE" });
              setAliases((current) => current?.filter((row) => row.alias !== confirm.alias) ?? null);
              onNotice(m.aliases_deleted());
            } catch (err) {
              actionFailure(aliases !== null, onNotice, setError, isApiError(err) ? err.message : m.error_delete());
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

function AliasEditor({ row, onSaved, onCancel }: {
  row?: ModelAlias;
  onSaved: (alias: ModelAlias) => void;
  onCancel: () => void;
}) {
  const [alias, setAlias] = useState(row?.alias ?? "");
  const [target, setTarget] = useState(row?.target ?? "");
  return (
    <EditDialog
      title={row ? m.aliases_edit() : m.aliases_add()}
      target={row?.alias}
      description={m.aliases_hint()}
      submitLabel={row ? m.action_save() : m.aliases_add()}
      disabled={!alias.trim() || !target.trim()}
      errorLabel={m.error_save}
      onCancel={onCancel}
      onSave={async () => {
        const result = await api<{ alias: ModelAlias }>(aliasPath(alias.trim()), {
          method: "PUT",
          body: JSON.stringify({ target: target.trim() }),
        });
        onSaved(result.alias);
      }}
    >
      {row ? null : (
        <label>
          {m.aliases_alias()}
          <input value={alias} onChange={(event) => setAlias(event.target.value)} placeholder={m.aliases_alias_placeholder()} autoComplete="off" required />
        </label>
      )}
      <label>
        {m.aliases_target()}
        <input value={target} onChange={(event) => setTarget(event.target.value)} placeholder={m.aliases_target_placeholder()} autoComplete="off" required />
      </label>
    </EditDialog>
  );
}
