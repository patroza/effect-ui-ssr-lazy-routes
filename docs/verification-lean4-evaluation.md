# Lean 4 Interactive Verification Evaluation (`effect-ui-ssr-lazy-routes`)

**Status:** Evaluation PR 2 of 4 — Standalone zero-Mathlib Lean `v4.36.0` proofs + TypeScript conformance vector bridge  
**Related code:** [`src/workflow/CommandFlow.ts`](../src/workflow/CommandFlow.ts) · [`src/design/queryResult.ts`](../src/design/queryResult.ts) · [`src/form/SchemaForm.ts`](../src/form/SchemaForm.ts) · [`src/server/services/WarehouseStore.ts`](../src/server/services/WarehouseStore.ts) · [`test/lean-conformance.test.ts`](../test/lean-conformance.test.ts) · [`scripts/verify-lean.ts`](../scripts/verify-lean.ts)

---

## 1. Architecture & Scope

The [`verification/lean/`](../verification/lean/lakefile.toml) package is a standalone, zero-Mathlib Lean 4 project pinned to `leanprover/lean4:v4.36.0`. Because it has zero external Lake package dependencies, clean cold builds run in ~3.5 seconds in CI and locally without downloading a Mathlib oleans cache.

Rather than leaving the Lean 4 model disconnected from the Effect 4 / TypeScript codebase, [`Main.lean`](../verification/lean/Main.lean) (`lake exe verify-suite`) evaluates the executable Lean specifications directly to produce deterministic JSON vectors in [`conformance-vectors.json`](../verification/lean/conformance-vectors.json) (35,659 bytes). [`test/lean-conformance.test.ts`](../test/lean-conformance.test.ts) decodes those vectors via Effect `Schema` and executes them directly against `CommandFlow.makeCommandFlow`, `QueryResult.read`, `SchemaForm.make`, and `WarehouseStore.WarehouseStore`. [`scripts/verify-lean.ts`](../scripts/verify-lean.ts) (`pnpm verify:lean`) enforces:

1. Zero `sorry`, `admit`, or `axiom` keywords across all `.lean` sources after stripping comments.
2. Clean `lake build`.
3. Kernel axiom auditing via `lake env lean EffectUiVerify/AxiomAudit.lean` (rejecting `sorryAx`, `ofReduceBool` / `native_decide`, or any axiom outside `{propext, Quot.sound, Classical.choice}`).
4. Byte-for-byte identity between `lake exe verify-suite` stdout and the committed [`conformance-vectors.json`](../verification/lean/conformance-vectors.json).

---

## 2. Proven Theorems (38 Audited Theorems)

### 2.1 [`EffectUiVerify/CommandFlow.lean`](../verification/lean/EffectUiVerify/CommandFlow.lean) — 9 Theorems

Models `CommandFlowState` (`Idle | Prompting | Running | Succeeded | Failed`) and all 11 MVU transitions from [`src/workflow/CommandFlow.ts`](../src/workflow/CommandFlow.ts), plus an inductive `Reachable` relation over transition sequences from `Idle`.

| Theorem                                | Guarantee                                                                                 | Axioms                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- |
| `restore_not_running`                  | `isRunning (restore preserve s) = false` for all `preserve, s`                            | `propext`               |
| `restore_idempotent`                   | `restore preserve (restore preserve s) = restore preserve s`                              | `propext`               |
| `restore_prompting_iff`                | `isPrompting (restore preserve s) = true ↔ preserve = true ∧ isPrompting s = true`        | `propext`               |
| `step_preserves_attemptPos`            | Every single transition preserves `attempt ≥ 1` on `Running`/`Failed`                     | `propext`, `Quot.sound` |
| `reachable_attempt_pos`                | Inductive invariant over `Reachable` states                                               | `propext`, `Quot.sound` |
| `reachable_running_attempt_pos`        | Every reachable `Running` state satisfies `attempt ≥ 1`                                   | `propext`, `Quot.sound` |
| `reachable_failed_attempt_pos`         | Every reachable `Failed` state satisfies `attempt ≥ 1`                                    | `propext`, `Quot.sound` |
| `start_from_failed_increments_attempt` | Retrying via `start` from `Failed` strictly increases `attempt` (`attempt < nextAttempt`) | `propext`, `Quot.sound` |
| `failed_preserves_prompt_draft`        | Failing from `Prompting` with `draftOverride = none` preserves `draft` (`attempt = 1`)    | `propext`               |

### 2.2 [`EffectUiVerify/QueryResult.lean`](../verification/lean/EffectUiVerify/QueryResult.lean) — 5 Theorems

Models `AsyncResult` (`Initial | Success | Failure`) + `QueryResult.read` from [`src/design/queryResult.ts`](../src/design/queryResult.ts) and HTTP `200 | 503` SSR status derivation from [`src/lib/status.ts`](../src/lib/status.ts).

| Theorem                          | Guarantee                                                                        | Axioms    |
| -------------------------------- | -------------------------------------------------------------------------------- | --------- |
| `read_disjoint_complete`         | Exact 3-way partition of `Initial`, `Failure`, and `Ready`                       | `propext` |
| `isReady_iff`                    | `isReady (read r) = true ↔ isSuccess r = true ∨ hasPreviousSuccess r = true`     | `propext` |
| `refresh_failure_preserves_data` | `Failure _ waiting (some prev)` always maps to `Ready prev waiting (some cause)` | none      |
| `http503_iff_failure`            | `ssrStatus r = 503 ↔ isFailure (read r) = true`                                  | `propext` |
| `ssrStatus_range`                | `ssrStatus r` is always `200` or `503`                                           | none      |

### 2.3 [`EffectUiVerify/SchemaFormPaths.lean`](../verification/lean/EffectUiVerify/SchemaFormPaths.lean) — 13 Theorems

Models structured field paths (`List Segment` with `field String | idx Nat`) over **unbounded** `Nat` indices and lengths for `reindexAfterMove`, `reindexAfterRemove`, and `dropServerErrorsUnder` in [`src/form/SchemaForm.ts`](../src/form/SchemaForm.ts).

| Theorem                                                         | Guarantee                                                                         | Axioms                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------- |
| `splitIndexedSuffix_append` / `eq_append_of_splitIndexedSuffix` | Round-trip characterization of array suffix decomposition                         | `propext`               |
| `moveIndex_self` / `moveIndex_inv`                              | Unbounded `Nat` index move is a bijection (`moveIndex (moveIndex k i j) j i = k`) | `propext`, `Quot.sound` |
| `reindexAfterMove_self`                                         | Moving index `i → i` is an exact no-op on every path `p`                          | `propext`               |
| `reindexAfterMove_inv`                                          | Universal bijection over all `p, a : Path` and `i, j : Nat`                       | `propext`, `Quot.sound` |
| `reindexAfterRemove_lt`                                         | Indices `< removedIdx` remain unchanged                                           | `propext`, `Quot.sound` |
| `reindexAfterRemove_eq`                                         | Entries at `removedIdx` are dropped (`none`)                                      | `propext`               |
| `reindexAfterRemove_gt`                                         | Indices `> removedIdx` shift down by 1 (`k - 1`)                                  | `propext`, `Quot.sound` |
| `hasSegmentPrefix_iff_append` / `hasSegmentPrefix_split`        | Segment-prefix soundness (`p = editedPath` or strict segment descendant)          | `propext`, `Quot.sound` |
| `dropServerErrorsUnder_spec`                                    | Exact retention iff `entry.1 ≠ editedPath` and not a segment descendant           | `propext`, `Quot.sound` |
| `dropServerErrorsUnder_sibling_preserved`                       | Editing `"item"` clears `"item"` and `"item.sku"` while preserving `"items.0"`    | none                    |

### 2.4 [`EffectUiVerify/WarehouseSafety.lean`](../verification/lean/EffectUiVerify/WarehouseSafety.lean) — 11 Theorems

Models `WarehouseStore` multi-operator cart state (`Free | InUse | Blocked | Dispatched`) and proves both safety of the atomic `Ref.modify` fix in [`src/server/services/WarehouseStore.ts`](../src/server/services/WarehouseStore.ts) and the concrete TOCTOU failure of the unguarded pre-fix transition.

| Theorem                                                                  | Guarantee                                                                                                                  | Axioms                                      |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `seedCarts_wellFormed`                                                   | Initial seed store satisfies `WellFormedCart` (`status ≠ Blocked → blockReason = none`, `status ≠ InUse → station = none`) | `propext`                                   |
| `unblockCart_preserves_wellFormed`                                       | Guarded unblock yields a well-formed cart (rejecting `InUse`)                                                              | `propext`                                   |
| `blockCart_preserves_wellFormed`                                         | Guarded block clears `station` and preserves `WellFormedCart`                                                              | `propext`, `Classical.choice`, `Quot.sound` |
| `releaseCart_preserves_wellFormed`                                       | Guarded release resets counters/station/block metadata cleanly                                                             | `propext`                                   |
| `dispatchCartStep_preserves_wellFormed`                                  | Guarded dispatch clears `blockReason` on `"erp"` and preserves invariants across all steps                                 | `propext`, `Classical.choice`, `Quot.sound` |
| `replaceCart_preserves_wellFormed` / `storeCommand_preserves_wellFormed` | Every command preserves `WellFormedStore` across all carts in the store                                                    | `propext`, `Classical.choice`, `Quot.sound` |
| `releaseCart_rejects_inUse_or_blocked`                                   | `releaseCart` always fails when `status = InUse` or `status = Blocked`                                                     | `Quot.sound`                                |
| `dispatchCartStep_rejects_inUse_or_blocked`                              | `dispatchCartStep` always fails when `status = InUse` or `status = Blocked`                                                | `propext`, `Classical.choice`, `Quot.sound` |
| `unguarded_dispatch_violates_invariant`                                  | Concrete counterexample: preflight `Free` → concurrent `blockCart` → `unguardedDispatchErp` breaks `WellFormedCart`        | `propext`, `Classical.choice`, `Quot.sound` |
| `guarded_dispatch_blocks_toctou`                                         | Guarded `applyDispatchCartStep` on the same blocked cart fails with `.BlockedCart "CART-101"`                              | `propext`, `Classical.choice`, `Quot.sound` |

---

## 3. Codebase Bug Fix & Conformance Vector Bridge

Formalizing `WarehouseSafety.lean` highlighted multi-operator TOCTOU races and invariant leaks in the original [`src/server/services/WarehouseStore.ts`](../src/server/services/WarehouseStore.ts) where checks used `Ref.get` followed by `Ref.update`, `preflightReleaseCart` / `releaseCart` / `dispatchCartStep` did not reject `Blocked` carts, `unblockCart` did not reject `InUse` carts, and `releaseCart` / `dispatchCartStep` left `blockReason` or `station` populated across transitions.

- **Fix:** Refactored `unblockCart`, `blockCart`, `preflightReleaseCart`, `releaseCart`, and `dispatchCartStep` to evaluate checks and state updates atomically inside `Ref.modify(stateRef, ...)` and added the multi-operator regression suite in [`test/warehouse.test.ts`](../test/warehouse.test.ts).
- **Conformance bridge:** [`conformance-vectors.json`](../verification/lean/conformance-vectors.json) is generated directly by Lean and executed by Vitest in [`test/lean-conformance.test.ts`](../test/lean-conformance.test.ts) (23 test cases covering 5 `CommandFlow` traces / 23 steps, 8 `QueryResult` cases, 5 `SchemaForm` path scenarios / 7 ops, and 4 `WarehouseStore` traces / 24 commands).

---

## 4. Measured Timings, Size & Audit Results

- **Axiom audit (`AxiomAudit.lean`):** 38 theorems audited; allowed kernel axioms used: `propext`, `Quot.sound`, `Classical.choice`; **0** `sorryAx`, **0** `ofReduceBool` (`native_decide`), **0** custom axioms.
- **Cold `pnpm verify:lean` (after clearing `.lake/`):** `build=3451ms`, `audit=248ms`, `suite=217ms`, `total=4084ms`.
- **Incremental `pnpm verify:lean` (warm `.lake/`):** `build=204ms`, `audit=304ms`, `suite=221ms`, `total=857ms`.
- **LOC breakdown:**
  - `verification/lean/` `.lean` files (7 files): 1,712 lines (`CommandFlow.lean`: 227, `QueryResult.lean`: 93, `SchemaFormPaths.lean`: 264, `WarehouseSafety.lean`: 568, `AxiomAudit.lean`: 46, `EffectUiVerify.lean`: 5, `Main.lean`: 509)
  - `verification/lean/conformance-vectors.json`: 1,414 lines (35,659 bytes)
  - `scripts/verify-lean.ts`: 311 lines
  - `test/lean-conformance.test.ts`: 525 lines

---

## 5. Pros & Cons for `@effect/ui` Verification

### Pros

- **Unbounded induction and universal bijections:** Lean 4 proves `reindexAfterMove_inv`, `reachable_attempt_pos`, and `storeCommand_preserves_wellFormed` for _all_ `Nat` indices, _all_ path depths, and arbitrary-length command traces—not bounded finite models.
- **Zero-Mathlib speed:** Standalone Lean `v4.36.0` cold-builds in ~3.5s and incremental-checks in <1s, keeping CI fast and self-contained.
- **Executable spec bridge:** Generating [`conformance-vectors.json`](../verification/lean/conformance-vectors.json) from Lean and asserting TypeScript equality in Vitest prevents spec drift on boundary cases (`"item"` vs `"items.0"`, multi-digit indices, TOCTOU error tags).

### Cons & Trade-offs

- **No formal TypeScript semantics:** Lean proves properties of the Lean model, not the compiled TypeScript/Effect fiber scheduler itself; concurrency atomicity of `Ref.modify` rests on Effect's runtime contract plus [`test/warehouse.test.ts`](../test/warehouse.test.ts), while the Lean model captures sequential interleavings of `StoreCommand.exec`.
- **Manual spec mirroring:** Structural changes to `CommandFlow`, `SchemaForm`, or `WarehouseStore` require updating both TypeScript and the Lean model and regenerating `conformance-vectors.json`.
- **Theorem-proving expertise:** Writing tactic proofs (`omega`, induction over structured `Path`) carries higher authoring cost than bounded property-based tests or finite model checkers, making it best suited for core invariants (routing/path algebra, workflow state machines, store safety invariants) rather than UI view trees.
