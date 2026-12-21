export const EMPTY_MODEL_SELECTION: ReadonlySet<string> = new Set();

export interface ModelSelectionState {
  selectedIds: string[];
  selectedCount: number;
  allSelected: boolean;
  indeterminate: boolean;
}

export function toggleModelSelection(
  selectedIds: ReadonlySet<string>,
  modelId: string,
): ReadonlySet<string> {
  const next = new Set(selectedIds);
  if (next.has(modelId)) {
    next.delete(modelId);
  } else {
    next.add(modelId);
  }
  return next;
}

export function pruneModelSelection(
  selectedIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): ReadonlySet<string> {
  if (selectedIds.size === 0) {
    return selectedIds;
  }
  if (visibleIds.length === 0) {
    return EMPTY_MODEL_SELECTION;
  }
  const visible = new Set(visibleIds);
  let changed = false;
  for (const id of selectedIds) {
    if (!visible.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return selectedIds;
  }
  const next = new Set<string>();
  for (const id of visibleIds) {
    if (selectedIds.has(id)) {
      next.add(id);
    }
  }
  return next.size === 0 ? EMPTY_MODEL_SELECTION : next;
}

export function toggleAllVisibleSelection(
  selectedIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): ReadonlySet<string> {
  if (visibleIds.length === 0) {
    return EMPTY_MODEL_SELECTION;
  }
  const allVisibleSelected = visibleIds.every((id) => selectedIds.has(id));
  if (allVisibleSelected) {
    return EMPTY_MODEL_SELECTION;
  }
  return new Set(visibleIds);
}

export function getModelSelectionState(
  selectedIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): ModelSelectionState {
  const selected: string[] = [];
  for (const id of visibleIds) {
    if (selectedIds.has(id)) {
      selected.push(id);
    }
  }
  const selectedCount = selected.length;
  const allSelected = visibleIds.length > 0 && selectedCount === visibleIds.length;
  const indeterminate = selectedCount > 0 && selectedCount < visibleIds.length;
  return {
    selectedIds: selected,
    selectedCount,
    allSelected,
    indeterminate,
  };
}
