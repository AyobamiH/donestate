import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { DoneStateController } from "../controller.js";
import { attestationSigningInput, verifierFingerprint } from "../attestation.js";
import { DoneStateError } from "../errors.js";
import { createVerificationHandoff } from "../handoff.js";
import { DoneStateStore } from "../store.js";
import { recordIndependentAttestation } from "../verification.js";
import { policyFor, signedAttestation, simpleObjective, temporaryRoot } from "./helpers.js";

test("executes a bounded objective and stops for independent verification", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const run = await new DoneStateController(store).start(simpleObjective(root), policyFor(root));
  assert.equal(run.state, "AWAITING_VERIFICATION");
  const actions = await store.listActions(run.id);
  assert.deepEqual(actions.map((action) => action.state), ["SUCCEEDED"]);
  assert.equal((await store.verifyEventChain(run.id)).valid, true);
  const handoff = await createVerificationHandoff(store, run.id);
  assert.equal(handoff.executionSnapshotDigest, run.verificationSnapshotDigest);
});

test("only a trusted signed independent attestation can produce VERIFIED", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const policy = policyFor(root);
  const controller = new DoneStateController(store);

  const preview = signedAttestation({
    schema: "donestate.verification-attestation.v1",
    runId: "placeholder",
    executionSnapshotDigest: "placeholder",
    decision: "verified",
    issuedBy: "opstruth:test-verifier",
    issuedAt: new Date().toISOString(),
    evidenceRefs: ["evidence://repository-state"],
  });
  policy.trustedVerifierFingerprints = [preview.fingerprint];
  const run = await controller.start(simpleObjective(root), policy);
  const unsigned = {
    schema: "donestate.verification-attestation.v1" as const,
    runId: run.id,
    executionSnapshotDigest: run.verificationSnapshotDigest!,
    decision: "verified" as const,
    issuedBy: "opstruth:test-verifier",
    issuedAt: new Date().toISOString(),
    evidenceRefs: ["evidence://repository-state"],
  };

  // Re-sign with the trusted key by generating the trusted pair up front is important.
  // The preview helper generated a different private key, so this independent result is rejected.
  const untrusted = signedAttestation(unsigned);
  await assert.rejects(
    () => recordIndependentAttestation(store, untrusted.attestation),
    (error: unknown) => error instanceof DoneStateError && error.code === "VERIFICATION_REJECTED",
  );
  assert.equal((await store.getRun(run.id)).state, "AWAITING_VERIFICATION");
});

test("records VERIFIED after a matching attestation from the pinned verifier", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const fingerprint = verifierFingerprint(publicKeyPem);
  const policy = policyFor(root);
  policy.trustedVerifierFingerprints = [fingerprint];
  const run = await new DoneStateController(store).start(simpleObjective(root), policy);
  const unsigned = {
    schema: "donestate.verification-attestation.v1" as const,
    runId: run.id,
    executionSnapshotDigest: run.verificationSnapshotDigest!,
    decision: "verified" as const,
    issuedBy: "opstruth:independent-test",
    issuedAt: new Date().toISOString(),
    evidenceRefs: ["evidence://exact-snapshot"],
  };
  const verified = await recordIndependentAttestation(store, {
    ...unsigned,
    signature: {
      algorithm: "ed25519",
      publicKeyPem,
      signerFingerprint: fingerprint,
      signatureBase64: sign(null, attestationSigningInput(unsigned), pair.privateKey).toString("base64"),
    },
  });
  assert.equal(verified.state, "VERIFIED");
  assert.equal(verified.lastError, null);
});

test("keeps an uncertain verifier decision in AWAITING_VERIFICATION for a fresh retry", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const fingerprint = verifierFingerprint(publicKeyPem);
  const policy = policyFor(root);
  policy.trustedVerifierFingerprints = [fingerprint];
  const run = await new DoneStateController(store).start(simpleObjective(root), policy);
  const unsigned = {
    schema: "donestate.verification-attestation.v1" as const,
    runId: run.id,
    executionSnapshotDigest: run.verificationSnapshotDigest!,
    decision: "uncertain" as const,
    issuedBy: "opstruth:independent-test",
    issuedAt: new Date().toISOString(),
    evidenceRefs: ["evidence://exact-snapshot"],
  };
  const uncertain = await recordIndependentAttestation(store, {
    ...unsigned,
    signature: {
      algorithm: "ed25519",
      publicKeyPem,
      signerFingerprint: fingerprint,
      signatureBase64: sign(null, attestationSigningInput(unsigned), pair.privateKey).toString("base64"),
    },
  });
  assert.equal(uncertain.state, "AWAITING_VERIFICATION");
  assert.equal(uncertain.lastError, null);
});

test("blocks an action when its consequence lacks standing authority", async () => {
  const root = await temporaryRoot();
  const objective = simpleObjective(root);
  objective.actions[0]!.authority = "push";
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const run = await new DoneStateController(store).start(objective, policyFor(root));
  assert.equal(run.state, "BLOCKED_AUTHORITY");
  assert.match(run.lastError ?? "", /push authority/);
});

test("resumes after a missing executable becomes available", async () => {
  const root = await temporaryRoot();
  const executable = path.join(root, "bounded-harness");
  const objective = simpleObjective(root, executable);
  objective.actions[0]!.command.args = [];
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const controller = new DoneStateController(store);
  const blocked = await controller.start(objective, policyFor(root, executable));
  assert.equal(blocked.state, "BLOCKED_CAPABILITY");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await chmod(executable, 0o700);
  const resumed = await controller.resume(blocked.id);
  assert.equal(resumed.state, "AWAITING_VERIFICATION");
  assert.equal((await store.listActions(blocked.id))[0]!.attempts, 2);
});

test("reconciliation blocks a Git workspace that exceeds the changed-file budget", async () => {
  const root = await temporaryRoot();
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
  const objective = simpleObjective(root);
  objective.actions[0]!.command.args = [
    "-e",
    "require('fs').writeFileSync('one.txt','1');require('fs').writeFileSync('two.txt','2')",
  ];
  const policy = policyFor(root);
  policy.budgets.maxChangedFiles = 1;
  const store = new DoneStateStore(path.join(root, ".donestate", "state.sqlite"));
  const run = await new DoneStateController(store).start(objective, policy);
  assert.equal(run.state, "BLOCKED_SAFETY");
  assert.match(run.lastError ?? "", /2 changed files/);
});

test("creates a durable objective without executing until explicitly started", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const controller = new DoneStateController(store);
  const created = await controller.create(simpleObjective(root), policyFor(root));
  assert.equal(created.state, "RECEIVED");
  assert.deepEqual((await store.listActions(created.id)).map((action) => action.state), ["PENDING"]);

  const started = await controller.startExisting(created.id);
  assert.equal(started.state, "AWAITING_VERIFICATION");
});

test("cancels a created local objective before execution", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const controller = new DoneStateController(store);
  const created = await controller.create(simpleObjective(root), policyFor(root));
  const cancelled = await controller.cancel(created.id);
  assert.equal(cancelled.state, "CANCELLED");
  assert.match(cancelled.lastError ?? "", /Cancelled by the local operator/);
});

test("refuses local cancellation while another worker lease is active", async () => {
  const root = await temporaryRoot();
  const store = new DoneStateStore(path.join(root, "state.sqlite"));
  const controller = new DoneStateController(store);
  const created = await controller.create(simpleObjective(root), policyFor(root));
  const lease = await store.acquireLease(created.id, "worker-a", 60_000);
  assert.equal(lease.acquired, true);
  await assert.rejects(
    () => controller.cancel(created.id),
    (error: unknown) => error instanceof DoneStateError && error.code === "STATE_CONFLICT",
  );
  assert.equal((await store.getRun(created.id)).state, "RECEIVED");
});

test("blocks publication before external effects when the changed-file budget is exceeded", async () => {
  const root = await temporaryRoot();
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
  assert.equal(spawnSync("git", ["-C", root, "config", "user.name", "DoneState Test"]).status, 0);
  assert.equal(spawnSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]).status, 0);
  await writeFile(path.join(root, "seed.txt"), "seed\n");
  assert.equal(spawnSync("git", ["-C", root, "add", "seed.txt"]).status, 0);
  assert.equal(spawnSync("git", ["-C", root, "commit", "-qm", "seed"]).status, 0);

  const objective = simpleObjective(root);
  objective.actions[0]!.command.args = [
    "-e",
    "require('fs').writeFileSync('one.txt','1');require('fs').writeFileSync('two.txt','2')",
  ];
  objective.actions.push({
    id: "publish",
    name: "Publication sentinel",
    kind: "publication",
    authority: "push",
    dependsOn: [objective.actions[0]!.id],
    command: {
      executable: process.execPath,
      args: ["-e", "require('fs').writeFileSync('published.txt','should-not-run')"],
    },
  });
  const policy = policyFor(root);
  policy.allowedExecutables.push(process.execPath);
  policy.authority.grants.push({ class: "push", granted: true });
  policy.budgets.maxChangedFiles = 1;

  const store = new DoneStateStore(path.join(root, ".donestate", "state.sqlite"));
  const run = await new DoneStateController(store).start(objective, policy);
  assert.equal(run.state, "BLOCKED_SAFETY");
  assert.match(run.lastError ?? "", /before publication/);
  assert.equal((await store.listActions(run.id)).find((action) => action.actionId === "publish")?.state, "PENDING");
});

for (const leaseExpired of [false, true]) {
  for (const inFlight of [false, true]) {
    test(`duration exhausted with expired lease=${leaseExpired}, outstanding intent=${inFlight}`, async (t) => {
      const root = await temporaryRoot();
      let now = Date.now();
      const store = new DoneStateStore(path.join(root, "state.sqlite"), () => new Date(now));
      const policy = policyFor(root);
      policy.budgets.maxDurationMs = 60_000;
      const controller = new DoneStateController(store, "replacement");
      const run = await controller.create(simpleObjective(root), policy);
      await store.transition(run.id, "RECEIVED", "ADMITTED", "admitted");
      await store.transition(run.id, "ADMITTED", "EXECUTING", "started");
      now = Date.parse(run.createdAt) + 59_950;
      const lease = await store.acquireLease(run.id, "original", 100);
      if (inFlight) await store.startAction(run.id, "execute", "original", lease.fencingToken);
      now += leaseExpired ? 101 : 60;
      t.mock.method(Date, "now", () => now);
      if (leaseExpired) {
        await controller.resume(run.id);
      } else {
        await assert.rejects(controller.resume(run.id), { code: "LEASE_HELD" });
      }
      const current = await store.getRun(run.id);
      const [action] = await store.listActions(run.id);
      assert.equal(current.state, !leaseExpired ? "EXECUTING" : inFlight ? "AMBIGUOUS_EFFECT" : "BLOCKED_SAFETY");
      assert.equal(action?.state, !inFlight ? "PENDING" : leaseExpired ? "AMBIGUOUS" : "RUNNING");
      assert.equal(action?.attempts, inFlight ? 1 : 0);
      assert.equal((await store.verifyEventChain(run.id)).valid, true);
    });
  }
}
