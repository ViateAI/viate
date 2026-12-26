import { useId, useRef, useState } from "react";
import { api, type ClientApiKey } from "./api";
import { EditDialog, Modal } from "./edit-dialog";
import { formatDateTime } from "./format";
import { m } from "./paraglide/messages.js";

const NANO_PER_USD = 1_000_000_000n;
const MAX_BUDGET_NANO = 9007199254740991n;
const POSITIVE_USD_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/;

export type KeyBudgetState = "open" | "held" | "spent" | "over" | "free" | "bot";

export type BudgetMode = "free" | "limit";

export function parseUsdNano(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  const trimmed = raw.trim();
  if (!POSITIVE_USD_TEXT.test(trimmed)) return 0n;
  const [whole, fraction = ""] = trimmed.split(".");
  return BigInt(whole ?? "0") * NANO_PER_USD + BigInt(fraction.padEnd(9, "0"));
}

export function formatUsdText(nano: bigint): string {
  const negative = nano < 0n;
  const abs = negative ? -nano : nano;
  const whole = abs / NANO_PER_USD;
  let fraction = (abs % NANO_PER_USD).toString().padStart(9, "0").replace(/0+$/, "");
  if (fraction.length < 2) {
    fraction = fraction.padEnd(2, "0");
  }
  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}

export function formatDollars(nano: bigint): string {
  return `$${formatUsdText(nano)}`;
}

export function clampZero(nano: bigint): bigint {
  return nano < 0n ? 0n : nano;
}

export function isBudgetEditable(key: ClientApiKey): boolean {
  return !key.managed && key.kind !== "bot";
}

export function keyBudgetNumbers(key: ClientApiKey): {
  limit: bigint | null;
  spent: bigint;
  reserved: bigint;
  available: bigint | null;
  tracked: boolean;
} {
  const limit = key.budgetLimitUsd != null ? parseUsdNano(key.budgetLimitUsd) : null;
  const spent = parseUsdNano(key.budgetSpentUsd);
  const reserved = parseUsdNano(key.budgetReservedUsd);
  const available = limit === null ? null : clampZero(limit - spent - reserved);
  return {
    limit,
    spent,
    reserved,
    available,
    tracked: Boolean(key.budgetTrackedSince),
  };
}

export function keyBudgetState(key: ClientApiKey): KeyBudgetState {
  if (!isBudgetEditable(key)) return "bot";
  const { limit, spent, available } = keyBudgetNumbers(key);
  if (limit === null) return "free";
  if (spent > limit) return "over";
  if (spent === limit) return "spent";
  if (available === 0n) return "held";
  return "open";
}

export function keyBudgetStateLabel(state: KeyBudgetState): string {
  if (state === "open") return m.portal_budget_state_open();
  if (state === "held") return m.portal_budget_state_held();
  if (state === "spent") return m.portal_budget_state_spent();
  if (state === "over") return m.portal_budget_state_over();
  if (state === "free") return m.portal_budget_state_free();
  return m.portal_key_managed();
}

export function validateBudgetAmount(raw: string): { nano: bigint; error: null } | { nano: null; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { nano: null, error: m.portal_budget_err_empty() };
  }
  if (/^\d+\.\d{10,}$/.test(trimmed)) {
    return { nano: null, error: m.portal_budget_err_decimals() };
  }
  if (!POSITIVE_USD_TEXT.test(trimmed)) {
    return { nano: null, error: m.portal_budget_err_positive() };
  }
  const nano = parseUsdNano(trimmed);
  if (nano === 0n) {
    return { nano: null, error: m.portal_budget_err_positive() };
  }
  if (nano > MAX_BUDGET_NANO) {
    return { nano: null, error: m.portal_budget_err_max() };
  }
  return { nano, error: null };
}

export function BudgetFields({
  mode,
  amount,
  touched,
  existingKey,
  amountRef,
  onModeChange,
  onAmountChange,
  onAmountBlur,
}: {
  mode: BudgetMode;
  amount: string;
  touched: boolean;
  existingKey: ClientApiKey | null;
  amountRef?: React.RefObject<HTMLInputElement | null>;
  onModeChange: (mode: BudgetMode) => void;
  onAmountChange: (value: string) => void;
  onAmountBlur: () => void;
}) {
  const inputId = useId();
  const validationId = useId();
  const explanationId = useId();
  const radioName = useId();

  const existingNums = existingKey ? keyBudgetNumbers(existingKey) : null;
  const currentlyLimited = existingNums?.limit !== null && existingNums !== null;
  const tracked = existingNums?.tracked ?? false;
  const validation = mode === "limit" ? validateBudgetAmount(amount) : { nano: null, error: null };
  const showValidation = mode === "limit" && touched && Boolean(validation.error);

  const previewAvailable =
    existingKey && tracked && mode === "limit" && validation.nano !== null && existingNums
      ? clampZero(validation.nano - existingNums.spent - existingNums.reserved)
      : null;

  let previewTone: "" | "warn" | "danger" = "";
  let previewWarning: string | null = null;
  if (previewAvailable === 0n && validation.nano !== null && existingNums) {
    if (existingNums.spent < validation.nano) {
      previewTone = "warn";
      previewWarning = m.portal_budget_warn_held();
    } else if (existingNums.spent > validation.nano) {
      previewTone = "danger";
      previewWarning = m.portal_budget_warn_over({
        amount: formatDollars(existingNums.spent - validation.nano),
      });
    } else {
      previewTone = "danger";
      previewWarning = m.portal_budget_warn_blocked();
    }
  }

  let explanation: string;
  if (mode === "free") {
    if (currentlyLimited) {
      explanation = m.portal_budget_desc_remove();
    } else if (tracked) {
      explanation = m.portal_budget_desc_free_tracked();
    } else {
      explanation = m.portal_budget_desc_free_new();
    }
  } else if (tracked) {
    explanation = previewAvailable === 0n ? m.portal_budget_desc_total_only() : m.portal_budget_desc_total_over();
  } else {
    explanation = m.portal_budget_desc_first();
  }

  return (
    <div className={existingKey ? "budget-section" : "budget-section budget-section--divided"}>
      <fieldset className="budget-fieldset">
        <legend>{m.portal_budget_legend()}</legend>
        <div className="budget-radios">
          <label className="budget-radio">
            <input
              type="radio"
              name={radioName}
              value="free"
              checked={mode === "free"}
              onChange={() => onModeChange("free")}
            />
            <span>{m.portal_budget_state_free()}</span>
          </label>
          <label className="budget-radio">
            <input
              type="radio"
              name={radioName}
              value="limit"
              checked={mode === "limit"}
              onChange={() => onModeChange("limit")}
            />
            <span>{m.portal_budget_mode_limit()}</span>
          </label>
        </div>
      </fieldset>

      {mode === "limit" ? (
        <div className="budget-amount-block">
          <label htmlFor={inputId}>{m.portal_budget_amount_label()}</label>
          <div className="budget-usd-input">
            <input
              ref={amountRef}
              id={inputId}
              type="text"
              autoComplete="off"
              maxLength={40}
              inputMode="decimal"
              placeholder={m.portal_budget_amount_placeholder()}
              value={amount}
              aria-invalid={showValidation ? "true" : "false"}
              aria-describedby={showValidation ? `${validationId} ${explanationId}` : explanationId}
              onChange={(event) => onAmountChange(event.target.value)}
              onBlur={onAmountBlur}
            />
            <span className="budget-usd-suffix" aria-hidden="true">USD</span>
          </div>
          {showValidation ? (
            <p id={validationId} className="budget-field-error" role="alert">
              {validation.error}
            </p>
          ) : null}
        </div>
      ) : null}

      {previewAvailable !== null ? (
        <div className="budget-preview" aria-live="polite">
          <span>{m.portal_budget_preview_label()}</span>
          <strong className={`key-money-num${previewTone === "warn" ? " budget-tone-warn" : previewTone === "danger" ? " budget-tone-danger" : ""}`}>
            {formatDollars(previewAvailable)}
          </strong>
          {previewWarning ? (
            <p className={`budget-tip${previewTone === "warn" ? " budget-tone-warn" : " budget-tone-danger"}`}>
              {previewWarning}
            </p>
          ) : null}
        </div>
      ) : null}

      <p id={explanationId} className="budget-desc">{explanation}</p>
    </div>
  );
}

export function EditKeyBudgetDialog({
  apiKey,
  onSaved,
  onCancel,
}: {
  apiKey: ClientApiKey;
  onSaved: (updated: ClientApiKey) => void;
  onCancel: () => void;
}) {
  const nums = keyBudgetNumbers(apiKey);
  const currentlyLimited = nums.limit !== null;
  const [mode, setMode] = useState<BudgetMode>("limit");
  const [amount, setAmount] = useState(nums.limit !== null ? formatUsdText(nums.limit) : "");
  const [touched, setTouched] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);

  const validation = mode === "limit" ? validateBudgetAmount(amount) : { nano: null, error: null };
  const nextLimitNano = mode === "limit" ? validation.nano : null;
  const unchanged = (mode === "free" && !currentlyLimited) || (mode === "limit" && !validation.error && nums.limit === nextLimitNano);
  const submitDisabled = Boolean(validation.error) || unchanged;
  const submitLabel = mode === "limit"
    ? m.portal_budget_action_save()
    : currentlyLimited
      ? m.portal_budget_action_remove()
      : m.portal_budget_action_save();

  const statsLong =
    nums.tracked &&
    [nums.spent, nums.reserved, nums.available].some((value) => value !== null && formatUsdText(value).length > 10);

  return (
    <EditDialog
      title={currentlyLimited ? m.portal_budget_action_edit() : m.portal_budget_action_set()}
      target={
        <span className="budget-dialog-target">
          <strong>{apiKey.name}</strong>
          <code>{apiKey.prefix}…</code>
        </span>
      }
      submitLabel={submitLabel}
      disabled={submitDisabled}
      errorLabel={m.portal_budget_err_save}
      onCancel={onCancel}
      onSave={async () => {
        if (mode === "limit") {
          const checked = validateBudgetAmount(amount);
          if (checked.error) {
            setTouched(true);
            return checked.error;
          }
        }
        const result = await api<{ apiKey: ClientApiKey }>(`/api/portal/keys/${apiKey.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            budgetLimitUsd: mode === "limit" ? amount.trim() : null,
          }),
        });
        onSaved(result.apiKey);
      }}
    >
      {nums.tracked ? (
        <div className="budget-stats-wrap">
          <dl className={`budget-totals${statsLong ? " budget-totals--wide" : ""}`}>
            <div>
              <dt>{m.portal_keys_col_spent()}</dt>
              <dd className="key-money-num">{formatDollars(nums.spent)}</dd>
            </div>
            <div>
              <dt>{m.portal_keys_col_reserved()}</dt>
              <dd className="key-money-num">{formatDollars(nums.reserved)}</dd>
            </div>
            <div>
              <dt>{m.portal_keys_col_available()}</dt>
              <dd className="key-money-num">
                {nums.available === null ? m.portal_budget_state_free() : formatDollars(nums.available)}
              </dd>
            </div>
          </dl>
          {apiKey.budgetTrackedSince ? (
            <p className="meta">
              {m.portal_budget_tracked_since({ time: formatDateTime(apiKey.budgetTrackedSince) })}
            </p>
          ) : null}
        </div>
      ) : null}
      <BudgetFields
        mode={mode}
        amount={amount}
        touched={touched}
        existingKey={apiKey}
        amountRef={amountRef}
        onModeChange={(nextMode) => {
          setMode(nextMode);
          setTouched(false);
          if (nextMode === "limit") {
            queueMicrotask(() => amountRef.current?.focus());
          }
        }}
        onAmountChange={(value) => {
          setAmount(value);
          setTouched(true);
        }}
        onAmountBlur={() => {
          if (mode === "limit") setTouched(true);
        }}
      />
    </EditDialog>
  );
}

export function BudgetHelpModal({ onClose }: { onClose: () => void }) {
  const rules = [
    [m.portal_budget_help_r1_title(), m.portal_budget_help_r1_body()],
    [m.portal_budget_help_r2_title(), m.portal_budget_help_r2_body()],
    [m.portal_budget_help_r3_title(), m.portal_budget_help_r3_body()],
    [m.portal_budget_help_r4_title(), m.portal_budget_help_r4_body()],
  ] as const;

  return (
    <Modal title={m.portal_budget_help()} onCancel={onClose}>
      <div className="budget-rules">
        {rules.map(([heading, body]) => (
          <div key={heading}>
            <h3>{heading}</h3>
            <p>{body}</p>
          </div>
        ))}
      </div>
      <div className="row-actions">
        <button type="button" className="primary" onClick={onClose}>
          {m.action_close()}
        </button>
      </div>
    </Modal>
  );
}
