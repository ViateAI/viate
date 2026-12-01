import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnectionListRefresh } from "./connection-list-refresh.ts";

type Settings = { allowFast: boolean } | null;

function rows(settings: Settings, otherActive: boolean) {
  return [
    { id: "A", settings, active: true },
    { id: "B", settings: { allowFast: true }, active: otherActive },
  ];
}

for (const [action, before, saved] of [
  ["disabling Fast", { allowFast: true }, { allowFast: false }],
  ["restoring defaults", { allowFast: false }, null],
] as const) {
  test(`refresh preserves A's settings after ${action} while reflecting B's deactivation`, async () => {
    const refresh = createConnectionListRefresh();
    const stale = Promise.withResolvers<ReturnType<typeof rows>>();
    const fresh = Promise.withResolvers<ReturnType<typeof rows>>();
    let displayed = rows(before, true);
    let reads = 0;
    const loading = refresh.run(async () => ++reads === 1 ? stale.promise : fresh.promise, (list) => {
      displayed = list;
    });

    // B's refresh has already sampled the old settings when the settings PUT succeeds.
    refresh.settingsSaved();
    displayed = rows(saved, true);
    stale.resolve(rows(before, false));
    fresh.resolve(rows(saved, false));
    await loading;

    assert.deepEqual(displayed, rows(saved, false));
  });
}

test("an older list cannot replace a newer completed refresh", async () => {
  const refresh = createConnectionListRefresh();
  const stale = Promise.withResolvers<ReturnType<typeof rows>>();
  let displayed = rows(null, true);
  const apply = (list: typeof displayed) => { displayed = list; };
  const older = refresh.run(() => stale.promise, apply);
  await refresh.run(async () => rows(null, true), apply);
  stale.resolve(rows(null, false));
  await older;
  assert.deepEqual(displayed, rows(null, true));
});
