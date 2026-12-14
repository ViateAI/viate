import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TOAST_DURATION_MS,
  TOAST_LIMIT,
  actionFailure,
  dismissToast,
  enqueueToast,
  expireToasts,
  pauseToast,
  resumeToast,
  type NoticeFn,
  type ToastItem,
} from "./toast.ts";

const NOW = 1_700_000_000_000;

function item(overrides: Partial<ToastItem> = {}): ToastItem {
  return {
    id: "a",
    tone: "ok",
    message: "saved",
    durationMs: 4000,
    remainingMs: 4000,
    deadline: NOW + 4000,
    ...overrides,
  };
}

describe("toast queue", () => {
  it("keeps success shorter than a warning, and a warning shorter than an error", () => {
    assert.equal(TOAST_DURATION_MS.ok, 4000);
    assert.equal(TOAST_DURATION_MS.warn, 5000);
    assert.equal(TOAST_DURATION_MS.error, 6000);
  });

  it("refreshes the same message instead of stacking a duplicate", () => {
    const first = enqueueToast([], { id: "1", tone: "ok", message: "saved", now: NOW });
    const again = enqueueToast(first, { id: "2", tone: "ok", message: "saved", now: NOW + 3000 });
    assert.equal(again.length, 1);
    assert.equal(again[0]?.id, "1");
    assert.equal(again[0]?.deadline, NOW + 7000);
    const otherTone = enqueueToast(again, { id: "3", tone: "error", message: "saved", now: NOW + 3000 });
    assert.deepEqual(otherTone.map((toast) => toast.tone), ["ok", "error"]);
  });

  it("keeps a hovered toast paused while resetting the time it has left", () => {
    const paused = pauseToast(
      enqueueToast([], { id: "1", tone: "error", message: "nope", now: NOW }),
      "1",
      NOW + 1000,
    );
    const again = enqueueToast(paused, { id: "2", tone: "error", message: "nope", now: NOW + 1000 });
    assert.equal(again[0]?.deadline, null);
    assert.equal(again[0]?.remainingMs, 6000);
  });

  it("drops the oldest toast once three are already visible", () => {
    let queue: ToastItem[] = [];
    for (const id of ["1", "2", "3", "4"]) {
      queue = enqueueToast(queue, { id, tone: "ok", message: id, now: NOW });
    }
    assert.equal(TOAST_LIMIT, 3);
    assert.deepEqual(queue.map((toast) => toast.id), ["2", "3", "4"]);
  });

  it("does not expire a paused toast and resumes from the time left", () => {
    const queued = enqueueToast([], { id: "1", tone: "warn", message: "careful", now: NOW });
    const paused = pauseToast(queued, "1", NOW + 1200);
    assert.equal(paused[0]?.remainingMs, 3800);
    assert.deepEqual(expireToasts(paused, NOW + 10_000), paused);
    const resumed = resumeToast(paused, "1", NOW + 5000);
    assert.equal(resumed[0]?.deadline, NOW + 8800);
    assert.equal(expireToasts(resumed, NOW + 8799).length, 1);
    assert.deepEqual(expireToasts(resumed, NOW + 8800), []);
  });

  it("removes only the dismissed toast", () => {
    const queue = [item({ id: "1", message: "a" }), item({ id: "2", message: "b" })];
    assert.deepEqual(dismissToast(queue, "1").map((toast) => toast.id), ["2"]);
  });

  it("toasts an action failure only after the list has loaded", () => {
    const notices: string[] = [];
    let page: string | null = "old";
    const onNotice: NoticeFn = (message, tone) => {
      if (message) notices.push(`${tone ?? "ok"}:${message}`);
    };
    actionFailure(true, onNotice, (message) => {
      page = message;
    }, "nope");
    assert.deepEqual(notices, ["error:nope"]);
    assert.equal(page, "old");
    actionFailure(false, onNotice, (message) => {
      page = message;
    }, "load");
    assert.deepEqual(notices, ["error:nope"]);
    assert.equal(page, "load");
  });
});
