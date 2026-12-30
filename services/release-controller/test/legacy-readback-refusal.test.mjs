import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { digest } from "../src/controller.mjs";
import { ReadbackRecovery } from "../src/readback-recovery.mjs";
import { verifyRecoveryAuthority } from "../src/readback.mjs";
import { LEGACY_REFUSAL_ACTION, legacyRefusalIsSettled } from "../src/legacy-readback-refusal.mjs";

// Public signed production evidence. Scheduling/state variants below are local
// test copies; no production key, receipt or terminal verdict is manufactured.
const recorded = JSON.parse(readFileSync(new URL(
  "../../../docs/evidence/recovery-20261230/controller-live-041854.json",import.meta.url),"utf8"));
function fixture({completeHistory=false}={}) {
  const record = structuredClone(recorded), recovery = record.readbackRecovery;
  const refusal = record.audit[34];
  let nextObservation = completeHistory ? recovery.observation : recovery.observationHistory[0];
  let now = completeHistory ? Date.parse(nextObservation.observedAt)+10000 : Date.parse(refusal.at)+1000;
  if (completeHistory) recovery.nextWakeAt=new Date(now).toISOString();
  else {
    record.audit=record.audit.slice(0,35);
    Object.assign(recovery,{state:"SCHEDULED",stage:"RECONCILE_SIGN",attempts:16,failures:15,lease:null,
      nextWakeAt:new Date(now).toISOString(),observation:structuredClone(nextObservation),
      observationHistory:[structuredClone(nextObservation)],
      lastError:{reasonCode:refusal.detail.reasonCode,stage:"SIGN",at:refusal.at,diagnostic:refusal.detail.diagnostic}});
  }
  const [APPROVAL_FINGERPRINT,RECEIPT_FINGERPRINT,OPSTRUTH_FINGERPRINT,PROVENANCE_FINGERPRINT,HANDOFF_FINGERPRINT] = record.trustPins;
  const env = {ENABLED:"false",READBACK_RECOVERY_ENABLED:"true",TARGET_SUBJECT_JSON:JSON.stringify(record.subject),
    TRUSTED_SOURCE_SHA:record.recoveryAuthorisation.workflowCommit,
    APPROVAL_FINGERPRINT,RECEIPT_FINGERPRINT,OPSTRUTH_FINGERPRINT,PROVENANCE_FINGERPRINT,HANDOFF_FINGERPRINT,
    HANDOFF_PUBLIC_KEY_PEM:record.recoveryAuthorisation.publicKeyPem,
    READBACK_RECOVERY_RUN_ID:record.runId,READBACK_RECOVERY_TRANSACTION_ID:record.transactionId,
    READBACK_RECOVERY_GITHUB_RUN_ID:record.githubRunId,
    READBACK_RECOVERY_COMPLETION_DIGEST:digest(recovery.execution.completion),
    READBACK_RECOVERY_AUTHORISATION_DIGEST:digest(record.recoveryAuthorisation)};
  const data = new Map([["run",record]]), calls = [];
  let alarm = null;
  const storage = {kv:{get:key=>structuredClone(data.get(key)),put:(key,value)=>data.set(key,structuredClone(value))},
    transactionSync:fn=>fn(),setAlarm:async value=>{alarm=value;},deleteAlarm:async()=>{alarm=null;},getAlarm:async()=>alarm};
  env.AGENTPROOF_RECEIPTS = {
    readReceipt:async input=>{calls.push({method:"readReceipt",input});return {state:"absent",receipt:null};},
    sign:async input=>{calls.push({method:"sign",input});throw Error("synthetic unknown signing acknowledgement");},
  };
  env.AGENTPROOF_READBACK = {observe:async input=>{
    calls.push({method:"observe",input});
    return {state:"verified",...record.readbackRecovery.execution,observation:structuredClone(nextObservation)};
  }};
  const restart=()=>new ReadbackRecovery(storage,env,{clock:()=>now});
  verifyRecoveryAuthority(record,env);
  return {env,storage,calls,record,restart,recovery:restart(),
    get now(){return now;},set now(value){now=value;},
    useObservation(index){nextObservation=recorded.readbackRecovery.observationHistory[index];now=Date.parse(nextObservation.observedAt)+1000;}};
}
async function tick(f,controller=f.recovery) {
  f.now=Math.max(f.now,Date.parse(controller.get().readbackRecovery.nextWakeAt));
  return controller.alarm();
}
function rehash(record,index) {
  for (let i=index;i<record.audit.length;i++) {
    const {digest:_hash,...entry}=record.audit[i];
    entry.previousDigest=i ? record.audit[i-1].digest : null;
    record.audit[i]={...entry,digest:digest(entry)};
  }
}
const migrations = record=>record.audit.filter(entry=>entry.action===LEGACY_REFUSAL_ACTION);

test("the exact historical refusal reconciles once, survives restart and still fences a later lost signing acknowledgement",async()=>{
  const f=fixture(),before=structuredClone(f.recovery.get());
  const migrated=await tick(f);
  assert.equal(migrated.readbackRecovery.signIntent.state,"LEGACY_REJECTED_BEFORE_SIGNING");
  assert.equal(migrated.readbackRecovery.stage,"OBSERVE");
  assert.equal(migrations(migrated).length,1);
  assert(legacyRefusalIsSettled(migrated,f.env));
  assert.deepEqual(migrated.audit.slice(0,before.audit.length),before.audit);
  assert.deepEqual(migrations(migrated)[0].detail.priorIntent,before.readbackRecovery.signIntent);
  assert.deepEqual(migrated.recoveryAuthorisation,before.recoveryAuthorisation);
  assert.deepEqual(migrated.recoveryReservation,before.recoveryReservation);
  assert.deepEqual(migrated.authorisationHistory,before.authorisationHistory);
  assert.equal(migrated.readbackRecovery.deadlineAt,before.readbackRecovery.deadlineAt);
  assert.equal(migrated.readbackRecovery.startedAt,before.readbackRecovery.startedAt);
  assert.equal(migrated.readbackRecovery.failures,before.readbackRecovery.failures);
  assert.equal(migrated.readbackRecovery.attempts,before.readbackRecovery.attempts+1);
  assert.deepEqual(f.calls.map(call=>call.method),["readReceipt"]);
  f.recovery=f.restart();
  await f.recovery.arm();await f.recovery.alarm();
  assert.equal(migrations(f.recovery.get()).length,1);
  assert.equal(f.calls.length,1,"early alarm does not replay reconciliation");

  // Replace the observation with another genuine, signed read from the archive.
  // Its timestamp is fresh at this synthetic clock; original authority is fixed.
  f.useObservation(1);await tick(f);
  let current=f.recovery.get();
  assert.equal(current.readbackRecovery.stage,"SIGN");
  assert(legacyRefusalIsSettled(current,f.env));
  assert.notEqual(digest(current.readbackRecovery.observation),digest(before.readbackRecovery.observation));
  await tick(f,f.restart());
  current=f.recovery.get();
  assert.equal(current.readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  assert.equal(current.readbackRecovery.stage,"RECONCILE_SIGN");
  assert.equal(current.readbackRecovery.signIntent.observationDigest,digest(current.readbackRecovery.observation));
  assert(!legacyRefusalIsSettled(current,f.env));
  f.useObservation(2);await tick(f,f.restart());await tick(f,f.restart());
  current=f.recovery.get();
  assert.equal(f.calls.filter(call=>call.method==="sign").length,1);
  assert.equal(migrations(current).length,1);
  assert.equal(current.status,"AUTHORISED");assert.equal(current.receipt,null);assert.equal(current.decision,null);
  assert.equal(current.readbackRecovery.deadlineAt,before.readbackRecovery.deadlineAt);
  verifyRecoveryAuthority(current,f.env);
});

test("absence with a generic failure or different typed refusal remains reconciliation-only",async()=>{
  for (const alter of [
    entry=>{entry.detail.reasonCode="recovery_service_timeout";delete entry.detail.diagnostic;},
    entry=>{entry.detail.diagnostic.rateLimitReset++;},
  ]) {
    const f=fixture(),record=f.recovery.get();
    alter(record.audit[34]);rehash(record,34);
    f.storage.kv.put("run",record);
    verifyRecoveryAuthority(record,f.env);
    const current=await tick(f);
    assert.equal(current.readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
    assert.equal(current.readbackRecovery.stage,"RECONCILE_SIGN");
    assert.equal(migrations(current).length,0);
    assert.equal(f.calls.filter(call=>call.method==="sign").length,0);
  }
});

test("a lost or generic receipt-lookup response cannot commit the compatibility transition",async()=>{
  const f=fixture();
  f.env.AGENTPROOF_RECEIPTS.readReceipt=async()=>{throw Error("lost read response");};
  const current=await tick(f);
  assert.equal(current.readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  assert.equal(migrations(current).length,0);
  assert.equal(f.calls.filter(call=>call.method==="sign").length,0);
});

test("self-labelled intent and rewritten source claims do not survive evidence validation",async()=>{
  for (const variant of ["missing-event","rewritten-source"]) {
    const f=fixture();await tick(f);
    const record=f.recovery.get(),migration=record.audit.at(-1);
    if (variant==="missing-event") record.audit.pop();
    else {
      migration.detail.legacyProof.sources.signer.moduleSha256="0".repeat(64);
      rehash(record,record.audit.length-1);
      record.readbackRecovery.signIntent.legacyProofDigest=digest(migration.detail.legacyProof);
      record.readbackRecovery.signIntent.migrationAuditDigest=record.audit.at(-1).digest;
    }
    f.storage.kv.put("run",record);
    verifyRecoveryAuthority(record,f.env);
    assert(!legacyRefusalIsSettled(record,f.env));
    f.useObservation(1);
    const current=await tick(f,f.restart());
    assert.equal(current.readbackRecovery.stage,"RECONCILE_SIGN");
    assert.equal(f.calls.filter(call=>call.method==="sign").length,0);
  }
});

test("an old absent lookup cannot migrate a newer lease; a restarted current lookup can",async()=>{
  const f=fixture();let respond;
  f.env.AGENTPROOF_RECEIPTS.readReceipt=input=>{
    f.calls.push({method:"readReceipt",input});
    return new Promise(resolve=>{respond=()=>resolve({state:"absent",receipt:null});});
  };
  const pending=tick(f);
  for (let i=0;i<20 && !respond;i++) await Promise.resolve();
  assert.equal(typeof respond,"function");
  const first=f.recovery.get();
  f.now+=90001;
  const replacement=f.restart().claim(f.now);
  assert.notEqual(replacement.readbackRecovery.lease.token,first.readbackRecovery.lease.token);
  respond();await pending;
  assert.deepEqual(f.recovery.get(),replacement);
  assert.equal(migrations(f.recovery.get()).length,0);
  f.env.AGENTPROOF_RECEIPTS.readReceipt=async()=>({state:"absent",receipt:null});
  f.now=Date.parse(replacement.readbackRecovery.nextWakeAt);
  const current=await f.restart().alarm();
  assert.equal(migrations(current).length,1);
  assert(legacyRefusalIsSettled(current,f.env));
  assert.equal(f.calls.filter(call=>call.method==="sign").length,0);
});


test("the complete 73-entry live history reconciles without discarding later read-only attempts",async()=>{
  const f=fixture({completeHistory:true}),before=structuredClone(f.recovery.get());
  assert.equal(before.audit.length,73);
  assert.equal(before.readbackRecovery.attempts,35);
  const current=await tick(f);
  assert.equal(current.readbackRecovery.stage,"OBSERVE");
  assert(legacyRefusalIsSettled(current,f.env));
  assert.equal(migrations(current).length,1);
  assert.equal(current.audit.length,75,"one current lookup claim plus one explicit migration");
  assert.deepEqual(current.audit.slice(0,73),before.audit);
  assert.equal(current.readbackRecovery.attempts,36);
  assert.equal(current.readbackRecovery.failures,before.readbackRecovery.failures);
  assert.equal(current.readbackRecovery.startedAt,before.readbackRecovery.startedAt);
  assert.equal(current.readbackRecovery.deadlineAt,before.readbackRecovery.deadlineAt);
  assert.deepEqual(current.readbackRecovery.observationHistory,before.readbackRecovery.observationHistory);
  assert.deepEqual(current.recoveryAuthorisation,before.recoveryAuthorisation);
  assert.deepEqual(current.recoveryReservation,before.recoveryReservation);
  assert.deepEqual(current.authorisationHistory,before.authorisationHistory);
  assert.deepEqual(f.calls.map(call=>call.method),["readReceipt"]);
  assert.equal(current.status,"AUTHORISED");assert.equal(current.receipt,null);assert.equal(current.decision,null);
  verifyRecoveryAuthority(current,f.env);
});
