import type { ProviderHandler } from "@viateai/sdk";
import { isValidModelId } from "./channels.js";

export type ResolvedConnectionUpstream =
  | { kind: "provider" }
  | { kind: "upstream"; upstreamId: string; upstreamLabel: string }
  | { kind: "unresolved" };

export function providerUsesUpstreamIdentity(provider: ProviderHandler | undefined): boolean {
  return Boolean(provider && typeof provider.resolveUpstream === "function");
}

export function resolveConnectionUpstream(
  provider: ProviderHandler | undefined,
  input: {
    connectionId: string;
    providerId: string;
    credentials: unknown;
    settings: Record<string, unknown>;
  },
): ResolvedConnectionUpstream {
  if (!provider || typeof provider.resolveUpstream !== "function") {
    return { kind: "provider" };
  }
  let resolved: unknown;
  try {
    resolved = provider.resolveUpstream({
      connectionId: input.connectionId,
      providerId: input.providerId,
      credentials: input.credentials,
      settings: input.settings,
    });
  } catch {
    return { kind: "unresolved" };
  }
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
    return { kind: "unresolved" };
  }
  const record = resolved as { id?: unknown; label?: unknown };
  if (typeof record.id !== "string") {
    return { kind: "unresolved" };
  }
  const id = record.id.trim();
  if (!isValidModelId(id)) {
    return { kind: "unresolved" };
  }
  const rawLabel = typeof record.label === "string" ? record.label.trim() : "";
  const label = rawLabel && isValidModelId(rawLabel) ? rawLabel : id;
  return { kind: "upstream", upstreamId: id, upstreamLabel: label };
}
