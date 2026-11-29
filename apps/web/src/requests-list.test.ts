import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendOlderRequests, olderPageBelongs, type PagedList } from "./requests-list.ts";

type Row = { id: string };

const anyQuery = "from=a&to=b";
const adaQuery = "from=a&to=b&userId=ada";

function ready(rows: string[], nextBefore: string | null): PagedList<Row> {
  return { status: "ready", rows: rows.map((id) => ({ id })), nextBefore };
}

describe("appendOlderRequests", () => {
  it("drops a page from the previous query after the visible list changed", () => {
    const ada = ready(["ada-new", "ada-old"], null);
    const next = appendOlderRequests(
      ada,
      { requests: [{ id: "bob-1" }, { id: "bob-2" }], nextBefore: "bob-cursor" },
      { query: anyQuery, cursor: "any-cursor", generation: 1 },
      { query: adaQuery, generation: 2 },
    );
    assert.equal(next, ada);
  });

  it("drops a delayed page when the same query and cursor belong to a newer load", () => {
    const reloaded = ready(["fresh-1", "fresh-2"], "cursor-1");
    const next = appendOlderRequests(
      reloaded,
      { requests: [{ id: "stale-older" }], nextBefore: null },
      { query: anyQuery, cursor: "cursor-1", generation: 1 },
      { query: anyQuery, generation: 3 },
    );
    assert.equal(next, reloaded);
  });

  it("appends the next page when the query and cursor still match", () => {
    const next = appendOlderRequests(
      ready(["ada-new"], "cursor-1"),
      { requests: [{ id: "ada-new" }, { id: "ada-old" }] },
      { query: adaQuery, cursor: "cursor-1", generation: 2 },
      { query: adaQuery, generation: 2 },
    );
    assert.deepEqual(next, ready(["ada-new", "ada-old"], null));
  });

  it("does not append onto a list that is still loading the new query", () => {
    const loading: PagedList<Row> = { status: "loading" };
    const next = appendOlderRequests(
      loading,
      { requests: [{ id: "bob-1" }], nextBefore: "older" },
      { query: adaQuery, cursor: "cursor-1", generation: 2 },
      { query: adaQuery, generation: 2 },
    );
    assert.equal(next, loading);
  });

  it("does not append when the visible cursor has already moved", () => {
    const current = ready(["ada-new", "ada-mid"], "cursor-2");
    const next = appendOlderRequests(
      current,
      { requests: [{ id: "ada-old" }], nextBefore: "cursor-3" },
      { query: adaQuery, cursor: "cursor-1", generation: 2 },
      { query: adaQuery, generation: 2 },
    );
    assert.equal(next, current);
  });
});

describe("olderPageBelongs", () => {
  it("rejects an earlier load of the same query", () => {
    assert.equal(olderPageBelongs({ query: anyQuery, generation: 1 }, { query: anyQuery, generation: 3 }), false);
  });

  it("rejects a different query", () => {
    assert.equal(olderPageBelongs({ query: anyQuery, generation: 1 }, { query: adaQuery, generation: 1 }), false);
  });

  it("accepts the load still on screen", () => {
    assert.equal(olderPageBelongs({ query: anyQuery, generation: 2 }, { query: anyQuery, generation: 2 }), true);
  });
});
