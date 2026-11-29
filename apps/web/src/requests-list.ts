export type PagedList<T> =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; rows: T[]; nextBefore: string | null };

export type ListLoad = { query: string; generation: number };

// Query and cursor can match again after 任意 → user → 任意. The generation
// is the first-page load that asked for this page, so a late response cannot
// append, set an error, or clear loading on a newer list.
export function olderPageBelongs(request: ListLoad, active: ListLoad): boolean {
  return request.generation === active.generation && request.query === active.query;
}

export function appendOlderRequests<T extends { id: string }>(
  current: PagedList<T>,
  page: { requests: T[]; nextBefore?: string },
  request: ListLoad & { cursor: string },
  active: ListLoad,
): PagedList<T> {
  if (!olderPageBelongs(request, active)) return current;
  if (current.status !== "ready" || current.nextBefore !== request.cursor) return current;
  const seen = new Set(current.rows.map((row) => row.id));
  return {
    status: "ready",
    rows: [...current.rows, ...page.requests.filter((row) => !seen.has(row.id))],
    nextBefore: page.nextBefore ?? null,
  };
}
