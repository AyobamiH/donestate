# DoneState

**DoneState executes authorised work. OpsTruth independently verifies the evidence.**

[DoneState](https://proofandstate.com/donestate) is [Proof & State](https://proofandstate.com)'s authorised execution control plane for bounded repository work. Give it a prose outcome and an explicit authority envelope. It runs a coding harness within that boundary, executes deterministic validation, survives ordinary restarts, and seals the exact result for independent verification by [OpsTruth](https://opstruth.io), the read-only verification plane.

It is deliberately not another coding model. Codex, Pi, OpenClaw or another process can be the harness. DoneState owns the parts that should not depend on model judgement: admission, authority, budgets, leases, idempotency, state transitions, audit evidence and completion semantics.

## Try a first pull request without a model key

[Open DoneState in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6abf3b8d3cb08191b1b4e670a707e652) and select the guided first pull request. Sign in with GitHub for profile access only. Follow the DoneState GitHub App link, choose **Only select repositories**, pick one public personal repository, then return to ChatGPT. All-repository installations are rejected. Connecting alone does not authorise a change. Use your usual GitHub sign-in method.

Choose discovery or name a public personal repository outside scheduled maintenance. Select a small JSON file under `data/`, `examples/`, `fixtures/` or `locales/`. Choose an existing top-level string, boolean or safe integer and give the corrected value. Discovery reads public data only. It never starts an objective.

Review the one-file preview, base commit and limits. Starting requires separate approval and counts towards the daily limit. OpsTruth checks the value and changed file independently. Keep the run ID until the status is `VERIFIED`. This path never uses a model key, runs project scripts or merges the PR.

## Why it exists

Most coding-agent workflows still make a person supervise tool calls or trust an agent's claim that the work is finished. DoneState changes the unit of control:

- A human authorises consequences once for an objective.
- A harness chooses implementation steps inside that boundary.
- Deterministic code records intent before each effect and settlement afterwards.
- Crashes with uncertain effects stop as `AMBIGUOUS_EFFECT`; they are not blindly replayed.
- Only a pinned, signed, independent verifier can move a run to `VERIFIED`.

```mermaid
flowchart TD
    A["Prose outcome"] --> B["Authority and policy"]
    B --> C["Durable execution"]
    C --> D["Validation and reconciliation"]
    D --> E["Sealed handoff"]
    E --> F["Independent verification"]
```

## Install

Node.js 22.5 or newer is required.

```bash
npm install --global donestate
```

## Fast path

Inside a Git repository with Codex CLI already authenticated:

```bash
donestate go "Fix issue 214 and preserve the public API" \
  --accept "The regression test passes and no public export changes"
```

The Codex adapter uses non-interactive `codex exec`, a workspace-write sandbox and no per-command approval prompts. DoneState still enforces its own objective policy and stops at `AWAITING_VERIFICATION` until an independent signed attestation arrives.

For an explicit, reviewable contract:

```bash
donestate init
# Edit .donestate/objective.json and .donestate/policy.json
donestate run \
  --objective .donestate/objective.json \
  --policy .donestate/policy.json
```

Create without executing when a human or agent needs a review point before work starts:

```bash
donestate create \
  --objective .donestate/objective.json \
  --policy .donestate/policy.json
donestate start RUN_ID
```

Inspect, list, resume, cancel, delete and hand off local runs with structured JSON output:

```bash
donestate list --state AWAITING_VERIFICATION
donestate status RUN_ID
donestate resume RUN_ID
donestate cancel RUN_ID
donestate delete RUN_ID --confirm
donestate handoff RUN_ID --out verification-handoff.json
donestate attest --file signed-attestation.json
donestate verify-log RUN_ID
donestate capabilities
```

The CLI is a first-class interface for both humans and agents. A clean local Git workspace can also opt into reviewable publication:

```bash
donestate go "Fix issue 214 and preserve the public API" \
  --accept "The regression test passes and no public export changes" \
  --publish pull_request \
  --base main
```

`--publish branch` creates and pushes only the bounded `donestate/RUN_ID` branch. `--publish pull_request` additionally uses the locally authenticated `gh` CLI to open a pull request. Publication is off by default, refuses a dirty starting workspace, excludes `.donestate` runtime state from staging, checks the changed-file budget before the first publication effect, and grants `push`/`open_pr` authority only because the operator explicitly requested that consequence.

Manual local maintenance uses the same boundary without importing the hosted scheduler:

```bash
donestate maintenance-discover --repo owner/repository
donestate maintenance-list --repo owner/repository
donestate maintenance-repair FINDING_ID --repo .
```

Only explicitly labelled `donestate:repair` issues are repair-eligible. Failing workflow runs are recorded as evidence but never become repair authority by themselves.

Published local runs can use the same versioned independent-verification contract as hosted DoneState:

```bash
donestate handoff RUN_ID --out verification-handoff.json
donestate verify-response --file opstruth-response.json
# or ask an OpsTruth MCP endpoint directly:
donestate verify-opstruth RUN_ID --endpoint https://YOUR-OPSTRUTH-MCP-ENDPOINT
```

For a verifier to return terminal `VERIFIED`, the objective must contain machine-checkable verification requirements covering its acceptance criteria and the policy must pin the verifier fingerprint. The prose paths accept `--verification-requirements FILE` and `--trusted-verifiers HEX[,HEX...]`.

Hosted identity, multi-user credential storage, Cloudflare sandbox allocation, provider-review identity and Marketplace lifecycle remain hosted-service concerns rather than artificial local CLI features.

Run the bounded local demonstration:

```bash
npx donestate demo
```

The demo intentionally ends at `AWAITING_VERIFICATION`. Self-verification would defeat the product boundary.

## Hosted service and distribution channels

<!-- Current GitHub Marketplace evidence: E-013 -->

The canonical hosted service is the MCP endpoint at [donestate.proofandstate.com](https://donestate.proofandstate.com). It is a first-class standalone launch channel: a compatible MCP client can connect to the owned service, the user authenticates with GitHub and selects repository scope. A guided deterministic JSON correction needs no model credential or model charge; broader model-backed execution requires the customer's own funded OpenAI execution credential. Both paths require the appropriate explicit consequence authority and independent verification. See [Standalone hosted MCP setup](docs/STANDALONE-MCP.md) for the bounded current onboarding path and its acceptance limits.

OpenAI/ChatGPT and GitHub Marketplace remain supported distribution channels, not abandoned integrations and not prerequisites for the owned-domain launch. The existing ChatGPT/Codex plugin package under `plugins/donestate`, the OpenAI reviewer path, Marketplace onboarding, lifecycle handling, and Marketplace development environment remain in the product. Each channel advances on its own provider state; delay in one channel must not be represented as a failure or blocker in another.

Version 0.2 development now includes a ChatGPT and Codex plugin package plus a hosted MCP Worker under `plugins/donestate` and `apps/mcp-worker`. The plugin is the conversational control surface: a user states an outcome, approves one consequence envelope, and monitors durable execution without supervising every command.

The Worker provides GitHub OAuth for public repositories, an encrypted per-user OpenAI credential vault, one Durable Object per run, isolated Cloudflare Sandbox execution, exact-head branch and pull-request publication, durable effect reconciliation, deletion, and signed independent-verifier handoff. Model usage is billed to each user's own OpenAI API account, never a shared DoneState key. The hosted service is deployed at [donestate.proofandstate.com](https://donestate.proofandstate.com); its public-repository execution has a historical verified canary. The `workers.dev` hostname remains enabled only as a temporary transport compatibility surface for the already-submitted OpenAI review version. GitHub App maintenance is active for the single selected repository, and the 8 September OpenAI Review record for 0.3.0 is historical. The public ChatGPT directory showed 0.3.6 on 29 December 2026. The historical 0.2.0 disposition is unknown. Separately, the GitHub Marketplace submission remains `SUBMITTED / IN_REVIEW` and `Pending for publish`. On 1 September 2026, GitHub's authenticated edit page said the listing was a draft and had not been published. The owner [preview](https://github.com/marketplace/donestate) displayed provider `AyobamiH`, a `$0` `Public repositories` plan, `Add`, `Install it for free`, and `1 install`, but an unauthenticated exact Marketplace search returned no result. The preview and authenticated listing inventory do not prove public availability, webhook delivery, entitlement, OAuth completion, repository selection, execution, billing, retention, or a user outcome. The [generated project state](docs/PROJECT-STATE.md) is the canonical work ledger and Evidence Story Bank; CI rejects consequential changes that do not update it. See [Current status](docs/CURRENT-STATUS.md), [GitHub Marketplace listing](docs/GITHUB-MARKETPLACE.md), [owned-domain cutover evidence](docs/OWNED-DOMAIN-CUTOVER.md), [Hosted plugin](docs/HOSTED-PLUGIN.md), and [OpenAI review submission](docs/OPENAI-REVIEW.md).


## Authority model

DoneState requests authority for consequences, not permission for every tool call.

| Authority | Typical consequence | Default |
|---|---|---:|
| `local_read` | Inspect repository state | Granted |
| `local_write` | Edit workspace files | Granted |
| `test` | Run bounded validation | Granted |
| `commit` | Create a local commit | Granted |
| `push` | Mutate a remote branch | Denied |
| `open_pr` | Create a pull request | Denied |
| `merge` | Merge a reviewed change | Denied |
| `deploy` | Mutate a live environment | Denied |
| `publish` | Publish a package or release | Denied |
| `secret_access` | Expose configured secrets to an action | Denied |
| `destructive` | Delete or irreversibly rewrite | Denied |

An envelope can be bound to the SHA-256 digest of one exact objective and can expire. Executables, repository roots, environment keys, argument patterns and action budgets are separately constrained.

## Completion contract

`SUCCEEDED` means a command returned successfully. It does not mean the objective is proven complete.

A run reaches `VERIFIED` only when all of these are true:

1. Every admitted action settled successfully.
2. Reconciliation stayed within policy budgets.
3. DoneState sealed the exact execution snapshot.
4. An Ed25519-signed attestation matches that snapshot.
5. The signer fingerprint was pinned in the run policy.
6. The issuer is independent of DoneState and supplies evidence references.

See [Architecture](docs/ARCHITECTURE.md), [Trust model](docs/TRUST-MODEL.md) and [Threat model](docs/THREAT-MODEL.md).

## Brand and product boundaries

- **Proof & State** owns portfolio governance, contracts, evidence indexes and sequencing across the product family.
- **DoneState** is the authorised execution control plane. It performs only explicitly granted work and never uses its own execution record as independent proof.
- **OpsTruth** is the independent, read-only verification plane. It observes exact outcomes and signs verification decisions without mutating the target.
- **AgentProof** is the evidence and receipt layer for merge, deploy, release and related consequential-action evidence. Its receipts do not become DoneState completion authority.

Version 0.1 provides the durable local controller, process-harness adapter, policy enforcement, Git changed-file budget, tamper-evident event chain, recovery semantics, signed verification handoff and CLI. Version 0.2 development adds the hosted public-repository execution slice described above.

The local CLI does not provide a hosted multi-tenant control plane or operating-system sandbox. The production Worker contains an owner-activated GitHub App maintenance slice. The owner later merged canary PR #22 outside DoneState's PR-only authority, but that repository action did not widen the run's authority or prove its result. The run remains `AWAITING_VERIFICATION` until OpsTruth can use the authenticated read lane tracked in `AyobamiH/opstruth-chatgpt-plugin#11` and return a fresh signed terminal decision. DoneState does not enable merge queues, merge/deployment/release execution, managed verifier keys, a general secret broker, or production fleet controls. Its credential vault is limited to each authenticated user's OpenAI execution key. Remote publication remains denied until its authority class is explicitly granted.

DoneState, OpsTruth and AgentProof remain separate trust domains. DoneState neither duplicates their roles nor treats its own observations as proof.

## Development

```bash
npm install
npm run check
```

The package has no runtime dependencies. State uses Node's built-in SQLite binding with WAL, full synchronous writes, foreign keys and fenced leases.

## Licence

Apache-2.0.

## Distribution status · 29 December 2026

OpenAI approved DoneState v1.0.0 on 2 November 2026 under app ID `asdk_app_6abf3b8d3cb08191b1b4e670a707e652`. Its 1 December notice said existing tools remained live and daily MCP scans needed reconnection. The publisher portal on 26 December shows [DoneState](https://chatgpt.com/plugins/plugin_asdk_app_6abf3b8d3cb08191b1b4e670a707e652) v0.3.3 published and listed publicly, four skills, 20 published tools, an authorised MCP server, a verified domain and no findings in the latest scan. The date of the last successful scheduled scan and first use from a new independent account remain unconfirmed. The approved app, submitted metadata and skills (0.3.3), and previous local plugin source (0.3.0) have separate version histories. Those earlier version observations are historical. On 29 December the public directory displayed 0.3.6, Proof & State as developer, four skills and the guided first-PR prompt. The source plugin manifest also declares 0.3.6. This observation is not evidence of a separate fresh Codex installation or the current publisher scan.

Run `node scripts/validate-plugin.mjs` from the repository root. Linux CI builds and reads back the ZIP with Python 3. To save the same archive locally, use `python3 scripts/package-plugin.py --out donestate.zip` with a new destination. The script publishes nothing.

See the [directory record](docs/DIRECTORY-SUBMISSION.md) for earlier submissions. Marketplace review and fresh customer acceptance remain separate.
