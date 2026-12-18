import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MODEL_INPUT_MODALITIES, modelList, normalizeInputModalities, toModelList } from "./index.js";

describe("normalizeInputModalities", () => {
  it("keeps known modalities once in canonical order", () => {
    assert.deepEqual(MODEL_INPUT_MODALITIES, ["text", "image"]);
    assert.deepEqual(normalizeInputModalities(["image", "audio", "text", "image", " TEXT "]), ["text", "image"]);
    assert.deepEqual(normalizeInputModalities(["image"]), ["image"]);
    assert.deepEqual(normalizeInputModalities(["audio", undefined, 1]), []);
    assert.deepEqual(normalizeInputModalities("image"), []);
  });
});

describe("modelList input_modalities", () => {
  it("writes canonical modalities and omits empty or invalid values", () => {
    assert.deepEqual(
      modelList([
        { id: "vision", input_modalities: ["image", "text", "image"] },
        { id: "text-only" },
        { id: "bad", input_modalities: ["audio"] },
      ]),
      {
        object: "list",
        data: [
          { id: "vision", object: "model", input_modalities: ["text", "image"] },
          { id: "text-only", object: "model" },
          { id: "bad", object: "model" },
        ],
      },
    );
  });
});

describe("toModelList input_modalities", () => {
  it("extracts input_modalities, architecture.input_modalities, and modalities.input in priority order", () => {
    assert.deepEqual(
      toModelList({
        object: "list",
        data: [
          {
            id: "direct",
            input_modalities: ["image", "text"],
            architecture: { input_modalities: ["text"] },
            modalities: { input: ["text"] },
          },
          { id: "openrouter", architecture: { input_modalities: ["text", "image"] } },
          { id: "models-dev", modalities: { input: ["image", "text"] } },
          { id: "invalid-direct", input_modalities: ["audio"], architecture: { input_modalities: ["text", "image"] } },
          { id: "none", modalities: { input: ["audio"] } },
        ],
      }),
      {
        object: "list",
        data: [
          { id: "direct", object: "model", input_modalities: ["text", "image"] },
          { id: "openrouter", object: "model", input_modalities: ["text", "image"] },
          { id: "models-dev", object: "model", input_modalities: ["text", "image"] },
          { id: "invalid-direct", object: "model", input_modalities: ["text", "image"] },
          { id: "none", object: "model" },
        ],
      },
    );
  });
});