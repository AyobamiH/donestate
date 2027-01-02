import {digest, event} from "./controller.mjs";
import {demand} from "./identity.mjs";
import {timestamp} from "./readback.mjs";

export const SUCCESSOR = "published-readback-successor-v1";
// Canonical digest of the complete historical record, including all 176 events.
// An operator must separately opt in on the private recovery-only deployment.
export const PREDECESSOR = "b3a97392c084dbcd6cf8e02b0347fa420e00270daed22dce6d28b2a51bbd2531";

export function successorRecord(original, config, now) {
  const r = original.readbackRecovery;
  const intent = r?.signIntent;
  const last = original.audit.at(-1);
  const refusal = original.audit.findLast(x => x.action === "reject_unstarted_receipt_signing");
  demand(original.status === "AUTHORISED" && original.receipt === null &&
    original.decision === null && original.handoff === null && original.outcome === null &&
    r?.state === "BLOCKED" && r.stage === "OBSERVE" && r.lease === null && r.nextWakeAt === null &&
    r.lastError?.reasonCode === "recovery_retry_budget_exhausted" &&
    last.action === "block_published_readback_recovery" && last.detail.reasonCode === r.lastError.reasonCode &&
    timestamp(r.deadlineAt) <= now && r.policyDigest === config.policyDigest &&
    intent?.state === "REJECTED_BEFORE_SIGNING" && intent.signingEffect?.state === "NOT_STARTED" &&
    refusal?.detail.signingRejection?.settledIntent &&
    digest(refusal.detail.signingRejection.settledIntent) === digest(intent) &&
    digest(r.execution.completion) === config.completionDigest &&
    intent.completionDigest === config.completionDigest && intent.requestDigest === digest(r.execution.request),
    "successor_predecessor_invalid",409);
  const predecessorDigest = digest(original);
  const at = new Date(now).toISOString();
  const recovery = {schema:r.schema, state:"SCHEDULED", stage:"OBSERVE",
    policyDigest:config.policyDigest, completionDigest:config.completionDigest, predecessorDigest,
    attempts:0, failures:0, startedAt:at, deadlineAt:new Date(now+config.maxDurationMs).toISOString(),
    nextWakeAt:at, lease:null, lastError:null, signIntent:intent, execution:r.execution,
    observation:null, observationHistory:[]};
  return {...original, readbackRecovery:recovery,
    audit:event(original,"begin_separate_published_readback",{
      predecessorDigest, previousDeadline:r.deadlineAt, policyDigest:config.policyDigest,
      completionDigest:config.completionDigest, deadlineAt:recovery.deadlineAt},now)};
}
