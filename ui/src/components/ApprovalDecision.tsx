import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Banner, Button, FormField, Input, Textarea, useToast } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { patchApprovalInCache, qk } from "@/api/queries";
import type { Approval, Session } from "@/api/types";
import { useAuth } from "@/app/auth";
import { KeyValue } from "@atliq/ui";
import { literalText, parseLiteral } from "@/editor/ui/forms";
import { asRecord } from "@/spec/types";

/** Why the signed-in account cannot decide this approval, or null when it can. */
export function approvalBlockReason(approval: Approval, user: Session | null): string | null {
  if (!user) return "Sign in to decide approvals.";
  if (approval.status !== "pending") return `This approval is already ${approval.status}.`;
  if (approval.expires_at && Date.parse(approval.expires_at) < Date.now()) return "This approval has expired and no longer accepts decisions.";
  const roles = approval.roles ?? [];
  if (roles.length && !roles.some((r) => user.roles.includes(r))) {
    return `It needs ${roles.length === 1 ? "the role" : "one of the roles"} ${roles.join(", ")}. You are signed in as ${user.user}${user.roles.length ? ` with ${user.roles.join(", ")}` : " with no roles"}.`;
  }
  if (approval.separation_of_duties && approval.requested_by && approval.requested_by === user.user) {
    return `Separation of duties applies: the run was made for ${approval.requested_by}, who is the signed-in account. Another approver must decide.`;
  }
  if ((approval.decisions ?? []).some((d) => d.approver === user.user)) {
    return `You already decided this (${approvedCount(approval)} of ${approval.approvals_required ?? 1}). A different approver is needed.`;
  }
  return null;
}

export function approvedCount(approval: Approval): number {
  return (approval.decisions ?? []).filter((d) => d.decision !== "reject").length;
}

export interface ApprovalDecisionProps {
  approval: Approval;
  /** Called with the updated approval after a decision was recorded. */
  onDecided?: (approval: Approval, decision: "approve" | "edit" | "reject") => void;
  compact?: boolean;
}

/** Editable fields, a comment and the buttons Approve, Edit and approve, Reject, disabled with a reason when not allowed. */
export function ApprovalDecision({ approval, onDecided, compact }: ApprovalDecisionProps) {
  const { user } = useAuth();
  const client = useQueryClient();
  const { toast } = useToast();
  const payload = useMemo(() => asRecord(approval.payload) ?? {}, [approval.payload]);
  const editable = useMemo(() => approval.editable ?? [], [approval.editable]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [comment, setComment] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    setValues(Object.fromEntries(editable.map((k) => [k, literalText(payload[k])])));
    setComment("");
    setProblem(null);
    // reset when another approval is shown
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id]);

  const reason = approvalBlockReason(approval, user);
  const edits = useMemo(() => {
    const out: Record<string, unknown> = {};
    for (const k of editable) {
      const text = values[k] ?? "";
      const next = parseLiteral(text);
      if (JSON.stringify(next) !== JSON.stringify(payload[k])) out[k] = next;
    }
    return out;
  }, [values, editable, payload]);
  const changed = Object.keys(edits).length > 0;

  const decide = useMutation({
    mutationFn: (kind: "approve" | "edit" | "reject") => api.approvals.decide(approval.id, { decision: kind, comment: comment.trim() || null, edits: kind === "edit" ? edits : null }),
    onSuccess: (updated, kind) => {
      patchApprovalInCache(client, updated);
      void client.invalidateQueries({ queryKey: qk.approval(approval.id) });
      void client.invalidateQueries({ queryKey: ["runs"] });
      void client.invalidateQueries({ queryKey: ["run", approval.run_id] });
      const done = updated.status !== "pending";
      toast({
        title: kind === "reject" ? "Rejected" : kind === "edit" ? "Edited and approved" : "Approved",
        message: done ? `${approval.title ?? "The request"} is ${updated.status}. The run continues.` : `Recorded ${approvedCount(updated)} of ${updated.approvals_required ?? 1} approvals. Another approver is needed.`,
        duration: 4000,
      });
      onDecided?.(updated, kind);
    },
    onError: (error) => {
      setProblem(errorMessage(error));
      void client.invalidateQueries({ queryKey: ["approvals"] });
    },
  });

  const disabled = !!reason || decide.isPending;
  return (
    <div className={compact ? "cx-decision cx-decision--compact" : "cx-decision"}>
      {editable.length ? (
        <fieldset className="cx-decision__fields">
          <legend className="au-label">Editable fields</legend>
          {editable.map((k) => (
            <FormField key={k} label={k} help={`Currently ${literalText(payload[k]) || "empty"}.`}>
              <Input mono value={values[k] ?? ""} disabled={disabled} onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))} />
            </FormField>
          ))}
        </fieldset>
      ) : null}
      <FormField label="Comment" help="Visible in the run history.">
        <Textarea rows={compact ? 2 : 3} value={comment} disabled={disabled} onChange={(e) => setComment(e.target.value)} placeholder="Why you decided this way (optional)" />
      </FormField>
      {reason ? (
        <p className="cx-decision__reason" role="note" data-testid="decision-reason">
          <span aria-hidden="true">! </span>
          {reason}
        </p>
      ) : null}
      {problem ? <Banner variant="alert" title={isApiError(decide.error) ? decide.error.code.replace(/_/g, " ").toLowerCase() : "Not recorded"} onDismiss={() => setProblem(null)}>{problem}</Banner> : null}
      <div className="cx-decision__buttons">
        <Button variant="primary" disabled={disabled} loading={decide.isPending && decide.variables === "approve"} onClick={() => decide.mutate("approve")}>
          Approve
        </Button>
        <Button variant="secondary" disabled={disabled || !editable.length || !changed} loading={decide.isPending && decide.variables === "edit"} onClick={() => decide.mutate("edit")} title={editable.length ? (changed ? undefined : "Change an editable field first") : "Nothing in this request can be edited"}>
          Edit and approve
        </Button>
        <Button variant="danger" confirm confirmLabel={`Reject ${approval.title ?? "request"}?`} disabled={disabled} loading={decide.isPending && decide.variables === "reject"} onClick={() => decide.mutate("reject")}>
          Reject
        </Button>
      </div>
    </div>
  );
}

export function PolicyOutcomeList({ approval }: { approval: Approval }) {
  const decided = approval.decisions ?? [];
  const items = [
    { key: "Approvals", value: `${approvedCount(approval)} of ${approval.approvals_required ?? 1}`, mono: true },
    { key: "Roles", value: (approval.roles ?? []).length ? (approval.roles ?? []).join(", ") : "Any approver" },
    { key: "Separation of duties", value: approval.separation_of_duties ? `Yes${approval.requested_by ? `: ${approval.requested_by} cannot approve` : ""}` : "No" },
    { key: "Expires", value: approval.expires_at ?? "No expiry", mono: true },
    { key: "Decided by", value: decided.length ? decided.map((d) => `${d.approver} (${d.decision})`).join(", ") : "Nobody yet" },
  ];
  return <KeyValue items={items} />;
}
