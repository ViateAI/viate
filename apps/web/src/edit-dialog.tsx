import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isApiError } from "./api";
import { m } from "./paraglide/messages.js";

let protectEditorOnPop: (() => boolean) | undefined;

export function keepEditorOnPop(): boolean {
  return protectEditorOnPop?.() ?? false;
}

export function Modal({ title, onCancel, children }: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="edit-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

export function EditDialog({ title, target, description, submitLabel, disabled, errorLabel, extraAction, onCancel, onSave, children }: {
  title: string;
  target?: ReactNode;
  description?: ReactNode;
  submitLabel: string;
  disabled?: boolean;
  errorLabel: () => string;
  extraAction?: { label: string; onClick: () => Promise<void | string> };
  onCancel: () => void;
  onSave: () => Promise<void | string>;
  children: ReactNode;
}) {
  const submitting = useRef(false);
  const changed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const keepDraft = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const resumeFocus = useRef(false);

  useLayoutEffect(() => {
    const path = location.href;
    const state = history.state;
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!changed.current && !submitting.current) return;
      event.preventDefault();
      event.returnValue = true;
    }
    // Called by the shell before it unmounts the active editor for a history traversal.
    protectEditorOnPop = () => {
      if (location.href === path || (!submitting.current && !changed.current)) return false;
      history.pushState(state, "", path);
      if (!submitting.current) setConfirmDiscard(true);
      return true;
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      protectEditorOnPop = undefined;
    };
  }, []);

  useLayoutEffect(() => {
    if (confirmDiscard) {
      keepDraft.current?.focus();
    } else if (resumeFocus.current) {
      resumeFocus.current = false;
      cancel.current?.focus();
    }
  }, [confirmDiscard]);

  function markDirty() {
    changed.current = true;
    setDirty(true);
  }

  function resume() {
    resumeFocus.current = true;
    setConfirmDiscard(false);
  }

  function requestClose() {
    if (submitting.current) return;
    if (confirmDiscard) return resume();
    if (changed.current) setConfirmDiscard(true);
    else onCancel();
  }

  return (
    <Modal title={title} onCancel={requestClose}>
      {target ? <div className="edit-target">{target}</div> : null}
      {description ? <div className="meta">{description}</div> : null}
      <form
        className="form"
        onChange={(event) => {
          if (event.target instanceof Element && !event.target.hasAttribute("data-view-control")) markDirty();
        }}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("[data-draft-change]")) markDirty();
        }}
        onSubmit={async (event) => {
          event.preventDefault();
          if (submitting.current || confirmDiscard || disabled) return;
          submitting.current = true;
          setBusy(true);
          setError(null);
          try {
            const failure = await onSave();
            if (failure) {
              setError(failure);
              return;
            }
            changed.current = false;
            onCancel();
          } catch (err) {
            setError(isApiError(err) ? err.message : errorLabel());
          } finally {
            submitting.current = false;
            setBusy(false);
          }
        }}
      >
        <fieldset className="form edit-fields" disabled={busy || confirmDiscard}>
          {children}
        </fieldset>
        {error ? <p className="banner error" role="alert">{error}</p> : null}
        {confirmDiscard ? (
          <div className="edit-discard">
            <p role="status">{m.edit_discard_question()}</p>
            <div className="row-actions">
              <button ref={keepDraft} type="button" className="primary" onClick={resume}>{m.edit_keep()}</button>
              <button type="button" className="danger" onClick={onCancel}>{m.edit_discard()}</button>
            </div>
          </div>
        ) : null}
        <div className="row-actions" hidden={confirmDiscard}>
          <button type="submit" className="primary" disabled={busy || disabled || confirmDiscard}>
            {busy ? m.busy_saving() : submitLabel}
          </button>
          {extraAction ? (
            <button
              type="button"
              disabled={busy || confirmDiscard}
              onClick={async () => {
                if (submitting.current || confirmDiscard) return;
                submitting.current = true;
                setBusy(true);
                setError(null);
                try {
                  const failure = await extraAction.onClick();
                  if (failure) {
                    setError(failure);
                    return;
                  }
                  changed.current = false;
                  onCancel();
                } catch (err) {
                  setError(isApiError(err) ? err.message : errorLabel());
                } finally {
                  submitting.current = false;
                  setBusy(false);
                }
              }}
            >
              {extraAction.label}
            </button>
          ) : null}
          <button ref={cancel} type="button" className="ghost" disabled={busy} onClick={requestClose}>{m.action_cancel()}</button>
          {dirty && !busy ? <span className="meta">{m.edit_unsaved()}</span> : null}
        </div>
      </form>
    </Modal>
  );
}

// Used only when a mutation does not return all the data needed by the view.
// Never let a failed read turn a confirmed write into a retryable submission error.
export function useRefreshAfterWrite(refresh: () => Promise<void>) {
  const [stale, setStale] = useState(false);
  const [reading, setReading] = useState(false);
  const latest = useRef(0);
  async function read() {
    const request = ++latest.current;
    setReading(true);
    try {
      await refresh();
      if (request === latest.current) setStale(false);
    } catch {
      if (request === latest.current) setStale(true);
    } finally {
      if (request === latest.current) setReading(false);
    }
  }
  const warning = stale ? (
    <div className="banner warn edit-refresh">
      <p role="status">{m.edit_saved_refresh_failed()}</p>
      <button type="button" disabled={reading} onClick={() => void read()}>{m.edit_refresh()}</button>
    </div>
  ) : null;
  return { read, warning, reading, stale, applied: () => setStale(false) };
}
