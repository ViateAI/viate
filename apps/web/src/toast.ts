export type NoticeTone = "ok" | "warn" | "error";

export type NoticeFn = (message: string | null, tone?: NoticeTone) => void;

export type ToastItem = {
  id: string;
  tone: NoticeTone;
  message: string;
  durationMs: number;
  remainingMs: number;
  deadline: number | null;
};

export const TOAST_LIMIT = 3;

export const TOAST_DURATION_MS: Record<NoticeTone, number> = {
  ok: 4000,
  warn: 5000,
  error: 6000,
};

export function enqueueToast(
  items: readonly ToastItem[],
  input: { id: string; tone: NoticeTone; message: string; now: number },
): ToastItem[] {
  const durationMs = TOAST_DURATION_MS[input.tone];
  const index = items.findIndex((item) => item.tone === input.tone && item.message === input.message);
  if (index >= 0) {
    const current = items[index];
    if (!current) return [...items];
    const next = items.slice();
    next[index] = {
      ...current,
      durationMs,
      remainingMs: durationMs,
      deadline: current.deadline === null ? null : input.now + durationMs,
    };
    return next;
  }
  const created: ToastItem = {
    id: input.id,
    tone: input.tone,
    message: input.message,
    durationMs,
    remainingMs: durationMs,
    deadline: input.now + durationMs,
  };
  const next = [...items, created];
  return next.length > TOAST_LIMIT ? next.slice(next.length - TOAST_LIMIT) : next;
}

export function dismissToast(items: readonly ToastItem[], id: string): ToastItem[] {
  return items.filter((item) => item.id !== id);
}

export function pauseToast(items: readonly ToastItem[], id: string, now: number): ToastItem[] {
  return items.map((item) => {
    if (item.id !== id || item.deadline === null) return item;
    return { ...item, remainingMs: Math.max(0, item.deadline - now), deadline: null };
  });
}

export function resumeToast(items: readonly ToastItem[], id: string, now: number): ToastItem[] {
  return items.map((item) => {
    if (item.id !== id || item.deadline !== null) return item;
    return { ...item, deadline: now + item.remainingMs };
  });
}

export function expireToasts(items: readonly ToastItem[], now: number): ToastItem[] {
  return items.filter((item) => item.deadline === null || item.deadline > now);
}

export function nextDeadline(items: readonly ToastItem[]): number | null {
  let soonest: number | null = null;
  for (const item of items) {
    if (item.deadline === null) continue;
    if (soonest === null || item.deadline < soonest) soonest = item.deadline;
  }
  return soonest;
}

export function actionFailure(
  loaded: boolean,
  onNotice: NoticeFn,
  setPageError: (message: string | null) => void,
  message: string,
): void {
  if (loaded) onNotice(message, "error");
  else setPageError(message);
}
