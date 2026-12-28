import { appRequest, createGitHubAppJwt, createInstallationToken, type GitHubAppCredentials } from "./github-app";
import { assertRepository } from "./validation";

interface Installation {
  id: number; app_id: number; account: { id: number; login: string; type: string };
  repository_selection: string; suspended_at: string | null;
}
type Repo = { id: number; full_name: string; private: boolean; archived: boolean; disabled: boolean; owner: { id: number } };
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
// GitHub changes the public slug on rename. Never send customers to a cached
// slug that another publisher could subsequently register.
export async function currentInstallationUrl(app: GitHubAppCredentials) {
  const jwt = await createGitHubAppJwt(app);
  const registration = await appRequest<{id: number; slug: string}>(jwt, "/app");
  const { id, slug } = registration;
  if (!positive(id) || id !== app.appId || typeof slug !== "string") throw Error("Unexpected GitHub App registration");
  if (!/^[a-z0-9-]+$/i.test(slug)) throw Error("Invalid GitHub App registration");
  return "https://github.com/apps/" + slug + "/installations/new";
}

export async function selectedAccess(app: GitHubAppCredentials, login: string, accountId: number,
    repository?: string, expectedBinding?: string) {
  if (!/^[a-z0-9-]+$/i.test(login) || !positive(accountId)) throw Error("Reconnect DoneState for identity-only sign-in.");
  if (repository !== undefined) {
    assertRepository(repository);
    if (!repository.startsWith(login + "/") || [".",".."].includes(repository.split("/")[1]!))
      throw Error("Choose your own selected personal repository.");
  }
  const jwt = await createGitHubAppJwt(app);
  const path = repository ? "/repos/" + repository + "/installation" : "/users/" + login + "/installation";
  const check = async () => {
    const i = await appRequest<Installation>(jwt, path);
    if (!positive(i.id) || i.app_id !== app.appId || i.account?.type !== "User" || i.account.login !== login ||
        i.account.id !== accountId || i.repository_selection !== "selected" || i.suspended_at !== null)
      throw Error("Select Only select repositories on your personal GitHub account.");
    return i.id;
  };
  const installationId = await check();
  if (!repository) {
    // Metadata only, never contents or write access across the installation.
    const inventory = await appRequest<{ token: string; permissions: Record<string,string> }>(jwt,
      "/app/installations/" + installationId + "/access_tokens", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ permissions: { metadata: "read" } }) });
    if (!inventory.token || inventory.permissions?.metadata !== "read" ||
        Object.keys(inventory.permissions).some(k => k !== "metadata"))
      throw Error("Could not confirm metadata-only access.");
    const page = await appRequest<{repositories: Repo[]}>(inventory.token, "/installation/repositories?per_page=100");
    if (await check() !== installationId) throw Error("Installation changed.");
    return { repositories: page.repositories.filter(r => r.private === false && !r.archived && !r.disabled &&
      r.owner.id === accountId && r.full_name.startsWith(login + "/")).map(r => r.full_name) };
  }
  const read = await createInstallationToken(app, installationId, "read", repository, true);
  const repo = await appRequest<Repo>(read.token, "/repos/" + repository);
  if (!positive(repo.id) || repo.full_name !== repository || repo.owner.id !== accountId || repo.private !== false ||
      repo.archived || repo.disabled) throw Error("Choose an active selected public repository you own.");
  const binding = ["selected-v1",accountId,app.appId,installationId,repo.id].join(":");
  if (expectedBinding !== undefined) {
    if (binding !== expectedBinding || await check() !== installationId) throw Error("Selection changed. Preview again.");
    const write = await createInstallationToken(app, installationId, "pr_only", repository, true, repo.id);
    return { token: write.token, binding };
  }
  return { token: read.token, binding };
}
