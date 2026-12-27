import { boundedOutput, redact } from "./canonical";
import { assertRepository } from "./validation";

const GITHUB_API = "https://api.github.com";

export interface GitHubAppCredentials {
  appId: number;
  privateKeyPem: string;
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: string;
  installationId: number;
  permissions: {
    contents: "read" | "write";
    pullRequests: "read" | "write";
  };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function derLength(length: number): number[] {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error("DER length is invalid");
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let value = length; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function derElement(tag: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array([tag, ...derLength(value.byteLength), ...value]);
}

function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaAlgorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const privateKey = derElement(0x04, pkcs1);
  const content = new Uint8Array(version.byteLength + rsaAlgorithm.byteLength + privateKey.byteLength);
  content.set(version, 0);
  content.set(rsaAlgorithm, version.byteLength);
  content.set(privateKey, version.byteLength + rsaAlgorithm.byteLength);
  return derElement(0x30, content);
}

function decodePem(pem: string, label: "PRIVATE KEY" | "RSA PRIVATE KEY"): Uint8Array<ArrayBuffer> | null {
  const begin = `-----BEGIN ${label}-----`;
  const end = `-----END ${label}-----`;
  const trimmed = pem.trim();
  if (!trimmed.startsWith(begin) || !trimmed.endsWith(end)) return null;
  const encoded = trimmed.slice(begin.length, -end.length).replace(/\s/g, "");
  if (!encoded) throw new Error("GitHub App private key PEM body is empty");
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error("GitHub App private key PEM body is not valid base64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function pemBytes(pem: string): Uint8Array<ArrayBuffer> {
  const pkcs8 = decodePem(pem, "PRIVATE KEY");
  if (pkcs8) return pkcs8;
  const pkcs1 = decodePem(pem, "RSA PRIVATE KEY");
  if (pkcs1) return pkcs1ToPkcs8(pkcs1);
  throw new Error("GitHub App private key must be PKCS8 or PKCS1 PEM");
}

export async function createGitHubAppJwt(credentials: GitHubAppCredentials, nowSeconds = Math.floor(Date.now() / 1_000)): Promise<string> {
  if (!Number.isSafeInteger(credentials.appId) || credentials.appId < 1) throw new Error("GitHub App id is invalid");
  const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64Url(new TextEncoder().encode(JSON.stringify({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: String(credentials.appId),
  })));
  const input = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBytes(credentials.privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

export async function appRequest<T>(jwt: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    redirect: "error",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "User-Agent": "DoneState-GitHub-App/0.2.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...init.headers,
    },
  });
  if (!response.ok) {
    const body = boundedOutput(redact(await response.text(), [jwt]), 8 * 1024).text;
    throw new Error(`GitHub App request failed (${response.status}): ${body}`);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

export async function repositoryInstallationId(credentials: GitHubAppCredentials, repository: string): Promise<number> {
  const jwt = await createGitHubAppJwt(credentials);
  const result = await appRequest<{ id: number; app_id: number; repository_selection: string; suspended_at: string | null; account: { type: string; login: string } }>(jwt, `/repos/${repository}/installation`);
  if (result.app_id !== credentials.appId || result.repository_selection !== "selected" || result.suspended_at !== null ||
      result.account?.type !== "User" || result.account.login !== repository.split("/")[0]) throw Error("Selected personal installation required");
  if (!Number.isSafeInteger(result.id) || result.id < 1) throw new Error("GitHub App installation id is invalid");
  return result.id;
}

export async function createInstallationToken(
  credentials: GitHubAppCredentials,
  installationId: number,
  mode: "read" | "pr_only",
  repository: string,
  customer = false,
  repositoryId?: number,
): Promise<GitHubInstallationToken> {
  assertRepository(repository);
  if (!Number.isSafeInteger(installationId) || installationId < 1) throw new Error("GitHub App installation id is invalid");
  const jwt = await createGitHubAppJwt(credentials);
  const permissions = customer
    ? { metadata: "read", contents: mode === "read" ? "read" : "write", pull_requests: mode === "read" ? "read" : "write" } as const
    : mode === "read"
    ? { actions: "read", contents: "read", issues: "read", metadata: "read", pull_requests: "read" } as const
    : { actions: "read", contents: "write", issues: "read", metadata: "read", pull_requests: "write" } as const;
  const result = await appRequest<{
    token: string;
    expires_at: string;
    permissions?: { metadata?: string; contents?: string; pull_requests?: string };
    repositories?: { full_name: string; id?: number }[];
  }>(
    jwt,
    `/app/installations/${installationId}/access_tokens`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ permissions, ...(repositoryId ? { repository_ids: [repositoryId] } : { repositories: [repository.split("/")[1]] }) }) },
  );
  if (!result.token || !Number.isFinite(Date.parse(result.expires_at))) throw new Error("GitHub returned an invalid installation token");
  if (result.permissions?.contents !== permissions.contents
    || result.permissions?.pull_requests !== permissions.pull_requests) {
    throw new Error("GitHub did not grant the requested installation token permissions");
  }
  if (customer && (!(Date.parse(result.expires_at) > Date.now()) || result.permissions?.metadata !== "read" ||
      Object.keys(result.permissions ?? {}).some(k => !Object.hasOwn(permissions, k)) ||
      (repositoryId !== undefined && result.repositories?.[0]?.id !== repositoryId))) throw Error("Invalid selected token scope");
  if (result.repositories?.length !== 1 || result.repositories[0]?.full_name?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error("GitHub did not confirm the exact installation token repository scope");
  }
  return {
    token: result.token,
    expiresAt: result.expires_at,
    installationId,
    permissions: {
      contents: permissions.contents,
      pullRequests: permissions.pull_requests,
    },
  };
}

export async function exchangeManifestCode(code: string): Promise<{
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  pem: string;
  webhookSecret: string;
}> {
  const response = await fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "DoneState-GitHub-App/0.2.0",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const body = await response.json() as {
    id?: number; slug?: string; name?: string; html_url?: string; pem?: string; webhook_secret?: string; message?: string;
  };
  if (!response.ok || !body.id || !body.slug || !body.name || !body.html_url || !body.pem || !body.webhook_secret) {
    throw new Error(`GitHub App manifest conversion failed: ${body.message ?? response.status}`);
  }
  return { id: body.id, slug: body.slug, name: body.name, htmlUrl: body.html_url, pem: body.pem, webhookSecret: body.webhook_secret };
}
