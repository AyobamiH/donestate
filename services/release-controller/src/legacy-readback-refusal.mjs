import { digest, exact } from "./controller.mjs";
import { demand } from "./identity.mjs";
import { timestamp, verifyRecoveryAuthority, verifyReadbackEvidence } from "./readback.mjs";

export const LEGACY_REFUSAL_ACTION = "reconcile_legacy_pre_effect_signing_refusal";

// Reviewed compatibility evidence for one historical private RPC. These pins are
// code, never operator input or configurable authority. See the provenance note.
const LEGACY = Object.freeze({
  runId:"12741172-631f-47b4-88c2-a63eeb1f9574",
  transactionId:"38cec4aa-b4d9-43fe-9712-e5eaec86cf21",
  githubRunId:"39124373253",
  subjectDigest:"5a14f49405c358d42658bab4a3cc1215b3f5eb079595523214b8e2a7f567a0e4",
  trustDigest:"15f2d598f708e071754bf5a4d3a1f95e79404a1d14cd8d3070e4d924e96c023b",
  policyDigest:"d334bf3f9a49e80db97f66cb1cf92fb5c839b3d9f72d7c46750b804deb7a1adf",
  requestDigest:"d759326ec04f3e33a4212014a6cab46da1d811747e0ce047e6be05c8dd1a907d",
  completionDigest:"d5f60028161f7613229e83a06c19e46ccc0358d2aef00ef2c38f2dbdee47ec81",
  executionDigest:"a5f46b8a5b6942fa1f066be968b93124564de6e6b845ab29f00bc18cc3e8a55a",
  observationDigest:"36bfc2e677cbb19e602e7d1bc576273b3b9c11257c59397c7d867b1522eff5a9",
  observationAuditDigest:"601776e6744f37467b0fa1886b0f4eeda903b869ee3636b775258c7b8d63b40e",
  claimAuditDigest:"6d89ab6827d16452c4cd8d9a413e781a2037fa632b2d3ccc75b267be578c2345",
  refusalAuditDigest:"ac755aa6e9bb53e4b043d2c37e5e801ae90425f7267d5c7c014e9da25aa3c1f5",
  claimAt:"2026-12-29T11:18:20.150Z",
  refusalAt:"2026-12-29T11:18:20.340Z",
  startedAt:"2026-12-29T02:15:13.372Z",
  deadlineAt:"2027-01-01T02:15:13.372Z",
});
const SOURCES = Object.freeze({
  signer:{
    sourceCommit:"0824836cb1774be9568246735cbb0473608134f1",
    versionId:"b6545a43-edd9-4af0-b10b-ed621501b92f",
    moduleSha256:"12b5848f21a7df7a8a6655e6361f5c30c8b6d098a6809ca45fc9b270fbdb9231",
  },
  controller:{
    sourceCommit:"cbbfee63341c37965ef8774fa6c7fc0b3a90e178",
    versionId:"2bf9d3ec-5be5-4887-9240-d2b714492639",
    moduleSha256:"6dad6b2121f4edd4ad168eb90d9ad4c65c2b6aadbd59108bafd898fe727cd6d9",
  },
});
const DIAGNOSTIC = Object.freeze({endpoint:"repository",upstreamStatus:403,
  rateLimitRemaining:0,rateLimitReset:1798545318,retryAfterSeconds:null});
const same = (left,right) => digest(left) === digest(right);
const requireEvidence = value => demand(value,"legacy_refusal_evidence_invalid",409);
const originalIntent = () => ({state:"ATTEMPT_RECORDED",at:LEGACY.claimAt,
  requestDigest:LEGACY.requestDigest,completionDigest:LEGACY.completionDigest});

function historicalProof(record,env) {
  const configured = verifyRecoveryAuthority(record,env), recovery = record.readbackRecovery;
  requireEvidence(record.status === "AUTHORISED" && !record.receipt && !record.decision &&
    !record.handoff && !record.outcome && recovery);
  requireEvidence(["runId","transactionId","githubRunId","subjectDigest","trustDigest"]
    .every(key => record[key] === LEGACY[key]));
  requireEvidence(recovery.policyDigest === LEGACY.policyDigest && configured.policyDigest === LEGACY.policyDigest &&
    recovery.startedAt === LEGACY.startedAt && recovery.deadlineAt === LEGACY.deadlineAt &&
    digest(recovery.execution) === LEGACY.executionDigest &&
    digest(recovery.execution.request) === LEGACY.requestDigest &&
    digest(recovery.execution.completion) === LEGACY.completionDigest);
  const observed = record.audit[32], claimed = record.audit[33], refused = record.audit[34];
  requireEvidence(observed?.digest === LEGACY.observationAuditDigest &&
    claimed?.digest === LEGACY.claimAuditDigest && refused?.digest === LEGACY.refusalAuditDigest &&
    observed.action === "record_fresh_release_readback" && observed.detail.observationDigest === LEGACY.observationDigest &&
    claimed.action === "attempt_published_readback_recovery" && claimed.detail.stage === "SIGN" &&
    claimed.detail.attempt === 16 && claimed.at === LEGACY.claimAt &&
    refused.action === "retry_published_readback_recovery" && refused.at === LEGACY.refusalAt &&
    refused.detail.stage === "SIGN" && refused.detail.attempt === 16 &&
    refused.detail.reasonCode === "public_readback_unavailable" && same(refused.detail.diagnostic,DIAGNOSTIC));
  // A later effect claim invalidates this proof, even if its acknowledgement was
  // lost and a lookup is still absent. Hash-chain validity alone is insufficient.
  const signClaims = record.audit.filter(entry =>
    entry.action === "attempt_published_readback_recovery" && entry.detail.stage === "SIGN");
  requireEvidence(signClaims.length === 1 && signClaims[0].digest === LEGACY.claimAuditDigest);
  const observations = recovery.observationHistory.filter(value => digest(value) === LEGACY.observationDigest);
  requireEvidence(observations.length >= 1);
  verifyReadbackEvidence({...recovery.execution,observation:observations[0]},record,env,timestamp(LEGACY.claimAt));
  for (const entry of record.audit.slice(35)) {
    if (entry.action === LEGACY_REFUSAL_ACTION) continue;
    if (["attempt_published_readback_recovery","retry_published_readback_recovery"].includes(entry.action)) {
      requireEvidence(["OBSERVE","RECONCILE_SIGN"].includes(entry.detail.stage)); continue;
    }
    requireEvidence(entry.action === "record_fresh_release_readback" && entry.detail.handoffDigest === null &&
      entry.detail.completionDigest === LEGACY.completionDigest &&
      recovery.observationHistory.some(value => digest(value) === entry.detail.observationDigest));
  }
  return {schema:"donestate.legacy-release-signing-refusal.v1",state:"PROVEN_PRE_EFFECT_REFUSAL",
    runId:LEGACY.runId,transactionId:LEGACY.transactionId,requestDigest:LEGACY.requestDigest,
    completionDigest:LEGACY.completionDigest,observationDigest:LEGACY.observationDigest,
    observationAuditDigest:LEGACY.observationAuditDigest,claimAuditDigest:LEGACY.claimAuditDigest,
    refusalAuditDigest:LEGACY.refusalAuditDigest,reasonCode:"public_readback_unavailable",
    diagnostic:{...DIAGNOSTIC},sources:structuredClone(SOURCES)};
}

function settledIntent(proof,at,migrationAuditDigest) {
  return {...originalIntent(),state:"LEGACY_REJECTED_BEFORE_SIGNING",
    observationDigest:LEGACY.observationDigest,reconciledAt:at,
    legacyProofDigest:digest(proof),migrationAuditDigest};
}
function detailFor(proof,claim,at) {
  return {priorIntent:originalIntent(),legacyProof:proof,reconciliationClaimDigest:claim.digest,
    receiptLookup:{state:"absent",observedAt:at,requestDigest:LEGACY.requestDigest,
      completionDigest:LEGACY.completionDigest}};
}

/** Called only after the current private receipt lookup returned exact absence. */
export function prepareLegacyRefusalReconciliation(record,env,claim,now) {
  try {
    const recovery = record.readbackRecovery, proof = historicalProof(record,env);
    requireEvidence(same(recovery.signIntent,originalIntent()) && recovery.state === "RUNNING" &&
      recovery.stage === "RECONCILE_SIGN" && recovery.lease?.token === claim.readbackRecovery.lease?.token &&
      timestamp(recovery.lease.expiresAt) > now && timestamp(recovery.deadlineAt) > now &&
      recovery.attempts < verifyRecoveryAuthority(record,env).maxAttempts);
    const latest = record.audit.at(-1);
    requireEvidence(latest.digest === claim.audit.at(-1).digest &&
      latest.action === "attempt_published_readback_recovery" && latest.detail.stage === "RECONCILE_SIGN" &&
      latest.detail.attempt === recovery.attempts && timestamp(latest.at) <= now &&
      !record.audit.some(entry => entry.action === LEGACY_REFUSAL_ACTION));
    requireEvidence(same(recovery.execution,claim.readbackRecovery.execution) &&
      same(recovery.observation,claim.readbackRecovery.observation));
    verifyReadbackEvidence({...recovery.execution,observation:recovery.observation},record,env,now);
    const at = new Date(now).toISOString();
    return {detail:detailFor(proof,latest,at),
      intent:migrationAuditDigest => settledIntent(proof,at,migrationAuditDigest)};
  } catch { return null; }
}

/** Rebuild all evidence after restart; a state label or copied proof is never enough. */
export function legacyRefusalIsSettled(record,env) {
  if (record.readbackRecovery?.signIntent?.state !== "LEGACY_REJECTED_BEFORE_SIGNING") return false;
  try {
    const proof = historicalProof(record,env), intent = record.readbackRecovery.signIntent;
    const migrations = record.audit.filter(entry => entry.action === LEGACY_REFUSAL_ACTION);
    requireEvidence(migrations.length === 1);
    const migration = migrations[0], claim = record.audit[migration.sequence-2];
    exact(migration.detail,["priorIntent","legacyProof","reconciliationClaimDigest","receiptLookup"]);
    requireEvidence(claim?.action === "attempt_published_readback_recovery" && claim.detail.stage === "RECONCILE_SIGN" &&
      migration.previousDigest === claim.digest && timestamp(migration.at) >= timestamp(claim.at) &&
      timestamp(migration.at) < timestamp(claim.detail.nextWakeAt) &&
      same(migration.detail,detailFor(proof,claim,migration.at)) &&
      same(intent,settledIntent(proof,migration.at,migration.digest)));
    return true;
  } catch { return false; }
}
