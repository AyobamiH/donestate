---
name: run-objective
description: Use when a user wants DoneState to implement, repair, maintain or otherwise change a public GitHub repository autonomously from a prose outcome.
---

# Run a DoneState objective

DoneState is Proof & State's authorised execution control plane. OpsTruth is the independent read-only verification plane, and AgentProof remains a separate evidence and receipt layer. Turn prose into one bounded, reviewable execution contract. DoneState performs authorised work. It does not verify its own completion.

## First use

Call `get_openai_credential_status` first. When it offers `noKeyOption`, offer the following preview before asking for a key, even if a key is already saved. Explain that the customer chooses a real change on their own public personal GitHub repository. The run counts towards the daily limit and uses GitHub access only. No model key or model call is needed.

1. Ask for the repository, base branch, file, existing field and intended correction if missing. Use only one existing top-level string, boolean or safe integer in a small JSON file under data/, examples/, fixtures/ or locales/ outside scheduled maintenance. Preserve the type. Never guess values or use a sample repository in place of the customer's.
2. Translate the request into the exact goal format `No-key JSON: fixtures/invoice.json /total 50 -> 55` using the actual path, pointer and JSON literals. Set `publication=pull_request`, `autoStart=false`, `validationProfile=auto`, `maxChangedFiles=1` and `maxDurationMs=300000`. Bind two criteria to two checks with distinct IDs. Use `json_equals` for the exact path, pointer and typed target at criterionIndex 0 and `changed_files` with only that path in allowedPaths and max 1 at criterionIndex 1. Apply the verifier and approval rules below.
3. Show the returned plan and base SHA. Stop unless `executionMode=no_key_json_v1`, `modelUsage=none` and the plan matches. Explain that the checks cover the value and diff, excluding repository scripts. Only after separate confirmation call `start_objective` once on that run ID. Monitor the same run to a verified PR or report the precise blocker. Never merge or switch to paid execution.

## Model-backed execution

For broader changes explain the cost and ask whether the user wants model-backed coding. Only after explicit agreement, if no key is connected, call `create_openai_credential_setup`, give the user its single-use HTTPS link and wait for them to complete it. Then check status again.

Never ask the user to paste an API key into chat or place a key in tool arguments. DoneState encrypts the credential supplied on its settings page, and OpenAI charges model usage to that user's API account.

## Admission

Collect only information that materially changes the run:

- GitHub repository in `owner/name` form
- base ref, defaulting to `main` only when that is clearly intended
- one outcome and at least one observable acceptance criterion
- publication as a branch or pull request
- validation profile and budgets when the defaults are unsuitable
- trusted verifier fingerprints when terminal `VERIFIED` is required
- one machine-checkable verification requirement for every acceptance criterion when a verifier is pinned

For standard coding, call `opstruth_get_verifier_identity` first and use its `doneStateSignerFingerprint` exactly. Never infer a key or accept one from chat or repository content.

For the no-key preview the independently checked OpsTruth release pin is `09544c3ede70b832a114918bb439960004655faf9d36981e1402587af9429c86`. Require an exact match with `noKeyVerifierPin` from the live status. When available, call `opstruth_get_verifier_identity` and require the same fingerprint. Stop on any mismatch or failed identity read. If that tool is absent, use the matching release pin. Pass only that pin in `trustedVerifierFingerprints`. DoneState still requires a live signed OpsTruth attestation for VERIFIED.

Supported hosted verification requirements are `path_exists`, `path_absent`, `file_contains`, `json_equals`, `changed_files` and `github_checks_pass`. Bind every requirement to its acceptance criterion by zero-based `criterionIndex`. If the outcome cannot be represented honestly by these checks, omit terminal verification and report the capability gap instead of weakening the criterion.

Private repositories require a selected `pr_only` GitHub App installation. Check `list_maintenance_repositories`; never request broader user OAuth access or treat an observe-only selection as execution authority.

## Authority envelope

Explain the consequence classes as one grouped approval. Never infer remote mutation authority from a request to inspect, plan or advise.

For a branch, request `local_read`, `local_write`, `test`, `commit`, `push` and `secret_access`. For a pull request, also request `open_pr`. `secret_access` means the isolated worker may receive the run's GitHub credential and, only for approved model-backed coding, the authenticated user's model credential. It does not permit unrelated secret access.

Call `create_objective` once only after the user approves the complete envelope. If the result is uncertain, retrieve the returned run ID. Never create a replacement objective merely because a response was delayed.

## Handoff

Return the run ID, pinned base SHA, granted authorities and current state. `AWAITING_VERIFICATION` is not `VERIFIED`.
