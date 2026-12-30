import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doneStateRunIdFromBranch, verifiedMergedMaintenanceBranchRetirementEligible, webhookAutoRepairEligible, workflowVerificationRetryEligible, type MaintenanceRegistry } from "../src/maintenance-registry";
import type { MaintenanceFinding, PublicRunRecord, SelectedRepository } from "../src/types";

async function webhookSignature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

describe("MaintenanceRegistry", () => {
  it("explains discovery selection without silently enrolling a repository", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("first-job-selection");
    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      await expect(instance.discover("visitor", "visitor/example"))
        .rejects.toThrow(/select_maintenance_repository.*observe/);
    });
    expect(await registry.listRepositories("visitor")).toEqual([]);
  });

  it("stores only aggregate daily funnel counts without customer identifiers", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("privacy-minimal-funnel-registry");
    const now = Date.parse("2026-10-02T12:30:00Z");
    await registry.recordFunnelEvent("oauth_connection_completed", now);
    await registry.recordFunnelEvent("objective_created", now);
    await registry.recordFunnelEvent("objective_created", now);
    await registry.recordFunnelEvent("guided_repository_inspected", now);
    await registry.recordFunnelEvent("no_key_preview_created", now);

    expect(await registry.funnelDailySnapshot("2026-10-02")).toEqual({
      schema: "donestate.funnel-daily.v1",
      dayUtc: "2026-10-02",
      counts: {
        oauth_connection_completed: 1,
        objective_created: 2,
        guided_repository_inspected: 1,
        no_key_preview_created: 1,
      },
      totalEvents: 5,
    });

    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      const state = Reflect.get(instance as unknown as object, "ctx") as DurableObjectState;
      const serialized = JSON.stringify(state.storage.sql.exec(
        "SELECT day_utc, event_name, event_count FROM funnel_daily ORDER BY event_name",
      ).toArray());
      expect(serialized).not.toContain("owner/repository");
      expect(serialized).not.toContain("operator");
      expect(serialized).not.toContain("@");
    });
  });

  it("stores an observe-only repository without silently granting scheduled authority", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    const selected = await registry.selectRepository("operator", {
      repository: "owner/repository",
      defaultBranch: "main",
      mode: "observe",
      scheduleEnabled: false,
      autoRepair: false,
      requiredCheckNames: [],
    });
    expect(selected.mode).toBe("observe");
    expect(selected.installationId).toBeNull();
    expect(selected.scheduleEnabled).toBe(false);
    expect(await registry.listRepositories("another-user")).toEqual([]);
  });

  it("tracks and resolves bounded Marketplace operational failures", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("marketplace-health-registry");
    await registry.recordMarketplaceWebhookFailure({
      category: "configuration",
      deliveryId: "marketplace-config-failure-1",
      eventName: "marketplace_purchase",
      statusCode: 503,
      detail: "webhook secret unavailable",
    });
    await registry.recordMarketplaceWebhookFailure({
      category: "processing",
      deliveryId: "marketplace-processing-failure-1",
      eventName: "marketplace_purchase",
      statusCode: 503,
      detail: "durable ingest failed",
    });

    expect(await registry.marketplaceWebhookHealth()).toMatchObject({
      schema: "donestate.marketplace-webhook-health.v1",
      unresolvedRecent: 2,
      unresolvedConfiguration: 1,
      unresolvedProcessing: 1,
      escalationRequired: true,
    });

    await registry.resolveMarketplaceWebhookFailures({ deliveryId: "marketplace-processing-failure-1" });
    expect(await registry.marketplaceWebhookHealth()).toMatchObject({
      unresolvedRecent: 1,
      unresolvedConfiguration: 1,
      unresolvedProcessing: 0,
      escalationRequired: true,
    });

    await registry.resolveMarketplaceWebhookFailures({ includeConfiguration: true });
    expect(await registry.marketplaceWebhookHealth()).toMatchObject({
      unresolvedRecent: 0,
      unresolvedConfiguration: 0,
      unresolvedProcessing: 0,
      latestObservedAt: null,
      escalationRequired: false,
    });
  });

  it("includes Marketplace webhook health in the hourly sweep result", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("marketplace-sweep-health");
    await registry.recordMarketplaceWebhookFailure({
      category: "processing",
      deliveryId: "marketplace-sweep-failure-1",
      eventName: "marketplace_purchase",
      statusCode: 503,
      detail: "test operational failure",
    });

    const result = await registry.scheduledSweep();
    expect(result.marketplaceWebhook).toMatchObject({
      unresolvedRecent: 1,
      unresolvedProcessing: 1,
      escalationRequired: true,
    });
  });

  it("rejects automatic repair without PR-only scheduled policy", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      await expect(instance.selectRepository("operator", {
        repository: "owner/unsafe",
        defaultBranch: "main",
        mode: "observe",
        scheduleEnabled: false,
        autoRepair: true,
        requiredCheckNames: ["CI"],
      })).rejects.toThrow("automatic repair requires pr_only mode and schedules");
    });
  });

  it("keeps GitHub App secrets out of status and enforces platform ownership", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      await expect(instance.configureGitHubApp("not-owner", {
        id: 123,
        slug: "donestate-test",
        name: "DoneState Test",
        htmlUrl: "https://github.com/apps/donestate-test",
        pem: "private-key-material",
        webhookSecret: "webhook-secret-material",
      })).rejects.toThrow("platform owner");
    });
    const result = await registry.configureGitHubApp("AyobamiH", {
      id: 123,
      slug: "donestate-test",
      name: "DoneState Test",
      htmlUrl: "https://github.com/apps/donestate-test",
      pem: "private-key-material",
      webhookSecret: "webhook-secret-material",
    });
    expect(JSON.stringify(result)).not.toContain("private-key-material");
    expect(JSON.stringify(await registry.githubAppStatus())).not.toContain("webhook-secret-material");
  });
  it("dispatches issue webhooks only through the selected PR-only automatic-repair policy", () => {
    const selected: SelectedRepository = {
      schema: "donestate.selected-repository.v1",
      ownerLogin: "operator",
      repository: "owner/repository",
      defaultBranch: "main",
      installationId: 123,
      mode: "pr_only",
      scheduleEnabled: true,
      autoRepair: true,
      requiredCheckNames: ["CI"],
      createdAt: "2026-09-02T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
    };
    const finding: MaintenanceFinding = {
      schema: "donestate.maintenance-finding.v1",
      id: "a".repeat(64),
      ownerLogin: "operator",
      repository: "owner/repository",
      source: "github_issue",
      sourceId: "68",
      title: "replacement canary",
      detail: "bounded repair",
      url: "https://github.com/owner/repository/issues/68",
      repairEligible: true,
      state: "OPEN",
      runId: null,
      discoveredAt: "2026-09-02T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
    };

    expect(webhookAutoRepairEligible(selected, finding)).toBe(true);
    expect(webhookAutoRepairEligible({ ...selected, mode: "observe" }, finding)).toBe(false);
    expect(webhookAutoRepairEligible({ ...selected, scheduleEnabled: false }, finding)).toBe(false);
    expect(webhookAutoRepairEligible({ ...selected, autoRepair: false }, finding)).toBe(false);
    expect(webhookAutoRepairEligible({ ...selected, installationId: null }, finding)).toBe(false);
    expect(webhookAutoRepairEligible({ ...selected, requiredCheckNames: [] }, finding)).toBe(false);
    expect(webhookAutoRepairEligible(selected, { ...finding, repairEligible: false })).toBe(false);
    expect(webhookAutoRepairEligible(selected, { ...finding, state: "REPAIR_QUEUED", runId: "run" })).toBe(false);
    expect(webhookAutoRepairEligible(selected, { ...finding, repository: "owner/another" })).toBe(false);
  });
  it("awaits durable queue setup before accepting an eligible issue webhook", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("await-webhook-dispatch");
    const webhookSecret = "awaited-webhook-secret";
    await registry.configureGitHubApp("AyobamiH", {
      id: 987,
      slug: "awaited-webhook-app",
      name: "Awaited Webhook App",
      htmlUrl: "https://github.com/apps/awaited-webhook-app",
      pem: "test-private-key",
      webhookSecret,
    });

    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      const state = Reflect.get(instance as unknown as object, "ctx") as DurableObjectState;
      const now = "2026-09-02T00:00:00.000Z";
      state.storage.sql.exec(
        `INSERT INTO selected_repositories (
          owner_login, repository, default_branch, installation_id, mode, schedule_enabled, auto_repair,
          required_checks_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        "operator", "operator/webhook-repository", "main", 123, "pr_only", 1, 1, JSON.stringify(["CI"]), now, now,
      );

      let releaseQueue!: () => void;
      let signalStarted!: () => void;
      const queueGate = new Promise<void>((resolve) => { releaseQueue = resolve; });
      const queueStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
      const originalStartRepair = instance.startRepair.bind(instance);
      Reflect.set(instance, "startRepair", async () => {
        signalStarted();
        await queueGate;
        return { runId: "test-run-id", finding: {} as MaintenanceFinding };
      });

      try {
        const body = JSON.stringify({
          action: "edited",
          installation: { id: 123 }, repository: { full_name: "operator/webhook-repository" },
          issue: {
            number: 68,
            title: "Replacement canary",
            body: "bounded repair",
            html_url: "https://github.com/operator/webhook-repository/issues/68",
            labels: [{ name: "donestate:repair" }],
          },
        });
        const pending = instance.ingestWebhook({
          signature: await webhookSignature(webhookSecret, body),
          deliveryId: "awaited-webhook-dispatch-1",
          eventName: "issues",
          body,
        });

        await queueStarted;
        const beforeRelease = await Promise.race([
          pending.then(() => "resolved" as const),
          new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25)),
        ]);
        expect(beforeRelease).toBe("pending");
        releaseQueue();
        await expect(pending).resolves.toEqual({ accepted: true, duplicate: false });
      } finally {
        Reflect.set(instance, "startRepair", originalStartRepair);
      }
    });
  });

  it("retries independent verification only for the awaiting run bound to the completed workflow head", () => {
    const headSha = "a".repeat(40);
    const run = {
      state: "AWAITING_VERIFICATION",
      branchHeadSha: headSha,
      objective: { repository: "owner/repository" },
    } as PublicRunRecord;
    expect(workflowVerificationRetryEligible(run, "owner/repository", headSha)).toBe(true);
    expect(workflowVerificationRetryEligible(run, "owner/repository", "b".repeat(40))).toBe(false);
    expect(workflowVerificationRetryEligible({ ...run, state: "VERIFIED" } as PublicRunRecord, "owner/repository", headSha)).toBe(false);
    expect(workflowVerificationRetryEligible(run, "owner/another", headSha)).toBe(false);
  });

  it("parses only DoneState-owned UUID run branches for retirement", () => {
    expect(doneStateRunIdFromBranch("donestate/11111111-1111-4111-8111-111111111111")).toBe("11111111-1111-4111-8111-111111111111");
    expect(doneStateRunIdFromBranch("donestate/not-a-run")).toBeNull();
    expect(doneStateRunIdFromBranch("feature/11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(doneStateRunIdFromBranch("main")).toBeNull();
  });

  it("retires only the exact merged branch of an independently VERIFIED maintenance run", () => {
    const runId = "11111111-1111-4111-8111-111111111111";
    const headSha = "a".repeat(40);
    const run = {
      id: runId,
      state: "VERIFIED",
      branchName: `donestate/${runId}`,
      branchHeadSha: headSha,
      pullRequestNumber: 72,
      objective: { objectiveClass: "maintenance_pr", repository: "owner/repository", baseRef: "main" },
    } as PublicRunRecord;
    const subject = {
      repository: "owner/repository",
      number: 72,
      merged: true,
      state: "closed" as const,
      headRef: `donestate/${runId}`,
      headSha,
      headRepository: "owner/repository",
      baseRef: "main",
    };

    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, subject)).toBe(true);
    expect(verifiedMergedMaintenanceBranchRetirementEligible({ ...run, state: "AWAITING_VERIFICATION" } as PublicRunRecord, subject)).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible({ ...run, state: "FAILED_SAFE" } as PublicRunRecord, subject)).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, { ...subject, merged: false })).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, { ...subject, headRepository: "owner/fork" })).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, { ...subject, headSha: "b".repeat(40) })).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, { ...subject, number: 73 })).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible(run, { ...subject, baseRef: "release" })).toBe(false);
    expect(verifiedMergedMaintenanceBranchRetirementEligible({ ...run, objective: { ...run.objective, objectiveClass: "operator" } } as PublicRunRecord, subject)).toBe(false);
  });

  it("blocks new owner-scoped mutations during deletion and fences stale admissions after rollback", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("account-deletion-lock-test");
    const login = "deleting-user";

    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      const initial = await instance.requireAccountWritable(login);
      expect(initial).toEqual({ writable: true, generation: 0 });

      const deletion = await instance.beginAccountDeletion(login);
      expect(deletion).toEqual({ deleting: true, generation: 1 });
      expect(await instance.beginAccountDeletion(login)).toEqual(deletion);

      await expect(instance.requireAccountWritable(login)).rejects.toThrow("account deletion is in progress");
      await expect(instance.selectRepository(login, {
        repository: "owner/blocked-during-delete",
        defaultBranch: "main",
        mode: "observe",
        scheduleEnabled: false,
        autoRepair: false,
        requiredCheckNames: [],
      })).rejects.toThrow("account deletion is in progress");
      await expect(instance.recordRun(
        login,
        "11111111-1111-4111-8111-111111111113",
        "owner/blocked-during-delete",
        "operator",
      )).rejects.toThrow("account deletion is in progress");

      await instance.endAccountDeletion(login);
      await expect(instance.requireAccountWritable(login, initial.generation)).rejects.toThrow(
        "account state changed during operation",
      );
      await expect(instance.requireAccountWritable(login)).resolves.toEqual({ writable: true, generation: 1 });
      await expect(instance.selectRepository(login, {
        repository: "owner/allowed-after-delete-rollback",
        defaultBranch: "main",
        mode: "observe",
        scheduleEnabled: false,
        autoRepair: false,
        requiredCheckNames: [],
      })).resolves.toMatchObject({ repository: "owner/allowed-after-delete-rollback" });
    });
  });

  it("indexes account-owned runs and purges owner-scoped registry data without touching platform configuration", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("account-index-test");
    const login = "account-user";
    const runId = "11111111-1111-4111-8111-111111111112";

    await registry.selectRepository(login, {
      repository: "owner/account-repository",
      defaultBranch: "main",
      mode: "observe",
      scheduleEnabled: false,
      autoRepair: false,
      requiredCheckNames: [],
    });
    await registry.recordRun(login, runId, "owner/account-repository", "operator");

    expect(await registry.listRuns(login)).toEqual([
      expect.objectContaining({
        schema: "donestate.account-run.v1",
        ownerLogin: login,
        runId,
        repository: "owner/account-repository",
        objectiveClass: "operator",
      }),
    ]);
    expect(await registry.accountDataSummary(login)).toMatchObject({
      ownerLogin: login,
      selectedRepositories: 1,
      indexedRuns: 1,
    });

    await runInDurableObject(registry, async (instance: MaintenanceRegistry) => {
      await expect(instance.purgeAccount(login)).rejects.toThrow("account deletion lock is required");
    });
    await registry.beginAccountDeletion(login);
    const receipt = await registry.purgeAccount(login);
    expect(receipt).toMatchObject({ deleted: true, selectedRepositories: 1, indexedRuns: 1 });
    expect(await registry.listRepositories(login)).toEqual([]);
    expect(await registry.listRuns(login)).toEqual([]);
  });

});
