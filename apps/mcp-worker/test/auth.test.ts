import { OPENAI_REVIEW_LOGIN } from "../src/review-access";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authHandler, OAUTH_FORM_ACTION, type AuthEnv } from "../src/auth";
import { ACCOUNT_MCP_PATH, ACCOUNT_READ_SCOPE, ACCOUNT_DELETE_SCOPE } from "../src/account-authorization";

function authorizationEnv(
  githubClientId = "test-github-client-id",
  openaiAppsChallenge?: string,
): AuthEnv {
  return {
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => Object.create({
        clientId: "https://chatgpt.com/oauth/client.json",
        redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
        responseType: "code",
        scope: ["donestate:execute"],
        state: "chatgpt-state",
        codeChallenge: "challenge",
        codeChallengeMethod: "S256",
        resource: "https://done.example/mcp",
        issuer: "https://done.example",
      }) as AuthRequest,
      lookupClient: async () => ({ clientName: "ChatGPT" }),
      completeAuthorization: async () => ({
        redirectTo: "https://chatgpt.com/connector_platform_oauth_redirect?code=review-code",
      }),
    },
    COOKIE_ENCRYPTION_KEY: "existing-cookie-secret-with-non-base64-format",
    GITHUB_CLIENT_ID: githubClientId,
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
    OPENAI_APPS_CHALLENGE: openaiAppsChallenge,
    OPENAI_REVIEW_PASSWORD_SHA256: "f28c3bd6683a77da26a40e343452d03e1eee4839afefcc7f03bde9e42cf1067f",
    PLATFORM_OWNER_LOGIN: "AyobamiH",
    OPENAI_REVIEW_REPOSITORY: "AyobamiH/donestate-review-fixture",
    CREDENTIAL_VAULT: { getByName: vi.fn(() => ({
      requireAccountWritable: async () => ({ writable: true, generation: 0 }),
      status: async () => ({ connected: true }),
    })) },
    MAINTENANCE_REGISTRY: { getByName: () => ({
      listRepositories: async () => [{ repository: "AyobamiH/donestate-review-fixture", installationId: 123 }],
    }) },
  } as unknown as AuthEnv;
}

async function approveRequest(env: AuthEnv): Promise<Response> {
  const consent = await authHandler.fetch(
    new Request("https://done.example/authorize?response_type=code"),
    env,
  );
  const page = await consent.text();
  const stateId = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
  const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];
  expect(stateId).toBeTruthy();
  expect(csrf).toBeTruthy();
  return authHandler.fetch(new Request("https://done.example/authorize", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ approval_state: stateId!, csrf: csrf! }),
  }), env);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OAuth authorisation security policy", () => {
  it("makes policy and support routes available before consent and on the public landing page", async () => {
    for (const path of ["/", "/authorize"]) {
      const page = await (await authHandler.fetch(new Request(`https://done.example${path}`), authorizationEnv())).text();
      expect(page).toContain("DoneState by Proof &amp; State");
      for (const target of ["https://proofandstate.com/legal/privacy", "https://proofandstate.com/legal/terms", "https://github.com/AyobamiH/donestate/issues"]) expect(page).toContain(`href="${target}"`);
    }
  });

  it("rejects an unregistered or malformed client locally without logging input or inventing a redirect", async () => {
    const env = authorizationEnv();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    env.OAUTH_PROVIDER.parseAuthRequest = async () => { throw new AuthorizationError("invalid_request", { description: "private-input-must-not-be-published" }); };
    const response = await authHandler.fetch(new Request("https://done.example/authorize?client_id=unregistered"), env);
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "invalid_request", error_description: "Invalid OAuth authorization request" });
    expect(logged).not.toHaveBeenCalled();
  });

  it("returns a provider-validated OAuth error to the registered client with state and issuer intact", async () => {
    const env = authorizationEnv();
    env.OAUTH_PROVIDER.parseAuthRequest = async () => { throw new AuthorizationError("unsupported_response_type", { description: "Unsupported response type", redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect?existing=value", state: "fixture-client-state", issuer: "https://done.example" }); };
    const response = await authHandler.fetch(new Request("https://done.example/authorize"), env);
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("Location")!);
    expect(target.origin + target.pathname).toBe("https://chatgpt.com/connector_platform_oauth_redirect");
    expect(Object.fromEntries(target.searchParams)).toEqual({ existing: "value", error: "unsupported_response_type", error_description: "Invalid OAuth authorization request", state: "fixture-client-state", iss: "https://done.example" });
  });

  it("preserves genuine provider lookup failures as a server error", async () => {
    const env = authorizationEnv();
    vi.spyOn(console, "error").mockImplementation(() => {});
    env.OAUTH_PROVIDER.parseAuthRequest = async () => { throw new Error("KV provider unavailable"); };
    const response = await authHandler.fetch(new Request("https://done.example/authorize"), env);
    expect(response.status).toBe(500);
    expect(response.headers.get("Location")).toBeNull();
  });

  it("describes account controls accurately and requests identity-only GitHub access", async () => {
    const env = authorizationEnv();
    const original = env.OAUTH_PROVIDER.parseAuthRequest;
    env.OAUTH_PROVIDER.parseAuthRequest = async (request) => Object.assign(Object.create(await original(request)), { scope: [ACCOUNT_READ_SCOPE, ACCOUNT_DELETE_SCOPE], resource: `https://done.example${ACCOUNT_MCP_PATH}` });
    const page = await (await authHandler.fetch(new Request("https://done.example/authorize"), env)).text();
    expect(page).toContain("account controls");
    expect(page).toContain("exact login confirmation");
    expect(page).not.toContain("Run a coding agent in an isolated sandbox");
    expect(page).not.toContain("OpenAI reviewer test account");
    const approved = await approveRequest(env);
    const github = new URL(approved.headers.get("Location")!);
    expect(github.searchParams.get("scope")).toBe("read:user");
    expect(github.searchParams.getAll("prompt")).toEqual(["select_account"]);
    const complete = vi.fn(async (_input: Parameters<AuthEnv["OAUTH_PROVIDER"]["completeAuthorization"]>[0]) => ({ redirectTo: "https://chatgpt.com/connector_platform_oauth_redirect?code=fixture-code" }));
    env.OAUTH_PROVIDER.completeAuthorization = complete;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("access_token")
      ? Response.json({ access_token: "fixture-github-token" })
      : Response.json({ id: 42, login: "fixture-user", name: null, email: null })));
    const callback = new URL("https://done.example/callback");
    callback.searchParams.set("state", github.searchParams.get("state")!); callback.searchParams.set("code", "fixture-code");
    expect((await authHandler.fetch(new Request(callback), env)).status).toBe(302);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ userId: "fixture-user", scope: [ACCOUNT_READ_SCOPE, ACCOUNT_DELETE_SCOPE] });
  });

  it("preserves the sealed legacy resource when the GitHub callback moves to the canonical origin", async () => {
    const env = authorizationEnv(); env.CANONICAL_ORIGIN = "https://donestate.proofandstate.com";
    const approved = await approveRequest(env);
    const github = new URL(approved.headers.get("Location")!);
    const complete = vi.fn(async (_input: Parameters<AuthEnv["OAUTH_PROVIDER"]["completeAuthorization"]>[0]) => ({ redirectTo: "https://chatgpt.com/connector_platform_oauth_redirect?code=fixture-code" }));
    env.OAUTH_PROVIDER.completeAuthorization = complete;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("access_token")
      ? Response.json({ access_token: "fixture-github-token" })
      : Response.json({ id: 42, login: "fixture-user", name: null, email: null })));
    const callback = new URL("https://donestate.proofandstate.com/callback");
    callback.searchParams.set("state", github.searchParams.get("state")!); callback.searchParams.set("code", "fixture-code");
    expect((await authHandler.fetch(new Request(callback), env)).status).toBe(302);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ scope: ["donestate:execute"], request: { resource: "https://done.example/mcp" } });
  });
  it("serves the configured OpenAI apps domain challenge as plain text", async () => {
    const response = await authHandler.fetch(
      new Request("https://done.example/.well-known/openai-apps-challenge"),
      authorizationEnv("test-github-client-id", "challenge-token"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("challenge-token");
  });

  it("does not expose an unconfigured OpenAI apps domain challenge", async () => {
    const response = await authHandler.fetch(
      new Request("https://done.example/.well-known/openai-apps-challenge"),
      authorizationEnv(),
    );

    expect(response.status).toBe(404);
  });

  it("allows only the origins in the browser OAuth redirect chain", async () => {
    const response = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      authorizationEnv(),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; form-action ${OAUTH_FORM_ACTION}; frame-ancestors 'none'; base-uri 'none'`,
    );
    expect(OAUTH_FORM_ACTION).not.toContain("*");
    expect(OAUTH_FORM_ACTION).toContain("https://platform.openai.com");
    expect(await response.text()).toContain('action="/authorize"');
  });

  it("keeps non-OAuth forms restricted to the same origin", async () => {
    const response = await authHandler.fetch(new Request("https://done.example/"), authorizationEnv());

    expect(response.headers.get("Content-Security-Policy")).toContain("form-action 'self';");
    expect(response.headers.get("Content-Security-Policy")).not.toContain("https://github.com");
  });

  it("presents a cohesive client-neutral owned-service landing page while retaining parallel channels", async () => {
    const response = await authHandler.fetch(new Request("https://done.example/"), authorizationEnv());
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(page).toContain("Proof &amp; State");
    expect(page).toContain("Owned service live");
    expect(page).toContain('href="https://chatgpt.com/plugins/plugin_asdk_app_6abf3b8d3cb08191b1b4e670a707e652"');
    expect(page).toContain('OpenAI</span><span class="status-value live">Published');
    expect(page).toContain('GitHub Marketplace</span><span class="status-value review">Review continues');
    expect(page).toContain("public repository");
    expect(page).toContain("model usage");
    expect(page).toContain("https://donestate.proofandstate.com/mcp");
    expect(page).toContain("Get started");
    expect(page).toContain("OpenAI");
    expect(page).toContain("GitHub Marketplace");
    expect(page).toContain("Execution is not approval.");
    expect(page).toContain("https://proofandstate.com/docs/donestate/get-started");
    expect(page).toContain("https://proofandstate.com/docs/donestate/reference/mcp-tools");
    expect(page).toContain("--canvas: #f4f4f0");
    expect(page).not.toContain("for ChatGPT");
  });

  it("identifies the isolated Marketplace development surface without advertising MCP execution", async () => {
    const env = authorizationEnv();
    (env as unknown as { DEPLOYMENT_MODE: "marketplace-development" }).DEPLOYMENT_MODE = "marketplace-development";
    const response = await authHandler.fetch(new Request("https://development.example/"), env);
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(page).toContain("DoneState Marketplace development");
    expect(page).toContain("MCP execution");
    expect(page).not.toContain("Connect an MCP client");
  });

  it("keeps concurrent browser authorization attempts isolated", async () => {
    const env = authorizationEnv();
    const firstConsent = await authHandler.fetch(
      new Request("https://done.example/authorize?attempt=first"),
      env,
    );
    const secondConsent = await authHandler.fetch(
      new Request("https://done.example/authorize?attempt=second"),
      env,
    );
    const firstPage = await firstConsent.text();
    const secondPage = await secondConsent.text();
    const firstStateId = firstPage.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const firstCsrf = firstPage.match(/name="csrf" value="([^"]+)"/)?.[1];
    const secondStateId = secondPage.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const secondCsrf = secondPage.match(/name="csrf" value="([^"]+)"/)?.[1];
    expect(firstStateId).toBeTruthy();
    expect(firstCsrf).toBeTruthy();
    expect(secondStateId).toBeTruthy();
    expect(secondCsrf).toBeTruthy();

    const approve = (stateId: string, csrf: string) => authHandler.fetch(
      new Request("https://done.example/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ approval_state: stateId, csrf }),
      }),
      env,
    );

    const [firstApproval, secondApproval] = await Promise.all([
      approve(firstStateId!, firstCsrf!),
      approve(secondStateId!, secondCsrf!),
    ]);
    expect(firstApproval.status).toBe(302);
    expect(secondApproval.status).toBe(302);
  });

  it("requires an explicit GitHub choice before linking an execution account", async () => {
    const env = authorizationEnv();
    const response = await approveRequest(env);
    const github = new URL(response.headers.get("Location")!);
    expect(github.searchParams.getAll("prompt")).toEqual(["select_account"]);
    expect(github.searchParams.has("login")).toBe(false);
    expect(github.searchParams.get("scope")).toBe("read:user");
    const page = await (await authHandler.fetch(new Request("https://done.example/authorize"), env)).text();
    expect(page).toContain("Your first pull request, without an API key");
    expect(page).toContain("Only select repositories");
    expect(page).not.toContain("all your public repositories");
    expect(page).toContain("Choose the GitHub account");
    expect(page).toContain("OpenAI API key linked to that account");
  });

  it("preserves valid authorization when a browser handoff does not retain cookies", async () => {
    const response = await approveRequest(authorizationEnv());

    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!).origin).toBe("https://github.com");
  });

  it("explains supported GitHub confirmation methods and offers a dedicated reviewer login", async () => {
    const response = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      authorizationEnv(),
    );
    const page = await response.text();

    expect(page).toContain("use your password or authenticator app");
    expect(page).toContain("Passkeys are not supported in Cloud Browser");
    expect(page).toContain('action="/authorize/reviewer"');
    expect(page).toContain("OpenAI reviewer test account");
    expect(page).toContain('<section class="reviewer" aria-labelledby="reviewer-login-title">');
    expect(page).toContain('id="reviewer-login-title"');
    expect(page).toContain("No GitHub sign-in, MFA, email verification or API key is required.");
    expect(page).not.toContain('<details class="reviewer">');
    expect(page).toContain('value="openai-reviewer"');
    expect(page).toContain("OpenAI reviewers:");
    expect(page.indexOf("OpenAI reviewers:")).toBeLessThan(page.indexOf("Continue with GitHub"));
  });

  it("authorizes the dedicated reviewer account without GitHub or MFA", async () => {
    const env = authorizationEnv();
    const complete = vi.spyOn(env.OAUTH_PROVIDER, "completeAuthorization");
    const consent = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      env,
    );
    const page = await consent.text();
    const approvalState = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];

    const response = await authHandler.fetch(
      new Request("https://done.example/authorize/reviewer", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          approval_state: approvalState!,
          csrf: csrf!,
          username: "openai-reviewer",
          password: "openai-review-test-password",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!).origin).toBe("https://chatgpt.com");
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      userId: encodeURIComponent(OPENAI_REVIEW_LOGIN),
      props: expect.objectContaining({ login: OPENAI_REVIEW_LOGIN, reviewMode: true }),
    }));
    expect(env.CREDENTIAL_VAULT.getByName).toHaveBeenCalledWith(OPENAI_REVIEW_LOGIN);
    expect(env.CREDENTIAL_VAULT.getByName).not.toHaveBeenCalledWith("AyobamiH");
  });

  it("rejects an incorrect reviewer password without revealing which credential failed", async () => {
    const env = authorizationEnv();
    const consent = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      env,
    );
    const page = await consent.text();
    const approvalState = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];

    const response = await authHandler.fetch(
      new Request("https://done.example/authorize/reviewer", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          approval_state: approvalState!,
          csrf: csrf!,
          username: "openai-reviewer",
          password: "wrong-password",
        }),
      }),
      env,
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Reviewer sign-in failed");
  });

  it("rejects authorization when the one-time CSRF proof is invalid", async () => {
    const env = authorizationEnv();
    const consent = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      env,
    );
    const page = await consent.text();
    const stateId = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
    expect(stateId).toBeTruthy();

    const response = await authHandler.fetch(
      new Request("https://done.example/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ approval_state: stateId!, csrf: "invalid-proof" }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("CSRF validation failed");
  });

  it("rejects a tampered sealed approval", async () => {
    const env = authorizationEnv();
    const consent = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      env,
    );
    const page = await consent.text();
    const approvalState = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];
    expect(approvalState).toBeTruthy();
    expect(csrf).toBeTruthy();
    // Mutate the first base64url character so the decoded IV always changes.
    // Mutating the final character can alter only discarded padding bits.
    const first = approvalState!.at(0);
    const tampered = (first === "A" ? "B" : "A") + approvalState!.slice(1);

    const response = await authHandler.fetch(
      new Request("https://done.example/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ approval_state: tampered, csrf: csrf! }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Expired approval");
  });

  it("rejects a sealed approval after its ten-minute lifetime", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const env = authorizationEnv();
    const consent = await authHandler.fetch(
      new Request("https://done.example/authorize?response_type=code"),
      env,
    );
    const page = await consent.text();
    const approvalState = page.match(/name="approval_state" value="([^"]+)"/)?.[1];
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1];
    expect(approvalState).toBeTruthy();
    expect(csrf).toBeTruthy();
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1_000 + 1);

    const response = await authHandler.fetch(
      new Request("https://done.example/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ approval_state: approvalState!, csrf: csrf! }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Expired approval");
  });

  it("redirects with the configured GitHub OAuth client ID", async () => {
    const response = await approveRequest(authorizationEnv());

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin).toBe("https://github.com");
    expect(location.searchParams.get("client_id")).toBe("test-github-client-id");
    expect(location.searchParams.get("client_id")).not.toBe("undefined");
  });

  it("uses the canonical callback while a legacy Worker hostname remains compatible", async () => {
    const env = authorizationEnv();
    env.CANONICAL_ORIGIN = "https://donestate.proofandstate.com";
    const response = await approveRequest(env);

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://donestate.proofandstate.com/callback",
    );
  });

  it("fails closed when the GitHub OAuth client ID is absent", async () => {
    const response = await approveRequest(authorizationEnv(""));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Authorization failed");
  });
});

it("supports the fail-closed redirect mode in the native Worker before GitHub sign-in", () => {
  const request = new Request("https://api.github.com/user", { redirect: "error" });
  expect(request.redirect).toBe("error");
});
