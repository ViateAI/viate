import { useCallback, useEffect, useRef, useState } from "react";
import { m } from "./paraglide/messages.js";
import {
  dismissToast,
  enqueueToast,
  expireToasts,
  nextDeadline,
  pauseToast,
  resumeToast,
  type NoticeFn,
  type ToastItem,
} from "./toast";

export type { NoticeFn };

export function useNotices(): {
  items: readonly ToastItem[];
  push: NoticeFn;
  dismiss: (id: string) => void;
  pause: (id: string) => void;
  resume: (id: string) => void;
} {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const push = useCallback<NoticeFn>((message, tone = "ok") => {
    if (!message) return;
    const id = `toast-${seq.current += 1}`;
    setItems((current) => enqueueToast(current, { id, tone, message, now: Date.now() }));
  }, []);
  const dismiss = useCallback((id: string) => {
    setItems((current) => dismissToast(current, id));
  }, []);
  const pause = useCallback((id: string) => {
    setItems((current) => pauseToast(current, id, Date.now()));
  }, []);
  const resume = useCallback((id: string) => {
    setItems((current) => resumeToast(current, id, Date.now()));
  }, []);

  useEffect(() => {
    const deadline = nextDeadline(items);
    if (deadline === null) return;
    const timer = window.setTimeout(() => {
      setItems((current) => expireToasts(current, Date.now()));
    }, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [items]);

  return { items, push, dismiss, pause, resume };
}

function ToastCard({
  item,
  onDismiss,
  onPause,
  onResume,
}: {
  item: ToastItem;
  onDismiss: (id: string) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
}) {
  const hovering = useRef(false);
  const focused = useRef(false);
  function hold(active: boolean) {
    if (active) onPause(item.id);
    else onResume(item.id);
  }
  return (
    <div
      className={`toast toast-${item.tone}`}
      role={item.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => {
        hovering.current = true;
        hold(true);
      }}
      onMouseLeave={() => {
        hovering.current = false;
        hold(focused.current);
      }}
      onFocus={() => {
        focused.current = true;
        hold(true);
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        focused.current = false;
        hold(hovering.current);
      }}
    >
      <p>{item.message}</p>
      <button type="button" className="ghost toast-close" aria-label={m.toast_dismiss()} onClick={() => onDismiss(item.id)}>
        {m.action_close()}
      </button>
    </div>
  );
}

export function ToastViewport({
  items,
  onDismiss,
  onPause,
  onResume,
}: {
  items: readonly ToastItem[];
  onDismiss: (id: string) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="toast-viewport">
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={onDismiss} onPause={onPause} onResume={onResume} />
      ))}
    </div>
  );
}
