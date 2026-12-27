import { githubRequest } from "./github";
import { RunFailure, type HostedObjective } from "./types";

export const NO_KEY_GUIDE = "Optional no-key first task: update one existing top-level JSON scalar under data/, examples/, fixtures/ or locales/ in your own public personal repository outside scheduled maintenance. Use create_objective with autoStart=false, goal 'No-key JSON: fixtures/invoice.json /total 50 -> 55' (substitute the actual path, pointer, old and new JSON scalars), pull_request, validationProfile=auto, maxChangedFiles=1 and maxDurationMs=300000. Require matching json_equals and changed_files, and pin OpsTruth. Review the returned plan and obtain approval before start_objective. No OpenAI key or model call for this operation. Do not fall back to paid coding.";

export function requestedNoKey(goal: string): boolean {
  return /\b(?:no[- ]?(?:api[- ]?)?key|model[- ]free|without (?:an? )?(?:openai )?(?:api )?key)\b/i.test(goal);
}

function reject(reason: string): never {
  throw new RunFailure("BLOCKED_SAFETY", "No-key JSON: " + reason);
}

export function supportedPath(path: string) {
  return !(!path || path.length > 180 || !/^(?:data|examples|fixtures|locales)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.json$/.test(path) ||
      /\/(?:package|package-lock|tsconfig|composer|credentials|secrets)\.json$/i.test(path));
}

type Proposal = Pick<HostedObjective, "repository" | "goal" | "publication" | "validationProfile" | "verificationRequirements" | "trustedVerifierFingerprints" | "maxChangedFiles" | "maxDurationMs">;
export function noKeyPlan(input: Proposal, login: string, signer?: string) {
  if (!signer || input.trustedVerifierFingerprints.length !== 1 || input.trustedVerifierFingerprints[0] !== signer)
    reject("pin the current OpsTruth verifier");
  if (!/^[a-z0-9-]+$/i.test(login) || input.repository.split("/")[0]?.toLowerCase() !== login.toLowerCase() ||
      input.publication !== "pull_request" || input.maxChangedFiles !== 1 || input.maxDurationMs > 300000 || input.validationProfile !== "auto")
    reject("requires your own public repository, PR only, auto validation, one file and at most five minutes");
  if (input.goal.includes("\n") || input.goal.length > 800) reject("provide a single bounded change");
  const match = /^No-key JSON: (\S+) (\/[a-zA-Z0-9_-]{1,64}) (.+) -> (.+)$/.exec(input.goal.trim());
  if (!match) reject(NO_KEY_GUIDE);
  const [, path, pointer, from, to] = match;
  if (!path || !supportedPath(path) ||
      !pointer || /^\/(?:__proto__|constructor|prototype)$/.test(pointer)) reject("unsupported file or pointer");
  function scalar(raw: string) {
    if (raw.length > 256) reject("value too long");
    let value: unknown;
    try { value = JSON.parse(raw); } catch { reject("use a JSON scalar"); }
    if (typeof value !== "boolean" && typeof value !== "string" && !Number.isSafeInteger(value)) reject("requires a string, boolean or safe integer");
    return value;
  }
  const before = scalar(from!);
  const after = scalar(to!);
  if (typeof before !== typeof after || before === after) reject("choose a different value of the same type");
  const checks = input.verificationRequirements;
  if (checks.length !== 2 ||
      !checks.some(c => c.kind === "json_equals" && c.path === path && c.pointer === pointer && c.expected === after) ||
      !checks.some(c => c.kind === "changed_files" && c.max === 1 && c.allowedPaths.length === 1 && c.allowedPaths[0] === path))
    reject("require the exact JSON value and only this changed file");
  return { path, pointer, before, after };
}

export type NoKeyPlan = ReturnType<typeof noKeyPlan>;

export async function assertPublicOwner(token: string, repository: string, login: string) {
  const info = await githubRequest<{ full_name: string; private: boolean; owner: { type: string; login: string }; permissions: {push: boolean} }>(token, "/repos/" + repository);
  if (info.private !== false || info.full_name !== repository || info.owner?.type !== "User" ||
      info.owner.login !== login || !info.permissions?.push) reject("requires an exact public personal repository with write access");
}

// This fixed program runs with no repository imports, package installs or model credentials.
// The round trip rejects duplicate keys, lossy number conversion and unintended formatting edits.
const program = String.raw`
const fs = require("node:fs");
const plan = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));
const {path, pointer, before, after} = plan;
if (fs.realpathSync(path) !== process.cwd() + "/" + path) throw Error("not a regular checkout path");
const stat = fs.lstatSync(path);
if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error("requires one small file");
const raw = fs.readFileSync(path, "utf8");
const value = JSON.parse(raw);
const key = pointer.slice(1);
if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key) || value[key] !== before) throw Error("existing value did not match");
const ending = raw.endsWith("\n") ? "\n" : "";
const indent = [0, 2, 4, "\t"].find(i => JSON.stringify(value, null, i) + ending === raw);
if (indent === undefined || raw.includes("\uFFFD")) throw Error("JSON cannot be changed without reformatting");
value[key] = after;
const result = JSON.stringify(value, null, indent) + ending;
if (Buffer.byteLength(result) > 65536) throw Error("result exceeds limit");
fs.writeFileSync(path, result);
if (fs.readFileSync(path, "utf8") !== result) throw Error("readback failed");
`;

export function noKeyCommand(plan: NoKeyPlan): string {
  const payload = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(plan))));
  return "/usr/local/bin/node -e '" + program + "' " + payload;
}
