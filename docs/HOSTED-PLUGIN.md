# Hosted service and ChatGPT plugin

DoneState 0.2 introduces a hosted MCP execution plane and a ChatGPT plugin package. The supported public-repository path is deployed as the live hosted service and has recorded production evidence. The 8 September 2026 review of version 0.3.0 is historical. The public ChatGPT listing showed version 0.3.6 and Proof & State publisher on 29 December 2026; separately gated capabilities and unresolved verification states are stated below.

Canonical hosted endpoint: `https://donestate.proofandstate.com/mcp`

The original `https://donestate-mcp.woeinvests.workers.dev/mcp` endpoint remains enabled temporarily because OpenAI directory version 0.2.0 was submitted against that immutable review transport. New configuration and documentation use the Proof & State hostname.

Historical hosted acceptance: the Worker and Container application were deployed. Public reachability, OAuth protection, authenticated GitHub OAuth, user-funded OpenAI credential setup, an end-to-end pull-request objective, and the historical independent OpsTruth v2 round trip have been verified. The private GitHub App is installed on only `AyobamiH/donestate`. Its fresh PR-only canary PR was later owner-merged, but the canary run remains `AWAITING_VERIFICATION` because no fresh signed terminal verifier decision is publicly evidenced. OpenAI directory version 0.3.0 is in `Review` as observed on 8 September 2026; this does not establish the historical 0.2.0 disposition.

## Guided first PR without a model key

Start with the [public ChatGPT listing](https://chatgpt.com/plugins/plugin_asdk_app_6abf3b8d3cb08191b1b4e670a707e652). A profile-only OAuth connection and a selected installation on one owned public personal repository admit the bounded deterministic JSON correction. Discovery is read-only; preview reads the supported field at the exact pinned base and refuses a mismatched old value before creating an objective. If the repository changes, inspect again and review a new preview; separate approval starts the run. No model call or repository scripts are used. The PR stays unmerged and OpsTruth supplies independent proof. See [current customer path](STANDALONE-MCP.md#current-customer-path-guided-no-key-first-pr). Broader model-backed coding uses the steps below and the customer's funded API account; no key is required for the guided deterministic path.

## What the model-backed hosted slice does

1. ChatGPT turns a prose outcome into one objective and grouped authority envelope.
2. GitHub OAuth identifies the operator; selected-repository access is a separate GitHub App permission for the guided first-PR path.
3. A Durable Object owns one run, its state transitions, encrypted run credential, action intents, settlements and hash-chained events.
4. The user connects their own OpenAI API key through a single-use HTTPS setup page. The key is encrypted in a per-user Durable Object and never enters ChatGPT tool arguments.
5. A Cloudflare Sandbox clones the pinned public base commit without a GitHub credential and runs a pinned Codex CLI without interactive approval using that user's key.
6. Deterministic code installs locked Node dependencies when applicable, validates the diff, enforces the changed-file budget and creates a commit.
7. Only then does the sandbox receive the GitHub credential for the exact branch push. Credentials are removed immediately and the per-run container is destroyed.
8. DoneState seals a v2 verification handoff containing the exact base/head subject, verification nonce, acceptance-criterion coverage, action idempotency/result bindings and event-chain head, then stops at `AWAITING_VERIFICATION`.
9. OpsTruth independently re-observes the exact public commit and evaluates only the sealed machine-checkable requirements.
10. Only a fresh v2 Ed25519 attestation from the pinned independent verifier can produce `VERIFIED`.

The MCP surface also contains `get_openai_credential_status`, `create_openai_credential_setup` and `delete_openai_credential`. The setup link expires after ten minutes and is single-use. The execution surface contains `create_objective`, `start_objective`, `get_objective`, `cancel_objective`, `delete_objective`, `create_verification_handoff` and `submit_verifier_attestation`.

## Authentication and OpenAI review access

Normal users choose **Continue with GitHub**. When GitHub enters Confirm access or sudo mode inside Cloud Browser, use **your password** or **your authenticator app**. Do not choose a passkey: Cloud Browser does not support WebAuthn/passkey confirmation.

The consent page also exposes a dedicated OpenAI reviewer test account. Its high-entropy password is supplied only through the OpenAI review portal; the repository contains only its SHA-256 digest. This account uses the owner’s already selected GitHub App installation for sample-repository reads and sets `reviewMode: true`. The server rejects every credential, repository-selection, execution, cancellation, deletion, handoff, attestation, and verification mutation for that identity with `BLOCKED_AUTHORITY`. It can only inspect configuration, selected repositories, maintenance evidence, and existing run evidence.

The reviewer OAuth path was exercised by the OpenAI Platform tool scanner after PR #36 added the explicit `https://platform.openai.com` callback origin to the consent page's no-wildcard CSP. OpenAI imported all 19 tools, and all 57 annotation justifications were saved. See [OpenAI review submission](OPENAI-REVIEW.md).

## Authority boundary

| Publication | Required authorities |
|---|---|
| Branch | `local_read`, `local_write`, `test`, `commit`, `push`, `secret_access` |
| Pull request | Branch authorities plus `open_pr` |

GitHub sign-in requests only `read:user`. Reconnect older sessions for numeric account binding. Existing OAuth grants can be revoked in GitHub settings. For a first PR, install DoneState on a personal account with **Only select repositories**. The Worker checks the installation, account and repository IDs and rejects all-repository installations. Discovery uses metadata only. Preview uses a read token for one selected public repository. Execution rechecks the binding before requesting a single-repository write token. Existing maintenance selections remain separate.

Remote mutations use durable intent records and provider probes. If a branch push or pull-request creation cannot be reconciled to the intended commit, the run stops at `AMBIGUOUS_EFFECT`; the mutation is not blindly replayed.

## Deployment prerequisites

- a Cloudflare account capable of Workers, Durable Objects, Containers and the Sandbox SDK
- a GitHub OAuth App
- an OpenAI API account and key for each user who runs the isolated coding harness
- a stable HTTPS Worker hostname

From `apps/mcp-worker`:

```bash
npm ci
npx wrangler kv namespace create OAUTH_KV
```

Put the returned namespace ID in the `OAUTH_KV` entry in `wrangler.jsonc`. Configure the GitHub OAuth App callback as:

```text
https://YOUR_WORKER_HOST/callback
```

Create the Worker secrets without committing their values:

```bash
npx wrangler secret put COOKIE_ENCRYPTION_KEY
npx wrangler secret put TOKEN_ENCRYPTION_KEY
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put USER_CREDENTIAL_ENCRYPTION_KEY
```

The hosted GitHub Actions deployment reads `DONESTATE_GITHUB_CLIENT_ID` and `DONESTATE_GITHUB_CLIENT_SECRET` from repository Actions secrets, maps them to the Worker's `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` bindings, and fails before deployment when either is absent. This keeps every later deployment attached to the same upstream OAuth application without using ambiguous repository-secret names.

`TOKEN_ENCRYPTION_KEY` and `USER_CREDENTIAL_ENCRYPTION_KEY` must each be a different base64-encoded 32-byte value. Suitable values can be generated with `openssl rand -base64 32`. Use another separate high-entropy value for `COOKIE_ENCRYPTION_KEY`.

The default hosted limits allow one active objective and ten started objectives per UTC day for each authenticated GitHub user. Cloudflare also caps this deployment at five simultaneous Sandbox containers. Change `USER_DAILY_RUN_LIMIT` deliberately and retain a hard global container cap.

The production configuration selects Cloudflare's `basic` container profile: 1 GiB memory, one quarter vCPU and 4 GB disk. The deployment prerequisite check rejects Sandbox profiles below 512 MiB. A local repository build exceeded the former `lite` profile's 256 MiB capacity; the precise production validation timeout cause remains unproven. This configuration repair requires deployment and a successful live validation run before it can establish recovery.

The larger profile increases provisioned memory and disk charges, with CPU charged by actual usage. Objective deadlines, file limits, required validation and the five-container cap remain enforced. See Cloudflare's [container limits](https://developers.cloudflare.com/containers/platform/limits/) and [pricing](https://developers.cloudflare.com/containers/platform/pricing/) before deployment.

Then run:

```bash
npm run check
npm run deploy:check
npm run deploy
```

After deployment, replace the local URL in `plugins/donestate/.mcp.json` with the exact HTTPS MCP endpoint:

```json
{
  "mcpServers": {
    "donestate": {
      "type": "http",
      "url": "https://YOUR_WORKER_HOST/mcp"
    }
  }
}
```

The server supports client ID metadata documents with dynamic client registration as a compatibility fallback, so the plugin does not embed a client secret. Every tool call also enforces the `donestate:execute` OAuth scope in addition to the per-objective consequence envelope.

## Submission and publication gates

The following gates were used to prepare the directory submission and remain publication or capability gates where applicable. Their exact completed, blocked, and planned states are tracked in [Project state](PROJECT-STATE.md):

- deploy the Worker to its stable hostname
- verify OAuth login, consent, execution, cancellation and deletion through the hosted client
- verify OpenAI credential connection, replacement, quota enforcement and deletion without placing a key in ChatGPT
- retain the completed public-repository branch and pull-request canary evidence
- test crash recovery at every remote mutation boundary
- retrieve the independent OpsTruth verifier identity, pin its DoneState-compatible fingerprint and prove one synthetic plus one live v2 round trip
- publish and review the privacy policy and terms at the manifest URLs
- replace the local MCP URL and validate the plugin archive
- complete threat modelling, incident response, rate limits, abuse controls and retention controls

## Owner-activated, independent verification pending

The historical maintenance registration used the slug `donestate-maintenance-ayobamih`. GitHub App ID 4761698 now has the public customer-facing name DoneState, published by ProofAndState at https://github.com/apps/donestate (observed 29 December 2026). The live current-registration lookup resolves the installation URL; the legacy stored status slug is not an installation link. The original maintenance acceptance used Only select repositories on `AyobamiH/donestate`. Installation `157513439` supplies short-lived App tokens for the PR-only maintenance path. Automatic repair and scheduling are enabled with required checks `core (22)`, `core (24)`, and `hosted-plugin`.

Maintenance branch retirement is deliberately narrower than maintenance publication. DoneState may retire only its own exact `donestate/<run-id>` branch after the corresponding maintenance run is independently `VERIFIED`, the exact pull request is closed as merged, and repository, base ref, branch, head SHA and pull-request number all still match the sealed run. Closed-unmerged, failed, uncertain, historical and foreign branches are preserved. The signed pull-request webhook attempts retirement immediately, while the hourly sweep reconciles verified merged branches if event ordering or an already-deleted ref prevented the immediate path. Branch-retirement failure never changes the verifier decision or grants merge authority.

The canonical fresh canary is run `b4242932-0bc1-4876-a202-634d9c12d72a` and pull request #22 at head `ffec48e6c5abd9cef840ab591896613769d3e779`. The App created the branch, commit, and PR; local validation passed; GitHub workflow `33260424569` shows all three required checks successful. Its authority was one-file and PR-only. The owner later merged the pull request as `4543c4dcbc1f5f95d1d53ef0a1f8cbeafd8ead4a`; that separate action did not give the App merge authority or prove the canary.

Post-merge workflow `33474288066` passed `core (24)` and `hosted-plugin` but failed `core (22)` at governance impact because the canary document changed without the canonical ledger. Earlier OpsTruth attempts signed `uncertain`; the latest retry failed closed on GitHub's anonymous rate limit. DoneState correctly remains `AWAITING_VERIFICATION`, and `AyobamiH/opstruth-chatgpt-plugin#11` tracks the authenticated read-lane blocker. Until a fresh signed terminal decision is accepted, the owner-side canary must not be described as independently verified.

DoneState still does not implement merge queues, autonomous deployment or package publication, multi-repository objectives, hardware-backed verifier-key custody, external event anchoring, or fleet SLOs. These remain gated work and must not be implied by the plugin listing.

## Distribution reconciliation — 8 September 2026

See [the current directory submission record](DIRECTORY-SUBMISSION.md): DoneState 0.3.0 is submitted / Review, OpsTruth 0.4.1 is Published, and the existing GitHub Marketplace listing is still Pending for publish and not published. Earlier dated 0.2.0 Review observations are historical, not a current provider read. The observed DoneState review app ID differs from the historical mapping; continuity and old-version disposition remain unresolved. No duplicate is established; neither identity should be deleted or silently replaced.

OpsTruth standalone public-repository inspection does not require DoneState. Its authenticated DoneState exact-head bridge is a separate lane currently scoped only to AyobamiH/donestate. Directory visibility, a signed repository map and the historical VERIFIED canary do not substitute for a fresh clean-account end-to-end production outcome.

## Separate account-controls API candidate

A separate, explicitly consented account-controls MCP resource is prepared for inspection and indexed deletion without account-console access. Its implementation, scopes, receipt, recovery and limits are documented in [Authenticated account-controls API](ACCOUNT-CONTROLS-API.md). It preserves the existing canonical 20-tool inventory. Merge, deployment, connection and actual customer deletion remain unconfirmed.

### Reading recovery and first-use evidence

For a checkpoint-backed stop, read the existing objective with `get_objective`. A
`sandbox_cleanup_confirmed` event records a confirmed stop after the coordinator
checked the matching credential lease and released it if held. Its detail is
`first_attempt` or `after_retry`. A retry can follow a lost reply, a lease
release problem or an interrupted event write. The event preserves the terminal
state. It cannot verify the objective or prove the cause of the interruption.
Check the event chain, version and independent provider observations before
claiming live recovery. Older runs have no retrospective confirmation.

When discovery returns `reconnect_required`, compare `connectedAccount` with
the repository owner. Use the owner's own ChatGPT connection and sign in with
the GitHub account that owns the selected repository. Keep other connections
and installations intact. A preview reads the proposed field again at the
pinned commit. A changed value requires a new preview and a separate approval.
A disconnected model key alone cannot establish that an account never had one.
