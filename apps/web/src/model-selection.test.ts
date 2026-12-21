import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_MODEL_SELECTION,
  getModelSelectionState,
  pruneModelSelection,
  toggleAllVisibleSelection,
  toggleModelSelection,
} from "./model-selection.ts";

describe("model selection helpers", () => {
  it("toggles individual model ids on and off", () => {
    const first = toggleModelSelection(EMPTY_MODEL_SELECTION, "gpt-5");
    assert.deepEqual([...first], ["gpt-5"]);
    assert.equal(EMPTY_MODEL_SELECTION.size, 0);

    const second = toggleModelSelection(first, "gpt-4.1");
    assert.deepEqual([...second], ["gpt-5", "gpt-4.1"]);

    const removed = toggleModelSelection(second, "gpt-5");
    assert.deepEqual([...removed], ["gpt-4.1"]);
  });

  it("computes unchecked, indeterminate, and all-selected header states", () => {
    const visible = ["gpt-5", "gpt-5-mini", "gpt-4.1"];

    assert.deepEqual(getModelSelectionState(EMPTY_MODEL_SELECTION, visible), {
      selectedIds: [],
      selectedCount: 0,
      allSelected: false,
      indeterminate: false,
    });

    assert.deepEqual(getModelSelectionState(new Set(["gpt-5"]), visible), {
      selectedIds: ["gpt-5"],
      selectedCount: 1,
      allSelected: false,
      indeterminate: true,
    });

    assert.deepEqual(getModelSelectionState(new Set(["gpt-5", "gpt-4.1", "hidden"]), visible), {
      selectedIds: ["gpt-5", "gpt-4.1"],
      selectedCount: 2,
      allSelected: false,
      indeterminate: true,
    });

    assert.deepEqual(getModelSelectionState(new Set(visible), visible), {
      selectedIds: visible,
      selectedCount: 3,
      allSelected: true,
      indeterminate: false,
    });

    assert.deepEqual(getModelSelectionState(new Set(["gpt-5"]), []), {
      selectedIds: [],
      selectedCount: 0,
      allSelected: false,
      indeterminate: false,
    });
  });

  it("toggles all visible rows from empty or partial to all, and from all to empty", () => {
    const visible = ["gpt-5", "gpt-5-mini", "gpt-4.1"];

    const fromEmpty = toggleAllVisibleSelection(EMPTY_MODEL_SELECTION, visible);
    assert.deepEqual([...fromEmpty], visible);

    const fromPartial = toggleAllVisibleSelection(new Set(["gpt-5", "stale"]), visible);
    assert.deepEqual([...fromPartial], visible);

    const fromAll = toggleAllVisibleSelection(new Set(visible), visible);
    assert.deepEqual([...fromAll], []);

    const fromAllWithExtra = toggleAllVisibleSelection(new Set([...visible, "hidden"]), visible);
    assert.deepEqual([...fromAllWithExtra], []);

    const emptyVisible = toggleAllVisibleSelection(new Set(["gpt-5"]), []);
    assert.deepEqual([...emptyVisible], []);
  });

  it("prunes hidden ids when filters, sync, or row removals shrink the visible list", () => {
    const current = new Set(["gpt-5", "gpt-4.1", "custom-1"]);

    const narrowed = pruneModelSelection(current, ["gpt-5", "gpt-5-mini"]);
    assert.deepEqual([...narrowed], ["gpt-5"]);

    const unchanged = pruneModelSelection(narrowed, ["gpt-5", "gpt-5-mini"]);
    assert.equal(unchanged, narrowed);

    const removed = pruneModelSelection(new Set(["custom-1"]), ["gpt-5"]);
    assert.equal(removed.size, 0);

    const syncedEmpty = pruneModelSelection(current, []);
    assert.equal(syncedEmpty.size, 0);
  });
});
