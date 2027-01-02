import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "../src/controller.mjs";
import { verifyReadbackEvidence, verifyRecoveryAuthority } from "../src/readback.mjs";
import { handle, scheduled } from "../src/worker.mjs";
import { recoveryFixture } from "./readback-fixtures.mjs";

async function tick(f, controller = f.recovery) {
  const record = controller.get();
  if (record.readbackRecovery?.nextWakeAt) f.now = Math.max(f.now,Date.parse(record.readbackRecovery.nextWakeAt));
  return controller.alarm();
}
async function finish(f, limit = 12) {
  for (let i=0;i<limit;i++) {
    const record = f.recovery.get();
    if (["BLOCKED","COMPLETED"].includes(record.readbackRecovery?.state)) return record;
    await tick(f);
  }
  assert.fail("recovery did not finish within the synthetic budget");
}
function audit(record) {
  for (const [i,entry] of record.audit.entries()) {
    const {digest:hash,...unsigned} = entry;
    assert.equal(hash,digest(unsigned));assert.equal(entry.previousDigest,i ? record.audit[i-1].digest : null);
  }
}

test("two-day-old signed execution recovers through fresh readback without renewed authority or publication",async () => {
  const f = await recoveryFixture(), original = structuredClone(f.record);
  await f.recovery.arm();
  const terminal = await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.equal(terminal.readbackRecovery.state,"COMPLETED");
  assert.deepEqual(terminal.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(terminal.authorisationHistory,original.authorisationHistory);
  assert.deepEqual(terminal.readbackRecovery.execution.completion,f.completion);
  assert.equal(terminal.receipt.payload.attemptedAt,f.completion.attemptedAt);
  assert.equal(terminal.receipt.payload.verifiedAt,f.completion.verifiedAt);
  assert(terminal.readbackRecovery.observation.observedAt > f.completion.verifiedAt);
  assert.deepEqual(f.calls.map(call => call.method),["observe","sign","verify"]);
  assert(f.calls.every(call => !JSON.stringify(call).includes("x-github-token")));
  assert.equal(await f.storage.getAlarm(),null);audit(terminal);
  f.now += 172800000;
  assert.deepEqual(await f.restart().arm(),terminal);
  assert.deepEqual(await f.restart().alarm(),terminal);
  assert.equal(f.calls.length,3);
});

test("provider outage longer than two days resumes from durable backoff after object reconstruction",async () => {
  const f = await recoveryFixture({ageMs:30000}), availableAt = f.now+172800001;
  f.handlers.observe = () => f.now < availableAt ?
    {state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",status:503} :
    {state:"verified",request:f.request,completion:f.completion,observation:f.readback(),publicationResponse:f.publicationResponse};
  await f.recovery.arm();
  for (let i=0;i<80 && f.recovery.get().status !== "VERIFIED";i++) await tick(f,f.restart());
  const terminal = f.recovery.get();
  assert.equal(terminal.status,"VERIFIED");assert(f.now >= availableAt);
  assert(terminal.readbackRecovery.failures > 40);assert(terminal.readbackRecovery.attempts < 96);
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  assert.equal(terminal.receipt.payload.verifiedAt,f.completion.verifiedAt);audit(terminal);
});

test("crash after durable lease and lost signer response preserve receipt identity and permanent execution evidence",async () => {
  const f = await recoveryFixture();
  await f.recovery.arm();
  const claimed = f.recovery.claim(f.now);
  assert.equal(claimed.readbackRecovery.state,"RUNNING");
  await f.restart().alarm();assert.equal(f.calls.length,0);
  f.now += 90000;
  await f.restart().alarm();
  let failed = false;
  f.handlers.sign = (_input,receipt) => {
    if (!failed) {failed = true;throw new TypeError("lost response after receipt persisted");}
    return {state:"signed",receipt};
  };
  await tick(f,f.restart());
  const persistedReceipt = structuredClone(f.signedReceipt);
  assert.equal(f.recovery.get().readbackRecovery.state,"SCHEDULED");
  f.recovery = f.restart();
  const terminal = await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.deepEqual(terminal.receipt,persistedReceipt);
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  assert.equal(f.calls.filter(call => call.method === "readReceipt").length,1);
  assert.deepEqual(terminal.readbackRecovery.execution.completion,f.completion);
});

test("persisted receipt survives observation expiry and lost verifier response without being reissued",async () => {
  const f = await recoveryFixture();
  await f.recovery.arm();await tick(f);await tick(f);
  const receipt = structuredClone(f.recovery.get().receipt), first = f.recovery.get().readbackRecovery.observation;
  f.now += 172800000;
  let failed = false;
  f.handlers.verify = input => {
    if (!failed) {failed = true;throw new TypeError("independent response lost");}
    return {state:"VERIFIED",signed:true,report:f.report(input.receipt)};
  };
  const terminal = await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.deepEqual(terminal.receipt,receipt);
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  assert.equal(terminal.readbackRecovery.observationHistory.length,2);
  assert.deepEqual(terminal.readbackRecovery.observationHistory[0],first);
  assert.equal(terminal.handoffHistory.length,2);audit(terminal);
});

test("duplicate concurrent alarm delivery performs one bounded RPC for the current lease",async () => {
  const f = await recoveryFixture();await f.recovery.arm();
  let release;
  f.handlers.observe = () => new Promise(resolve => {release = () => resolve({state:"verified",request:f.request,
    completion:f.completion,observation:f.readback(),publicationResponse:f.publicationResponse});});
  const first = f.recovery.alarm();
  for (let i=0;i<8 && !release;i++) await Promise.resolve();
  assert.equal(typeof release,"function");
  await f.restart().alarm();assert.equal(f.calls.length,1);
  release();await first;
  assert.equal(f.recovery.get().readbackRecovery.stage,"SIGN");
});

test("unsigned contradiction blocks recovery without fabricating a terminal DoneState verdict",async () => {
  const f = await recoveryFixture();
  f.handlers.verify = () => ({state:"CONTRADICTED",signed:false,reasonCode:"artifact_digest_mismatch",observation:{}});
  await f.recovery.arm();const blocked = await finish(f);
  assert.equal(blocked.status,"AWAITING_INDEPENDENT_VERIFICATION");
  assert.equal(blocked.decision,null);assert.equal(blocked.readbackRecovery.state,"BLOCKED");
  assert.equal(blocked.readbackRecovery.lastError.reasonCode,"artifact_digest_mismatch");
  const count = f.calls.length;await f.restart().arm();await f.restart().alarm();
  assert.equal(f.calls.length,count);assert.equal(await f.storage.getAlarm(),null);audit(blocked);
});

test("separately signed negative decisions remain immutable terminal evidence",async () => {
  for (const [decision,state] of [["failed","CONTRADICTED"],["uncertain","UNPROVEN"]]) {
    const f = await recoveryFixture();
    f.handlers.verify = input => {
      const report = f.report(input.receipt);
      return {state,signed:true,report:f.evidence.signReport({...report,decision,
        observation:{...report.observation,verdict:state,reasonCode:"independent_negative_observation"}})};
    };
    await f.recovery.arm();const terminal = await finish(f);
    assert.equal(terminal.status,state);assert.equal(terminal.readbackRecovery.state,"COMPLETED");
    assert.equal(terminal.outcome.independentlySignedDecision,true);
    assert.deepEqual(await f.restart().alarm(),terminal);audit(terminal);
  }
});

test("authority expiring during independent I/O returns to fresh observation while retaining the receipt",async () => {
  for (const reasonCode of ["readback_expired","handoff_expired"]) {
    const f = await recoveryFixture();let expired = false;
    f.handlers.verify = input => {
      if (!expired) {expired = true;f.now += 300001;return {state:"BLOCKED",signed:false,reasonCode};}
      return {state:"VERIFIED",signed:true,report:f.report(input.receipt)};
    };
    await f.recovery.arm();await tick(f);await tick(f);
    const receipt = structuredClone(f.recovery.get().receipt);
    await tick(f);assert.equal(f.recovery.get().readbackRecovery.stage,"OBSERVE");
    assert.equal(f.recovery.get().readbackRecovery.state,"SCHEDULED");
    const terminal = await finish(f);
    assert.equal(terminal.status,"VERIFIED");assert.deepEqual(terminal.receipt,receipt);
    assert.equal(terminal.readbackRecovery.observationHistory.length,2);
    assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  }
});

test("only bounded public transport diagnostics survive retry and audit persistence",async () => {
  const f = await recoveryFixture();
  const diagnostic = {endpoint:"repository",upstreamStatus:429,rateLimitRemaining:0,
    rateLimitReset:1792321200,retryAfterSeconds:60};
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",
    status:503,diagnostic});
  await f.recovery.arm();await tick(f);
  assert.deepEqual(f.recovery.get().readbackRecovery.lastError.diagnostic,diagnostic);
  assert.deepEqual(f.recovery.get().audit.at(-1).detail.diagnostic,diagnostic);
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",status:503,
    diagnostic:{...diagnostic,body:"sensitive-untrusted-response-body"}});
  await tick(f);
  assert.equal(f.recovery.get().readbackRecovery.lastError.diagnostic,undefined);
  assert(!JSON.stringify(f.recovery.get()).includes("sensitive-untrusted-response-body"));audit(f.recovery.get());
});

test("retry and elapsed-time budgets stop visibly without clearing existing authority",async () => {
  for (const duration of [false,true]) {
    const f = await recoveryFixture({maxAttempts:3});
    f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"readback_provider_unavailable",status:503});
    await f.recovery.arm();
    if (duration) f.now += 259200001;
    const blocked = await finish(f);
    assert.equal(blocked.readbackRecovery.state,"BLOCKED");
    assert.equal(blocked.readbackRecovery.lastError.reasonCode,"recovery_retry_budget_exhausted");
    assert.equal(blocked.status,"AUTHORISED");assert.deepEqual(blocked.recoveryAuthorisation,f.record.recoveryAuthorisation);
    assert.equal(f.calls.length,duration ? 0 : 3);assert.equal(await f.storage.getAlarm(),null);
  }
});

test("fresh sidecar cannot substitute for stale, altered or untrusted predecessor evidence",async () => {
  const f = await recoveryFixture();
  const evidence = {request:f.request,completion:f.completion,observation:f.readback(),publicationResponse:f.publicationResponse};
  assert.doesNotThrow(() => verifyReadbackEvidence(evidence,f.record,f.env,f.now));
  for (const mutate of [
    e => {e.observation.readOnly = false;},
    e => {e.observation.runId = "00000000-0000-0000-0000-000000000000";},
    e => {e.observation.completionDigest = "f".repeat(64);},
    e => {e.observation.signatureBase64 = "A".repeat(86)+"==";},
    e => {e.completion.verifiedAt = e.observation.observedAt;},
    e => {e.request.subject.releaseId++;},
    e => {e.observation.after.draft = true;},
  ]) {
    const changed = structuredClone(evidence);mutate(changed);
    assert.throws(() => verifyReadbackEvidence(changed,f.record,f.env,f.now));
  }
  assert.throws(() => verifyReadbackEvidence(evidence,f.record,f.env,f.now+300001),/expired/);
  assert.throws(() => verifyRecoveryAuthority({...f.record,recoveryAuthorisation:null},f.env));
  assert.throws(() => verifyRecoveryAuthority({...f.record,audit:[]},f.env));
});

test("trust or predecessor drift halts a scheduled run before outbound work",async () => {
  for (const key of ["TRUSTED_SOURCE_SHA","READBACK_RECOVERY_RUN_ID","READBACK_RECOVERY_COMPLETION_DIGEST",
    "READBACK_RECOVERY_AUTHORISATION_DIGEST","OPSTRUTH_FINGERPRINT"]) {
    const f = await recoveryFixture();await f.recovery.arm();
    f.env[key] = key === "READBACK_RECOVERY_RUN_ID" ? "00000000-0000-0000-0000-000000000000" :
      key === "TRUSTED_SOURCE_SHA" ? "c".repeat(40) : key === "OPSTRUTH_FINGERPRINT" ? "sha256:"+"f".repeat(64) : "f".repeat(64);
    await f.recovery.alarm();
    assert.equal(f.calls.length,0);assert.equal(f.recovery.get().readbackRecovery.state,"BLOCKED");
    assert.equal(f.recovery.get().status,"AUTHORISED");
  }
});

test("scheduled bootstrap only resumes an existing pinned record and private paths stay off public routing",async () => {
  const f = await recoveryFixture();
  let calls = 0;
  f.env.RUNS = {idFromName:key => key,get:key => ({fetch:async request => {
    calls++;assert.equal(key,f.record.subject.repositoryId+":"+f.record.subject.releaseId);
    assert.equal(new URL(request.url).pathname,"/internal/readback-recovery-arm");
    return Response.json(await f.recovery.arm());
  }})};
  await scheduled({},f.env);assert.equal(calls,1);assert.equal(f.recovery.get().readbackRecovery.stage,"OBSERVE");
  const disabled = {...f.env,READBACK_RECOVERY_ENABLED:"false"};
  await scheduled({},disabled);assert.equal(calls,1);
  for (const path of ["/internal/readback-recovery-arm","/internal/readback-recovery-status","/v1/readback-recovery"]) {
    const response = await handle(new Request("https://example"+path,{method:"POST",body:"{}"}),f.env,
      () => {assert.fail("private route reached public authentication");});
    assert.equal(response.status,404);
  }
  f.storage.kv.put("run",undefined);
  await assert.rejects(f.restart().arm(),/recovery_predecessor_changed/);
  assert.equal(f.storage.kv.get("run"),undefined);
});

test("bootstrap repairs an interruption between persisting a pending stage and scheduling its alarm",async () => {
  const f = await recoveryFixture(), real = f.storage.setAlarm;
  f.storage.setAlarm = async () => {throw new Error("synthetic storage interruption");};
  await assert.rejects(f.recovery.arm());
  assert.equal(f.recovery.get().readbackRecovery.state,"SCHEDULED");assert.equal(await f.storage.getAlarm(),null);
  f.storage.setAlarm = real;
  await f.restart().arm();assert.equal(await f.storage.getAlarm(),f.now);
  assert.equal(f.calls.length,0);
});


test("sign timeout reconciles the persisted receipt and never repeats signing", async t => {
  const f = await recoveryFixture();
  await f.recovery.arm(); await tick(f);
  t.mock.timers.enable({apis:["setTimeout"]});
  f.handlers.sign = () => new Promise(() => {});
  const pending = tick(f);
  for (let i=0;i<20 && !f.calls.some(call => call.method === "sign");i++) await Promise.resolve();
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  f.now += 75000; t.mock.timers.tick(75000); await pending;
  assert.equal(f.recovery.get().readbackRecovery.stage,"RECONCILE_SIGN");
  const terminal = await finish(f);
  assert.equal(terminal.status,"VERIFIED");
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);
  assert.equal(f.calls.filter(call => call.method === "readReceipt").length,1); audit(terminal);
});

test("interrupted signing lease only reconciles, including when absence persists beyond observation expiry", async () => {
  const f = await recoveryFixture({maxAttempts:8});
  await f.recovery.arm(); await tick(f);
  f.now = Date.parse(f.recovery.get().readbackRecovery.nextWakeAt);
  const attempted = f.recovery.claim(f.now);
  assert.equal(attempted.readbackRecovery.stage,"SIGN");
  assert.equal(attempted.readbackRecovery.signIntent.completionDigest,digest(f.completion));
  f.now += 301000;
  f.recovery = f.restart();
  const stopped = await finish(f);
  assert.equal(stopped.readbackRecovery.state,"BLOCKED");
  assert.equal(stopped.readbackRecovery.lastError.reasonCode,"recovery_retry_budget_exhausted");
  assert.equal(stopped.status,"AUTHORISED");assert.equal(stopped.receipt,null);
  assert.equal(f.calls.filter(call => call.method === "sign").length,0);
  assert(f.calls.filter(call => call.method === "readReceipt").length>0);
  assert(f.calls.filter(call => call.method === "observe").length>1);audit(stopped);
});

test("legacy interrupted signing records cannot replay the mutating call", async () => {
  const f = await recoveryFixture({maxAttempts:5});await f.recovery.arm();await tick(f);
  const current = f.recovery.get();
  f.storage.kv.put("run",{...current,readbackRecovery:{...current.readbackRecovery,
    signIntent:undefined,state:"RUNNING",stage:"SIGN",lease:{token:"old-lease",expiresAt:new Date(f.now).toISOString()},nextWakeAt:new Date(f.now).toISOString()}});
  const stopped = await finish(f);
  assert.equal(stopped.readbackRecovery.state,"BLOCKED");
  assert.equal(f.calls.filter(call => call.method === "sign").length,0);
  assert(f.calls.some(call => call.method === "readReceipt"));
});

test("reconciliation rejects substituted receipt evidence without another signer call", async () => {
  const f = await recoveryFixture();await f.recovery.arm();await tick(f);
  f.handlers.sign = () => {throw new Error("lost response");};await tick(f);
  f.handlers.readReceipt = (_input,receipt) => ({state:"signed",receipt:{...receipt,
    proof:{...receipt.proof,payloadDigest:"f".repeat(64)}}});
  const stopped = await finish(f);
  assert.equal(stopped.readbackRecovery.state,"BLOCKED");assert.equal(stopped.status,"AUTHORISED");
  assert.equal(f.calls.filter(call => call.method === "sign").length,1);assert.equal(stopped.receipt,null);
});

test("quota reset delays durable retries without spending attempts or repeating publication",async () => {
  const f = await recoveryFixture(), observe = f.handlers.observe;
  const reset = Math.floor(f.now/1000)+2417;
  const diagnostic = {endpoint:"repository",upstreamStatus:403,rateLimitRemaining:0,
    rateLimitReset:reset,retryAfterSeconds:null};
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",
    status:503,diagnostic});
  await f.recovery.arm();await tick(f);
  const wake = (reset+1)*1000;
  assert.equal(Date.parse(f.recovery.get().readbackRecovery.nextWakeAt),wake);
  f.now = wake-1;
  await f.recovery.arm();await f.recovery.alarm();
  assert.equal(f.recovery.get().readbackRecovery.attempts,1);
  f.handlers.observe = observe;
  const result = await finish(f);
  assert.equal(result.status,"VERIFIED");
  assert.deepEqual(f.calls.map(c => c.method),["observe","observe","sign","verify"]);
  audit(result);
});

test("rate limit hints respect the backoff floor and bounded retry policy",async () => {
  for (const [status,left,seconds,after,delay] of [
    [429,0,120,240,240], [403,0,-10,null,60], [403,1,800,null,60],
    [500,0,800,900,60], [429,0,60,7200,7200]
  ]) {
    const f = await recoveryFixture(), start = f.now;
    const diagnostic = {endpoint:"repository",upstreamStatus:status,rateLimitRemaining:left,
      rateLimitReset:Math.floor(start/1000)+seconds,retryAfterSeconds:after};
    f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",
      status:503,diagnostic});
    await f.recovery.arm();await tick(f);
    assert.equal(Date.parse(f.recovery.get().readbackRecovery.nextWakeAt),start+delay*1000);
  }
});


test("long provider retry minimum survives restart without early reads",async () => {
  const f = await recoveryFixture(), original = structuredClone(f.record), observe = f.handlers.observe;
  const start = f.now, notBefore = start+7200000;
  const diagnostic = {endpoint:"repository",upstreamStatus:429,rateLimitRemaining:1,
    rateLimitReset:null,retryAfterSeconds:7200};
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",
    status:503,diagnostic});
  await f.recovery.arm();await tick(f);
  assert.equal(Date.parse(f.recovery.get().readbackRecovery.nextWakeAt),notBefore);
  for (const elapsed of [3600000,7199999]) {
    f.now = start+elapsed;
    await f.restart().arm();await f.restart().alarm();
    assert.equal(f.calls.length,1);
    assert.equal(f.recovery.get().readbackRecovery.attempts,1);
  }
  f.handlers.observe = observe;
  const terminal = await finish(f);
  assert.equal(terminal.status,"VERIFIED");
  assert.deepEqual(terminal.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(terminal.authorisationHistory,original.authorisationHistory);
  assert.deepEqual(f.calls.map(call => call.method),["observe","observe","sign","verify"]);
  assert.equal(terminal.receipt.payload.verifiedAt,f.completion.verifiedAt);
  audit(terminal);
});

test("provider minimum beyond the retained deadline stops without another call",async () => {
  const f = await recoveryFixture(), original = structuredClone(f.record);
  const diagnostic = {endpoint:"repository",upstreamStatus:429,rateLimitRemaining:0,
    rateLimitReset:9999999999,retryAfterSeconds:999999};
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",
    status:503,diagnostic});
  await f.recovery.arm();
  const deadline = f.recovery.get().readbackRecovery.deadlineAt;
  await tick(f);
  assert.equal(f.recovery.get().readbackRecovery.nextWakeAt,deadline);
  f.now = Date.parse(deadline);
  const stopped = await f.restart().alarm();
  assert.equal(stopped.readbackRecovery.state,"BLOCKED");
  assert.equal(stopped.readbackRecovery.lastError.reasonCode,"recovery_retry_budget_exhausted");
  assert.equal(stopped.readbackRecovery.deadlineAt,deadline);
  assert.equal(stopped.readbackRecovery.attempts,1);
  assert.equal(stopped.status,"AUTHORISED");
  assert.deepEqual(stopped.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(stopped.authorisationHistory,original.authorisationHistory);
  assert.equal(f.calls.length,1);
  assert.equal(await f.storage.getAlarm(),null);
  audit(stopped);
});


test("read credential availability retries only an explicit 503 within the original budget",async () => {
  for (const [status,state,retry] of [[503,"BLOCKED",true],[409,"BLOCKED",false],[500,"BLOCKED",false],
    [undefined,"BLOCKED",false],[503,"CONTRADICTED",false]]) {
    const f = await recoveryFixture(), original = structuredClone(f.record), observe = f.handlers.observe;
    f.handlers.observe = () => ({state,signed:false,reasonCode:"recovery_read_credentials_unavailable",status});
    await f.recovery.arm();
    const initial = structuredClone(f.recovery.get().readbackRecovery);
    await tick(f);
    assert.equal(f.calls.length,1);
    let result = f.recovery.get();
    assert.equal(result.readbackRecovery.state,retry ? "SCHEDULED" : "BLOCKED");
    if (retry) {
      assert.equal(result.readbackRecovery.attempts,1);
      assert.equal(result.readbackRecovery.failures,1);
      assert.equal(result.readbackRecovery.deadlineAt,initial.deadlineAt);
      await f.restart().arm();
      assert.equal(f.recovery.get().readbackRecovery.attempts,1);
      f.handlers.observe = observe;
      result = await finish(f);
      assert.equal(result.status,"VERIFIED");
      assert.deepEqual(f.calls.map(call => call.method),["observe","observe","sign","verify"]);
    } else {
      assert.equal(result.status,"AUTHORISED");
      assert.equal(result.receipt,null);
      assert.equal(await f.storage.getAlarm(),null);
    }
    assert.equal(result.readbackRecovery.deadlineAt,initial.deadlineAt);
    assert.deepEqual(result.recoveryAuthorisation,original.recoveryAuthorisation);
    assert.deepEqual(result.authorisationHistory,original.authorisationHistory);
    audit(result);
  }
});

function noSigningRefusal(input) {
  return {state:"BLOCKED",signed:false,reasonCode:"recovery_read_credentials_unavailable",status:503,
    signingEffect:{schema:"agentproof.release-signing-not-started.v1",state:"NOT_STARTED",
      requestDigest:digest(input.request),completionDigest:digest(input.completion),
      observationDigest:digest(input.observation)}};
}
async function preEffectSigningFixture(options) {
  const f=await recoveryFixture(options);
  let available=false,receipt=null,actualSignings=0;
  // Replace the binding: handlers.sign runs after the old fixture has already
  // signed/persisted, so it cannot model a genuine pre-effect rejection.
  f.env.AGENTPROOF_RECEIPTS={
    sign:async input=>{
      f.calls.push({role:"receipt",method:"sign",input});
      assert.equal(f.recovery.get().readbackRecovery.signIntent.observationDigest,digest(input.observation));
      if (!available) return noSigningRefusal(input);
      if (!receipt) {receipt=f.receipt();actualSignings++;}
      return {state:"signed",receipt};
    },
    readReceipt:async input=>{
      f.calls.push({role:"receipt",method:"readReceipt",input});
      return receipt ? {state:"signed",receipt} : {state:"absent",receipt:null};
    },
  };
  return {f,setAvailable(value){available=value;},get signedReceipt(){return receipt;},
    get actualSignings(){return actualSignings;}};
}

test("a definite pre-effect signing rejection survives restart and credential rotation without resetting authority",async () => {
  const h=await preEffectSigningFixture(),f=h.f,original=structuredClone(f.record);
  await f.recovery.arm();
  const initial=structuredClone(f.recovery.get().readbackRecovery);
  await tick(f);await tick(f);
  const rejected=structuredClone(f.recovery.get());
  assert.equal(rejected.readbackRecovery.state,"SCHEDULED");assert.equal(rejected.readbackRecovery.stage,"SIGN");
  assert.equal(rejected.readbackRecovery.signIntent.state,"REJECTED_BEFORE_SIGNING");
  assert.equal(rejected.readbackRecovery.attempts,2);assert.equal(rejected.readbackRecovery.failures,1);
  assert.equal(rejected.receipt,null);assert.equal(h.signedReceipt,null);assert.equal(h.actualSignings,0);
  assert.equal(f.signedReceipt,null,"the old fixture must not silently create a receipt");
  const settlement=rejected.audit.at(-1);
  assert.equal(settlement.action,"reject_unstarted_receipt_signing");
  assert.equal(settlement.detail.signingRejection.priorIntent.state,"ATTEMPT_RECORDED");
  assert.deepEqual(settlement.detail.signingRejection.settledIntent,rejected.readbackRecovery.signIntent);
  f.recovery=f.restart();await f.recovery.arm();await f.recovery.alarm();
  assert.equal(f.calls.length,2);assert.equal(f.recovery.get().readbackRecovery.attempts,2);
  // Force a new observation after restart: a settled rejection must remain
  // settled when the old sidecar expires.
  h.setAvailable(true);f.now+=300001;
  const terminal=await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.equal(h.actualSignings,1);
  assert.deepEqual(f.calls.map(x=>x.method),["observe","sign","observe","sign","verify"]);
  assert.equal(terminal.readbackRecovery.attempts,5);assert.equal(terminal.readbackRecovery.failures,1);
  assert.equal(terminal.readbackRecovery.deadlineAt,initial.deadlineAt);
  assert.equal(terminal.readbackRecovery.startedAt,initial.startedAt);
  assert.deepEqual(terminal.audit.slice(0,rejected.audit.length),rejected.audit);
  assert.deepEqual(terminal.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(terminal.authorisationHistory,original.authorisationHistory);
  assert.deepEqual(terminal.readbackRecovery.execution.completion,f.completion);
  assert.equal(terminal.receipt.payload.verifiedAt,f.completion.verifiedAt);audit(terminal);
});

test("foreign or non-authoritative refusal markers cannot release a signing intent",async () => {
  const mutations=[
    r=>{delete r.signingEffect;},r=>{r.signingEffect.requestDigest="0".repeat(64);},
    r=>{r.signingEffect.completionDigest="0".repeat(64);},
    r=>{r.signingEffect.observationDigest="0".repeat(64);},
    r=>{r.signingEffect.extra=true;},r=>{r.extra=true;},r=>{r.signed=true;},
    r=>{r.status=409;},r=>{r.status=500;},r=>{delete r.status;},
    r=>{r.state="CONTRADICTED";},r=>{r.reasonCode="public_readback_unavailable";},
  ];
  for (const mutate of mutations) {
    const h=await preEffectSigningFixture(),f=h.f;
    f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
      f.calls.push({role:"receipt",method:"sign",input});
      const result=noSigningRefusal(input);mutate(result);return result;
    };
    await f.recovery.arm();await tick(f);await tick(f);
    assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
    assert(!f.recovery.get().audit.some(x=>x.action==="reject_unstarted_receipt_signing"));
    f.recovery=f.restart();
    for (let i=0;i<3 && f.recovery.get().readbackRecovery.state!=="BLOCKED";i++) await tick(f);
    assert.equal(f.calls.filter(x=>x.method==="sign").length,1);
    assert.equal(h.actualSignings,0);assert.equal(f.recovery.get().receipt,null);
    assert(f.recovery.get().readbackRecovery.state==="BLOCKED" ||
      ["OBSERVE","RECONCILE_SIGN"].includes(f.recovery.get().readbackRecovery.stage));
    audit(f.recovery.get());
  }
});

test("a marker returned outside the signing binding cannot settle an earlier ambiguous signing attempt",async () => {
  const h=await preEffectSigningFixture(),f=h.f;
  f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
    f.calls.push({role:"receipt",method:"sign",input});throw Error("unknown signing outcome");
  };
  await f.recovery.arm();await tick(f);await tick(f);
  const pending=f.recovery.get().readbackRecovery;
  f.handlers.observe=()=>noSigningRefusal({...pending.execution,observation:pending.observation});
  f.now+=300001;await tick(f,f.restart());
  assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  assert(!f.recovery.get().audit.some(x=>x.action==="reject_unstarted_receipt_signing"));
  assert.equal(f.calls.filter(x=>x.method==="sign").length,1);assert.equal(h.actualSignings,0);
  audit(f.recovery.get());
});

test("timeout with no receipt remains reconciliation-only after restart",async t => {
  const h=await preEffectSigningFixture(),f=h.f;
  f.env.AGENTPROOF_RECEIPTS.sign=input=>{
    f.calls.push({role:"receipt",method:"sign",input});return new Promise(()=>{});
  };
  await f.recovery.arm();await tick(f);
  t.mock.timers.enable({apis:["setTimeout"]});
  const attempt=tick(f);
  for (let i=0;i<8 && !f.calls.some(x=>x.method==="sign");i++) await Promise.resolve();
  assert(f.calls.some(x=>x.method==="sign"));
  t.mock.timers.tick(75000);await attempt;t.mock.timers.reset();
  assert.equal(f.recovery.get().readbackRecovery.lastError.reasonCode,"recovery_service_timeout");
  assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  f.recovery=f.restart();await tick(f);
  assert.deepEqual(f.calls.map(x=>x.method),["observe","sign","readReceipt"]);
  assert.equal(f.recovery.get().readbackRecovery.stage,"RECONCILE_SIGN");assert.equal(h.actualSignings,0);
  audit(f.recovery.get());
});

test("a lost acknowledgement after a later valid signing still reconciles the retained receipt once",async () => {
  const h=await preEffectSigningFixture(),f=h.f,sign=f.env.AGENTPROOF_RECEIPTS.sign;
  let lost=false;
  f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
    const result=await sign(input);
    if (result.state==="signed" && !lost) {lost=true;throw Error("response lost after persistence");}
    return result;
  };
  await f.recovery.arm();await tick(f);await tick(f);
  h.setAvailable(true);f.recovery=f.restart();await tick(f);
  assert.equal(f.recovery.get().readbackRecovery.stage,"RECONCILE_SIGN");
  assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  const persisted=structuredClone(h.signedReceipt),terminal=await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.deepEqual(terminal.receipt,persisted);
  assert.equal(h.actualSignings,1);
  assert.deepEqual(f.calls.map(x=>x.method),["observe","sign","sign","readReceipt","verify"]);
  assert.equal(terminal.audit.filter(x=>x.action==="reject_unstarted_receipt_signing").length,1);audit(terminal);
});

test("known pre-effect refusals retain the original attempt and duration budgets, including final refusal evidence",async () => {
  for (const duration of [false,true]) {
    const h=await preEffectSigningFixture({maxAttempts:3}),f=h.f,original=structuredClone(f.record);
    if (duration) {
      f.env.READBACK_RECOVERY_MAX_DURATION_MS="60000";
      const sign=f.env.AGENTPROOF_RECEIPTS.sign;
      f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
        const result=await sign(input);f.now=Date.parse(f.recovery.get().readbackRecovery.deadlineAt);return result;
      };
    }
    await f.recovery.arm();
    const initial=structuredClone(f.recovery.get().readbackRecovery);
    const blocked=await finish(f);
    assert.equal(blocked.status,"AUTHORISED");assert.equal(blocked.readbackRecovery.state,"BLOCKED");
    assert.equal(blocked.readbackRecovery.lastError.reasonCode,"recovery_retry_budget_exhausted");
    assert.equal(blocked.readbackRecovery.attempts,duration ? 2 : 3);
    assert.equal(blocked.readbackRecovery.deadlineAt,initial.deadlineAt);
    assert.equal(blocked.readbackRecovery.startedAt,initial.startedAt);
    assert.equal(blocked.readbackRecovery.signIntent.state,"REJECTED_BEFORE_SIGNING");
    assert.equal(blocked.audit.at(-1).detail.signingRejection.priorIntent.state,"ATTEMPT_RECORDED");
    assert.equal(h.actualSignings,0);assert.equal(blocked.receipt,null);
    const count=f.calls.length;await f.restart().arm();await f.restart().alarm();
    assert.equal(f.calls.length,count);assert.equal(await f.storage.getAlarm(),null);
    assert.deepEqual(blocked.recoveryAuthorisation,original.recoveryAuthorisation);
    assert.deepEqual(blocked.authorisationHistory,original.authorisationHistory);audit(blocked);
  }
});

test("a stale pre-effect response cannot settle a newer signing lease",async () => {
  const h=await preEffectSigningFixture(),f=h.f;
  let release;
  f.env.AGENTPROOF_RECEIPTS.sign=input=>{
    f.calls.push({role:"receipt",method:"sign",input});
    return new Promise(resolve=>{release=()=>resolve(noSigningRefusal(input));});
  };
  await f.recovery.arm();await tick(f);
  const attempt=tick(f);
  for (let i=0;i<8 && !release;i++) await Promise.resolve();
  assert.equal(typeof release,"function");
  const old=f.recovery.get().readbackRecovery.lease.token;
  f.now+=90000;const newer=f.restart().claim(f.now);
  assert.notEqual(newer.readbackRecovery.lease.token,old);
  assert.equal(newer.readbackRecovery.stage,"RECONCILE_SIGN");
  release();await attempt;
  assert.equal(f.recovery.get().readbackRecovery.lease.token,newer.readbackRecovery.lease.token);
  assert.equal(f.recovery.get().readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
  assert(!f.recovery.get().audit.some(x=>x.action==="reject_unstarted_receipt_signing"));
  assert.equal(f.calls.filter(x=>x.method==="sign").length,1);assert.equal(h.actualSignings,0);audit(f.recovery.get());
});

test("settled-looking intents with missing or mismatched persisted observation bindings remain ambiguous",async () => {
  for (const missing of [true,false]) {
    const h=await preEffectSigningFixture(),f=h.f;
    await f.recovery.arm();await tick(f);await tick(f);
    const saved=f.recovery.get(),intent={...saved.readbackRecovery.signIntent};
    saved.readbackRecovery.signIntent=intent;
    assert.equal(intent.state,"REJECTED_BEFORE_SIGNING");
    assert.equal(intent.observationDigest,intent.signingEffect.observationDigest);
    if (missing) delete intent.observationDigest;else intent.observationDigest="0".repeat(64);
    f.storage.kv.put("run",saved);
    h.setAvailable(true);f.recovery=f.restart();await f.recovery.arm();
    for (let i=0;i<3;i++) await tick(f);
    assert.equal(f.calls.filter(x=>x.method==="sign").length,1);
    assert(f.calls.some(x=>x.method==="readReceipt"));
    assert.equal(h.actualSignings,0);assert.equal(f.recovery.get().receipt,null);
    assert.equal(f.recovery.get().readbackRecovery.deadlineAt,saved.readbackRecovery.deadlineAt);
    assert.deepEqual(f.recovery.get().audit.slice(0,saved.audit.length),saved.audit);
    audit(f.recovery.get());
  }
});

function quotaSigningRefusal(input,diagnostic) {
  return {...noSigningRefusal(input),reasonCode:"public_readback_unavailable",diagnostic};
}

test("a typed pre-signing quota refusal honours two hours across restart then signs once under the original authority",async () => {
  const h=await preEffectSigningFixture(),f=h.f,original=structuredClone(f.record);
  const sign=f.env.AGENTPROOF_RECEIPTS.sign;let limited=true,diagnostic;
  f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
    if (!limited) return sign(input);
    f.calls.push({role:"receipt",method:"sign",input});
    diagnostic={endpoint:"repository",upstreamStatus:403,rateLimitRemaining:0,
      rateLimitReset:Math.floor(f.now/1000)+7199,retryAfterSeconds:7200};
    return quotaSigningRefusal(input,diagnostic);
  };
  await f.recovery.arm();const initial=structuredClone(f.recovery.get().readbackRecovery);
  await tick(f);await tick(f);
  const rejected=structuredClone(f.recovery.get()),notBefore=f.now+7200000;
  assert.equal(rejected.readbackRecovery.stage,"SIGN");
  assert.equal(rejected.readbackRecovery.signIntent.state,"REJECTED_BEFORE_SIGNING");
  assert.equal(Date.parse(rejected.readbackRecovery.nextWakeAt),notBefore);
  assert.deepEqual(rejected.readbackRecovery.lastError.diagnostic,diagnostic);
  assert.deepEqual(rejected.audit.at(-1).detail.diagnostic,diagnostic);
  assert.equal(h.actualSignings,0);assert.equal(h.signedReceipt,null);
  for (const before of [notBefore-3600000,notBefore-1]) {
    f.now=before;f.recovery=f.restart();await f.recovery.arm();await f.recovery.alarm();
    assert.equal(f.calls.length,2);assert.equal(f.recovery.get().readbackRecovery.attempts,2);
  }
  limited=false;h.setAvailable(true);f.now=notBefore;f.recovery=f.restart();
  const terminal=await finish(f);
  assert.equal(terminal.status,"VERIFIED");assert.equal(h.actualSignings,1);
  assert.deepEqual(f.calls.map(x=>x.method),["observe","sign","observe","sign","verify"]);
  assert.equal(terminal.readbackRecovery.attempts,5);assert.equal(terminal.readbackRecovery.failures,1);
  assert.equal(terminal.readbackRecovery.deadlineAt,initial.deadlineAt);
  assert.equal(terminal.readbackRecovery.startedAt,initial.startedAt);
  assert.deepEqual(terminal.audit.slice(0,rejected.audit.length),rejected.audit);
  assert.deepEqual(terminal.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(terminal.authorisationHistory,original.authorisationHistory);
  assert.equal(terminal.receipt.payload.verifiedAt,f.completion.verifiedAt);audit(terminal);
});

test("a typed signing quota minimum beyond the retained deadline stops without another provider call",async () => {
  const h=await preEffectSigningFixture(),f=h.f,original=structuredClone(f.record);
  f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
    f.calls.push({role:"receipt",method:"sign",input});
    return quotaSigningRefusal(input,{endpoint:"release",upstreamStatus:429,rateLimitRemaining:0,
      rateLimitReset:9999999999,retryAfterSeconds:1000000});
  };
  await f.recovery.arm();const initial=structuredClone(f.recovery.get().readbackRecovery);
  await tick(f);await tick(f);
  const rejected=structuredClone(f.recovery.get());
  assert.equal(rejected.readbackRecovery.nextWakeAt,initial.deadlineAt);
  assert.equal(rejected.readbackRecovery.signIntent.state,"REJECTED_BEFORE_SIGNING");
  f.now=Date.parse(initial.deadlineAt);f.recovery=f.restart();
  const stopped=await f.recovery.alarm();
  assert.equal(stopped.status,"AUTHORISED");assert.equal(stopped.readbackRecovery.state,"BLOCKED");
  assert.equal(stopped.readbackRecovery.lastError.reasonCode,"recovery_retry_budget_exhausted");
  assert.equal(stopped.readbackRecovery.attempts,2);assert.equal(f.calls.length,2);
  assert.equal(stopped.readbackRecovery.deadlineAt,initial.deadlineAt);
  assert.equal(h.actualSignings,0);assert.equal(stopped.receipt,null);assert.equal(await f.storage.getAlarm(),null);
  assert.deepEqual(stopped.audit.slice(0,rejected.audit.length),rejected.audit);
  assert.deepEqual(stopped.recoveryAuthorisation,original.recoveryAuthorisation);
  assert.deepEqual(stopped.authorisationHistory,original.authorisationHistory);audit(stopped);
});

test("missing, malformed or contradictory diagnostics cannot release a quota-blocked signing intent",async () => {
  const valid={endpoint:"tag",upstreamStatus:429,rateLimitRemaining:0,rateLimitReset:1798518000,retryAfterSeconds:60};
  for (const diagnostic of [undefined,{...valid,body:"untrusted secret response"},
    {...valid,rateLimitReset:"1798518000"},{...valid,retryAfterSeconds:-1},
    {...valid,retryAfterSeconds:10000000000},{...valid,rateLimitRemaining:1.5},
    {...valid,endpoint:"asset"},{...valid,upstreamStatus:200}]) {
    const h=await preEffectSigningFixture(),f=h.f;
    f.env.AGENTPROOF_RECEIPTS.sign=async input=>{
      f.calls.push({role:"receipt",method:"sign",input});return quotaSigningRefusal(input,diagnostic);
    };
    await f.recovery.arm();await tick(f);await tick(f);
    const pending=f.recovery.get();
    assert.equal(pending.readbackRecovery.signIntent.state,"ATTEMPT_RECORDED");
    assert.equal(pending.readbackRecovery.stage,"RECONCILE_SIGN");
    assert(!pending.audit.some(x=>x.action==="reject_unstarted_receipt_signing"));
    assert(!JSON.stringify(pending).includes("untrusted secret response"));
    h.setAvailable(true);f.recovery=f.restart();await tick(f);
    assert.equal(f.calls.filter(x=>x.method==="sign").length,1);
    assert.equal(h.actualSignings,0);assert.equal(f.recovery.get().receipt,null);audit(f.recovery.get());
  }
});

import {successorRecord, SUCCESSOR, PREDECESSOR} from "../src/successor.mjs";
import {recoveryConfiguration} from "../src/readback.mjs";

async function exhaustedObservation() {
  const h = await preEffectSigningFixture(), {f} = h;
  await f.recovery.arm();
  await tick(f);
  await tick(f);
  const r = f.recovery.get().readbackRecovery;
  f.now = Date.parse(r.observation.expiresAt)+1;
  f.handlers.observe = () => ({state:"BLOCKED",signed:false,status:503,reasonCode:"public_readback_unavailable"});
  await tick(f);
  f.now = Date.parse(r.deadlineAt);
  await tick(f);
  delete f.handlers.observe;
  h.setAvailable(true);
  assert.equal(f.recovery.get().readbackRecovery.stage,"OBSERVE");
  return h;
}

test("no implicit successor and no admission for a different record or operator digest", async () => {
  const {f}=await exhaustedObservation();
  const original=f.recovery.get();
  assert.deepEqual(await f.restart().arm(),original);
  for (const pin of [digest(original), PREDECESSOR, ""]) {
    f.env.READBACK_SUCCESSOR_PREDECESSOR=pin;
    await assert.rejects(f.restart().arm(),e=>e.code==="successor_not_authorised");
    assert.equal(f.storage.kv.get(SUCCESSOR),undefined);
  }
  assert.equal(await f.storage.getAlarm(),null);
  assert.deepEqual(f.recovery.get(),original);
});

test("separate storage preserves the failed run through restart, settlement and replay",async () => {
  const h=await exhaustedObservation(), {f}=h;
  const original=f.recovery.get(), config=recoveryConfiguration(f.env);
  const separate=successorRecord(original,config,f.now);
  f.storage.kv.put(SUCCESSOR,separate);
  const next=await f.restart().arm();
  assert.equal(next.readbackRecovery.observation,null);
  assert.equal(next.readbackRecovery.predecessorDigest,digest(original));
  f.recovery=f.restart();
  const result=await finish(f);
  assert.equal(result.status,"VERIFIED");
  assert.equal(h.actualSignings,1);
  assert.deepEqual(result.audit.slice(0,original.audit.length),original.audit);
  assert.deepEqual(await f.restart().arm(),result);
  assert.deepEqual(f.storage.kv.get("run"),original);
  assert.equal(await f.storage.getAlarm(),null);
  audit(result);
});

test("successor refuses ambiguous signing, a receipt, pending work or a changed predecessor",async () => {
  const {f}=await exhaustedObservation(), original=f.recovery.get(), config=recoveryConfiguration(f.env);
  for (const change of [
    x=>{x.readbackRecovery.signIntent.state="ATTEMPT_RECORDED";},
    x=>{x.receipt={};}, x=>{x.readbackRecovery.lease={};},
    x=>{x.readbackRecovery.state="SCHEDULED";}, x=>{x.readbackRecovery.lastError.reasonCode="unknown";},
    x=>{x.readbackRecovery.execution.completion.after.releaseId++;},
  ]) {
    const bad=structuredClone(original);
    change(bad);
    assert.throws(()=>successorRecord(bad,config,f.now));
  }
  f.storage.kv.put(SUCCESSOR,successorRecord(original,config,f.now));
  f.storage.kv.put("run",{...original,status:"VERIFIED"});
  await assert.rejects(f.restart().arm(),e=>e.code==="successor_binding_changed");
});
