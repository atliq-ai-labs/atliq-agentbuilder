import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Banner, Button, IconButton, Skeleton, SkeletonStack, StatusBadge, useToast, copyToClipboard, type StatusKey } from "@atliq/ui";
import { errorMessage, isApiError } from "@/api/errors";
import type { ApprovalStatus, BuildStatus, RunStatus, StepStatus } from "@/api/types";
import { fullTime, relativeTime } from "@/lib/format";

// ------------------------------------------------------------------------------------------------ statuses

const RUN: Record<RunStatus, { key: StatusKey; label?: string }> = {
  queued: { key: "queued" },
  running: { key: "running" },
  waiting_approval: { key: "waiting", label: "Waiting" },
  succeeded: { key: "succeeded" },
  failed: { key: "failed" },
  cancelled: { key: "cancelled" },
};

export function RunStatusBadge({ status, size = "sm" }: { status: RunStatus | null | undefined; size?: "sm" | "md" }) {
  if (!status) return <span className="au-muted">-</span>;
  const m = RUN[status];
  return <StatusBadge status={m.key} size={size}>{m.label}</StatusBadge>;
}

const APPROVAL: Record<ApprovalStatus, { key: StatusKey; label?: string }> = {
  pending: { key: "waiting", label: "Pending" },
  approved: { key: "succeeded", label: "Approved" },
  edited: { key: "succeeded", label: "Edited" },
  rejected: { key: "failed", label: "Rejected" },
  expired: { key: "cancelled", label: "Expired" },
};

export function ApprovalStatusBadge({ status, size = "sm" }: { status: ApprovalStatus; size?: "sm" | "md" }) {
  const m = APPROVAL[status];
  return <StatusBadge status={m.key} size={size}>{m.label}</StatusBadge>;
}

const BUILD: Record<BuildStatus, { key: StatusKey; label?: string }> = {
  queued: { key: "queued" },
  building: { key: "running", label: "Building" },
  ready: { key: "succeeded", label: "Ready" },
  failed: { key: "failed" },
};

export function BuildStatusBadge({ status, size = "sm" }: { status: BuildStatus | null | undefined; size?: "sm" | "md" }) {
  if (!status) return <span className="au-muted">-</span>;
  const m = BUILD[status];
  return <StatusBadge status={m.key} size={size}>{m.label}</StatusBadge>;
}

const STEP: Record<StepStatus, { key: StatusKey; label?: string }> = {
  running: { key: "running" },
  waiting: { key: "waiting" },
  succeeded: { key: "succeeded", label: "Done" },
  failed: { key: "failed" },
  skipped: { key: "cancelled", label: "Skipped" },
};

export function stepStatusKey(status: StepStatus): StatusKey {
  return STEP[status].key;
}

export function StepStatusBadge({ status, size = "sm" }: { status: StepStatus; size?: "sm" | "md" }) {
  const m = STEP[status];
  return <StatusBadge status={m.key} size={size}>{m.label}</StatusBadge>;
}

// ------------------------------------------------------------------------------------------------ time

const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let tickValue = Date.now();

function subscribeTick(listener: () => void): () => void {
  tickListeners.add(listener);
  if (!tickTimer) {
    tickTimer = setInterval(() => {
      tickValue = Date.now();
      for (const l of tickListeners) l();
    }, 20_000);
  }
  return () => {
    tickListeners.delete(listener);
    if (!tickListeners.size && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

/** The current time, refreshed every 20 seconds, shared by every component that shows an age. */
export function useNow(): number {
  return useSyncExternalStore(subscribeTick, () => tickValue, () => tickValue);
}

export function TimeAgo({ value, className }: { value: string | null | undefined; className?: string }) {
  const now = useNow();
  if (!value) return <span className={className}>never</span>;
  return (
    <time dateTime={value} title={fullTime(value)} className={className}>
      {relativeTime(value, now)}
    </time>
  );
}

// ------------------------------------------------------------------------------------------------ small parts

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const { toast } = useToast();
  return (
    <IconButton
      icon="copy"
      size="sm"
      variant="ghost"
      aria-label={label}
      className={className}
      onClick={async () => {
        const ok = await copyToClipboard(text);
        toast(ok ? { message: "Copied to the clipboard", duration: 2500 } : { kind: "error", message: "Could not copy. Select the text and copy it manually." });
      }}
    />
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={`au-mono${className ? ` ${className}` : ""}`}>{children}</span>;
}

export function ErrorState({ error, onRetry, title = "Something went wrong" }: { error: unknown; onRetry?: () => void; title?: string }) {
  const network = isApiError(error) && error.isNetwork;
  return (
    <Banner
      variant="alert"
      title={network ? "The server is not reachable" : title}
      actions={onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button> : undefined}
    >
      {errorMessage(error)}
      {isApiError(error) && error.requestId ? <span className="cx-reqid"> Request {error.requestId}</span> : null}
    </Banner>
  );
}

export function TableSkeleton({ rows = 6, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <SkeletonStack label={label} className="cx-skeleton-table">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} variant="row" />
      ))}
    </SkeletonStack>
  );
}

/** Sets the document title (`Agents · Atliq AgentBuilder`). */
export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    document.title = title ? `${title} · Atliq AgentBuilder` : "Atliq AgentBuilder";
  }, [title]);
}

/** A boolean that stays true for at least `ms` after it turns on (avoids skeleton flashes). */
export function useMinDuration(active: boolean, ms = 200): boolean {
  const [shown, setShown] = useState(active);
  useEffect(() => {
    if (active) {
      setShown(true);
      return undefined;
    }
    const t = setTimeout(() => setShown(false), ms);
    return () => clearTimeout(t);
  }, [active, ms]);
  return shown || active;
}
