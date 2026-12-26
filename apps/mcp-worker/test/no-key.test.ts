import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "../src/server";
import { noKeyCommand, noKeyPlan, requestedNoKey } from "../src/no-key";
import { implementationReceiptCommand } from "../src/executor";

const login = "customer";
const repository = "customer/project";
const path = "fixtures/invoice.json";
const goal = "No-key JSON: fixtures/invoice.json /total 50 -> 55";
const signer = env.OPSTRUTH_VERIFIER_FINGERPRINT!;
const args = {
  repository, goal, autoStart: false, publication: "pull_request" as const, validationProfile: "auto" as const,
  authorities: ["local_read", "local_write", "test", "commit", "secret_access", "push", "open_pr"],
  acceptanceCriteria: ["Total equals 55", "Only the invoice changes"],
  trustedVerifierFingerprints: [signer], maxChangedFiles: 1, maxDurationMs: 300000,
  verificationRequirements: [
    { id: "total", criterionIndex: 0, kind: "json_equals" as const, path, pointer: "/total", expected: 55 },
    { id: "diff", criterionIndex: 1, kind: "changed_files" as const, max: 1, allowedPaths: [path] },
  ],
};

async function call(name: string, input: unknown) {
  const handler = createMcpHandler(createServer);
  const response = await handler.fetch(new Request("https://done.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }),
  }), { authInfo: {
    token: "test", clientId: "test-client", scopes: ["donestate:execute"], resource: new URL("https://done.example/mcp"),
    extra: { props: { login, accessToken: "test-github", origin: "https://done.example" } },
  } });
  const text = await response.text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data: "))!.slice(6)).result;
}

afterEach(() => vi.unstubAllGlobals());
describe("no-key PR", () => {
  it("admits a public owner without a credential, pins the base and stops before execution", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url) === "https://api.github.com/repos/" + repository)
        return Response.json({ default_branch: "main", permissions: { push: true }, private: false, full_name: repository, owner: { login, type: "User" } });
      if (String(url).endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "a".repeat(40) } });
      throw new Error("unexpected network request");
    }));
    const status = JSON.parse((await call("get_openai_credential_status", {})).content[0].text);
    expect(status.connected).toBe(false);
    expect(status.noKeyOption).toContain("No-key JSON");
    expect(status.noKeyVerifierPin).toBe(signer);
    const result = await call("create_objective", args);
    expect(result.content[0].text).toContain("no_key_json_v1");
    const draft = JSON.parse(result.content[0].text);
    expect(draft).toMatchObject({ run: { state: "RECEIVED", objective: { baseHeadSha: "a".repeat(40) } }, plan: { before: 50, after: 55 }, modelUsage: "none" });
    expect(await env.CREDENTIAL_VAULT.getByName(login).status(login)).toMatchObject({ connected: false, dailyRunsUsed: 0 });
  });
  it("preserves daily and active-run limits without using a stored key", async () => {
    const login = "quota-customer";
    const vault = env.CREDENTIAL_VAULT.getByName(login);
    await vault.reserveRun(login, "one", 60000);
    await vault.reserveRun(login, "one", 60000);
    await runInDurableObject(vault, async instance => {
      expect(() => instance.reserveRun(login, "two", 60000)).toThrow("another objective");
    });
    expect(await vault.status(login)).toMatchObject({ connected: false, dailyRunsUsed: 1 });
    await vault.release(login, "one");
    await vault.storeCredential(login, "test-only-local-key-long-enough");
    await vault.reserveRun(login, "two", 60000);
    expect(await vault.status(login)).toMatchObject({ connected: true, dailyRunsUsed: 2, lastUsedAt: null });
  });
  it("retains ordinary funding checks and rejects automatic starts, private repositories and malformed no-key requests", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("unexpected network request"); });
    expect((await call("create_objective", { ...args, goal: "write a function" })).content[0].text).toContain("create_openai_credential_setup");
    vi.stubGlobal("fetch", async () => Response.json({ private: true, permissions: { push: true } }));
    for (const change of [{autoStart:true}, {goal:"No-key JSON: invalid"}, {repository:"someone/project"}, {}]) {
      expect((await call("create_objective", { ...args, ...change })).isError).toBe(true);
    }
  });
  it("blocks disagreement, path escape, missing checks, an unpinned signer and arbitrary code", () => {
    for (const change of [{maxChangedFiles: 2}, {maxDurationMs: 400000}, {verificationRequirements: []}, {trustedVerifierFingerprints: ["b".repeat(64)]},
      ...["../private.json", "fixtures/../private.json", ".github/secret.json", "fixtures/package.json"].map(file => ({goal:goal.replace(path,file)})),
      {goal:goal.replace("55","56")}, {goal:goal.replace("50","55")}, {goal:goal+"; echo fail"}])
      expect(() => noKeyPlan({...args,...change},login,signer)).toThrow();
    expect(requestedNoKey("without an API key")).toBe(true);
    const cmd = implementationReceiptCommand(noKeyCommand(noKeyPlan(args,login,signer)));
    expect(cmd).not.toMatch(/codex|OPENAI_API_KEY|CODEX_API_KEY/i);
    expect(cmd).toContain("/usr/local/bin/node");
  });
});
