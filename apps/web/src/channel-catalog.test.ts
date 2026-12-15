import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { channelCatalog } from "./channel-catalog.ts";

describe("channelCatalog", () => {
  it("adds published aliases, overrides shadowed models, and hides unpublished targets", () => {
    const models = [
      { publicId: "1214", providers: [{ providerId: "openai" }, { providerId: "anthropic" }] },
      { publicId: "deepseek-v4.1-flash", providers: [{ providerId: "xai" }] },
      { publicId: "shadowed-broken", providers: [{ providerId: "xai" }] },
    ];
    const aliases = [
      { alias: "deepseek flash", target: "openai/1214" },
      { alias: "deepseek-v4.1-flash", target: "1214" },
      { alias: "shadowed-broken", target: "missing-target" },
      { alias: "unlisted-broken", target: "missing-target" },
    ];

    assert.deepEqual(channelCatalog(models, aliases), [
      { id: "1214", providers: ["openai", "anthropic"] },
      { id: "deepseek flash", providers: ["openai"] },
      { id: "deepseek-v4.1-flash", providers: ["openai", "anthropic"] },
    ]);
  });
});
