import { useEffect, useState } from "react";
import {
  api,
  isApiError,
  type AdminPlugin,
  type AdminPublishedModel,
  type ChannelModelBinding,
  type ChannelRule,
  type ChannelView,
  type Connection,
} from "./api";
import {
  addBindings,
  bindingKey,
  channelCatalog,
  filterChannelBindings,
  hasBinding,
  removeBindings,
  sourceKey,
  type AliasEntry,
  type CatalogModel,
  type ChannelSourceOption,
} from "./channel-catalog";
import { ConfirmDialog } from "./dialog";
import { EditDialog } from "./edit-dialog";
import { PageActions } from "./page-actions";
import { m } from "./paraglide/messages.js";
import { type NoticeFn } from "./toast";

export function ChannelsPage({ onNotice }: { onNotice: NoticeFn }) {
  const [channels, setChannels] = useState<ChannelView[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogModel[] | null>(null);
  const [sources, setSources] = useState<ChannelSourceOption[]>([]);
  const [sourceLabels, setSourceLabels] = useState<Map<string, string>>(() => new Map());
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
      api<{ connections: Connection[] }>("/api/admin/connections").catch(() => ({ connections: [] })),
    ]).then(([published, plugins, aliasResult, connResult]) => {
      const models = channelCatalog(published.models, aliasResult.aliases);
      const { options, labels } = buildSourceCatalog(plugins.plugins, models, connResult.connections);
      setCatalog(models);
      setSources(options);
      setSourceLabels(labels);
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
              {channel.rule.kind === "models" && (channel.rule.unmatchedModelIds?.length ?? 0) > 0 ? (
                <span className="badge error">
                  {m.count_rule_unmatched({ count: channel.rule.unmatchedModelIds!.length })}
                </span>
              ) : null}
            </div>
            <div className="meta">
              {describeRule(channel.rule, sourceLabels)} · {m.count_channel_users({ count: channel.userCount })} · {m.count_channel_keys({ count: channel.keyCount })}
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
          sources={sources}
          sourceLabels={sourceLabels}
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

function ChannelEditor({ channel, catalog, catalogError, sources, sourceLabels, onCancel, onSaved }: {
  channel?: ChannelView;
  catalog: CatalogModel[] | null;
  catalogError: string | null;
  sources: ChannelSourceOption[];
  sourceLabels: Map<string, string>;
  onCancel: () => void;
  onSaved: (channel: ChannelView) => void;
}) {
  const [name, setName] = useState(channel?.name ?? "");
  const [ratio, setRatio] = useState(channel?.ratio ?? "1");
  const [coverage, setCoverage] = useState<"all" | "models">(channel?.rule.kind ?? "all");
  const [sourceFilter, setSourceFilter] = useState("");
  const [bindings, setBindings] = useState<ChannelModelBinding[]>(
    channel?.rule.kind === "models" ? channel.rule.bindings : [],
  );
  const [unmatchedModelIds, setUnmatchedModelIds] = useState<string[]>(
    channel?.rule.kind === "models" ? (channel.rule.unmatchedModelIds ?? []) : [],
  );
  const [filter, setFilter] = useState("");

  const editorSources = mergeSourceOptions(sources, bindings, sourceLabels);
  const needle = filter.trim().toLowerCase();
  const publishedKeys = new Set((catalog ?? []).map(bindingKey));
  const visiblePublished = filterChannelBindings(catalog ?? [], sourceFilter, filter);
  const missingBindings = catalog
    ? bindings.filter((item) => !publishedKeys.has(bindingKey(item)))
    : [];
  const visibleMissingBindings = filterChannelBindings(missingBindings, sourceFilter, filter);
  const visibleUnmatched = sourceFilter
    ? []
    : unmatchedModelIds.filter((id) => !needle || id.toLowerCase().includes(needle));
  const selectedTotal = bindings.length + unmatchedModelIds.length;
  const rule: ChannelRule =
    coverage === "all"
      ? { kind: "all" }
      : unmatchedModelIds.length > 0
        ? { kind: "models", bindings, unmatchedModelIds }
        : { kind: "models", bindings };

  return (
      <EditDialog
        title={channel ? m.channels_edit() : m.channels_create()}
        target={channel?.name}
        description={m.channels_hint()}
        submitLabel={channel ? m.action_save_channel() : m.action_create_channel()}
        disabled={!name.trim() || (coverage === "models" && selectedTotal === 0)}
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
        <div className="channel-form-row channel-form-identity">
          <label>
            {m.label_name()}
            <input value={name} onChange={(event) => setName(event.target.value)} required />
          </label>
          <label>
            {m.label_ratio()}
            <input value={ratio} onChange={(event) => setRatio(event.target.value)} required />
          </label>
        </div>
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
            <div className="channel-form-row">
              <label>
                {m.label_provider()}
                <select data-view-control value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}>
                  <option value="">{m.label_any_provider()}</option>
                  {editorSources.map((source) => (
                    <option key={sourceKey(source)} value={sourceKey(source)}>
                      {formatSourceOptionLabel(source)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {m.label_filter()}
                <input data-view-control value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={m.channels_filter_placeholder()} />
              </label>
            </div>
            <p className="meta">{m.channels_filter_keeps()}</p>
            <div className="channel-checklist-bar">
              <div className="row-actions">
                <button
                  className="ghost"
                  type="button"
                  data-draft-change
                  onClick={() => setBindings((current) => addBindings(current, visiblePublished))}
                >
                  {m.action_select_shown()}
                </button>
                <button
                  className="ghost"
                  type="button"
                  data-draft-change
                  onClick={() => {
                    setBindings((current) =>
                      removeBindings(current, [...visiblePublished, ...visibleMissingBindings]),
                    );
                    if (visibleUnmatched.length > 0) {
                      const dropped = new Set(visibleUnmatched);
                      setUnmatchedModelIds((current) => current.filter((id) => !dropped.has(id)));
                    }
                  }}
                >
                  {m.action_clear_shown()}
                </button>
              </div>
              <span className="meta">{m.channels_selected_count({ count: selectedTotal })}</span>
            </div>
            <div className="model-checklist" role="group" aria-label={m.channels_published_models()}>
              {catalogError ? <p className="banner error" role="alert">{catalogError}</p> : null}
              {catalog === null && !catalogError ? <p className="meta">{m.channels_loading_models()}</p> : null}
              {catalog &&
              visiblePublished.length === 0 &&
              visibleMissingBindings.length === 0 &&
              visibleUnmatched.length === 0 ? (
                <p className="meta">{m.channels_no_match()}</p>
              ) : null}
              {visibleUnmatched.map((id) => (
                <label className="toggle channel-binding-row" key={`unmatched:${id}`}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => setUnmatchedModelIds((current) => current.filter((item) => item !== id))}
                  />
                  <span className="channel-binding-text">
                    <span className="channel-binding-model">{id}</span>
                    <span className="badge error">{m.channels_unmatched_legacy()}</span>
                  </span>
                </label>
              ))}
              {visibleMissingBindings.map((binding) => (
                <label className="toggle channel-binding-row" key={`missing:${bindingKey(binding)}`}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => setBindings((current) => removeBindings(current, [binding]))}
                  />
                  <span className="channel-binding-text">
                    <span className="channel-binding-model">{binding.modelId}</span>
                    <SourceBadges binding={binding} sourceLabels={sourceLabels} />
                    <span className="badge warn">{m.channels_not_published()}</span>
                  </span>
                </label>
              ))}
              {visiblePublished.map((entry) => (
                <label className="toggle channel-binding-row" key={bindingKey(entry)}>
                  <input
                    type="checkbox"
                    checked={hasBinding(bindings, entry)}
                    onChange={(event) =>
                      setBindings((current) =>
                        event.target.checked
                          ? addBindings(current, [entry])
                          : removeBindings(current, [entry]),
                      )
                    }
                  />
                  <span className="channel-binding-text">
                    <span className="channel-binding-model">{entry.modelId}</span>
                    <SourceBadges binding={entry} label={entry.label} sourceLabels={sourceLabels} />
                  </span>
                </label>
              ))}
            </div>
          </>
        ) : null}
      </EditDialog>
  );
}

function SourceBadges({
  binding,
  label,
  sourceLabels,
}: {
  binding: ChannelModelBinding;
  label?: string;
  sourceLabels: Map<string, string>;
}) {
  if (binding.upstreamId !== undefined) {
    const resolvedLabel = label ?? sourceLabels.get(sourceKey(binding)) ?? binding.upstreamId;
    return (
      <>
        <span className="badge manual">{resolvedLabel}</span>
        <span className="badge neutral">{binding.providerId}</span>
      </>
    );
  }
  return <span className="badge neutral">{binding.providerId}</span>;
}

function buildSourceCatalog(
  plugins: AdminPlugin[],
  models: CatalogModel[],
  connections: Connection[],
): { options: ChannelSourceOption[]; labels: Map<string, string> } {
  const byKey = new Map<string, ChannelSourceOption>();
  const labels = new Map<string, string>();
  const hasUpstreamProviders = new Set<string>();

  for (const model of models) {
    if (model.upstreamId !== undefined) {
      hasUpstreamProviders.add(model.providerId);
    }
    const key = sourceKey(model);
    if (!byKey.has(key)) {
      byKey.set(
        key,
        model.upstreamId !== undefined
          ? { providerId: model.providerId, upstreamId: model.upstreamId, label: model.label }
          : { providerId: model.providerId, label: model.label },
      );
    }
    labels.set(key, model.label);
  }

  for (const conn of connections) {
    if (conn.upstreamStatus === "unresolved") {
      hasUpstreamProviders.add(conn.providerId);
      continue;
    }
    if (conn.upstreamStatus === "upstream" && conn.upstreamId) {
      hasUpstreamProviders.add(conn.providerId);
      const label = conn.upstreamLabel || conn.upstreamId;
      const opt: ChannelSourceOption = {
        providerId: conn.providerId,
        upstreamId: conn.upstreamId,
        label,
      };
      const key = sourceKey(opt);
      if (!byKey.has(key)) {
        byKey.set(key, opt);
      }
      if (!labels.has(key)) {
        labels.set(key, label);
      }
    }
  }

  for (const plugin of plugins) {
    if (!plugin.id || hasUpstreamProviders.has(plugin.id)) {
      continue;
    }
    const opt: ChannelSourceOption = { providerId: plugin.id, label: plugin.id };
    const key = sourceKey(opt);
    if (!byKey.has(key)) {
      byKey.set(key, opt);
    }
    if (!labels.has(key)) {
      labels.set(key, plugin.id);
    }
  }

  return {
    options: sortSources([...byKey.values()]),
    labels,
  };
}

function mergeSourceOptions(
  base: ChannelSourceOption[],
  bindings: ChannelModelBinding[],
  sourceLabels: Map<string, string>,
): ChannelSourceOption[] {
  const byKey = new Map<string, ChannelSourceOption>();
  for (const item of base) {
    byKey.set(sourceKey(item), item);
  }
  for (const binding of bindings) {
    const key = sourceKey(binding);
    if (!byKey.has(key)) {
      const label =
        binding.upstreamId !== undefined
          ? (sourceLabels.get(key) ?? binding.upstreamId)
          : binding.providerId;
      byKey.set(
        key,
        binding.upstreamId !== undefined
          ? { providerId: binding.providerId, upstreamId: binding.upstreamId, label }
          : { providerId: binding.providerId, label },
      );
    }
  }
  return sortSources([...byKey.values()]);
}

function sortSources(items: ChannelSourceOption[]): ChannelSourceOption[] {
  return items.sort((left, right) => {
    const leftText = formatSourceOptionLabel(left);
    const rightText = formatSourceOptionLabel(right);
    return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
  });
}

function formatSourceOptionLabel(source: ChannelSourceOption): string {
  return source.upstreamId !== undefined ? `${source.label} (${source.providerId})` : source.providerId;
}

function describeBinding(binding: ChannelModelBinding, sourceLabels: Map<string, string>): string {
  if (binding.upstreamId !== undefined) {
    const label = sourceLabels.get(sourceKey(binding)) ?? binding.upstreamId;
    return `${binding.modelId} (${label} · ${binding.providerId})`;
  }
  return `${binding.modelId} (${binding.providerId})`;
}

function describeRule(rule: ChannelRule, sourceLabels: Map<string, string>): string {
  if (rule.kind === "all") {
    return m.channels_rule_all();
  }
  const bindings = rule.bindings;
  if (bindings.length > 0) {
    return bindings.length <= 4
      ? bindings.map((binding) => describeBinding(binding, sourceLabels)).join(", ")
      : m.count_rule_bindings({ count: bindings.length });
  }
  return m.count_rule_bindings({ count: 0 });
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
