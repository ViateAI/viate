export type AliasEntry = {
  alias: string;
  target: string;
};

export type ChannelSourceOption = {
  providerId: string;
  upstreamId?: string;
  label: string;
};

export type BindingRef = {
  providerId: string;
  upstreamId?: string;
  modelId: string;
};

export type CatalogModel = BindingRef & {
  label: string;
};

export type PublishedModelSummary = {
  publicId: string;
  providers: Array<{ providerId: string }>;
  channelSources?: ChannelSourceOption[];
};

export function sourceKey(source: { providerId: string; upstreamId?: string }): string {
  return `${source.providerId}\u0000${source.upstreamId ?? ""}`;
}

export function bindingKey(binding: BindingRef): string {
  return `${binding.providerId}\u0000${binding.upstreamId ?? ""}\u0000${binding.modelId}`;
}

export function compareBindings(left: BindingRef, right: BindingRef): number {
  if (left.modelId !== right.modelId) {
    return left.modelId < right.modelId ? -1 : 1;
  }
  if (left.providerId !== right.providerId) {
    return left.providerId < right.providerId ? -1 : 1;
  }
  const lu = left.upstreamId ?? "";
  const ru = right.upstreamId ?? "";
  return lu < ru ? -1 : lu > ru ? 1 : 0;
}

export function toRuleBinding(item: BindingRef): BindingRef {
  return item.upstreamId !== undefined
    ? { providerId: item.providerId, upstreamId: item.upstreamId, modelId: item.modelId }
    : { providerId: item.providerId, modelId: item.modelId };
}

export function uniqueBindings(bindings: readonly BindingRef[]): BindingRef[] {
  const seen = new Set<string>();
  const result: BindingRef[] = [];
  for (const item of bindings) {
    const normalized = toRuleBinding(item);
    const key = bindingKey(normalized);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(normalized);
  }
  return result.sort(compareBindings);
}

export function hasBinding(bindings: readonly BindingRef[], target: BindingRef): boolean {
  const targetKey = bindingKey(target);
  return bindings.some((item) => bindingKey(item) === targetKey);
}

export function addBindings(
  current: readonly BindingRef[],
  additions: readonly BindingRef[],
): BindingRef[] {
  return uniqueBindings([...current, ...additions]);
}

export function removeBindings(
  current: readonly BindingRef[],
  removals: readonly BindingRef[],
): BindingRef[] {
  const dropped = new Set(removals.map(bindingKey));
  return current.filter((item) => !dropped.has(bindingKey(item)));
}

export function filterChannelBindings<T extends BindingRef>(
  items: readonly T[],
  sourceFilterKey: string,
  filter: string,
): T[] {
  const needle = filter.trim().toLowerCase();
  return items.filter((item) => {
    if (sourceFilterKey && sourceKey(item) !== sourceFilterKey) {
      return false;
    }
    return !needle || item.modelId.toLowerCase().includes(needle);
  });
}

function uniqueSources(values: readonly ChannelSourceOption[]): ChannelSourceOption[] {
  const seen = new Set<string>();
  const result: ChannelSourceOption[] = [];
  for (const item of values) {
    const key = sourceKey(item);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(
      item.upstreamId !== undefined
        ? { providerId: item.providerId, upstreamId: item.upstreamId, label: item.label }
        : { providerId: item.providerId, label: item.label },
    );
  }
  return result;
}

function resolveAliasSources(
  byId: Map<string, ChannelSourceOption[]>,
  target: string,
): ChannelSourceOption[] {
  const trimmed = target.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const providerId = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    const targetSources = byId.get(modelId)?.filter((source) => source.providerId === providerId);
    if (targetSources && targetSources.length > 0) {
      return targetSources;
    }
  }
  return byId.get(trimmed) ?? [];
}

/** Merge published connection models with aliases into independent (providerId, upstreamId?, modelId) options. */
export function channelCatalog(models: PublishedModelSummary[], aliases: AliasEntry[]): CatalogModel[] {
  const byId = new Map<string, ChannelSourceOption[]>();
  for (const model of models) {
    const rawSources: ChannelSourceOption[] =
      model.channelSources !== undefined
        ? model.channelSources
        : model.providers.map((provider) => ({
            providerId: provider.providerId,
            label: provider.providerId,
          }));
    const sources = uniqueSources(rawSources);
    if (sources.length > 0) {
      byId.set(model.publicId, sources);
    }
  }
  const merged = new Map<string, ChannelSourceOption[]>(byId);
  for (const entry of aliases) {
    const alias = entry.alias.trim();
    if (!alias) {
      continue;
    }
    const sources = uniqueSources(resolveAliasSources(byId, entry.target));
    if (sources.length > 0) {
      merged.set(alias, sources);
    } else {
      merged.delete(alias);
    }
  }
  const entries: CatalogModel[] = [];
  for (const [modelId, sources] of merged) {
    for (const source of sources) {
      entries.push(
        source.upstreamId !== undefined
          ? { providerId: source.providerId, upstreamId: source.upstreamId, modelId, label: source.label }
          : { providerId: source.providerId, modelId, label: source.label },
      );
    }
  }
  return entries.sort(compareBindings);
}
