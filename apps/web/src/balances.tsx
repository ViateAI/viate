import { useEffect, useRef, useState } from "react";
import { formatMoney, formatNumber as formatLocaleNumber, formatRelativeTime } from "./format";
import { m } from "./paraglide/messages.js";
import { api, isApiError, type SubscriptionLevel, type SubscriptionUsageView, type SubscriptionView } from "./api";
import { autoRefreshWaves, canAutoRefresh, refreshProviderSequence, sameProviderGapMs } from "./balance-refresh";
import { Metric, MetricStrip } from "./metrics";
import { PageActions } from "./page-actions";
import { type NoticeFn } from "./toast";

const MODEL_PREVIEW = 6;

export function BalancesPage({
  focusId,
  onConfigure,
  onNotice,
}: {
  focusId: string | null;
  onConfigure: (connectionId: string) => void;
  onNotice: NoticeFn;
}) {
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[] | null>(null);
  const [error, setError] = useState<{ message: string; connectionId: string | null } | null>(null);
  const [refreshing, setRefreshing] = useState<ReadonlySet<string>>(() => new Set());
  const [bulk, setBulk] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, true>>({});
  const [detailsOpen, setDetailsOpen] = useState<Record<string, boolean>>({});
  const alive = useRef(true);
  const inflight = useRef(new Map<string, Promise<void>>());
  const listed = useRef(false);
  const openedFocus = useRef<string | null>(null);

  function refreshOne(connectionId: string, clearError = false): Promise<void> {
    const existing = inflight.current.get(connectionId);
    if (existing) {
      return existing;
    }
    const run = (async () => {
      setRefreshing((current) => {
        const next = new Set(current);
        next.add(connectionId);
        return next;
      });
      if (clearError) {
        setError(null);
      }
      try {
        const result = await api<{ subscription: SubscriptionView }>(
          `/api/admin/connections/${connectionId}/subscription/refresh`,
          { method: "POST" },
        );
        setSubscriptions((current) =>
          current?.map((item) => (item.connectionId === connectionId ? result.subscription : item)) ?? [result.subscription],
        );
        setError((current) => (current?.connectionId === connectionId ? null : current));
      } catch (err) {
        const message = isApiError(err) ? err.message : m.error_refresh();
        if (listed.current) onNotice(message, "error");
        else setError({ message, connectionId });
      } finally {
        inflight.current.delete(connectionId);
        setRefreshing((current) => {
          if (!current.has(connectionId)) {
            return current;
          }
          const next = new Set(current);
          next.delete(connectionId);
          return next;
        });
      }
    })();
    inflight.current.set(connectionId, run);
    return run;
  }

  useEffect(() => {
    let active = true;
    alive.current = true;
    void (async () => {
      try {
        const result = await api<{ subscriptions: SubscriptionView[] }>("/api/admin/subscriptions");
        if (!active) {
          return;
        }
        setSubscriptions(result.subscriptions);
        listed.current = true;
        const now = Date.now();
        const due = result.subscriptions
          .filter((view) => canAutoRefresh(view, now))
          .sort((left, right) => attention(left) - attention(right) || left.displayLabel.localeCompare(right.displayLabel));
        for (const group of autoRefreshWaves(due)) {
          void refreshProviderSequence(group, {
            gapMs: sameProviderGapMs,
            wait: delay,
            refresh: (view) => refreshOne(view.connectionId),
            cancelled: () => !active,
          });
        }
      } catch (err) {
        if (!active) {
          return;
        }
        setError({ message: isApiError(err) ? err.message : m.error_load_balances(), connectionId: null });
      }
    })();
    return () => {
      active = false;
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!focusId || !subscriptions?.some((view) => view.connectionId === focusId)) return;
    if (openedFocus.current === focusId) return;
    openedFocus.current = focusId;
    setDetailsOpen((current) => ({ ...current, [focusId]: true }));
    document.getElementById(`balance-${focusId}`)?.scrollIntoView({ block: "start" });
  }, [focusId, subscriptions]);

  const sorted = [...(subscriptions ?? [])].sort(
    (left, right) => attention(left) - attention(right) || left.displayLabel.localeCompare(right.displayLabel),
  );
  const unreported = sorted.filter((item) => item.support === "unsupported");
  const reported = sorted.filter((item) => item.support !== "unsupported");
  const reporting = reported.filter((item) => item.status === "ok").length;
  const exhausted = reported.filter((item) => item.level === "exhausted").length;
  const low = reported.filter((item) => item.level === "low").length;
  const failed = reported.filter((item) => item.status === "failed").length;

  return (
    <section className="stack">
      <PageActions>
        <button
          type="button"
          disabled={bulk !== null || sorted.every((item) => !canRefresh(item))}
          onClick={() => {
            const targets = sorted.filter(canRefresh);
            setBulk(`0/${targets.length}`);
            void (async () => {
              for (let index = 0; index < targets.length; index += 1) {
                if (!alive.current) {
                  return;
                }
                const target = targets[index];
                if (!target) {
                  continue;
                }
                setBulk(`${index + 1}/${targets.length}`);
                await refreshOne(target.connectionId, true);
              }
              if (alive.current) {
                setBulk(null);
              }
            })();
          }}
        >
          {bulk ? bulk : m.action_refresh_all()}
        </button>
      </PageActions>
      {error ? <p className="banner error" role="alert">{error.message}</p> : null}
      {sorted.length > 0 ? (
        <MetricStrip>
          <Metric label={m.balances_stat_reporting()} value={String(reporting)} />
          {exhausted > 0 ? <Metric label={m.balances_stat_exhausted()} value={String(exhausted)} tone="warn" /> : null}
          {low > 0 ? <Metric label={m.balances_stat_low()} value={String(low)} tone="warn" /> : null}
          {failed > 0 ? <Metric label={m.balances_stat_failed()} value={String(failed)} tone="error" /> : null}
        </MetricStrip>
      ) : null}
      {subscriptions === null && !error ? <p className="empty">{m.balances_loading()}</p> : null}
      {subscriptions && subscriptions.length === 0 ? (
        <div className="empty">
          <strong>{m.connections_empty_title()}</strong>
          {m.balances_empty_body()}
        </div>
      ) : null}
      {reported.length > 0 ? (
        <div className="resource-list">
          {reported.map((view) => {
            const open = detailsOpen[view.connectionId] === true;
            const urgent = view.usages.length > 0 ? worstUsage(view.usages) : null;
            return (
              <article
                className={`resource balance-card${focusId === view.connectionId ? " is-focused" : ""}`}
                id={`balance-${view.connectionId}`}
                key={view.connectionId}
              >
                <div className="balance-identity">
                  <div className="resource-title-row">
                    <h2>{view.displayLabel || view.providerId}</h2>
                    <StatusText tone={view.active ? "ok" : "neutral"}>{view.active ? m.status_active() : m.status_inactive()}</StatusText>
                    <StatusText tone={statusTone(view)}>{statusLabel(view)}</StatusText>
                  </div>
                  <p className="meta">{view.plan ? `${view.plan} · ${view.providerId}` : view.providerId}</p>
                  {view.status === "ok" && view.usages.length === 0 ? <p className="meta">{m.balances_no_usage()}</p> : null}
                  <p className="meta">
                    {view.fetchedAt ? (
                      <span title={view.fetchedAt}>
                        {view.stale
                          ? m.balances_updated_stale({ time: formatRelativeTime(view.fetchedAt) })
                          : m.balances_updated({ time: formatRelativeTime(view.fetchedAt) })}
                      </span>
                    ) : (
                      m.balances_not_fetched()
                    )}
                  </p>
                </div>
                <div className="balance-quota">
                  {urgent && !open ? <UsageRow usage={urgent} /> : null}
                </div>
                <div className="row-actions">
                  {view.usages.length > 0 ? (
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setDetailsOpen((current) => ({ ...current, [view.connectionId]: !open }))}
                    >
                      {open ? m.balances_hide_quotas() : m.balances_show_quotas()}
                    </button>
                  ) : null}
                  {view.status === "needs_reauth" ? (
                    <button type="button" onClick={() => onConfigure(view.connectionId)}>{m.action_configure()}</button>
                  ) : null}
                  {canRefresh(view) ? (
                    <button type="button" disabled={refreshing.has(view.connectionId) || bulk !== null} onClick={() => void refreshOne(view.connectionId, true)}>
                      {refreshing.has(view.connectionId) ? m.busy_refreshing() : m.action_refresh()}
                    </button>
                  ) : null}
                </div>
                {view.error ? <p className="status warn balance-error" role="alert">{view.error}</p> : null}
                {open ? (
                  <div className="balance-details">
                    {usageGroups(view.usages).map((group) => {
                      const key = `${view.connectionId}:${group.group ?? ""}`;
                      const collapsed = group.group === "Models" && group.usages.length > MODEL_PREVIEW && !expanded[key];
                      const visible = collapsed ? group.usages.slice(0, MODEL_PREVIEW) : group.usages;
                      const hidden = group.usages.length - visible.length;
                      return (
                        <section className="usage-group" key={key}>
                          {group.group ? (
                            <h3>
                              {group.group === "Models" ? m.usage_group_models() : group.group}
                              {group.group === "Models" ? <span className="meta"> {m.count_types({ count: group.usages.length })}</span> : null}
                            </h3>
                          ) : null}
                          <div className="usage-list">
                            {visible.map((usage) => (
                              <UsageRow key={usage.type} usage={usage} />
                            ))}
                          </div>
                          {hidden > 0 ? (
                            <button
                              className="ghost"
                              type="button"
                              onClick={() => setExpanded((current) => ({ ...current, [key]: true }))}
                            >
                              {m.show_more({ count: String(hidden) })}
                            </button>
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
      {unreported.length > 0 ? (
        <section className="resource-list resource-list--quiet">
          <h2 className="list-caption">{m.balances_group_unreported({ count: String(unreported.length) })}</h2>
          {unreported.map((view) => (
            <article className="resource quiet-row" id={`balance-${view.connectionId}`} key={view.connectionId}>
              <div className="resource-main">
                <div className="resource-title-row">
                  <h2>{view.displayLabel || view.providerId}</h2>
                  <StatusText tone="neutral">{m.status_not_reported()}</StatusText>
                </div>
                <p className="meta">{view.plan ? `${view.plan} · ${view.providerId}` : view.providerId}</p>
              </div>
            </article>
          ))}
        </section>
      ) : null}
    </section>
  );
}

function UsageRow({ usage }: { usage: SubscriptionUsageView }) {
  const percent = meterPercent(usage);
  return (
    <div className="usage-row">
      <div className="usage-head">
        <span className="usage-name">{usage.label}</span>
        {usage.level === "low" || usage.level === "exhausted" ? <StatusText tone="warn">{usage.level === "low" ? m.status_low() : m.status_exhausted()}</StatusText> : null}
      </div>
      <span className="usage-value">{usageText(usage)}</span>
      {percent === null ? null : (
        <div
          className={`usage-meter ${usage.level === "ok" ? "" : usage.level}`}
          role="meter"
          aria-label={usage.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      {usage.resetsAt ? <p className="meta" title={usage.resetsAt}>{m.usage_resets({ time: formatRelativeTime(usage.resetsAt) })}</p> : null}
    </div>
  );
}

function StatusText({ tone, children }: { tone: "ok" | "warn" | "neutral"; children: string }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function balanceSummary(view: SubscriptionView): string {
  if (view.support === "unsupported" || view.orphan) {
    return m.balance_not_reported();
  }
  if (view.usages.length === 0) {
    if (view.status === "failed") {
      return m.balance_failed();
    }
    if (view.status === "needs_reauth") {
      return m.balance_sign_in();
    }
    return m.balance_not_fetched();
  }
  const worst = worstUsage(view.usages);
  return m.balance_summary({
    label: worst.label,
    remainder: usageRemainder(worst),
    types: m.count_types({ count: view.usages.length }),
  });
}

function canRefresh(view: SubscriptionView): boolean {
  return view.support === "supported" && view.hasCredentials && !view.orphan;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function attention(view: SubscriptionView): number {
  if (view.support === "unsupported") {
    return 6;
  }
  if (view.level === "exhausted") {
    return 0;
  }
  if (view.level === "low") {
    return 1;
  }
  if (view.status === "failed") {
    return 2;
  }
  if (view.status === "needs_reauth") {
    return 3;
  }
  if (view.status === "ok") {
    return 4;
  }
  return 5;
}

function statusLabel(view: SubscriptionView): string {
  if (view.support === "unsupported") {
    return m.status_not_reported();
  }
  if (view.level === "exhausted") {
    return m.status_exhausted();
  }
  if (view.level === "low") {
    return m.status_low();
  }
  if (view.status === "failed") {
    return m.status_failed();
  }
  if (view.status === "needs_reauth") {
    return m.status_sign_in_again();
  }
  if (view.stale) {
    return m.status_stale();
  }
  if (view.status === "unknown") {
    return m.status_not_fetched();
  }
  return m.status_ok();
}

function statusTone(view: SubscriptionView): "ok" | "warn" | "neutral" {
  if (view.level === "low" || view.level === "exhausted" || view.status === "failed" || view.status === "needs_reauth" || view.stale) {
    return "warn";
  }
  if (view.status === "ok") {
    return "ok";
  }
  return "neutral";
}

function usageGroups(usages: SubscriptionUsageView[]): Array<{ group: string | null; usages: SubscriptionUsageView[] }> {
  const groups: Array<{ group: string | null; usages: SubscriptionUsageView[] }> = [];
  for (const usage of usages) {
    const last = groups[groups.length - 1];
    if (last && last.group === usage.group) {
      last.usages.push(usage);
    } else {
      groups.push({ group: usage.group, usages: [usage] });
    }
  }
  return groups;
}

function worstUsage(usages: SubscriptionUsageView[]): SubscriptionUsageView {
  const ranked = usages.filter((usage) => usage.reported && !usage.unlimited);
  const pool = ranked.length > 0 ? ranked : usages;
  return [...pool].sort((left, right) => levelRank(left.level) - levelRank(right.level) || usedRatio(right) - usedRatio(left))[0] ?? usages[0]!;
}

function levelRank(level: SubscriptionLevel): number {
  if (level === "exhausted") {
    return 0;
  }
  if (level === "low") {
    return 1;
  }
  if (level === "ok") {
    return 2;
  }
  return 3;
}

function usedRatio(usage: SubscriptionUsageView): number {
  if (usage.unit === "percent") {
    if (usage.used !== null) {
      return usage.used / 100;
    }
    if (usage.remaining !== null) {
      return (100 - usage.remaining) / 100;
    }
    return 0;
  }
  if (usage.limit && usage.limit > 0 && usage.remaining !== null) {
    return 1 - usage.remaining / usage.limit;
  }
  if (usage.limit && usage.limit > 0 && usage.used !== null) {
    return usage.used / usage.limit;
  }
  return 0;
}

function usageRemainder(usage: SubscriptionUsageView): string {
  if (!usage.reported) {
    return m.status_unknown();
  }
  if (usage.unlimited) {
    return m.status_unlimited();
  }
  if (usage.unit === "percent") {
    const left = usage.remaining ?? (usage.used === null ? null : 100 - usage.used);
    return left === null ? m.status_unknown() : m.usage_percent_left({ value: formatNumber(left) });
  }
  if (usage.remaining === null) {
    return m.status_unknown();
  }
  if (usage.unit === "currency") {
    return m.usage_amount_left({ amount: formatMoney(usage.remaining, usage.currency ?? "USD") });
  }
  return m.usage_amount_left({ amount: formatNumber(usage.remaining) });
}

function usageText(usage: SubscriptionUsageView): string {
  if (!usage.reported) {
    return m.status_unknown();
  }
  if (usage.unlimited) {
    return m.status_unlimited();
  }
  if (usage.unit === "percent") {
    const used = usage.used ?? (usage.remaining === null ? null : 100 - usage.remaining);
    const left = usage.remaining ?? (usage.used === null ? null : 100 - usage.used);
    if (used === null || left === null) {
      return m.status_unknown();
    }
    return m.usage_percent({ used: formatNumber(used), left: formatNumber(left) });
  }
  if (usage.unit === "currency") {
    const left = usage.remaining === null ? m.status_unknown() : m.usage_amount_left({ amount: formatMoney(usage.remaining, usage.currency ?? "USD") });
    if (usage.used !== null && usage.limit !== null) {
      return `${formatMoney(usage.used, usage.currency ?? "USD")} / ${formatMoney(usage.limit, usage.currency ?? "USD")} · ${left}`;
    }
    return left;
  }
  const left = usage.remaining === null ? m.status_unknown() : m.usage_amount_left({ amount: formatNumber(usage.remaining) });
  return usage.limit === null ? left : m.usage_limit({ left, limit: formatNumber(usage.limit) });
}

function meterPercent(usage: SubscriptionUsageView): number | null {
  if (!usage.reported || usage.unlimited) {
    return null;
  }
  if (usage.unit === "percent") {
    if (usage.used !== null) {
      return Math.max(0, Math.min(100, usage.used));
    }
    if (usage.remaining !== null) {
      return Math.max(0, Math.min(100, 100 - usage.remaining));
    }
    return null;
  }
  if (usage.limit && usage.limit > 0) {
    if (usage.used !== null) {
      return Math.max(0, Math.min(100, (usage.used / usage.limit) * 100));
    }
    if (usage.remaining !== null) {
      return Math.max(0, Math.min(100, (1 - usage.remaining / usage.limit) * 100));
    }
  }
  return null;
}

function formatNumber(value: number): string {
  return formatLocaleNumber(value, { maximumFractionDigits: Number.isInteger(value) ? 0 : 2 });
}
