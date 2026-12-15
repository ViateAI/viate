export type AliasEntry = {
  alias: string;
  target: string;
};

export type CatalogModel = {
  id: string;
  providers: string[];
};

export type PublishedModelSummary = {
  publicId: string;
  providers: Array<{ providerId: string }>;
};

function resolveAliasProviders(byId: Map<string, string[]>, target: string): string[] {
  const trimmed = target.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const providerId = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    const targetProviders = byId.get(modelId);
    if (targetProviders?.includes(providerId)) {
      return [providerId];
    }
  }
  return byId.get(trimmed) ?? [];
}

/** Merge published connection models with aliases whose targets are currently published. */
export function channelCatalog(models: PublishedModelSummary[], aliases: AliasEntry[]): CatalogModel[] {
  const byId = new Map<string, string[]>();
  for (const model of models) {
    byId.set(model.publicId, model.providers.map((provider) => provider.providerId));
  }
  const merged = new Map<string, string[]>(byId);
  for (const entry of aliases) {
    const alias = entry.alias.trim();
    if (!alias) {
      continue;
    }
    const providers = resolveAliasProviders(byId, entry.target);
    if (providers.length > 0) {
      merged.set(alias, providers);
    } else {
      merged.delete(alias);
    }
  }
  return [...merged.entries()]
    .map(([id, providers]) => ({ id, providers }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}
