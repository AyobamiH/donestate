import { guideFirstPr } from "../src/first-pr";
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

async function call(name: string, input: unknown, githubId: number | null = 42) {
  const handler = createMcpHandler(createServer);
  const response = await handler.fetch(new Request("https://done.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }),
  }), { authInfo: {
    token: "test", clientId: "test-client", scopes: ["donestate:execute"], resource: new URL("https://done.example/mcp"),
    extra: { props: { login, githubId, origin: "https://done.example" } },
  } });
  const text = await response.text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data: "))!.slice(6)).result;
}

const installation = {id:8,app_id:4761698,repository_selection:"selected",suspended_at:null,account:{type:"User",id:42,login}};
const project = {id:123,full_name:repository,default_branch:"main",owner:installation.account,private:false,archived:false,disabled:false};
async function setup() {
  const pair = await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
  const bytes = await crypto.subtle.exportKey("pkcs8",(pair as CryptoKeyPair).privateKey) as ArrayBuffer;
  const pem = ["-----BEGIN " + "PRIVATE KEY-----",btoa(String.fromCharCode(...new Uint8Array(bytes))),"-----END PRIVATE KEY-----"].join("\n");
  const registry = env.MAINTENANCE_REGISTRY.getByName("global");
  await registry.configureGitHubApp("AyobamiH",{id:4761698,slug:"donestate-test",name:"Test",htmlUrl:"https://github.com/apps/donestate-test",pem,webhookSecret:"test"});
  return registry;
}
function github(url:string, init:RequestInit, grant = installation, allowWrite=false) {
  const path = url.replace("https://api.github.com","");
  if (path === "/users/customer/installation" || path === "/repos/customer/project/installation") return Response.json(grant);
  if (path === "/app/installations/8/access_tokens") {
    const body = JSON.parse(String(init.body));
    const {permissions} = body;
    if (permissions.contents === "write") {
      expect(allowWrite).toBe(true);
      expect(body.repository_ids).toEqual([123]);
    } else if (permissions.contents) expect(body.repositories).toEqual(["project"]);
    else expect(permissions).toEqual({metadata:"read"});
    return Response.json({permissions,token:permissions.contents ?? "metadata",expires_at:"2099-01-01T00:00:00Z",repositories:[project]});
  }
}
afterEach(() => vi.unstubAllGlobals());
describe("no-key PR", () => {
  it("explains an older sign-in before attempting repository discovery", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const guide = JSON.parse((await call("guide_first_pr", {}, null)).content[0].text);
    expect(guide).toMatchObject({ status: "reconnect_required", connectedAccount: login });
    expect(guide.next).toContain("same GitHub account");
    expect(guide.installUrl).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  });

  it("guides a keyless customer from discovery to one pinned preview without writes", async () => {
    const head = "a".repeat(40), tree = "b".repeat(40), blob = "c".repeat(40);
    const registry = await setup();
    const beforeCounts = (await registry.funnelDailySnapshot()).counts;
    const repo = project;
    const raw = '{"total":50,"apiKey":"hidden","nested":{}}';
    const routes = new Map<string, unknown>([
      ["/installation/repositories?per_page=100", {repositories:[repo, {...repo,private:true,full_name:"customer/private"}, {...repo,archived:true,full_name:"customer/archive"}]}],
      ["/repos/" + repository, repo],
      ["/repos/" + repository + "/git/ref/heads/main", { object: { sha: head } }],
      ["/repos/" + repository + "/git/trees/" + head, {tree:[{path:"fixtures",mode:"040000",type:"tree",sha:tree}]}],
      ["/repos/" + repository + "/git/trees/" + tree, {tree:[
        {path:"invoice.json",mode:"100644",type:"blob",sha:blob,size:raw.length},
        {path:"link.json",mode:"120000",type:"blob",sha:blob,size:raw.length},
        {path:"secrets.json",mode:"100644",type:"blob",sha:blob,size:raw.length}]}],
      ["/repos/" + repository + "/git/blobs/" + blob, {sha:blob,encoding:"base64",content:btoa(raw)}],
    ]);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const res = github(url,init); if (res) return res;
      expect(init.method ?? "GET").toBe("GET");
      const data = routes.get(url.replace("https://api.github.com",""));
      if (!data) throw Error("unexpected network request");
      return Response.json(data);
    }));
    const status = JSON.parse((await call("get_openai_credential_status", {})).content[0].text);
    expect(status).toMatchObject({connected:false, firstPr:expect.stringContaining("without a task")});
    const guide = async (args: object) => JSON.parse((await call("guide_first_pr", args)).content[0].text);
    expect((await guide({})).repositories).toEqual([repository]);
    expect((await guide({repository})).files).toEqual([path]);
    const result = await guide({repository,path});
    expect(result.fields).toEqual(["total"]);
    expect(JSON.stringify(result)).not.toContain("hidden");
    const choice = await guide({repository,path,field:"total"});
    expect(choice).toMatchObject({before:50, baseRef:"main", baseHeadSha:head});
    const plan = JSON.parse((await call("create_objective", {...args,baseRef:choice.baseRef})).content[0].text);
    expect(plan).toMatchObject({modelUsage:"none",run:{state:"RECEIVED",objective:{baseHeadSha:head}}});
    expect(await env.CREDENTIAL_VAULT.getByName(login).status(login)).toMatchObject({connected:false,dailyRunsUsed:0});
    const counts = (await registry.funnelDailySnapshot()).counts;
    expect(counts.guided_repository_inspected).toBe((beforeCounts.guided_repository_inspected ?? 0) + 1);
    expect(counts.no_key_preview_created).toBe((beforeCounts.no_key_preview_created ?? 0) + 1);
    routes.set("/repos/" + repository, {...repo,private:true});
    routes.set("/app", {id: installation.app_id, slug: "donestate-renamed"});
    expect(await guide({repository})).toMatchObject({status:"selection_unconfirmed", installUrl:"https://github.com/apps/donestate-renamed/installations/new"});
  });

  it("rejects all, suspended, foreign, changed and revoked installations before a write", async () => {
    const registry = await setup();
    let grant = installation, writes = 0;
    vi.stubGlobal("fetch", async (url:string,init:RequestInit) => {
      if (init.body && JSON.parse(String(init.body)).permissions.contents === "write") writes++;
      return github(url,init,grant,true) ?? Response.json(project);
    });
    await runInDurableObject(registry, async instance => {
    const preview = await instance.customerAccess(login,42,repository);
    for (const bad of [{repository_selection:"all"},{suspended_at:"today"},{app_id:1},{id:0},{account:{...installation.account,id:7}}]) {
      grant = {...installation,...bad} as typeof installation;
      await expect(instance.customerAccess(login,42,repository,preview.binding)).rejects.toThrow();
    }
    grant = installation;
    await expect(instance.customerAccess(login,42,repository,preview.binding + "0")).rejects.toThrow();
    expect(writes).toBe(0);
    expect((await instance.customerAccess(login,42,repository,preview.binding)).token).toBe("write");
    expect(writes).toBe(1);
    });
  });
  it("rejects unsafe choices before reading GitHub", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const input of [{repository:"other/project"},{repository,path:"../secret.json"},{repository,path,field:"__proto__"},{path}])
      expect((await call("guide_first_pr", input)).isError).toBe(true);
    await expect(guideFirstPr("test",login,[repository],{repository})).rejects.toThrow("maintenance");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("admits a public owner without a credential, pins the observed base and stops before execution", async () => {
    const registry = await setup();
    let head = "a".repeat(40), raw = '{"total":50}';
    let tree = "b".repeat(40), blob = "c".repeat(40);
    const fetch = vi.fn(async (url: string,init: RequestInit) => {
      const res = github(url,init); if (res) return res;
      expect(init.method ?? "GET").toBe("GET");
      const route = String(url).replace("https://api.github.com/repos/" + repository, "");
      if (route === "") return Response.json(project);
      if (route === "/git/ref/heads/main") return Response.json({ object: { sha: head } });
      if (route === "/git/trees/" + head) return Response.json({tree:[{path:"fixtures",mode:"040000",type:"tree",sha:tree}]});
      if (route === "/git/trees/" + tree) return Response.json({tree:[{path:"invoice.json",mode:"100644",type:"blob",sha:blob,size:raw.length}]});
      if (route === "/git/blobs/" + blob) return Response.json({sha:blob,encoding:"base64",content:btoa(raw)});
      throw new Error("unexpected network request");
    });
    vi.stubGlobal("fetch", fetch);
    const guide = JSON.parse((await call("guide_first_pr",{repository,path,field:"total"})).content[0].text);
    expect(guide).toMatchObject({before:50,baseHeadSha:head});
    const counts = (await registry.funnelDailySnapshot()).counts;
    const runsBefore = await registry.listRuns(login);
    head = "d".repeat(40); tree = "e".repeat(40); blob = "f".repeat(40); raw = '{"total":51}';
    const stale = await call("create_objective",args);
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("existing value or default branch has changed");
    expect(await registry.listRuns(login)).toEqual(runsBefore);
    expect((await registry.funnelDailySnapshot()).counts.no_key_preview_created).toBe(counts.no_key_preview_created);
    // A new preview uses the observed commit, never the stale discovery SHA.
    head = "1".repeat(40); tree = "2".repeat(40); blob = "3".repeat(40); raw = '{"total":50}';
    const status = JSON.parse((await call("get_openai_credential_status", {})).content[0].text);
    expect(status.connected).toBe(false);
    expect(status.noKeyOption).toContain("No-key JSON");
    expect(status.noKeyVerifierPin).toBe(signer);
    const result = await call("create_objective", args);
    expect(result.content[0].text).toContain("no_key_json_v1");
    const draft = JSON.parse(result.content[0].text);
    expect(draft).toMatchObject({ run: { state: "RECEIVED", objective: { baseHeadSha: head } }, plan: { before: 50, after: 55 }, modelUsage: "none" });
    expect((await registry.funnelDailySnapshot()).counts.no_key_preview_created).toBe((counts.no_key_preview_created ?? 0) + 1);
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
