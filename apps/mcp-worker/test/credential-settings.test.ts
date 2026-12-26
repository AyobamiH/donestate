import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { digest } from "../src/canonical";
import { createCredentialSetup, credentialSettingsHandler } from "../src/credential-settings";

describe("execution credential setup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates a short-lived one-time HTTPS setup flow without exposing a key", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    const before = await registry.funnelDailySnapshot();
    const setup = await createCredentialSetup(env, "setup-user", "https://done.example");
    const afterIssue = await registry.funnelDailySnapshot();
    expect(afterIssue.counts.credential_setup_issued ?? 0).toBe((before.counts.credential_setup_issued ?? 0) + 1);
    expect(setup.status.connected).toBe(false);
    expect(setup.setupUrl).toMatch(/^https:\/\/done\.example\/settings\/openai\?ticket=/);

    const url = new URL(setup.setupUrl);
    const ticket = url.searchParams.get("ticket");
    expect(ticket).toBeTruthy();
    const stored = await env.OAUTH_KV.get(`credential:ticket:${await digest(ticket!)}`);
    expect(stored).toContain("setup-user");

    const response = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), env);
    const afterOpen = await registry.funnelDailySnapshot();
    expect(afterOpen.counts.account_console_opened ?? 0).toBe((afterIssue.counts.account_console_opened ?? 0) + 1);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toContain("__Host-DONESTATE_CREDENTIAL=");
    expect(await response.text()).toContain("never returned to ChatGPT");
    expect(await env.OAUTH_KV.get(`credential:ticket:${await digest(ticket!)}`)).toBeNull();

    const replay = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), env);
    expect(replay.status).toBe(400);
  });

  it("keeps a single-use link available after a prefetch or a temporary lookup miss", async () => {
    const setup = await createCredentialSetup(env, "prefetch-user", "https://done.example");
    const open = (headers = {}) => credentialSettingsHandler.fetch(new Request(setup.setupUrl, { headers }), env);
    for (const headers of [{ "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }]) {
      const preview = await open(headers);
      expect(preview.status).toBe(204);
      expect(preview.headers.get("Set-Cookie")).toBeNull();
    }
    const miss = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), {
      ...env, OAUTH_KV: { get: async () => null, delete: async () => { throw new Error("must not delete on miss"); } } as unknown as KVNamespace,
    });
    expect(miss.status).toBe(400);
    expect(await miss.text()).toContain("try the same link");
    expect((await open()).status).toBe(200);
    expect((await open()).status).toBe(400);
  });

  it("rejects a non-HTTPS production origin", async () => {
    await expect(createCredentialSetup(env, "setup-user", "http://done.example")).rejects.toThrow(
      "production HTTPS origin",
    );
  });

  it("verifies, encrypts and connects a user key without returning it", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    const before = await registry.funnelDailySnapshot();
    const user = "connect-user";
    const userKey = "test-user-funded-credential-not-a-secret-1111111111";
    const setup = await createCredentialSetup(env, user, "https://done.example");
    const begin = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), env);
    const setupPage = await begin.text();
    const csrf = setupPage.match(/name="csrf" value="([^"]+)"/)?.[1];
    const session = begin.headers.get("Set-Cookie")?.split(";", 1)[0];
    expect(csrf).toBeTruthy();
    expect(session).toContain("__Host-DONESTATE_CREDENTIAL=");

    const openAiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.openai.com/v1/models");
      expect(init?.headers).toEqual({
        Accept: "application/json",
        Authorization: `Bearer ${userKey}`,
        "Cache-Control": "no-store",
      });
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", openAiFetch);

    const body = new URLSearchParams({ csrf: csrf!, api_key: userKey }).toString();
    const finish = await credentialSettingsHandler.fetch(new Request(
      "https://done.example/settings/openai",
      {
        method: "POST",
        headers: {
          "Content-Length": String(new TextEncoder().encode(body).byteLength),
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: session!,
        },
        body,
      },
    ), env);
    const successPage = await finish.text();

    expect(finish.status).toBe(200);
    expect(successPage).toContain("Return to the same chat");
    expect(successPage).toContain("OpenAI connected");
    expect(successPage).toContain("return to your MCP client");
    expect(successPage).not.toContain("return to ChatGPT");
    expect(successPage).not.toContain(userKey);
    expect(openAiFetch).toHaveBeenCalledOnce();
    expect(await env.CREDENTIAL_VAULT.getByName(user).status(user)).toMatchObject({ connected: true });
    const after = await registry.funnelDailySnapshot();
    expect(after.counts.credential_connected ?? 0).toBe((before.counts.credential_connected ?? 0) + 1);
  });
  it("shows consolidated account state and deletes owner-scoped standalone data with exact-login confirmation", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    const before = await registry.funnelDailySnapshot();
    const user = "delete-account-user";
    const setup = await createCredentialSetup(env, user, "https://done.example");
    await env.CREDENTIAL_VAULT.getByName(user).storeCredential(
      user,
      "test-user-funded-credential-not-a-secret-delete-1111111111",
    );
    await env.MAINTENANCE_REGISTRY.getByName("global").selectRepository(user, {
      repository: "owner/delete-account-repository",
      defaultBranch: "main",
      mode: "observe",
      scheduleEnabled: false,
      autoRepair: false,
      requiredCheckNames: [],
    });

    const begin = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), env);
    const page = await begin.text();
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];
    const session = begin.headers.get("Set-Cookie")?.split(";", 1)[0];
    expect(page).toContain("DoneState account settings");
    expect(page).toContain("owner/delete-account-repository");
    expect(page).toContain("Delete indexed DoneState account data");
    expect(csrf).toBeTruthy();
    expect(session).toBeTruthy();

    const body = new URLSearchParams({
      csrf: csrf!,
      action: "delete_account",
      confirm_login: user,
    }).toString();
    const response = await credentialSettingsHandler.fetch(new Request(
      "https://done.example/settings/openai",
      {
        method: "POST",
        headers: {
          "Content-Length": String(new TextEncoder().encode(body).byteLength),
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: session!,
        },
        body,
      },
    ), env);
    const result = await response.text();

    expect(response.status).toBe(200);
    expect(result).toContain("DoneState account data deleted");
    expect(result).toContain("Deleted selected repositories: 1");
    expect(await env.CREDENTIAL_VAULT.getByName(user).status(user)).toMatchObject({ connected: false });
    expect(await env.MAINTENANCE_REGISTRY.getByName("global").listRepositories(user)).toEqual([]);
    const after = await registry.funnelDailySnapshot();
    expect(after.counts.account_deletion_completed ?? 0).toBe((before.counts.account_deletion_completed ?? 0) + 1);
  });
  it("resumes safely from a durable interruption between vault and registry purge", async () => {
    const registry = env.MAINTENANCE_REGISTRY.getByName("global");
    const before = await registry.funnelDailySnapshot();
    const user = "retry-delete-account-user";
    const userVault = env.CREDENTIAL_VAULT.getByName(user);
    const setup = await createCredentialSetup(env, user, "https://done.example");
    await userVault.storeCredential(
      user,
      "test-user-funded-credential-not-a-secret-retry-delete-1111111111",
    );
    await registry.selectRepository(user, {
      repository: "owner/retry-delete-account-repository",
      defaultBranch: "main",
      mode: "observe",
      scheduleEnabled: false,
      autoRepair: false,
      requiredCheckNames: [],
    });

    const begin = await credentialSettingsHandler.fetch(new Request(setup.setupUrl), env);
    const page = await begin.text();
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];
    const session = begin.headers.get("Set-Cookie")?.split(";", 1)[0];
    expect(csrf).toBeTruthy();
    expect(session).toBeTruthy();

    // Reproduce the durable state left by an interruption after the settings
    // handler has acquired both deletion locks and purged the user vault, but
    // before the owner-scoped registry purge has completed.
    await registry.beginAccountDeletion(user);
    await userVault.beginAccountDeletion();
    await userVault.purgeAccount(user);
    expect(await userVault.status(user)).toMatchObject({ connected: false });
    expect(await registry.listRepositories(user)).toHaveLength(1);

    const body = new URLSearchParams({
      csrf: csrf!,
      action: "delete_account",
      confirm_login: user,
    }).toString();
    const retry = await credentialSettingsHandler.fetch(new Request(
      "https://done.example/settings/openai",
      {
        method: "POST",
        headers: {
          "Content-Length": String(new TextEncoder().encode(body).byteLength),
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: session!,
        },
        body,
      },
    ), env);
    const retryPage = await retry.text();

    expect(retry.status).toBe(200);
    expect(retryPage).toContain("DoneState account data deleted");
    expect(await userVault.status(user)).toMatchObject({ connected: false });
    expect(await registry.listRepositories(user)).toEqual([]);

    const after = await registry.funnelDailySnapshot();
    expect(after.counts.account_deletion_completed ?? 0).toBe((before.counts.account_deletion_completed ?? 0) + 1);
  });


});
