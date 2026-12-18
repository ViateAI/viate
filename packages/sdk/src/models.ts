export const MODEL_INPUT_MODALITIES = ["text", "image"] as const;

export type ModelInputModality = (typeof MODEL_INPUT_MODALITIES)[number];

export function normalizeInputModalities(value: unknown): ModelInputModality[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if ((MODEL_INPUT_MODALITIES as readonly string[]).includes(trimmed)) {
        seen.add(trimmed);
      }
    }
  }
  return MODEL_INPUT_MODALITIES.filter((modality) => seen.has(modality));
}

export type Model = {
  id: string;
  object: "model";
  owned_by?: string;
  name?: string;
  context_length?: number;
  input_modalities?: ModelInputModality[];
};

export type ModelList = {
  object: "list";
  data: Model[];
};

export function modelList(
  models: Array<{
    id: string;
    name?: string;
    owned_by?: string;
    context_length?: number;
    input_modalities?: readonly string[];
  }>,
): ModelList {
  const data: Model[] = [];
  const seen: Record<string, true> = {};
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen[id]) {
      continue;
    }
    seen[id] = true;
    const name = model.name?.trim();
    const context =
      typeof model.context_length === "number" && Number.isFinite(model.context_length) && model.context_length > 0
        ? Math.trunc(model.context_length)
        : undefined;
    const inputModalities = normalizeInputModalities(model.input_modalities);
    data.push({
      id,
      object: "model",
      ...(model.owned_by?.trim() ? { owned_by: model.owned_by.trim() } : {}),
      ...(name && name !== id ? { name } : {}),
      ...(context ? { context_length: context } : {}),
      ...(inputModalities.length > 0 ? { input_modalities: inputModalities } : {}),
    });
  }
  if (data.length === 0) {
    throw Object.assign(new Error("model list is empty"), { statusCode: 502 });
  }
  return { object: "list", data };
}

export function toModelList(payload: unknown): ModelList {
  const records = modelRecords(payload);
  return modelList(
    records.flatMap((record) => {
      const id = stringValue(record.id);
      if (!id) {
        return [];
      }
      const inputModalities = recordInputModalities(record);
      return [{
        id,
        name: stringValue(record.name),
        owned_by: stringValue(record.owned_by),
        context_length: typeof record.context_length === "number" ? record.context_length : undefined,
        ...(inputModalities.length > 0 ? { input_modalities: inputModalities } : {}),
      }];
    }),
  );
}

function recordInputModalities(record: Record<string, unknown>): ModelInputModality[] {
  const direct = normalizeInputModalities(record.input_modalities);
  if (direct.length > 0) {
    return direct;
  }
  const architecture = record.architecture;
  if (architecture && typeof architecture === "object" && !Array.isArray(architecture)) {
    const fromArchitecture = normalizeInputModalities((architecture as Record<string, unknown>).input_modalities);
    if (fromArchitecture.length > 0) {
      return fromArchitecture;
    }
  }
  const modalities = record.modalities;
  if (modalities && typeof modalities === "object" && !Array.isArray(modalities)) {
    const fromModalities = normalizeInputModalities((modalities as Record<string, unknown>).input);
    if (fromModalities.length > 0) {
      return fromModalities;
    }
  }
  return [];
}

function modelRecords(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
  }
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.data)) {
    return record.data.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
  }
  return [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
