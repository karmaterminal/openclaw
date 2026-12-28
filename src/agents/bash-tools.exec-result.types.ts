import type { NodePermissionRequest } from "../../packages/gateway-protocol/src/node-permissions.js";
import type { ExecApprovalDecision, ExecHost } from "../infra/exec-approvals.js";
import type { ProcessCleanupEvidence, TerminationReason } from "../process/supervisor/types.js";
import type { ToolApprovalReview } from "../shared/tool-approval-reviews.js";

export type ExecApprovalFollowupOutcome = {
  status: "completed" | "failed";
  exitCode: number | null;
  exitReason?: TerminationReason;
  timedOut: boolean;
  aggregated: string;
  reason?: string;
};

type ExecCleanupSurvivor = { pid: number; command?: string; sessionId?: string };

export type ExecCleanupReceipt = {
  runId: string;
  ownerScopeId?: string;
  backend?: ProcessCleanupEvidence["backend"];
} & (
  | { status: "pending" | "unavailable" }
  | { status: "confirmed"; scope: "descendants" | "process-group" }
  | { status: "released"; survivors?: ExecCleanupSurvivor[] }
  | { status: "uncertain"; reason: string }
);

export type ExecCleanupDetails = ExecCleanupReceipt & { finalizationFailed?: true };

export type ExecToolApprovalReview = Omit<ToolApprovalReview, "userAuthorization">;

export type ExecToolDetails = {
  host?: ExecHost;
  permissionMissing?: NodePermissionRequest;
  approvalReviews?: readonly ExecToolApprovalReview[];
  approvalReviewOutcome?: "approved" | "denied" | "reviewing";
  cleanup?: ExecCleanupDetails;
} & (
  | {
      status: "running";
      sessionId: string;
      pid?: number;
      startedAt: number;
      deadlineAtMs?: number;
      cwd?: string;
      tail?: string;
      warningText?: string;
      followUp?: string;
    }
  | {
      status: "completed" | "failed";
      exitCode: number | null;
      exitSignal?: NodeJS.Signals | number | null;
      failureKind?: string;
      code?: string;
      message?: string;
      reason?: "not-dispatched" | "outcome-unknown" | "policy-denied" | "permission-missing";
      nodeInvokeFailure?: {
        failureCode?: string;
        message: string;
        nodeCommandDispatched?: boolean;
        requestSent?: boolean;
      };
      exitReason?: TerminationReason;
      durationMs: number;
      aggregated: string;
      timedOut?: boolean;
      noOutputTimedOut?: boolean;
      cwd?: string;
      nodeId?: string;
      warningText?: string;
      spill?: { path: string; truncated?: true };
    }
  | {
      status: "approval-pending";
      approvalId: string;
      approvalSlug: string;
      expiresAtMs: number;
      allowedDecisions?: readonly ExecApprovalDecision[];
      host: ExecHost;
      command: string;
      cwd?: string;
      nodeId?: string;
      warningText?: string;
    }
  | {
      status: "approval-unavailable";
      reason:
        | "initiating-platform-disabled"
        | "initiating-platform-unsupported"
        | "no-approval-route";
      channel?: string;
      channelLabel?: string;
      accountId?: string;
      sentApproverDms?: boolean;
      host: ExecHost;
      command: string;
      cwd?: string;
      nodeId?: string;
      warningText?: string;
    }
);
