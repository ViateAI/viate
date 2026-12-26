import type { ProviderHandler } from "@viateai/sdk";

export const VIATE_PUBLIC_ENDPOINT_TYPES = [
  "openai",
  "openai-response",
  "openai-embedding",
  "openai-image",
  "openai-audio",
  "openai-video",
  "google-interactions",
] as const;

export type ProxyEndpointType = (typeof VIATE_PUBLIC_ENDPOINT_TYPES)[number];

/**
 * Derives default advertised endpoint types from a loaded provider's implemented methods.
 * Layer 1 (general reasoning/chat protocols) takes precedence so mixed providers do not
 * attach multimedia endpoints to every synced chat model. Layer 2 covers pure multimedia
 * providers only when no Layer 1 capability is implemented.
 */
export function deriveDefaultEndpointTypes(provider: ProviderHandler | undefined): ProxyEndpointType[] {
  if (!provider) {
    return [];
  }
  const general: ProxyEndpointType[] = [];
  if (typeof provider.chatCompletions === "function") {
    general.push("openai");
  }
  if (typeof provider.responses === "function") {
    general.push("openai-response");
  }
  if (typeof provider.interactions === "function") {
    general.push("google-interactions");
  }
  if (general.length > 0) {
    return filterPublicEndpointTypes(general);
  }
  const media: ProxyEndpointType[] = [];
  if (typeof provider.embeddings === "function") {
    media.push("openai-embedding");
  }
  if (typeof provider.imageGenerations === "function" || typeof provider.imageEdits === "function") {
    media.push("openai-image");
  }
  if (typeof provider.audioSpeech === "function" || typeof provider.audioTranscriptions === "function") {
    media.push("openai-audio");
  }
  if (
    typeof provider.videoGenerations === "function" ||
    typeof provider.videoEdits === "function" ||
    typeof provider.videoExtensions === "function" ||
    typeof provider.videoResult === "function"
  ) {
    media.push("openai-video");
  }
  return filterPublicEndpointTypes(media);
}

const ENDPOINT_TYPE_BY_ID: Record<string, ProxyEndpointType> = {
  openai: "openai",
  "openai-response": "openai-response",
  "openai-embedding": "openai-embedding",
  "openai-image": "openai-image",
  "openai-audio": "openai-audio",
  "openai-video": "openai-video",
  "google-interactions": "google-interactions",
};

export function filterPublicEndpointTypes(values: unknown): ProxyEndpointType[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const seen: Record<string, true> = {};
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const mapped = ENDPOINT_TYPE_BY_ID[value.trim()];
    if (mapped) {
      seen[mapped] = true;
    }
  }
  return VIATE_PUBLIC_ENDPOINT_TYPES.filter((type) => seen[type]);
}

export function parseAdvertisedEndpointTypes(values: unknown): ProxyEndpointType[] {
  if (!Array.isArray(values)) {
    throw Object.assign(new Error("advertisedEndpointTypes is required"), { statusCode: 400 });
  }
  for (const value of values) {
    if (typeof value !== "string" || !ENDPOINT_TYPE_BY_ID[value.trim()]) {
      throw Object.assign(
        new Error(typeof value === "string" ? `unsupported endpoint type: ${value}` : "advertisedEndpointTypes must be strings"),
        { statusCode: 400 },
      );
    }
  }
  return filterPublicEndpointTypes(values);
}

export function parseRequiredEndpointTypes(values: unknown): ProxyEndpointType[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw Object.assign(new Error("endpointTypes is required"), { statusCode: 400 });
  }
  for (const value of values) {
    if (typeof value !== "string" || !ENDPOINT_TYPE_BY_ID[value.trim()]) {
      throw Object.assign(
        new Error(typeof value === "string" ? `unsupported endpoint type: ${value}` : "endpointTypes must be strings"),
        { statusCode: 400 },
      );
    }
  }
  return filterPublicEndpointTypes(values);
}
