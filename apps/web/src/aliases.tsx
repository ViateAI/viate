import { useEffect, useState } from "react";
import { api, isApiError } from "./api";
import { ConfirmDialog } from "./dialog";
import { m } from "./paraglide/messages.js";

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

export function ModelAliasesPanel({ onNotice }: { onNotice: (value: string | null) => void }) {
  const [aliases, setAliases] = useState<ModelAlias[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [alias, setAlias] = useState("");
  const [target, setTarget] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ModelAlias | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  async function refresh() {
    const result = await api<{ aliases: ModelAlias[] }>(aliasesPath);
    setAliases(result.aliases);
  }

  useEffect(() => {
    refresh().catch((err) => setError(isApiError(err) ? err.message : m.error_load_aliases()));
  }, []);

  function reset() {
    setEditing(null);
    setAlias("");
    setTarget("");
  }

  return (
    <section className="stack" aria-labelledby="model-aliases-title">
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      <form
        className="panel form"
        onSubmit={async (event) => {
          event.preventDefault();
          const name = editing ?? alias.trim();
          const dest = target.trim();
          if (!name || !dest || busy) {
            return;
          }
          setBusy(true);
          setError(null);
          onNotice(null);
          try {
            await api(aliasPath(name), {
              method: "PUT",
              body: JSON.stringify({ target: dest }),
            });
            reset();
            await refresh();
            onNotice(m.aliases_saved());
          } catch (err) {
            setError(isApiError(err) ? err.message : m.error_save());
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="panel-header">
          <h2 id="model-aliases-title">{editing ? m.aliases_edit() : m.aliases_title()}</h2>
          <p className="meta">{m.aliases_hint()}</p>
        </div>
        <label>
          {m.aliases_alias()}
          <input
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
            placeholder={m.aliases_alias_placeholder()}
            autoComplete="off"
            disabled={busy || editing !== null}
            required
          />
        </label>
        <label>
          {m.aliases_target()}
          <input
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            placeholder={m.aliases_target_placeholder()}
            autoComplete="off"
            disabled={busy}
            required
          />
        </label>
        <div className="row-actions">
          <button className="primary" type="submit" disabled={busy || !alias.trim() || !target.trim()}>
            {busy ? m.busy_saving() : editing ? m.action_save() : m.aliases_add()}
          </button>
          {editing ? (
            <button className="ghost" type="button" disabled={busy} onClick={reset}>
              {m.action_cancel()}
            </button>
          ) : null}
        </div>
      </form>
      {aliases === null ? <p className="meta">{m.aliases_loading()}</p> : null}
      {aliases && aliases.length === 0 ? <p className="meta">{m.aliases_empty()}</p> : null}
      {aliases?.map((row) => (
        <article className={editing === row.alias ? "resource is-editing" : "resource"} key={row.alias}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2><code>{row.alias}</code></h2>
              <span className="meta" aria-hidden="true">→</span>
              <span className="badge">{row.target}</span>
            </div>
          </div>
          <div className="row-actions">
            <button
              type="button"
              onClick={() => {
                setEditing(row.alias);
                setAlias(row.alias);
                setTarget(row.target);
                setError(null);
              }}
            >
              {m.action_edit()}
            </button>
            <button className="danger" type="button" onClick={() => setConfirm(row)}>
              {m.action_delete()}
            </button>
          </div>
        </article>
      ))}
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
              if (editing === confirm.alias) reset();
              await refresh();
              onNotice(m.aliases_deleted());
            } catch (err) {
              setError(isApiError(err) ? err.message : m.error_delete());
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
