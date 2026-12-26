import type { ResolvedConnectionUpstream } from "./upstream.js";

export type ChannelModelBinding = {
  providerId: string;
  upstreamId?: string;
  modelId: string;
};

export type ChannelSourceSpec = {
  providerId: string;
  upstreamId?: string;
};

export type ChannelModelRule =
  | { kind: "all" }
  | {
      kind: "models";
      bindings: ChannelModelBinding[];
      unmatchedModelIds?: string[];
    };

export type ChannelModelAccess =
  | { allowed: false }
  | { allowed: true; sources: readonly ChannelSourceSpec[] | null };

export type LegacyChannelMatch = {
  kind: "match";
  providerId: string | null;
  prefix: string | null;
  excludePrefix: string | null;
  chatOnly: boolean;
};

export type Channel = {
  id: string;
  name: string;
  ratioNumerator: number;
  ratioDenominator: number;
  rule: ChannelModelRule;
};

const CHAT_ENDPOINTS: Record<string, true> = {
  openai: true,
  "openai-response": true,
};

export function parseChannelRatio(input: string): { numerator: number; denominator: number } {
  const text = input.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(text)) {
    throw Object.assign(new Error("ratio is invalid"), { statusCode: 400 });
  }
  const [whole, fraction = ""] = text.split(".");
  const denominator = 10 ** fraction.length;
  const numerator = Number(whole) * denominator + (fraction ? Number(fraction) : 0);
  if (numerator <= 0) {
    throw Object.assign(new Error("ratio is invalid"), { statusCode: 400 });
  }
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

export function formatChannelRatio(numerator: number, denominator: number): string {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || denominator <= 0 || numerator < 0) {
    return "1";
  }
  const scaled = (BigInt(numerator) * 10_000n) / BigInt(denominator);
  const whole = scaled / 10_000n;
  const fraction = (scaled % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return fraction ? `${whole.toString()}.${fraction}` : whole.toString();
}

export function parseChannelRule(
  value: unknown,
  options?: { allowUnmatched?: boolean },
): ChannelModelRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "all") {
    return { kind: "all" };
  }
  if (record.kind !== "models") {
    throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
  }
  if (!Array.isArray(record.bindings)) {
    throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
  }
  const bindings = normalizeChannelBindings(record.bindings, true);
  let unmatchedModelIds: string[] = [];
  if (record.unmatchedModelIds !== undefined) {
    if (!Array.isArray(record.unmatchedModelIds)) {
      throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
    }
    unmatchedModelIds = normalizeModelIds(record.unmatchedModelIds, true);
    if (unmatchedModelIds.length > 0 && !options?.allowUnmatched) {
      throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
    }
  }
  if (bindings.length === 0 && unmatchedModelIds.length === 0) {
    throw Object.assign(new Error("rule is empty"), { statusCode: 400 });
  }
  return unmatchedModelIds.length > 0
    ? { kind: "models", bindings, unmatchedModelIds }
    : { kind: "models", bindings };
}

export function readLegacyChannelMatch(value: unknown): LegacyChannelMatch | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.kind !== "match") {
    return null;
  }
  return {
    kind: "match",
    providerId: typeof record.providerId === "string" && record.providerId.trim() ? record.providerId.trim() : null,
    prefix: typeof record.prefix === "string" && record.prefix.trim() ? record.prefix.trim() : null,
    excludePrefix:
      typeof record.excludePrefix === "string" && record.excludePrefix.trim() ? record.excludePrefix.trim() : null,
    chatOnly: record.chatOnly === true,
  };
}

export function legacyMatchBindings(
  rule: LegacyChannelMatch,
  candidates: readonly {
    providerId: string;
    upstreamId?: string;
    modelId: string;
    endpointTypes: readonly string[];
  }[],
): ChannelModelBinding[] {
  const matched: ChannelModelBinding[] = [];
  for (const candidate of candidates) {
    if (
      legacyChannelMatches(rule, {
        id: candidate.modelId,
        providerIds: [candidate.providerId],
        endpointTypes: candidate.endpointTypes,
      })
    ) {
      matched.push({
        providerId: candidate.providerId,
        ...(candidate.upstreamId !== undefined ? { upstreamId: candidate.upstreamId } : {}),
        modelId: candidate.modelId,
      });
    }
  }
  return normalizeChannelBindings(matched, false);
}

export function channelAccessForModel(rule: ChannelModelRule, modelId: string): ChannelModelAccess {
  if (rule.kind === "all") {
    return { allowed: true, sources: null };
  }
  const sources: ChannelSourceSpec[] = [];
  const seen = new Set<string>();
  for (const binding of rule.bindings) {
    if (binding.modelId !== modelId) {
      continue;
    }
    const key = channelSourceKey(binding);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    sources.push(
      binding.upstreamId !== undefined
        ? { providerId: binding.providerId, upstreamId: binding.upstreamId }
        : { providerId: binding.providerId },
    );
  }
  if (sources.length === 0) {
    return { allowed: false };
  }
  return { allowed: true, sources };
}

export function memberMatchesChannelSource(
  member: { providerId: string; upstream?: ResolvedConnectionUpstream },
  source: ChannelSourceSpec,
): boolean {
  if (member.providerId !== source.providerId) {
    return false;
  }
  const upstream = member.upstream ?? { kind: "provider" };
  if (upstream.kind === "unresolved") {
    return false;
  }
  if (upstream.kind === "upstream") {
    return source.upstreamId !== undefined && source.upstreamId === upstream.upstreamId;
  }
  return source.upstreamId === undefined;
}

export function memberMatchesChannelSources(
  member: { providerId: string; upstream?: ResolvedConnectionUpstream },
  sources: readonly ChannelSourceSpec[] | null,
): boolean {
  if (sources === null) {
    return true;
  }
  return sources.some((source) => memberMatchesChannelSource(member, source));
}

export function channelMatchesModel(rule: ChannelModelRule, modelId: string): boolean {
  return channelAccessForModel(rule, modelId).allowed;
}

export function channelSourceKey(source: ChannelSourceSpec): string {
  return `${source.providerId}\u0000${source.upstreamId ?? ""}`;
}

export function channelBindingKey(binding: ChannelModelBinding): string {
  return `${binding.providerId}\u0000${binding.upstreamId ?? ""}\u0000${binding.modelId}`;
}

export function normalizeChannelBindings(value: readonly unknown[], strict: boolean): ChannelModelBinding[] {
  const bindings: ChannelModelBinding[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (strict) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.providerId !== "string" || typeof record.modelId !== "string") {
      if (strict) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      continue;
    }
    const providerId = record.providerId.trim();
    const modelId = record.modelId.trim();
    if (!isValidModelId(providerId) || !isValidModelId(modelId)) {
      if (strict) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      continue;
    }
    let upstreamId: string | undefined;
    if (record.upstreamId !== undefined && record.upstreamId !== null) {
      if (typeof record.upstreamId !== "string") {
        if (strict) {
          throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
        }
        continue;
      }
      const trimmedUpstream = record.upstreamId.trim();
      if (!isValidModelId(trimmedUpstream)) {
        if (strict) {
          throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
        }
        continue;
      }
      upstreamId = trimmedUpstream;
    }
    const normalized: ChannelModelBinding =
      upstreamId !== undefined ? { providerId, upstreamId, modelId } : { providerId, modelId };
    const key = channelBindingKey(normalized);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    bindings.push(normalized);
  }
  bindings.sort((left, right) => {
    if (left.modelId !== right.modelId) {
      return left.modelId < right.modelId ? -1 : 1;
    }
    if (left.providerId !== right.providerId) {
      return left.providerId < right.providerId ? -1 : 1;
    }
    const leftUpstream = left.upstreamId ?? "";
    const rightUpstream = right.upstreamId ?? "";
    return leftUpstream < rightUpstream ? -1 : leftUpstream > rightUpstream ? 1 : 0;
  });
  return bindings;
}

export function applyChannelRatio(charge: bigint, numerator: number, denominator: number): bigint {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator < 0 || denominator <= 0) {
    return charge;
  }
  if (charge <= 0n || numerator === denominator) {
    return charge;
  }
  const num = BigInt(numerator);
  const den = BigInt(denominator);
  return (charge * num + den / 2n) / den;
}

export function isValidModelId(trimmed: string): boolean {
  return Boolean(trimmed) && trimmed.length <= 200 && !/[\r\n\t\v\f\u0000-\u001f\u007f]/.test(trimmed);
}

export function normalizeModelIds(value: readonly unknown[], strict: boolean): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      if (strict) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      continue;
    }
    const trimmed = item.trim();
    if (!isValidModelId(trimmed)) {
      if (strict) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      continue;
    }
    if (seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    ids.push(trimmed);
  }
  ids.sort();
  return ids;
}

function legacyChannelMatches(
  rule: LegacyChannelMatch,
  model: { id: string; providerIds: readonly string[]; endpointTypes: readonly string[] },
): boolean {
  if (rule.prefix && !model.id.startsWith(rule.prefix)) {
    return false;
  }
  if (rule.excludePrefix && model.id.startsWith(rule.excludePrefix)) {
    return false;
  }
  if (rule.providerId && model.providerIds.length > 0 && !model.providerIds.includes(rule.providerId)) {
    return false;
  }
  if (
    rule.chatOnly &&
    model.endpointTypes.length > 0 &&
    !model.endpointTypes.some((endpointType) => CHAT_ENDPOINTS[endpointType])
  ) {
    return false;
  }
  return true;
}

function gcd(left: number, right: number): number {
  let a = left;
  let b = right;
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}
