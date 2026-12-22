import { useEffect, useState } from "react";
import { api, isApiError, type AdminPlugin, type AdminPublishedModel, type ChannelRule, type ChannelView } from "./api";
import { channelCatalog, type AliasEntry, type CatalogModel } from "./channel-catalog";
import { ConfirmDialog } from "./dialog";
import { EditDialog } from "./edit-dialog";
import { PageActions } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { type NoticeFn } from "./toast";

export function ChannelsPage({ onNotice }: { onNotice: NoticeFn }) {
  const [channels, setChannels] = useState<ChannelView[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogModel[] | null>(null);
  const [providers, setProviders] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ channel?: ChannelView } | null>(null);
  const [confirm, setConfirm] = useState<ChannelView | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  useEffect(() => {
    api<{ channels: ChannelView[] }>("/api/admin/channels")
      .then((result) => setChannels(result.channels))
      .catch((err) => setError(isApiError(err) ? err.message : m.error_load_channels()));
    Promise.all([
      api<{ models: AdminPublishedModel[] }>("/api/admin/published-models"),
      api<{ plugins: AdminPlugin[] }>("/api/admin/plugins"),
      api<{ aliases: AliasEntry[] }>("/api/admin/model-aliases"),
    ]).then(([published, plugins, aliasResult]) => {
      const models = channelCatalog(published.models, aliasResult.aliases);
      setCatalog(models);
      setProviders(providerChoices(plugins.plugins, models));
    }).catch((err) => setCatalogError(isApiError(err) ? err.message : m.error_load_models()));
  }, []);

  function openEditor(channel?: ChannelView) {
    onNotice(null);
    setEditor({ channel });
  }

  return (
    <section className="stack">
      <PageActions>
        <button className="primary" type="button" disabled={!channels} onClick={() => openEditor()}>{m.action_create_channel()}</button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error}</p> : null}
      {channels === null && !error ? <p className="meta">{m.channels_loading()}</p> : null}
      {channels && channels.length === 0 ? <p className="meta">{m.channels_empty()}</p> : null}
      {channels && channels.length > 0 ? <div className="resource-list">{channels.map((channel) => (
        <article className="resource" key={channel.id}>
          <div className="resource-main">
            <div className="resource-title-row">
              <h2>{channel.name}</h2>
              <span className="badge">{channel.ratio}x</span>
            </div>
            <div className="meta">
              {describeRule(channel.rule)} · {m.count_channel_users({ count: channel.userCount })} · {m.count_channel_keys({ count: channel.keyCount })}
            </div>
          </div>
          <div className="row-actions">
            <button type="button" onClick={() => openEditor(channel)}>{m.action_edit()}</button>
            <button
              className="danger"
              type="button"
              onClick={() => {
                setConfirmError(null);
                setConfirm(channel);
              }}
            >
              {m.action_delete()}
            </button>
          </div>
        </article>
      ))}</div> : null}
      {editor ? (
        <ChannelEditor
          channel={editor.channel}
          catalog={catalog}
          catalogError={catalogError}
          providers={providers}
          onCancel={() => setEditor(null)}
          onSaved={(channel) => {
            setChannels((current) => editor.channel
              ? (current ?? []).map((row) => row.id === channel.id ? channel : row)
              : [...(current ?? []), channel]);
            onNotice(editor.channel ? m.channels_saved() : m.channels_created());
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={m.channels_delete_title({ name: confirm.name })}
          body={confirmDeleteBody(confirm)}
          error={confirmError}
          confirmLabel={m.action_delete()}
          busy={confirmBusy}
          onCancel={() => {
            setConfirm(null);
            setConfirmError(null);
          }}
          onConfirm={async () => {
            setConfirmBusy(true);
            setConfirmError(null);
            onNotice(null);
            try {
              await api(`/api/admin/channels/${confirm.id}`, { method: "DELETE" });
              setChannels((current) => current?.filter((row) => row.id !== confirm.id) ?? null);
              onNotice(m.channels_deleted());
              setConfirm(null);
            } catch (err) {
              setConfirmError(deleteErrorMessage(err));
            } finally {
              setConfirmBusy(false);
            }
          }}
        />
      ) : null}
    </section>
  );
}

function ChannelEditor({ channel, catalog, catalogError, providers, onCancel, onSaved }: {
  channel?: ChannelView;
  catalog: CatalogModel[] | null;
  catalogError: string | null;
  providers: string[];
  onCancel: () => void;
  onSaved: (channel: ChannelView) => void;
}) {
  const [name, setName] = useState(channel?.name ?? "");
  const [ratio, setRatio] = useState(channel?.ratio ?? "1");
  const [coverage, setCoverage] = useState<"all" | "models">(channel?.rule.kind ?? "all");
  const [providerId, setProviderId] = useState("");
  const [modelIds, setModelIds] = useState(channel?.rule.kind === "models" ? channel.rule.modelIds : []);
  const [filter, setFilter] = useState("");

  const needle = filter.trim().toLowerCase();
  const visible = (catalog ?? []).filter((model) => {
    if (providerId && !model.providers.includes(providerId)) {
      return false;
    }
    return !needle || model.id.toLowerCase().includes(needle);
  });
  const missing = modelIds.filter((id) => !(catalog ?? []).some((model) => model.id === id));
  const rule: ChannelRule = coverage === "all" ? { kind: "all" } : { kind: "models", modelIds };

  return (
      <EditDialog
        title={channel ? m.channels_edit() : m.channels_create()}
        target={channel?.name}
        description={m.channels_hint()}
        submitLabel={channel ? m.action_save_channel() : m.action_create_channel()}
        disabled={!name.trim() || (coverage === "models" && modelIds.length === 0)}
        errorLabel={m.error_save}
        onCancel={onCancel}
        onSave={async () => {
          const result = await api<{ channel: ChannelView }>(channel ? `/api/admin/channels/${channel.id}` : "/api/admin/channels", {
            method: channel ? "PUT" : "POST",
            body: JSON.stringify({ name, ratio, rule }),
          });
          onSaved(result.channel);
        }}
      >
        <label>
          {m.label_name()}
          <input value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label>
          {m.label_ratio()}
          <input value={ratio} onChange={(event) => setRatio(event.target.value)} required />
        </label>
        <label>
          {m.label_models()}
          <select
            value={coverage}
            onChange={(event) => setCoverage(event.target.value === "models" ? "models" : "all")}
          >
            <option value="all">{m.coverage_all()}</option>
            <option value="models">{m.coverage_selected()}</option>
          </select>
        </label>
        {coverage === "models" ? (
          <>
            <label>
              {m.label_provider()}
              <select data-view-control value={providerId} onChange={(event) => setProviderId(event.target.value)}>
                <option value="">{m.label_any_provider()}</option>
                {providers.map((id) => (
                  <option key={id} value={id}>{id}</option>
                ))}
              </select>
            </label>
            <p className="meta">{m.channels_filter_keeps()}</p>
            <label>
              {m.label_filter()}
              <input data-view-control value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={m.channels_filter_placeholder()} />
            </label>
            <div className="row-actions">
              <button
                className="ghost"
                type="button"
                data-draft-change
                onClick={() => setModelIds((current) => uniqueIds([...current, ...visible.map((model) => model.id)]))}
              >
                {m.action_select_shown()}
              </button>
              <button
                className="ghost"
                type="button"
                data-draft-change
                onClick={() => setModelIds((current) => current.filter((id) => !visible.some((model) => model.id === id)))}
              >
                {m.action_clear_shown()}
              </button>
            </div>
            <div className="model-checklist" role="group" aria-label={m.channels_published_models()}>
              {catalogError ? <p className="banner error" role="alert">{catalogError}</p> : null}
              {catalog === null && !catalogError ? <p className="meta">{m.channels_loading_models()}</p> : null}
              {catalog && visible.length === 0 && missing.length === 0 ? (
                <p className="meta">{m.channels_no_match()}</p>
              ) : null}
              {visible.map((model) => (
                <label className="toggle" key={model.id}>
                  <input
                    type="checkbox"
                    checked={modelIds.includes(model.id)}
                    onChange={(event) =>
                      setModelIds((current) =>
                        event.target.checked ? uniqueIds([...current, model.id]) : current.filter((id) => id !== model.id),
                      )
                    }
                  />
                  <span>
                    {model.id}
                    <span className="meta"> {model.providers.join(", ")}</span>
                  </span>
                </label>
              ))}
              {missing.map((id) => (
                <label className="toggle" key={id}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => setModelIds((current) => current.filter((item) => item !== id))}
                  />
                  <span>
                    {id}
                    <span className="meta"> {m.channels_not_published()}</span>
                  </span>
                </label>
              ))}
            </div>
          </>
        ) : null}
      </EditDialog>
  );
}

function providerChoices(plugins: AdminPlugin[], models: CatalogModel[]): string[] {
  const ids = new Set<string>();
  for (const plugin of plugins) {
    if (plugin.id) {
      ids.add(plugin.id);
    }
  }
  for (const model of models) {
    for (const providerId of model.providers) {
      ids.add(providerId);
    }
  }
  return [...ids].sort();
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

function describeRule(rule: ChannelRule): string {
  if (rule.kind === "all") {
    return m.channels_rule_all();
  }
  return rule.modelIds.length <= 4 ? rule.modelIds.join(", ") : m.count_rule_models({ count: rule.modelIds.length });
}

function confirmDeleteBody(channel: ChannelView): string {
  if (channel.userCount === 0 && channel.keyCount === 0) {
    return m.channels_delete_body();
  }
  return m.channels_delete_body_in_use({
    users: m.count_channel_users({ count: channel.userCount }),
    keys: m.count_channel_keys({ count: channel.keyCount }),
  });
}

function deleteErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    if (err.status === 404 || err.message === "channel not found") {
      return m.channels_error_not_found();
    }
    return m.channels_error_delete({ reason: err.message });
  }
  return m.channels_error_delete_network();
}
