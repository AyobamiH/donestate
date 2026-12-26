import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hasCredentialKey } from "./check-worker-key.mjs";

const key = { name: "USER_CREDENTIAL_ENCRYPTION_KEY", type: "secret_text" };

test("production requires exactly one existing credential secret", () => {
  assert.equal(hasCredentialKey(JSON.stringify([key, { name: "OTHER" }])), true);
  for (const raw of ["", "{", "null", "{}", "[]", "[null]", JSON.stringify([key, key]),
    JSON.stringify([{ ...key, type: "plain_text" }]), JSON.stringify([{ ...key, name: "OTHER" }])]) {
    assert.equal(hasCredentialKey(raw), false);
  }
});

test("production only deploys main after a successful read and cannot provision a replacement key", () => {
  const workflow = readFileSync(new URL("../.github/workflows/deploy-worker.yml", import.meta.url), "utf8");
  assert.match(workflow, /deploy:\n    if: github.ref == 'refs\/heads\/main'/);
  const pkg = JSON.parse(readFileSync(new URL("../apps/mcp-worker/package.json", import.meta.url), "utf8"));
  assert.equal(workflow.match(/wranglerVersion: (\S+)/)?.[1], pkg.devDependencies.wrangler);
  assert.doesNotMatch(workflow, /secret put|openssl rand|feat\/chatgpt-plugin/);
  assert.match(workflow, /set -euo pipefail\s+\.\/node_modules\/\.bin\/wrangler secret list --name donestate-mcp --format json \| node ..\/..\/scripts\/check-worker-key.mjs\s+- id: deploy/);
});
