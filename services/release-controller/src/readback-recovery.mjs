import {PREDECESSOR, SUCCESSOR, successorRecord} from "./successor.mjs";
import { randomUUID } from "node:crypto";
import { LEGACY_REFUSAL_ACTION, prepareLegacyRefusalReconciliation, legacyRefusalIsSettled } from "./legacy-readback-refusal.mjs";
import { classifyReleaseV1Outcome } from "../../../dist/release-v1-evidence.js";
import { createReleaseV1Handoff, verifyReleaseV1Handoff } from "../../../dist/release-v1-handoff.js";
import { digest, event, exact, handoffPolicy, handoffSigner, policy } from "./controller.mjs";
import { demand, Refusal } from "./identity.mjs";
import { recoveryConfiguration, timestamp, verifyRecoveryAuthority,
  verifyReadbackEvidence, verifyRecoveryReceipt } from "./readback.mjs";

const TERMINAL = new Set(["VERIFIED","CONTRADICTED","UNPROVEN"]);
const CALL_TIMEOUT_MS = 75000;
const LEASE_MS = 90000;
const RETRYABLE = new Set(["public_readback_unavailable","public_readback_transport_unavailable",
  "recovery_read_credentials_unavailable",
  "readback_provider_unavailable","provider_read_unavailable","provider_not_available","recovery_service_unavailable",
  "readback_observation_expired","readback_expired","handoff_expired",
  "recovery_service_timeout","recovery_readback_expired_or_future","recovery_receipt_not_observed"]);
const REFRESH_REQUIRED = new Set(["readback_observation_expired","readback_expired","handoff_expired",
  "recovery_readback_expired_or_future"]);
const iso = now => new Date(now).toISOString();
class SigningNotStarted extends Refusal {
  constructor(effect,code,diagnostic) {
    super(code,503);
    this.signingEffect = Object.freeze({...effect});
    if (diagnostic) this.diagnostic = Object.freeze(diagnostic);
  }
}
function signingEffectMatches(effect,binding) {
  return !!binding && effect && Object.getPrototypeOf(effect) === Object.prototype &&
    Object.keys(effect).sort().join(" ") === "completionDigest observationDigest requestDigest schema state" &&
    effect.schema === "agentproof.release-signing-not-started.v1" && effect.state === "NOT_STARTED" &&
    ["requestDigest","completionDigest","observationDigest"].every(key =>
      /^[a-f0-9]{64}$/.test(effect[key]) && effect[key] === binding[key]);
}
function signingMayHaveRun(record,env) {
  const recovery = record.readbackRecovery;
  if (legacyRefusalIsSettled(record,env)) return false;
  // Older/unknown intent states remain conservative. Only our durably settled,
  // exact private response permits another attempt; the audit retains its proof.
  const intent = recovery.signIntent;
  if (intent?.state === "REJECTED_BEFORE_SIGNING" &&
    signingEffectMatches(intent.signingEffect,{requestDigest:intent.requestDigest,
      completionDigest:intent.completionDigest,observationDigest:intent.observationDigest})) return false;
  return !!intent || (recovery.stage === "SIGN" && (recovery.state === "RUNNING" || !!recovery.lastError));
}
function reason(error) {
  return error instanceof Refusal ? error.code : "recovery_evidence_rejected";
}
function publicDiagnostic(value) {
  const fields = ["endpoint","upstreamStatus","rateLimitRemaining","rateLimitReset","retryAfterSeconds"];
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(fields.sort()) ||
    !["repository","tag","release"].includes(value.endpoint) ||
    !Number.isSafeInteger(value.upstreamStatus) || value.upstreamStatus < 100 || value.upstreamStatus > 599 ||
    ![value.rateLimitRemaining,value.rateLimitReset,value.retryAfterSeconds].every(v =>
      v === null || (Number.isSafeInteger(v) && v >= 0 && v <= 9999999999))) return null;
  return {...value};
}
function checkResult(result,signingBinding) {
  demand(result && Object.getPrototypeOf(result) === Object.prototype &&
    Buffer.byteLength(JSON.stringify(result)) <= 65536,"recovery_response_invalid",409);
  if (signingBinding && result.state === "BLOCKED" && result.signed === false && result.status === 503 &&
    signingEffectMatches(result.signingEffect,signingBinding)) {
    const keys = Object.keys(result).sort().join(" ");
    const credential = result.reasonCode === "recovery_read_credentials_unavailable" &&
      keys === "reasonCode signed signingEffect state status";
    const diagnostic = result.reasonCode === "public_readback_unavailable" &&
      keys === "diagnostic reasonCode signed signingEffect state status" ? publicDiagnostic(result.diagnostic) : null;
    if (credential || (diagnostic && diagnostic.upstreamStatus !== 200))
      throw new SigningNotStarted(result.signingEffect,result.reasonCode,diagnostic);
  }
  if (result.state === "BLOCKED" || (result.signed !== true && ["UNPROVEN","CONTRADICTED"].includes(result.state))) {
    const code = typeof result.reasonCode === "string" && /^[a-z0-9_.:-]{1,128}$/.test(result.reasonCode) ?
      result.reasonCode : "recovery_response_invalid";
    const transient = result.state !== "CONTRADICTED" && RETRYABLE.has(code) &&
      (code !== "recovery_read_credentials_unavailable" || result.status === 503);
    const error = new Refusal(code,transient ? 503 : 409);
    error.diagnostic = publicDiagnostic(result.diagnostic);
    throw error;
  }
  return result;
}
async function boundedCall(call,signingBinding) {
  let timer;
  try {
    return checkResult(await Promise.race([Promise.resolve().then(call).catch(error => {
      if (error instanceof Refusal) throw error;
      // Transport details and remote exception strings never enter the audit log.
      throw new Refusal("recovery_service_unavailable",503);
    }),new Promise((_,reject) => {timer = setTimeout(() =>
      reject(new Refusal("recovery_service_timeout",503)),CALL_TIMEOUT_MS);})]),signingBinding);
  } finally { clearTimeout(timer); }
}

/** Coordinates only already-completed publication evidence. No publisher capability exists here. */
export class ReadbackRecovery {
  constructor(storage, env, {clock = Date.now} = {}) {
    this.storage = storage; this.env = env; this.clock = clock;
  }
  get() { return this.storage.kv.get(SUCCESSOR) ?? this.storage.kv.get("run"); }
  put(record) { this.storage.kv.put(this.storage.kv.get(SUCCESSOR) ? SUCCESSOR : "run",record); return record; }
  bound() {
    const record = this.get();
    verifyRecoveryAuthority(record,this.env);
    if (this.storage.kv.get(SUCCESSOR)) {
      const original = this.storage.kv.get("run");
      const boundary = record.audit[original.audit.length];
      demand(this.env.ENABLED === "false" &&
        record.readbackRecovery.predecessorDigest === digest(original) &&
        boundary?.action === "begin_separate_published_readback" &&
        boundary.previousDigest === original.audit.at(-1).digest &&
        boundary.detail.predecessorDigest === record.readbackRecovery.predecessorDigest &&
        boundary.detail.deadlineAt === record.readbackRecovery.deadlineAt,
        "successor_binding_changed",409);
    }
    return record;
  }
  status() { return this.bound(); }
  async schedule(record) {
    const recovery = record?.readbackRecovery;
    if (!recovery || TERMINAL.has(record.status) || ["BLOCKED","COMPLETED"].includes(recovery.state)) {
      await this.storage.deleteAlarm(); return record;
    }
    await this.storage.setAlarm(timestamp(recovery.nextWakeAt));
    return record;
  }
  async arm() {
    const now = this.clock(), configured = recoveryConfiguration(this.env);
    const record = this.storage.transactionSync(() => {
      const current = this.bound();
      if (this.storage.kv.get(SUCCESSOR)) return current;
      const optIn = this.env.READBACK_SUCCESSOR_PREDECESSOR;
      if (optIn !== undefined) {
        demand(this.env.ENABLED === "false" && optIn === PREDECESSOR &&
          digest(current) === PREDECESSOR,"successor_not_authorised",409);
        const separate = successorRecord(current,configured,now);
        this.storage.kv.put(SUCCESSOR,separate);
        return separate;
      }
      if (TERMINAL.has(current.status) || current.readbackRecovery) return current;
      demand(["AUTHORISED","AWAITING_INDEPENDENT_VERIFICATION"].includes(current.status),
        "recovery_run_not_pending",409);
      const recovery = {schema:"donestate.release-readback-recovery.v1",state:"SCHEDULED",stage:"OBSERVE",
        policyDigest:configured.policyDigest,completionDigest:configured.completionDigest,
        attempts:0,failures:0,startedAt:iso(now),deadlineAt:iso(now+configured.maxDurationMs),
        nextWakeAt:iso(now),lease:null,lastError:null,signIntent:null,execution:null,observation:null,observationHistory:[]};
      return this.put({...current,readbackRecovery:recovery,
        audit:event(current,"begin_published_readback_recovery",{
          policyDigest:configured.policyDigest,completionDigest:configured.completionDigest,
          recoveryAuthorisationDigest:configured.recoveryAuthorisationDigest},now)});
    });
    return this.schedule(record);
  }
  stop(code, now = this.clock(), token, diagnostic = null, signingRejection = null) {
    return this.storage.transactionSync(() => {
      const current = this.get(), recovery = current?.readbackRecovery;
      if (!recovery || TERMINAL.has(current.status) || ["BLOCKED","COMPLETED"].includes(recovery.state) ||
        (token && recovery.lease?.token !== token)) return current;
      return this.put({...current,readbackRecovery:{...recovery,state:"BLOCKED",nextWakeAt:null,lease:null,
        ...(signingRejection ? {signIntent:signingRejection.settledIntent} : {}),
        lastError:{reasonCode:code,stage:recovery.stage,at:iso(now),...(diagnostic ? {diagnostic} : {})}},
        audit:event(current,"block_published_readback_recovery",{reasonCode:code,
          stage:recovery.stage,attempts:recovery.attempts,preservedRunStatus:current.status,
          ...(diagnostic ? {diagnostic} : {}),...(signingRejection ? {signingRejection} : {})},now)});
    });
  }
  claim(now) {
    const configured = recoveryConfiguration(this.env);
    return this.storage.transactionSync(() => {
      const current = this.bound(), recovery = current.readbackRecovery;
      if (!recovery || TERMINAL.has(current.status) || ["BLOCKED","COMPLETED"].includes(recovery.state)) return null;
      if (timestamp(recovery.nextWakeAt) > now) return null;
      if (timestamp(recovery.deadlineAt) <= now || recovery.attempts >= configured.maxAttempts) return null;
      // A persisted signing claim may have escaped the isolate, even without a response.
      const signMayHaveRun = signingMayHaveRun(current,this.env);
      let stage = recovery.stage === "SIGN" && signMayHaveRun ? "RECONCILE_SIGN" : recovery.stage;
      if (stage !== "OBSERVE" && (!recovery.observation ||
        timestamp(recovery.observation.expiresAt) <= now+CALL_TIMEOUT_MS+5000)) stage = "OBSERVE";
      demand(["OBSERVE","SIGN","RECONCILE_SIGN","VERIFY"].includes(stage),"recovery_stage_invalid",409);
      const lease = {token:randomUUID(),expiresAt:iso(now+LEASE_MS)};
      const signIntent = ((stage === "SIGN" && !signMayHaveRun) || (!recovery.signIntent && signMayHaveRun)) ? {
        state:"ATTEMPT_RECORDED",at:iso(now),
        requestDigest:digest(recovery.execution.request),completionDigest:digest(recovery.execution.completion),
        observationDigest:digest(recovery.observation),
      } : recovery.signIntent ?? null;
      return this.put({...current,readbackRecovery:{...recovery,state:"RUNNING",stage,
        attempts:recovery.attempts+1,lease,signIntent,nextWakeAt:lease.expiresAt},
        audit:event(current,"attempt_published_readback_recovery",{
          stage,attempt:recovery.attempts+1,nextWakeAt:lease.expiresAt},now)});
    });
  }
  finish(claim, update, action, detail, now) {
    if (timestamp(claim.readbackRecovery.deadlineAt) <= now)
      return this.stop("recovery_retry_budget_exhausted",now,claim.readbackRecovery.lease.token);
    return this.storage.transactionSync(() => {
      const current = this.bound(), recovery = current.readbackRecovery;
      if (TERMINAL.has(current.status) || recovery?.lease?.token !== claim.readbackRecovery.lease.token) return current;
      const {run = {},recovery:change = {}} = update;
      return this.put({...current,...run,readbackRecovery:{...recovery,state:"SCHEDULED",lease:null,
        nextWakeAt:iso(now+1000),lastError:null,...change},audit:event(current,action,detail,now)});
    });
  }
  async freshHandoff(record, receipt, evidence, now) {
    verifyReadbackEvidence(evidence,record,this.env,now);
    verifyRecoveryReceipt(receipt,record,this.env,evidence,now);
    const trust = handoffPolicy({...record,receipt},this.env);
    const {trustedHandoffFingerprint,otherRoleFingerprints,...binding} = trust;
    const ttl = Math.min(300000,timestamp(evidence.observation.expiresAt)-now,
      timestamp(record.readbackRecovery.deadlineAt)-now);
    demand(ttl >= 1000,"recovery_readback_expired_or_future",503);
    return createReleaseV1Handoff(binding,handoffSigner(this.env),
      {trustedHandoffFingerprint,otherRoleFingerprints},now,ttl);
  }
  async observe(claim) {
    const input = {runId:claim.runId,transactionId:claim.transactionId,githubRunId:claim.githubRunId,
      subjectDigest:claim.subjectDigest,recoveryAuthorisationDigest:digest(claim.recoveryAuthorisation)};
    demand(typeof this.env.AGENTPROOF_READBACK?.observe === "function","recovery_binding_missing",503);
    const result = await boundedCall(() => this.env.AGENTPROOF_READBACK.observe(input));
    exact(result,["state","request","completion","observation","publicationResponse"]);
    demand(result.state === "verified","recovery_publication_not_verified",409);
    const now = this.clock(), current = this.bound();
    verifyReadbackEvidence(result,current,this.env,now);
    const execution = {request:result.request,completion:result.completion,publicationResponse:result.publicationResponse};
    if (current.readbackRecovery.execution) demand(digest(execution) === digest(current.readbackRecovery.execution),
      "recovery_original_evidence_changed",409);
    const handoff = current.receipt ? await this.freshHandoff(current,current.receipt,result,now) : null;
    return this.finish(claim,{recovery:{execution,observation:result.observation,
      observationHistory:[...current.readbackRecovery.observationHistory,result.observation],
      stage:current.receipt ? "VERIFY" : signingMayHaveRun(current,this.env) ? "RECONCILE_SIGN" : "SIGN"},run:handoff ? {
        handoff,handoffHistory:[...current.handoffHistory,handoff]} : {}},"record_fresh_release_readback",{
      completionDigest:digest(result.completion),observationDigest:digest(result.observation),
      handoffDigest:handoff ? digest(handoff) : null},this.clock());
  }
  async sign(claim) {
    const evidence = {...claim.readbackRecovery.execution,observation:claim.readbackRecovery.observation};
    verifyReadbackEvidence(evidence,this.bound(),this.env,this.clock());
    demand(typeof this.env.AGENTPROOF_RECEIPTS?.sign === "function","recovery_binding_missing",503);
    const {request,completion,observation} = evidence;
    const result = await boundedCall(() => this.env.AGENTPROOF_RECEIPTS.sign({request,completion,observation}),{
      requestDigest:digest(request),completionDigest:digest(completion),observationDigest:digest(observation),
    });
    exact(result,["state","receipt"]);
    demand(result.state === "signed","recovery_receipt_missing",409);
    return this.acceptReceipt(claim,result.receipt,evidence);
  }
  async reconcileSign(claim) {
    const evidence = {...claim.readbackRecovery.execution,observation:claim.readbackRecovery.observation};
    verifyReadbackEvidence(evidence,this.bound(),this.env,this.clock());
    demand(typeof this.env.AGENTPROOF_RECEIPTS?.readReceipt === "function","recovery_binding_missing",503);
    const {request,completion} = evidence;
    const result = await boundedCall(() => this.env.AGENTPROOF_RECEIPTS.readReceipt({request,completion}));
    exact(result,["state","receipt"]);
    if (result.state === "absent") {
      demand(result.receipt === null,"recovery_response_invalid",409);
      // Absence is only a lookup result. One source-audited legacy refusal has
      // separate positive pre-effect evidence; every unknown intent stays fenced.
      const now = this.clock();
      const reconciled = this.storage.transactionSync(() => {
        const current = this.bound(), recovery = current.readbackRecovery;
        if (recovery.lease?.token !== claim.readbackRecovery.lease.token || TERMINAL.has(current.status))
          return current;
        const legacy = prepareLegacyRefusalReconciliation(current,this.env,claim,now);
        if (!legacy) return null;
        const audit = event(current,LEGACY_REFUSAL_ACTION,legacy.detail,now);
        return this.put({...current,readbackRecovery:{...recovery,state:"SCHEDULED",stage:"OBSERVE",
          lease:null,nextWakeAt:iso(now+1000),lastError:null,
          signIntent:legacy.intent(audit.at(-1).digest)},audit});
      });
      if (reconciled) return reconciled;
      throw new Refusal("recovery_receipt_not_observed",503);
    }
    demand(result.state === "signed","recovery_receipt_missing",409);
    return this.acceptReceipt(claim,result.receipt,evidence);
  }
  async acceptReceipt(claim,receipt,evidence) {
    const now = this.clock(), current = this.bound(), {observation} = evidence;
    const outcome = verifyRecoveryReceipt(receipt,current,this.env,evidence,now);
    const handoff = await this.freshHandoff(current,receipt,evidence,now);
    return this.finish(claim,{run:{receipt,handoff,
      handoffHistory:[...current.handoffHistory,handoff],outcome,status:"AWAITING_INDEPENDENT_VERIFICATION"},
      recovery:{stage:"VERIFY"}},"accept_recovered_receipt_and_issue_handoff",{
      receiptPayloadDigest:receipt.proof.payloadDigest,handoffDigest:digest(handoff),
      observationDigest:digest(observation)},this.clock());
  }
  async verify(claim) {
    const evidence = {...claim.readbackRecovery.execution,observation:claim.readbackRecovery.observation};
    verifyReadbackEvidence(evidence,this.bound(),this.env,this.clock());
    verifyReleaseV1Handoff(claim.handoff,{...handoffPolicy(claim,this.env),now:this.clock()});
    demand(typeof this.env.OPSTRUTH_RELEASE?.verify === "function","recovery_binding_missing",503);
    const result = await boundedCall(() => this.env.OPSTRUTH_RELEASE.verify({receipt:claim.receipt,
      handoff:claim.handoff,observation:claim.readbackRecovery.observation}));
    exact(result,["state","signed","report"]);
    demand(result.signed === true && TERMINAL.has(result.state),"independent_signed_outcome_required",409);
    const now = this.clock(), current = this.bound();
    verifyReadbackEvidence(evidence,current,this.env,now);
    verifyReleaseV1Handoff(current.handoff,{...handoffPolicy(current,this.env),now});
    const observed = timestamp(result.report.observedAt);
    demand(observed >= timestamp(evidence.observation.observedAt)-30000 && observed <= now+30000,
      "recovery_independent_evidence_stale",409);
    const outcome = classifyReleaseV1Outcome({policy:policy(current,this.env),receipt:current.receipt,
      signedOpsTruthDecision:result.report,now});
    demand(outcome.independentlySignedDecision && outcome.status === result.state,
      "independent_signed_outcome_required",409);
    if (current.decision) demand(digest(current.decision) === digest(result.report),"terminal_evidence_immutable",409);
    return this.finish(claim,{run:{decision:result.report,outcome,status:outcome.status},recovery:{
      state:"COMPLETED",stage:"COMPLETE",nextWakeAt:null,completedAt:iso(now)}},"accept_independent_outcome",{
      decisionDigest:digest(result.report),verifier:this.env.OPSTRUTH_FINGERPRINT,
      recoveryObservationDigest:digest(evidence.observation)},now);
  }
  retry(claim, code, now, diagnostic = null, signingEffect = null) {
    const configured = recoveryConfiguration(this.env), current = this.bound(), recovery = current.readbackRecovery;
    if (recovery.lease?.token !== claim.readbackRecovery.lease.token || TERMINAL.has(current.status)) return current;
    let signingRejection = null;
    if (signingEffect) {
      const execution = recovery.execution;
      demand(recovery.stage === "SIGN" && !current.receipt && recovery.signIntent?.state === "ATTEMPT_RECORDED" &&
        signingEffectMatches(signingEffect,recovery.signIntent) &&
        signingEffectMatches(signingEffect,{requestDigest:digest(execution.request),
          completionDigest:digest(execution.completion),observationDigest:digest(recovery.observation)}),
        "recovery_signing_refusal_invalid",409);
      signingRejection = {priorIntent:recovery.signIntent,settledIntent:{...recovery.signIntent,
        state:"REJECTED_BEFORE_SIGNING",rejectedAt:iso(now),signingEffect}};
    }
    if (recovery.attempts >= configured.maxAttempts || timestamp(recovery.deadlineAt) <= now)
      return this.stop("recovery_retry_budget_exhausted",now,recovery.lease.token,diagnostic,signingRejection);
    const failures = recovery.failures+1;
    const delay = REFRESH_REQUIRED.has(code) ? 1000 : Math.min(3600000,60000*2**Math.min(failures-1,6));
    // GitHub supplies an epoch reset and a relative Retry-After in seconds.
    // The hourly ceiling limits our backoff, never the provider's minimum wait.
    let notBefore = now+delay;
    if (code === "public_readback_unavailable" && [403,429].includes(diagnostic?.upstreamStatus)) {
      if (diagnostic.rateLimitRemaining === 0 && diagnostic.rateLimitReset !== null)
        notBefore = Math.max(notBefore,(diagnostic.rateLimitReset+1)*1000);
      if (diagnostic.retryAfterSeconds !== null)
        notBefore = Math.max(notBefore,now+diagnostic.retryAfterSeconds*1000);
    }
    // An alarm at the original deadline stops before another provider call.
    const next = Math.min(notBefore,timestamp(recovery.deadlineAt));
    return this.finish(claim,{recovery:{failures,nextWakeAt:iso(next),
      ...(signingRejection ? {signIntent:signingRejection.settledIntent} : {}),
      stage:signingRejection ? "SIGN" : REFRESH_REQUIRED.has(code) ? "OBSERVE" :
        signingMayHaveRun(current,this.env) && !current.receipt ? "RECONCILE_SIGN" : recovery.stage,
      lastError:{reasonCode:code,stage:recovery.stage,at:iso(now),...(diagnostic ? {diagnostic} : {})}}},
      signingRejection ? "reject_unstarted_receipt_signing" : "retry_published_readback_recovery",{
        reasonCode:code,stage:recovery.stage,attempt:recovery.attempts,nextWakeAt:iso(next),
        ...(diagnostic ? {diagnostic} : {}),...(signingRejection ? {signingRejection} : {})},now);
  }
  async alarm() {
    let claim;
    try {
      const current = this.bound(), recovery = current.readbackRecovery, now = this.clock();
      if (!recovery || TERMINAL.has(current.status) || ["BLOCKED","COMPLETED"].includes(recovery.state))
        return this.schedule(current);
      if (timestamp(recovery.nextWakeAt) > now) return this.schedule(current);
      const configured = recoveryConfiguration(this.env);
      if (timestamp(recovery.deadlineAt) <= now || recovery.attempts >= configured.maxAttempts)
        return this.schedule(this.stop("recovery_retry_budget_exhausted",now));
      claim = this.claim(now);
      if (!claim) return this.schedule(this.get());
      // Persist the next wakeup before any RPC. A killed isolate leaves a recoverable lease.
      await this.schedule(claim);
      const result = await ({OBSERVE:() => this.observe(claim),SIGN:() => this.sign(claim),
        RECONCILE_SIGN:() => this.reconcileSign(claim),VERIFY:() => this.verify(claim)})[claim.readbackRecovery.stage]();
      return this.schedule(result);
    } catch (error) {
      const code = reason(error), now = this.clock();
      const retryable = error instanceof Refusal && error.status >= 500 && RETRYABLE.has(code);
      let result;
      try { result = claim && retryable ? this.retry(claim,code,now,error.diagnostic,
        error instanceof SigningNotStarted ? error.signingEffect : null) :
        this.stop(code,now,claim?.readbackRecovery.lease.token,error.diagnostic); }
      catch (failure) { result = this.stop(reason(failure),now,claim?.readbackRecovery.lease.token); }
      return this.schedule(result);
    }
  }
}
