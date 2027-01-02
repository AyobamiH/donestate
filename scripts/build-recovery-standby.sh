#!/usr/bin/env bash
# RECOVERY-001. Materialise the protected standby without changing a checkout or any Cloudflare resource.
set -euo pipefail
umask 077
test "$#" = 1 || { echo "Usage: $0 NEW_DIRECTORY" >&2; exit 2; }
base=4c080faa1d02907515dc3202df4dac4054a174ed
fix=e358ae8250eaf33f3cbe2075d83344887b6c1eda
worker=apps/mcp-worker
git merge-base --is-ancestor "$base" "$fix"
git merge-base --is-ancestor "$fix" HEAD
mkdir -- "$1"
dest=$(cd -- "$1" && pwd -P)
git archive "$base" "$worker" governance/native-ci-provider-policy.json | tar -x -C "$dest"
git archive "$fix" "$worker/src/coordinator.ts" "$worker/src/sandbox-cleanup.ts" "$worker/test/coordinator.test.ts" | tar -x -C "$dest"
# Only the reviewed build dependency manifests come from the current checkout.
cp "$worker/package.json" "$worker/package-lock.json" "$dest/$worker/"
cd "$dest/$worker"
npm audit --audit-level=high
npm ci --no-audit --no-fund
npm run check
./node_modules/.bin/wrangler deploy --dry-run --containers-rollout=none --outdir "$dest/bundle"
cd "$dest/bundle"
echo 'd38b8fe27c8b28850c601f1d572d43a232d300ba489c5274acab054ee5a64daf  server.js' | sha256sum -c -
