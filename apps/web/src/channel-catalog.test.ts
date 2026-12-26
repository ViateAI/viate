import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addBindings,
  bindingKey,
  channelCatalog,
  filterChannelBindings,
  hasBinding,
  removeBindings,
  sourceKey,
} from "./channel-catalog.ts";

describe("channelCatalog", () => {
  it("emits independent (providerId, upstreamId?, modelId) options, dedupes duplicate sources, and merges aliases", () => {
    const models = [
      {
        publicId: "1214",
        providers: [{ providerId: "openai-compatible" }, { providerId: "anthropic" }],
        channelSources: [
          { providerId: "anthropic", label: "anthropic" },
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", label: "api.alpha.example" },
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", label: "api.alpha.example" },
          { providerId: "openai-compatible", upstreamId: "api.beta.example", label: "api.beta.example" },
        ],
      },
      { publicId: "deepseek-v4.1-flash", providers: [{ providerId: "xai" }] },
      { publicId: "shadowed-broken", providers: [{ providerId: "xai" }] },
      { publicId: "org/slash-model", providers: [{ providerId: "openrouter" }] },
    ];
    const aliases = [
      { alias: "deepseek flash", target: "openai-compatible/1214" },
      { alias: "deepseek-v4.1-flash", target: "1214" },
      { alias: "shadowed-broken", target: "missing-target" },
      { alias: "unlisted-broken", target: "missing-target" },
    ];

    assert.deepEqual(channelCatalog(models, aliases), [
      { providerId: "anthropic", modelId: "1214", label: "anthropic" },
      {
        providerId: "openai-compatible",
        upstreamId: "api.alpha.example",
        modelId: "1214",
        label: "api.alpha.example",
      },
      {
        providerId: "openai-compatible",
        upstreamId: "api.beta.example",
        modelId: "1214",
        label: "api.beta.example",
      },
      {
        providerId: "openai-compatible",
        upstreamId: "api.alpha.example",
        modelId: "deepseek flash",
        label: "api.alpha.example",
      },
      {
        providerId: "openai-compatible",
        upstreamId: "api.beta.example",
        modelId: "deepseek flash",
        label: "api.beta.example",
      },
      { providerId: "anthropic", modelId: "deepseek-v4.1-flash", label: "anthropic" },
      {
        providerId: "openai-compatible",
        upstreamId: "api.alpha.example",
        modelId: "deepseek-v4.1-flash",
        label: "api.alpha.example",
      },
      {
        providerId: "openai-compatible",
        upstreamId: "api.beta.example",
        modelId: "deepseek-v4.1-flash",
        label: "api.beta.example",
      },
      { providerId: "openrouter", modelId: "org/slash-model", label: "openrouter" },
    ]);
  });

  it("filters by upstream source, selects shown, and clears shown without affecting hidden pairs or other plugins", () => {
    const catalog = [
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "gpt-4o", label: "api.alpha.example" },
      { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "gpt-4o", label: "api.beta.example" },
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "org/model", label: "api.alpha.example" },
      { providerId: "alpha-plugin", modelId: "gpt-4o", label: "alpha-plugin" },
    ];

    const alphaKey = sourceKey({ providerId: "openai-compatible", upstreamId: "api.alpha.example" });
    const betaKey = sourceKey({ providerId: "openai-compatible", upstreamId: "api.beta.example" });

    // Filter to api.alpha.example only and select shown
    const alphaShown = filterChannelBindings(catalog, alphaKey, "");
    assert.deepEqual(alphaShown.map((item) => item.modelId), ["gpt-4o", "org/model"]);
    let selected = addBindings([], alphaShown);

    // Filter to api.beta.example + "gpt-4o" and select shown
    const betaGptShown = filterChannelBindings(catalog, betaKey, "gpt-4o");
    assert.deepEqual(betaGptShown.map((item) => item.upstreamId), ["api.beta.example"]);
    selected = addBindings(selected, betaGptShown);
    assert.deepEqual(selected, [
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "gpt-4o" },
      { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "gpt-4o" },
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "org/model" },
    ]);

    // Clear shown while filtered to api.alpha.example + "gpt-4o": keeps beta/gpt-4o and alpha/org/model
    const alphaGptShown = filterChannelBindings(catalog, alphaKey, "gpt-4o");
    selected = removeBindings(selected, alphaGptShown);
    assert.deepEqual(selected, [
      { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "gpt-4o" },
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "org/model" },
    ]);
    assert.equal(
      hasBinding(selected, { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "gpt-4o" }),
      true,
    );
    assert.equal(
      hasBinding(selected, { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "gpt-4o" }),
      false,
    );

    // Composite key isolates namespaces across plugins and slashes
    assert.notEqual(
      bindingKey({ providerId: "openai-compatible", upstreamId: "deepseek", modelId: "m" }),
      bindingKey({ providerId: "deepseek", modelId: "m" }),
    );
    assert.notEqual(
      bindingKey({ providerId: "a", modelId: "b/c" }),
      bindingKey({ providerId: "a/b", modelId: "c" }),
    );
  });
});
