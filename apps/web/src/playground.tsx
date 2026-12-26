import { useEffect, useId, useState, type FormEvent } from "react";
import { api, currentCsrf, isApiError, type ClientApiKey, type GatewayUser } from "./api";
import { formatCount } from "./format";
import { EditKeyBudgetDialog, formatDollars, isBudgetEditable, keyBudgetNumbers } from "./key-budget";
import { m } from "./paraglide/messages.js";
import type { NoticeFn } from "./toast";

type PlayModel = { id: string; name?: string };

type Turn = { role: "user" | "assistant"; content: string };

type Exchange = {
  status: number | null;
  elapsedMs: number;
  raw: string;
  promptTokens: number | null;
  completionTokens: number | null;
  error: string | null;
};

export function PlaygroundPage({
  onNotice,
  onUser,
}: {
  onNotice?: NoticeFn;
  onUser?: (user: GatewayUser) => void;
} = {}) {
  const hintId = useId();
  const [keys, setKeys] = useState<ClientApiKey[] | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyId, setKeyId] = useState("");
  const [models, setModels] = useState<PlayModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [system, setSystem] = useState("");
  const [draft, setDraft] = useState({ text: "" });
  const [turns, setTurns] = useState<Turn[]>([]);
  const [exchange, setExchange] = useState<Exchange | null>(null);
  const [sending, setSending] = useState(false);
  const [editingBudget, setEditingBudget] = useState<ClientApiKey | null>(null);

  function refreshKeysAndBalance() {
    api<{ apiKeys: ClientApiKey[] }>("/api/portal/keys")
      .then((result) => setKeys(result.apiKeys))
      .catch(() => undefined);
    if (onUser) {
      api<{ user: GatewayUser }>("/api/portal/usage")
        .then((result) => onUser(result.user))
        .catch(() => undefined);
    }
  }

  useEffect(() => {
    let cancelled = false;
    api<{ apiKeys: ClientApiKey[] }>("/api/portal/keys")
      .then((result) => {
        if (cancelled) return;
        setKeys(result.apiKeys);
        setKeyId((current) => current || result.apiKeys[0]?.id || "");
      })
      .catch((error) => {
        if (cancelled) return;
        setKeys([]);
        setKeysError(isApiError(error) ? error.message : m.portal_playground_keys_error());
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!keyId) {
      setModels([]);
      setModelId("");
      setModelsError(null);
      return;
    }
    let cancelled = false;
    setModelsLoading(true);
    setModelsError(null);
    api<{ data: PlayModel[] }>(`/api/portal/playground/models?keyId=${encodeURIComponent(keyId)}`)
      .then((result) => {
        if (cancelled) return;
        const next = result.data ?? [];
        setModels(next);
        setModelId((current) => (next.some((model) => model.id === current) ? current : ""));
      })
      .catch((error) => {
        if (cancelled) return;
        setModels([]);
        setModelId("");
        setModelsError(isApiError(error) ? error.message : m.portal_playground_models_error());
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [keyId]);

  const noKeys = keys !== null && keys.length === 0;
  const selectedKey = keys?.find((item) => item.id === keyId) ?? null;
  const selectedKeyBudget = selectedKey ? keyBudgetNumbers(selectedKey) : null;
  const isKeyBudgetError = exchange?.status === 402 && exchange.error === "insufficient api key budget";
  const needsModel = Boolean(keyId) && !modelsLoading && !modelsError && !modelId;
  const sendDisabled = sending || noKeys || !keyId || !modelId || !draft.text.trim() || modelsLoading;

  async function send(event: FormEvent) {
    event.preventDefault();
    const submittedDraft = draft;
    const text = submittedDraft.text.trim();
    if (sendDisabled || !text) return;
    const messages = [
      ...(system.trim() ? [{ role: "system" as const, content: system }] : []),
      ...turns,
      { role: "user" as const, content: text },
    ];
    setSending(true);
    setExchange(null);
    try {
      const result = await postChat({ keyId, model: modelId, messages });
      if (result.status >= 200 && result.status < 300) {
        const content = assistantText(result.data);
        setTurns((current) => [...current, { role: "user", content: text }, { role: "assistant", content: content ?? "" }]);
        // An edit creates a new draft even if the user retypes the submitted text.
        setDraft((current) => (current === submittedDraft ? { text: "" } : current));
        const usage = usageOf(result.data);
        setExchange({
          status: result.status,
          elapsedMs: result.elapsedMs,
          raw: result.data && typeof result.data === "object" ? JSON.stringify(result.data, null, 2) : result.text,
          promptTokens: usage.prompt,
          completionTokens: usage.completion,
          error: null,
        });
      } else {
        setExchange({
          status: result.status,
          elapsedMs: result.elapsedMs,
          raw: result.data && typeof result.data === "object" ? JSON.stringify(result.data, null, 2) : result.text,
          promptTokens: null,
          completionTokens: null,
          error: errorMessage(result.data, result.status),
        });
      }
    } catch {
      setExchange({
        status: null,
        elapsedMs: 0,
        raw: "",
        promptTokens: null,
        completionTokens: null,
        error: m.portal_playground_network(),
      });
    } finally {
      setSending(false);
      refreshKeysAndBalance();
    }
  }

  return (
    <div className="playground">
      <form className="panel form playground-controls" onSubmit={(event) => void send(event)}>
        {keysError ? <p className="banner error" role="alert">{keysError}</p> : null}
        {noKeys ? (
          <div className="empty">
            <strong>{m.portal_playground_empty_title()}</strong>
            <p>{m.portal_playground_empty_body()}</p>
            <a href="/portal">{m.portal_playground_create_key()}</a>
          </div>
        ) : null}
        <label>
          {m.portal_playground_key()}
          <select
            value={keyId}
            onChange={(event) => {
              setKeyId(event.target.value);
              setExchange(null);
            }}
            disabled={keys === null || noKeys}
          >
            {keys === null ? <option value="">{m.portal_playground_loading_keys()}</option> : null}
            {noKeys ? <option value="">{m.portal_playground_select_key()}</option> : null}
            {keys?.map((key) => (
              <option key={key.id} value={key.id}>
                {key.name} · {key.prefix}…{key.kind === "bot" ? ` · ${m.portal_playground_bot()}` : ""}
              </option>
            ))}
          </select>
        </label>
        {selectedKey && selectedKeyBudget ? (
          <p className="meta playground-budget-meta">
            {!isBudgetEditable(selectedKey)
              ? m.portal_key_managed()
              : selectedKeyBudget.limit === null
                ? m.portal_budget_state_free()
                : m.portal_playground_budget_summary({
                    available: formatDollars(selectedKeyBudget.available ?? 0n),
                    reserved: formatDollars(selectedKeyBudget.reserved),
                  })}
          </p>
        ) : null}
        <label>
          {m.portal_playground_model()}
          <select
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            disabled={!keyId || modelsLoading || models.length === 0}
          >
            <option value="">
              {modelsLoading ? m.portal_playground_loading_models() : m.portal_playground_select_model()}
            </option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>{model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id}</option>
            ))}
          </select>
        </label>
        {modelsError ? <p className="banner error" role="alert">{modelsError}</p> : null}
        {!modelsLoading && keyId && models.length === 0 && !modelsError ? (
          <p className="meta">{m.portal_playground_no_models()}</p>
        ) : null}
        <label>
          {m.portal_playground_system()}
          <textarea
            value={system}
            onChange={(event) => setSystem(event.target.value)}
            placeholder={m.portal_playground_system_optional()}
          />
        </label>
        <label>
          {m.portal_playground_message()}
          <textarea
            value={draft.text}
            onChange={(event) => setDraft({ text: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
        </label>
        {needsModel ? <p className="meta" id={hintId}>{m.portal_playground_need_model()}</p> : null}
        <div className="playground-actions">
          <button className="primary" type="submit" disabled={sendDisabled} aria-describedby={needsModel ? hintId : undefined}>
            {sending ? m.portal_playground_sending() : m.portal_playground_send()}
          </button>
          <button
            className="ghost"
            type="button"
            onClick={() => {
              setTurns([]);
              setExchange(null);
              setDraft({ text: "" });
            }}
            disabled={sending || (turns.length === 0 && !draft.text && !exchange)}
          >
            {m.portal_playground_clear()}
          </button>
        </div>
      </form>
      <section className="panel playground-thread" aria-live="polite">
        {turns.length === 0 && !exchange ? <p className="empty">{m.portal_playground_thread_empty()}</p> : null}
        {turns.length > 0 ? (
          <ol className="playground-turns">
            {turns.map((turn, index) => (
              <li key={`${turn.role}-${index}`} className="playground-turn">
                <span className="meta">{turn.role === "user" ? m.portal_playground_you() : m.portal_playground_assistant()}</span>
                <p>{turn.content || (turn.role === "assistant" ? m.portal_playground_no_text() : "")}</p>
              </li>
            ))}
          </ol>
        ) : null}
        {exchange?.error ? (
          <div className="playground-error-block" role="alert">
            <p className="banner error">
              {exchange.status === null ? exchange.error : `${exchange.status} · ${exchange.error}`}
            </p>
            {isKeyBudgetError ? (
              <div className="playground-budget-recover">
                <p className="meta">{m.portal_playground_budget_exhausted_hint()}</p>
                {selectedKey && isBudgetEditable(selectedKey) ? (
                  <div className="playground-actions">
                    <button type="button" onClick={() => setEditingBudget(selectedKey)}>
                      {m.portal_playground_manage_budget()}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {exchange && exchange.status !== null ? (
          <>
            <dl className="meta-list">
              <div>
                <dt>{m.portal_playground_status()}</dt>
                <dd>{exchange.status}</dd>
              </div>
              <div>
                <dt>{m.portal_playground_latency()}</dt>
                <dd>{m.portal_playground_ms({ ms: formatCount(exchange.elapsedMs) })}</dd>
              </div>
              {exchange.promptTokens !== null ? (
                <div>
                  <dt>{m.portal_playground_prompt_tokens()}</dt>
                  <dd>{formatCount(exchange.promptTokens)}</dd>
                </div>
              ) : null}
              {exchange.completionTokens !== null ? (
                <div>
                  <dt>{m.portal_playground_completion_tokens()}</dt>
                  <dd>{formatCount(exchange.completionTokens)}</dd>
                </div>
              ) : null}
            </dl>
            {exchange.error === null && exchange.promptTokens === null && exchange.completionTokens === null ? (
              <p className="meta">{m.portal_playground_usage_missing()}</p>
            ) : null}
            <details className="playground-raw">
              <summary>{m.portal_playground_raw()}</summary>
              <pre className="payload-pre">{exchange.raw || m.portal_playground_raw_empty()}</pre>
            </details>
          </>
        ) : null}
      </section>
      {editingBudget ? (
        <EditKeyBudgetDialog
          apiKey={editingBudget}
          onCancel={() => setEditingBudget(null)}
          onSaved={(updated) => {
            setKeys((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? null);
            setExchange((current) =>
              current?.status === 402 && current.error === "insufficient api key budget" ? null : current,
            );
            const nums = keyBudgetNumbers(updated);
            onNotice?.(
              nums.limit === null
                ? m.portal_budget_toast_removed()
                : m.portal_budget_toast_saved({ amount: formatDollars(nums.available ?? 0n) }),
            );
          }}
        />
      ) : null}
    </div>
  );
}

async function postChat(body: unknown): Promise<{ status: number; text: string; data: unknown; elapsedMs: number }> {
  const headers = new Headers({ "content-type": "application/json" });
  const csrf = currentCsrf();
  if (csrf) headers.set("x-viate-csrf", csrf);
  const started = performance.now();
  const response = await fetch("/api/portal/playground/chat/completions", {
    method: "POST",
    headers,
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }
  return { status: response.status, text, data, elapsedMs: Math.max(0, Math.round(performance.now() - started)) };
}

function assistantText(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("choices" in data) || !Array.isArray(data.choices)) return null;
  const choice = data.choices[0];
  if (!choice || typeof choice !== "object" || !("message" in choice)) return null;
  const message = choice.message;
  if (!message || typeof message !== "object" || !("content" in message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
    return "";
  }).join("");
}

function usageOf(data: unknown): { prompt: number | null; completion: number | null } {
  if (!data || typeof data !== "object" || !("usage" in data) || !data.usage || typeof data.usage !== "object") {
    return { prompt: null, completion: null };
  }
  const usage = data.usage;
  return {
    prompt: "prompt_tokens" in usage && typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null,
    completion: "completion_tokens" in usage && typeof usage.completion_tokens === "number" ? usage.completion_tokens : null,
  };
}

function errorMessage(data: unknown, status: number): string {
  if (
    data &&
    typeof data === "object" &&
    "error" in data &&
    data.error &&
    typeof data.error === "object" &&
    "message" in data.error &&
    typeof data.error.message === "string" &&
    data.error.message
  ) {
    return data.error.message;
  }
  return m.portal_playground_failed({ status: String(status) });
}
