import { deleteIndexedAccountData } from "../src/account-data";
import { env, runInDurableObject, runDurableObjectAlarm, evictDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson, digest } from "../src/canonical";
import type { RunCoordinator } from "../src/coordinator";
import { verifierFingerprint } from "../src/crypto";
import { VERIFICATION_CONTRACT_VERSION, type HostedObjective, type PublicRunRecord, type VerificationAttestationV1, type VerificationAttestationV2 } from "../src/types";
import { contractObjective, signedResponse, verifierKeys } from "./verification-fixtures";

function objective(runId: string): HostedObjective {
  return {
    schema: "donestate.hosted-objective.v1",
    runId,
    repository: "owner/repository",
    baseRef: "main",
    baseHeadSha: "a".repeat(40),
    goal: "Implement the requested behaviour.",
    acceptanceCriteria: ["Tests pass."],
    requestedBy: "operator",
    authorities: ["local_read", "local_write", "test", "commit", "push", "secret_access"],
    validationProfile: "none",
    publication: "branch",
    verificationContractVersion: VERIFICATION_CONTRACT_VERSION,
    trustedVerifierFingerprints: [],
    verificationRequirements: [],
    maxChangedFiles: 10,
    maxDurationMs: 60_000,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function publicKeyPem(spki: Uint8Array): string {
  const body = bytesToBase64(spki).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
}

async function signedAttestation(input: {
  runId: string;
  snapshotDigest: string;
  decision: VerificationAttestationV1["decision"];
  privateKey: CryptoKey;
  publicKeyPem: string;
  fingerprint: string;
}): Promise<VerificationAttestationV1> {
  const unsigned: Omit<VerificationAttestationV1, "signature"> = {
    schema: "donestate.verification-attestation.v1",
    runId: input.runId,
    executionSnapshotDigest: input.snapshotDigest,
    decision: input.decision,
    issuedBy: "independent-test-verifier",
    issuedAt: new Date().toISOString(),
    evidenceRefs: ["https://github.com/owner/repository/actions"],
  };
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    input.privateKey,
    new TextEncoder().encode(`donestate.verification-attestation.v1\0${canonicalJson(unsigned)}`),
  ));
  return {
    ...unsigned,
    signature: {
      algorithm: "ed25519",
      publicKeyPem: input.publicKeyPem,
      signerFingerprint: input.fingerprint,
      signatureBase64: bytesToBase64(signature),
    },
  };
}

describe("RunCoordinator", () => {
  it("rejects a new objective that omits the versioned verification contract", async () => {
    const runId = "77777777-7777-4777-8777-777777777777";
    const candidate = objective(runId);
    delete candidate.verificationContractVersion;
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await runInDurableObject(stub, async (instance: RunCoordinator) => {
      let rejection = "";
      try {
        await instance.create(candidate, "github-test-token");
      } catch (error) {
        rejection = error instanceof Error ? error.message : String(error);
      }
      expect(rejection).toContain("new hosted objectives require the versioned verification response contract");
    });
  });

  it("persists a received run without exposing its GitHub token", async () => {
    const runId = "11111111-1111-4111-8111-111111111111";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    const run: PublicRunRecord = await stub.create(objective(runId), "github-test-token");
    expect(run.state).toBe("RECEIVED");
    expect(run.verifierDecisionSummary).toBeNull();
    expect(JSON.stringify(run)).not.toContain("github-test-token");
    expect(run.events).toHaveLength(1);

    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      const stored = state.storage.sql.exec<{ sealed_github_token: string }>("SELECT sealed_github_token FROM run").one();
      expect(stored.sealed_github_token).not.toContain("github-test-token");
      expect(stored.sealed_github_token).toMatch(/^v1\./);
    });
  });

  it("records operator cancellation", async () => {
    const runId = "22222222-2222-4222-8222-222222222222";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    const cancelled: PublicRunRecord = await stub.cancel("operator");
    expect(cancelled.state).toBe("CANCELLED");
    expect(cancelled.events.at(-1)?.eventType).toBe("operator_cancelled");
  });

  it("deletes a cancelled run and its sealed credential", async () => {
    const runId = "33333333-3333-4333-8333-333333333333";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    await stub.cancel("operator");
    await expect(stub.purge("operator")).resolves.toEqual({ runId, deleted: true });

    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM run").one().count).toBe(0);
    });
  });

  it("keeps an uncertain attestation retryable and records it in the event chain", async () => {
    const runId = "44444444-4444-4444-8444-444444444444";
    const snapshotDigest = "b".repeat(64);
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey) as ArrayBuffer);
    const pem = publicKeyPem(spki);
    const fingerprint = await verifierFingerprint(pem);
    const configuredObjective = objective(runId);
    configuredObjective.trustedVerifierFingerprints = [fingerprint];
    configuredObjective.verificationRequirements = [
      { id: "repository-root", criterionIndex: 0, kind: "path_exists", path: "README.md" },
    ];

    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(configuredObjective, "github-test-token");
    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      const historicalObjective = { ...configuredObjective };
      delete historicalObjective.verificationContractVersion;
      state.storage.sql.exec(
        "UPDATE run SET objective_json = ?, state = 'AWAITING_VERIFICATION', verification_snapshot_digest = ? WHERE id = ?",
        canonicalJson(historicalObjective),
        snapshotDigest,
        runId,
      );
    });

    const uncertain: PublicRunRecord = await stub.submitAttestation(
      "operator",
      await signedAttestation({
        runId,
        snapshotDigest,
        decision: "uncertain",
        privateKey: keys.privateKey,
        publicKeyPem: pem,
        fingerprint,
      }),
    );
    expect(uncertain.state).toBe("AWAITING_VERIFICATION");
    expect(uncertain.lastError).toBeNull();
    expect(uncertain.verifierDecisionSummary).toEqual({
      schema: "donestate.verification-attestation.v1",
      decision: "uncertain",
      issuedAt: expect.any(String),
      issuedBy: "independent-test-verifier",
      evidenceRefs: ["https://github.com/owner/repository/actions"],
      signerFingerprint: fingerprint,
    });
    expect(JSON.stringify(uncertain.verifierDecisionSummary)).not.toContain("PUBLIC KEY");
    expect(JSON.stringify(uncertain.verifierDecisionSummary)).not.toContain("signatureBase64");
    expect(uncertain.events.at(-1)).toMatchObject({
      eventType: "independent_attestation_recorded",
      fromState: "AWAITING_VERIFICATION",
      toState: "AWAITING_VERIFICATION",
      detail: "uncertain",
    });

    const verified: PublicRunRecord = await stub.submitAttestation(
      "operator",
      await signedAttestation({
        runId,
        snapshotDigest,
        decision: "verified",
        privateKey: keys.privateKey,
        publicKeyPem: pem,
        fingerprint,
      }),
    );
    expect(verified.state).toBe("VERIFIED");
  });

  it("summarizes v2 attestations without exposing verification secrets", async () => {
    const runId = "55555555-5555-4555-8555-555555555555";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    const stored: VerificationAttestationV2 = {
      schema: "donestate.verification-attestation.v2",
      runId,
      executionSnapshotDigest: "a".repeat(64),
      verificationNonce: "private-nonce",
      handoffDigest: "b".repeat(64),
      verificationReportDigest: "c".repeat(64),
      decision: "failed",
      issuedBy: "independent-test-verifier",
      issuedAt: "2026-08-29T00:00:00.000Z",
      evidenceRefs: ["https://example.test/evidence"],
      signature: {
        algorithm: "ed25519",
        publicKeyPem: "SECRET PUBLIC KEY PEM",
        signerFingerprint: "d".repeat(64),
        signatureBase64: "secret-signature",
      },
    };
    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      state.storage.sql.exec("UPDATE run SET attestation_json = ? WHERE id = ?", canonicalJson(stored), runId);
    });

    const run: PublicRunRecord = await stub.get("operator");
    expect(run.verifierDecisionSummary).toEqual({
      schema: stored.schema,
      decision: stored.decision,
      issuedAt: stored.issuedAt,
      issuedBy: stored.issuedBy,
      evidenceRefs: stored.evidenceRefs,
      verificationReportDigest: stored.verificationReportDigest,
      signerFingerprint: stored.signature.signerFingerprint,
    });
    const serialized = JSON.stringify(run.verifierDecisionSummary);
    expect(serialized).not.toContain(stored.signature.publicKeyPem);
    expect(serialized).not.toContain(stored.signature.signatureBase64);
    expect(serialized).not.toContain(stored.verificationNonce);
  });

  it("returns no verifier summary when the persisted attestation is malformed", async () => {
    const runId = "66666666-6666-4666-8666-666666666666";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      state.storage.sql.exec("UPDATE run SET attestation_json = ? WHERE id = ?", "{not-json", runId);
    });
    await expect(stub.get("operator")).resolves.toMatchObject({ verifierDecisionSummary: null });

    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      state.storage.sql.exec(
        "UPDATE run SET attestation_json = ? WHERE id = ?",
        JSON.stringify({ schema: "donestate.verification-attestation.v2", decision: "verified" }),
        runId,
      );
    });
    await expect(stub.get("operator")).resolves.toMatchObject({ verifierDecisionSummary: null });
  });

  it("consumes one versioned verification nonce exactly once under concurrent submission", async () => {
    const runId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const keys = await verifierKeys();
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(contractObjective(runId, keys.fingerprint), "github-test-token");

    await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
      state.storage.sql.exec(
        "UPDATE run SET branch_name = ?, branch_head_sha = ? WHERE id = ?",
        "donestate/test-contract",
        "b".repeat(40),
        runId,
      );
      const run = state.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM run WHERE id = ?", runId).one();
      const snapshot = await (instance as unknown as {
        snapshotDigest(run: Record<string, SqlStorageValue>, actions: unknown[]): Promise<string>;
      }).snapshotDigest(run, []);
      state.storage.sql.exec(
        "UPDATE run SET state = 'AWAITING_VERIFICATION', verification_snapshot_digest = ? WHERE id = ?",
        snapshot,
        runId,
      );
    });

    const sealed = await stub.handoff("operator");
    const response = await signedResponse({
      handoff: sealed,
      privateKey: keys.pair.privateKey,
      publicKeyPem: keys.pem,
      fingerprint: keys.fingerprint,
      decision: "uncertain",
    });
    const results = await Promise.allSettled([
      stub.submitVerificationResponse("operator", response),
      stub.submitVerificationResponse("operator", response),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

    const run: PublicRunRecord = await stub.get("operator");
    expect(run.state).toBe("AWAITING_VERIFICATION");
    expect(run.events.filter((event) => event.eventType === "independent_verification_response_recorded")).toHaveLength(1);
    await runInDurableObject(stub, async (_instance: RunCoordinator, state) => {
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM verification_replays WHERE run_id = ?",
        runId,
      ).one().count).toBe(1);
    });
  });


  it("persists the implementation action intent and execution checkpoint in one durable transaction", async () => {
    const runId = "12121212-1212-4212-8212-121212121212";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
      state.storage.sql.exec("UPDATE run SET state = 'EXECUTING' WHERE id = ?", runId);
      const internal = instance as unknown as {
        startImplementationAction(intent: Record<string, unknown>, draft: Record<string, unknown>): Promise<{ status: string; checkpoint: Record<string, unknown> }>;
      };
      const draft = await pendingCheckpoint(runId, 1_000);
      const started = await internal.startImplementationAction({ idempotencyKey: `${runId}:implement:v1`, commandDigest: "2".repeat(64) }, draft);
      expect(started.status).toBe("started");
      const action = state.storage.sql.exec<{ state: string; intent_digest: string }>("SELECT state, intent_digest FROM actions WHERE id = 'implement'").one();
      const row = state.storage.sql.exec<{ execution_checkpoint_json: string }>("SELECT execution_checkpoint_json FROM run WHERE id = ?", runId).one();
      const stored = JSON.parse(row.execution_checkpoint_json) as Record<string, unknown>;
      expect(action.state).toBe("RUNNING");
      expect(stored.actionIntentDigest).toBe(action.intent_digest);
      expect(stored.receiptNonceDigest).toBe("5".repeat(64));
      expect(row.execution_checkpoint_json).not.toContain("github-test-token");
    });
  });

  it("keeps generic unsettled actions non-resumable", async () => {
    const runId = "13131313-1313-4313-8313-131313131313";
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "github-test-token");
    await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
      state.storage.sql.exec("UPDATE run SET state = 'VALIDATING' WHERE id = ?", runId);
      const internal = instance as unknown as {
        startAction(id: string, authority: "test", intent: Record<string, unknown>): Promise<Record<string, unknown> | null>;
      };
      await internal.startAction("validate-node", "test", { idempotencyKey: `${runId}:validate-node:v1` });
      await expect(internal.startAction("validate-node", "test", { idempotencyKey: `${runId}:validate-node:v1` })).rejects.toMatchObject({ state: "AMBIGUOUS_EFFECT" });
    });
  });

});


async function pendingCheckpoint(runId: string, startedAtMs: number, input = objective(runId)) {
  return {
    schema: "donestate.execution-checkpoint.v1",
    runId,
    sandboxId: `run-${runId}-clone-1`,
    objectiveDigest: await digest(input),
    commandDigest: "2".repeat(64),
    launchCommandDigest: "3".repeat(64),
    wrapperDigest: "4".repeat(64),
    receiptSchema: "donestate.implementation-receipt.v1",
    receiptPath: `/workspace/.donestate-control/implementation-${runId}.receipt`,
    receiptScriptPath: `/workspace/.donestate-control/implementation-${runId}.sh`,
    receiptLogPath: `/workspace/.donestate-control/implementation-${runId}.log`,
    receiptNonceDigest: "5".repeat(64),
    implementationTimeoutMs: 60_000,
    startedAtMs,
    deadlineMs: startedAtMs + 75_000,
    repositoryGovernanceRequired: true,
    implementationPhase: "pending",
    launchAcknowledged: null,
    launchError: null,
    lastControlError: null,
    receiptPollAttempt: 0,
  };
}

for (const expired of [false, true]) {
  it(`holds unresolved implementation when admission fails, receipt expired=${expired}`, async () => {
    const runId = crypto.randomUUID();
    const stub = env.RUN_COORDINATOR.getByName(runId);
    await stub.create(objective(runId), "fixture-only-token");
    await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
      const internal = instance as unknown as {
        transition(toState: string, eventType: string): Promise<void>;
        startImplementationAction(intent: Record<string, unknown>, draft: Record<string, unknown>): Promise<unknown>;
        insertEvent(event: unknown): void;
      };
      await internal.transition("EXECUTING", "fixture_admission");
      const draft = await pendingCheckpoint(runId, Date.now() - (expired ? 90_000 : 1_000));
      await internal.startImplementationAction({ idempotencyKey: runId + ":implement:v1", commandDigest: draft.commandDigest }, draft);
      const before = await instance.get("operator");
      const checkpoint = () => state.storage.sql.exec("SELECT execution_checkpoint_json FROM run").one().execution_checkpoint_json;
      const original = checkpoint();
      expect(original).toBeTruthy();
      if (expired) {
        const insert = internal.insertEvent;
        internal.insertEvent = () => { throw new Error("event write interrupted"); };
        try {
          await expect(instance.alarm()).rejects.toThrow("event write interrupted");
        } finally {
          internal.insertEvent = insert;
        }
        expect(await instance.get("operator")).toEqual(before);
        expect(checkpoint()).toEqual(original);
      }
      await instance.alarm();
      const after = await instance.get("operator");
      expect(after.state).toBe("AMBIGUOUS_EFFECT");
      expect(after.actions).toHaveLength(1);
      expect(after.actions[0]).toMatchObject({
        state: "AMBIGUOUS", intentDigest: before.actions[0]?.intentDigest, idempotencyKey: before.actions[0]?.idempotencyKey,
      });
      expect(after.events.at(-1)?.previousDigest).toBe(before.events.at(-1)?.digest);
      expect(after.events.at(-1)?.toState).toBe(after.state);
      // Test bindings have no Sandbox. A failed destroy must preserve the checkpoint.
      expect(checkpoint()).toEqual(original);
      await expect(instance.handoff("operator")).rejects.toThrow();
      await instance.alarm();
      expect(await instance.get("operator")).toEqual(after);
      expect(await state.storage.getAlarm()).not.toBeNull();
      // This fixture deliberately leaves a retry pending. Retire its wakeup
      // before another sandbox test takes ownership of the shared stop spy.
      await state.storage.deleteAlarm();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
}

const { stop } = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock("../src/sandbox-cleanup", async (original) => {
  const actual = await original<typeof import("../src/sandbox-cleanup")>();
  return { ...actual, cleanupTarget: (_env: unknown, id: string) => ({ stopAndConfirm: () => stop(id) }) };
});
const variants = [
  "timeout",
  "immediate",
  "retry",
  "lost-ack",
  "cancel",
  "exhausted",
  "event-fault",
  "during-purge",
  "other-lease",
  "deletion",
  "stale-owner",
  "wrong-sandbox",
  "different-clone",
  "duplicate",
  "post-commit-crash",
  "owner-retry",
  "release-fault",
  "receipt-fault",
] as const;
for (const [i, kind] of variants.entries())
  it(
    "checkpoint sandbox cleanup " + kind,
    async () => {
      const login = "vae-cleanup-" + i,
        id = "ae400000-0000-4000-8000-" + String(i + 1).padStart(12, "0");
      const o = objective(id);
      o.requestedBy = login;
      const stub = env.RUN_COORDINATOR.getByName(id),
        vault = env.CREDENTIAL_VAULT.getByName(login);
      const registry = env.MAINTENANCE_REGISTRY.getByName("global");
      await stub.create(o, "fixture-only-token");
      await registry.recordRun(login, id, o.repository, "operator");
      if (kind === "cancel") await vault.reserveRun(login, id, 60000);
      if (kind === "other-lease") await vault.reserveRun(login, "other", 60000);
      let local: RunCoordinator;
      let attempts = 0,
        stopped = false,
        refused = false;
      stop.mockReset();
      stop.mockImplementation(async (target: string) => {
        expect(target).toBe("run-" + id + "-clone-1");
        attempts++;
        if (kind === "timeout" && attempts === 1) return new Promise<boolean>(() => {});
        if (kind === "during-purge") {
          const other = local;
          try {
            await other.purge(login);
          } catch {
            refused = true;
          }
        }
        if (
          kind === "exhausted" ||
          (kind === "owner-retry" && attempts <= 4) ||
          (["retry", "cancel", "deletion", "duplicate", "other-lease"].includes(kind) && attempts === 1)
        )
          throw Error("opaque-fixture-transport-error");
        if (kind === "lost-ack" && attempts === 1) {
          stopped = true;
          return false;
        }
        stopped = true;
        return true;
      });
      const snapshot = () =>
        runInDurableObject(stub, async (_, state) => {
          const sql = state.storage.sql;
          const checkpoint = sql.exec("SELECT execution_checkpoint_json FROM run").one().execution_checkpoint_json;
          const debt = sql.exec("SELECT attempts,stopped,exhausted FROM sandbox_cleanup").toArray()[0];
          return {
            checkpoint: Boolean(checkpoint),
            debt: debt ?? null,
            armed: (await state.storage.getAlarm()) !== null,
          };
        });
      await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
        local = instance;
        const x = instance as unknown as {
          transition(state: string, event: string): Promise<void>;
          startAction(id: string, authority: string, intent: Record<string, unknown>): Promise<unknown>;
          settleAction(id: string, settlement: Record<string, unknown>): void;
          startImplementationAction(intent: Record<string, unknown>, draft: Record<string, unknown>): Promise<unknown>;
          executionCheckpoint(strict: boolean): Record<string, unknown>;
          cleanup: import("../src/sandbox-cleanup").SandboxCleanup;
          insertEvent: () => void;
          drainCleanup: () => void;
        };
        await x.transition("EXECUTING", "fixture_start");
        const draft = await pendingCheckpoint(id, Date.now() - 90_000, o);
        await x.startImplementationAction(
          { idempotencyKey: id + ":implement:v1", commandDigest: draft.commandDigest },
          draft,
        );
        if (kind === "different-clone") {
          await x.startAction("clone", "local_read", { idempotencyKey: id + ":clone:v1" });
          x.settleAction("clone", {
            state: "SUCCEEDED",
            result: { success: true, sandboxId: "run-" + id + "-clone-2" },
          });
        }
        if (kind === "wrong-sandbox") {
          const cp = x.executionCheckpoint(true);
          cp.sandboxId = "run-" + id + "-clone-9";
          state.storage.sql.exec("UPDATE run SET execution_checkpoint_json=?", JSON.stringify(cp));
        }
        if (kind === "release-fault") {
          const drain = x.cleanup.drain.bind(x.cleanup);
          x.cleanup.drain = (c, t, _release, record) =>
            drain(c, t, async () => {
              throw Error("release interrupted");
            }, record);
        }
        if (kind === "receipt-fault") {
          const insert = instance["insertEvent"].bind(instance);
          instance["insertEvent"] = (event) => {
            if (event.eventType === "sandbox_cleanup_confirmed") throw Error("receipt interrupted");
            insert(event);
          };
          try {
            await expect(instance.alarm()).rejects.toThrow("receipt interrupted");
          } finally {
            instance["insertEvent"] = insert;
          }
          expect((await instance.get(login)).events.at(-1)?.eventType).not.toBe("sandbox_cleanup_confirmed");
          return;
        }
        if (kind === "event-fault" || kind === "post-commit-crash") {
          const name = kind === "event-fault" ? "insertEvent" : "drainCleanup",
            old = x[name];
          x[name] = () => {
            throw Error("fixture interruption");
          };
          await expect(instance.alarm()).rejects.toThrow("fixture interruption");
          x[name] = old;
          const after = await instance.get(login);
          expect(after.state).toBe(kind === "event-fault" ? "EXECUTING" : "AMBIGUOUS_EFFECT");
          expect(after.actions[0]?.state).toBe(kind === "event-fault" ? "RUNNING" : "AMBIGUOUS");
          expect(await state.storage.getAlarm()).not.toBeNull();
          return;
        }
        if (kind === "stale-owner") await expect(instance.cancel("wrong-owner")).rejects.toThrow();
        if (kind === "cancel") await instance.cancel(login);
        else await instance.alarm();
      });
      const first = await snapshot();
      if (kind === "cancel") expect((await vault.status(login)).activeRunId).toBe(id);
      if (kind === "event-fault") expect(first.debt).toBeNull();
      if (kind === "wrong-sandbox" || kind === "different-clone") expect(stop).not.toHaveBeenCalled();
      if (kind === "timeout" || kind === "retry" || kind === "lost-ack")
        expect(first).toMatchObject({ armed: true, checkpoint: true, debt: { attempts: 1, stopped: 0 } });
      if (kind === "deletion") {
        await expect(deleteIndexedAccountData(env, login)).rejects.toThrow();
        expect(await registry.listRuns(login)).toHaveLength(1);
        expect((await snapshot()).debt).not.toBeNull();
        refused = true;
      }
      if (kind === "during-purge") expect(refused).toBe(true);
      if (kind === "duplicate") {
        await runInDurableObject(stub, async (instance: RunCoordinator) => instance.alarm());
        expect(attempts).toBe(1);
      }
      if (first.armed) {
        expect(first.checkpoint).toBe(true);
        if (kind !== "event-fault") expect(first.debt).not.toBeNull();
        await evictDurableObject(stub);
        for (let n = 0; n < 5 && (await snapshot()).armed; n++) {
          // Advance just the retry deadline. The real test alarm consumes its scheduled wakeup.
          await runInDurableObject(stub, async (_, state) => {
            state.storage.sql.exec("UPDATE sandbox_cleanup SET due=0");
          });
          expect(await runDurableObjectAlarm(stub)).toBe(true);
        }
      }
      if (kind === "release-fault" || kind === "receipt-fault") {
        expect(first.debt?.stopped).toBe(1);
        expect(first.armed).toBe(true);
      }
      if (kind === "owner-retry") {
        expect((await snapshot()).debt?.exhausted).toBe(1);
        await runInDurableObject(stub, async (instance: RunCoordinator, state) => {
          await expect(instance.purge(login)).rejects.toThrow("cleanup is unconfirmed");
          state.storage.sql.exec("UPDATE sandbox_cleanup SET due=0");
          await expect(instance.purge("foreign-owner")).rejects.toThrow();
        });
        expect(attempts).toBe(4);
        await deleteIndexedAccountData(env, login);
        expect(await stub.accountDeletionState(login)).toBeNull();
        expect(attempts).toBe(5);
        expect(stopped).toBe(true);
        return;
      }
      const last = await snapshot(),
        after: PublicRunRecord = await stub.get(login);
      expect(last.armed).toBe(false);
      expect(after.state).toBe(kind === "cancel" ? "CANCELLED" : "AMBIGUOUS_EFFECT");
      expect(after.actions).toHaveLength(kind === "different-clone" ? 2 : 1);
      expect(after.actions.find((a) => a.id === "implement")?.state).toBe("AMBIGUOUS");
      expect(after.events.at(-1)?.toState).toBe(after.state);
      let prev: string | null = null;
      for (const e of after.events) {
        const { digest: hash, ...body } = e;
        expect(e.previousDigest).toBe(prev);
        expect(await digest(body)).toBe(hash);
        prev = hash;
      }
      expect(JSON.stringify(after)).not.toContain("opaque-fixture");
      await runInDurableObject(stub, async (instance: RunCoordinator) => {
        await expect(instance.handoff(login)).rejects.toThrow("not awaiting independent verification");
      });
      if (kind === "exhausted" || kind === "wrong-sandbox" || kind === "different-clone") {
        expect(last.checkpoint).toBe(true);
        expect(attempts).toBe(kind === "exhausted" ? 4 : 0);
        if (kind === "exhausted") expect(last.debt?.exhausted).toBe(1);
        await runInDurableObject(stub, async (instance: RunCoordinator) => {
          await expect(instance.purge(login)).rejects.toThrow("cleanup is unconfirmed");
        });
        refused = true;
      } else {
        expect(last.checkpoint).toBe(false);
        expect(last.debt).toBeNull();
        expect(stopped).toBe(true);
        expect(attempts).toBe(
          ["timeout", "retry", "cancel", "deletion", "lost-ack", "duplicate", "other-lease"].includes(kind) ? 2 : 1,
        );
      }
      const receipts = after.events.filter(e => e.eventType === "sandbox_cleanup_confirmed");
      if (last.checkpoint) {
        expect(receipts).toEqual([]);
      } else {
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          fromState: after.state, toState: after.state,
          detail: first.debt?.attempts ? "after_retry" : "first_attempt",
        });
        expect(JSON.stringify(receipts)).not.toContain("clone-");
      }
      const count = attempts;
      await runInDurableObject(stub, async (instance: RunCoordinator) => instance.alarm());
      expect(attempts).toBe(count);
      const reread: PublicRunRecord = await stub.get(login);
      expect(reread.events).toEqual(after.events);
      const quota = await vault.status(login);
      expect(quota.activeRunId).toBe(kind === "other-lease" ? "other" : null);
      expect(quota.dailyRunsUsed).toBe(["cancel", "other-lease"].includes(kind) ? 1 : 0);
      if (kind === "deletion") {
        await deleteIndexedAccountData(env, login);
        expect(await registry.listRuns(login)).toEqual([]);
        expect(await stub.accountDeletionState(login)).toBeNull();
      }
    },
    20000,
  );
