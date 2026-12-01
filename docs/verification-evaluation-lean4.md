# Lean 4 Verification Evaluation

Evaluation spike assessing [Lean 4](https://lean-lang.org/) (`v4.36.0`, stdlib-only, zero Mathlib) for machine-checked proofs of pure algorithmic kernels in `effect-ui-ssr-lazy-routes`.

## Scope of Machine-Checked Proofs

All proofs live under `proofs/lean/EffectUiProofs/` and are built and axiom-audited (`axiom-audit: "true"`, zero `sorry` / custom axioms) in a parallel CI job (`verify-lean` in `.github/workflows/ci.yml`):

| Module                             | TypeScript Source                   | Universally Proved Invariants                                                                                                                                                                                                            |
| ---------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EffectUiProofs.SchemaFormReindex` | `src/form/SchemaForm.ts:181-203`    | `reindexMove_involution`, `reindexMove_lt`, `reindexMove_injective`, `reindexRemove_none_iff`, `reindexRemove_lt`, `reindexRemove_injective`                                                                                             |
| `EffectUiProofs.OrderTotals`       | `src/order/domain/Order.ts:101-120` | `clampPct_le_100`, `discountCents_le_subtotal` (half-up rounding `(subtotal * pct + 50) / 100 <= subtotal`), `computeDiscountCents_le_subtotal`, `totalCents_eq`, `totalCents_add_discount`, `expedited_adds_2500`, `subtotal_append_ge` |
| `EffectUiProofs.CommandFlow`       | `src/workflow/CommandFlow.ts`       | `restore_idempotent`, `restore_not_running`, `restore_clears_prompt_default`, `start_attempt_pos`, `failed_attempt_pos`                                                                                                                  |

## What Lean 4 Proves Universally vs. What It Misses

### Proved universally (for all inputs, not sampled)

- **Arithmetic & indexing invariants over all `Nat`:** `reindexMove` is an involution and bijection on `[0, n)` for _every_ array length `n` and indices `fromIdx, toIdx, i < n`; `reindexRemove` preserves injectivity and `[0, n - 1)` bounds for _every_ `r, i < n`.
- **Rounding & accounting bounds:** Half-up cent discount rounding `(subtotal * pct + 50) / 100 <= subtotal` holds for _all_ `subtotal : Nat` and `pct <= 100`, guaranteeing `total + discount = subtotal + expeditedFee` with no underflow.
- **Polymorphic state-machine invariants:** `CommandFlow` properties (`restore` idempotence, never restoring into `Running`, clearing `Prompting` by default, strictly positive attempt counts on `start`/`failed`) hold universally over arbitrary `Intent`, `Draft`, `Prog`, `Res`, and `Err` types.

### What this Lean 4 model does NOT cover

- **Spec-to-code correspondence (model drift):** Lean proves properties of the `.lean` model, not the `.ts` implementation. If `src/form/SchemaForm.ts`, `src/order/domain/Order.ts`, or `src/workflow/CommandFlow.ts` changes without updating `proofs/lean/`, CI stays green while the model drifts from production code.
- **JavaScript / IEEE-754 runtime edge cases:** `NaN`, `Infinity`, negative zero, `Number.MAX_SAFE_INTEGER` precision loss in `qty * unit * 100`, or non-integer `discountPercent` floats in `Order.ts` are abstracted away by modeling on exact `Nat`.
- **String parsing & Effect runtime integration:** `parseIndexedSuffix` regex/prefix parsing, `remapPathList` deduplication, `Schema` serialization, SSR hydration, DOM/MVU wiring, and concurrent fibers are outside the pure Lean model and still require Vitest / property-based / smoke tests.

## Toolchain Footprint

- **Zero npm / bundle impact:** `package.json`, `pnpm-lock.yaml`, and all Vite client/SSR chunks remain completely untouched.
- **Pure Lean 4 stdlib (no Mathlib):** Avoids multi-gigabyte Mathlib oleans and cache churn; `lake build` compiles the 3 proof modules in seconds once `leanprover/lean4:v4.36.0` is fetched by `leanprover/lean-action`.
- **Local developer ergonomics:** Contributors without `elan`/`lake` installed cannot run `lake build` locally (though `pnpm check` remains fast and unaffected); verification then relies on the `verify-lean` GitHub Actions job.

## Pros & Cons Summary

| Aspect                     | Assessment                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Strength of guarantees** | Highest possible for pure logic — universal quantification over unbounded inputs with kernel-checked `axiom-audit`.                                                                             |
| **CI cost**                | Low when restricted to stdlib-only Lean 4 (no Mathlib), isolated in a parallel job.                                                                                                             |
| **Maintenance risk**       | Medium-high: manual transcription between TypeScript and Lean invites spec-code drift unless paired with code generation or property tests over the actual TS functions.                        |
| **Best fit in this repo**  | High-value pure kernels with subtle boundary arithmetic or state transitions (reindexing, money rounding, workflow reducers); poor fit for DOM, routing, Effect fibers, or IEEE-754 edge cases. |
