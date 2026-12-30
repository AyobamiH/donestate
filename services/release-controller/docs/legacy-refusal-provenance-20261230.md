# Exact legacy signing-refusal reconciliation

This candidate repairs one pre-existing DoneState recovery intent. It does not grant publication authority, change trust pins, manufacture a receipt or reinterpret an unknown signing result as failure.

## Source and observed evidence

The read-only runtime inspection on 30 December 2026 obtained these predecessor modules:

| Role | Source | Runtime version | SHA-256 of downloaded module |
| --- | --- | --- | --- |
| AgentProof signer | `0824836cb1774be9568246735cbb0473608134f1` | `b6545a43-edd9-4af0-b10b-ed621501b92f` | `12b5848f21a7df7a8a6655e6361f5c30c8b6d098a6809ca45fc9b270fbdb9231` |
| DoneState controller | `cbbfee63341c37965ef8774fa6c7fc0b3a90e178` | `2bf9d3ec-5be5-4887-9240-d2b714492639` | `6dad6b2121f4edd4ad168eb90d9ad4c65c2b6aadbd59108bafd898fe727cd6d9` |

The source-audited signer contains exactly one constructor for `public_readback_unavailable`: `PublicReadbackRefusal` in `services/release-provider/src/identity.mjs`. Its only throw site is the non-200 GitHub GET in `policy.mjs`. In `verifiedReceipt`, that independent read completes before `signReleaseReceiptV2` is called. The private receipt-ledger wrapper returns this typed refusal and bounded diagnostic. No post-signing or receipt-persistence path creates that error. Independent inspection of the actual downloaded signer bundle corroborated the single typed-error constructor and the same read-before-sign-before-persistence ordering; this was not inferred from source metadata alone.

Original controller audit entries 33 through 35 bind the historical signed observation, the only SIGN claim, and its completed refusal. The claim was at 2026-12-29T11:18:20.150Z; the response was at 11:18:20.340Z. The diagnostic was repository HTTP 403, remaining quota 0, reset 1798545318, and no Retry-After. Request, completion, observation, authority, subject, trust, original budget and audit hashes are pinned in the dedicated compatibility module.

The original receipt lookup at 2026-12-30T04:22:58.919Z returned `absent`. That response alone does not justify another signing attempt. The new controller performs its own fresh private lookup under its current lease before considering the historical refusal proof.

The canonical snapshot `docs/evidence/recovery-20261230/controller-live-041854.json` is the public evidence snapshot obtained at 04:18 on 30 December, SHA-256 `531957584535712fe20d77936d2d2dc29e2dccef64dae72c0f9cb1a4c1296fc0`. It contains public keys and signatures, no private keys or credentials. Tests construct scheduling scenarios from copies; they do not claim live acceptance or sign with production keys.

## Transition and limits

Only the exact original run can append `reconcile_legacy_pre_effect_signing_refusal`. Its distinct DoneState compatibility proof retains the original intent and source/audit references. It never pretends that the old signer returned the newer AgentProof NOT_STARTED protocol.

After an exact absent lookup, the same current lease must still be live. The original authority, signed historical observation and full audit chain are revalidated inside the state transaction. A subsequent SIGN claim, mismatched refusal, generic failure, lost acknowledgement, copied state label or malformed evidence cannot use this exception.

The controller schedules OBSERVE and preserves the original deadline, counters, authority, history and publication fence. A fresh normal SIGN claim replaces the compatibility intent before calling the signer. If that new call is ambiguous, only receipt reconciliation is allowed. Restart validation rebuilds the fixed proof and checks the appended migration event rather than trusting intent labels.

Local tests exercise this compatibility transition and failure cases. Deployment, an authentic recovered receipt, independently signed OpsTruth verdict and durable DoneState settlement require separate current operational evidence.
