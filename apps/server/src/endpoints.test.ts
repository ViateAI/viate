import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveDefaultEndpointTypes, parseAdvertisedEndpointTypes, parseRequiredEndpointTypes } from "./endpoints.js";

describe("parseAdvertisedEndpointTypes", () => {
  it("keeps known types in stable order and rejects unknown values", () => {
    assert.deepEqual(parseAdvertisedEndpointTypes(["openai-response", "openai", "openai"]), [
      "openai",
      "openai-response",
    ]);
    assert.deepEqual(parseAdvertisedEndpointTypes(["openai-image", "openai"]), ["openai", "openai-image"]);
    assert.deepEqual(parseAdvertisedEndpointTypes(["openai-audio", "openai-image", "openai"]), [
      "openai",
      "openai-image",
      "openai-audio",
    ]);
    assert.deepEqual(parseAdvertisedEndpointTypes(["openai-video", "openai-audio", "openai-embedding", "openai"]), [
      "openai",
      "openai-embedding",
      "openai-audio",
      "openai-video",
    ]);
    assert.deepEqual(parseAdvertisedEndpointTypes(["openai-embedding"]), ["openai-embedding"]);
    assert.deepEqual(parseAdvertisedEndpointTypes([]), []);
    assert.deepEqual(deriveDefaultEndpointTypes(undefined), []);
    assert.throws(() => parseAdvertisedEndpointTypes(["anthropic"]), /unsupported endpoint type/);
    assert.throws(() => parseAdvertisedEndpointTypes(undefined), /advertisedEndpointTypes is required/);
  });
});

describe("parseRequiredEndpointTypes", () => {
  it("requires one known type and stores public order", () => {
    assert.deepEqual(parseRequiredEndpointTypes(["openai-audio", "openai", "openai-audio"]), ["openai", "openai-audio"]);
    assert.throws(() => parseRequiredEndpointTypes(undefined), /endpointTypes is required/);
    assert.throws(() => parseRequiredEndpointTypes([]), /endpointTypes is required/);
    assert.throws(() => parseRequiredEndpointTypes(["anthropic"]), /unsupported endpoint type/);
    assert.throws(() => parseRequiredEndpointTypes([1]), /endpointTypes must be strings/);
  });
});
