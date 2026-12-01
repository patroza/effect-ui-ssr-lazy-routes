# Verification Evaluation (3 of 4): Quint (`@informalsystems/quint`) + ITF Trace Refinement

**Branch:** `t3/quint-itf-refinement` (Evaluation PR 3 of 4 for `effect-ui-ssr-lazy-routes`)  
**Tooling:** `@informalsystems/quint@0.35.0` (`--backend=typescript`), `effect/Schema`, `@effect/vitest` + `TestClock`

---

## 1. Executive Summary

This evaluation tests **Quint** (`@informalsystems/quint`) paired with **Informal Trace Format (ITF) trace conformance replay** as a TypeScript-ergonomic formal modeling workflow for `effect-ui-ssr-lazy-routes`, and uses it to model and verify:

1. **Warehouse MVU + Server Concurrency ([`warehouse_workflow.qnt`](../verification/quint/warehouse_workflow.qnt)):** Two concurrent warehouse operators (`"op1"`, `"op2"`), `WarehouseStore` (`Free | InUse | Blocked | Dispatched`, `station`, `blockReason`, `nextBatch`), `CommandFlow` (`Idle | Prompting | Running | Succeeded | Failed`), optimistic `UnblockCart` cache patching + rollback, controlled `BlockDialog` / `ReleaseAlert` / `DispatchModal` gates, 4-step streaming dispatch (`validate -> reserve -> print -> erp`) + `Command.interrupt` cancellation, `SessionExpired -> RefreshSession -> Replay` preserving unified OTel `traceId` parenting, and browser history `Restore`.
2. **SSR / Hydration / `QueryResult` Boundary ([`ssr_hydration_query.qnt`](../verification/quint/ssr_hydration_query.qnt)):** `renderPageEffect` URL validation + canonical redirects (`400 | 301 | 302 | 200 | 404 | 503`), active-locale-only `<link rel="modulepreload">` + progressive `POST /locale` switching, browser `boot` (`preloadRoute` + `preloadLocale` gate before `hydrateEffect`), and `QueryResult.read` (`Initial | Failure | Ready` preserving `previousSuccess` across failed client refreshes).
3. **Shared `WarehouseStore` Bug Fix ([`WarehouseStore.ts`](../src/server/services/WarehouseStore.ts) + [`warehouse.test.ts`](../test/warehouse.test.ts)):** Refactored `unblockCart`, `blockCart`, `preflightReleaseCart`, `releaseCart`, and `dispatchCartStep` to run state validation and transitions atomically inside `Ref.modify`, eliminating multi-operator TOCTOU races and enforcing representation invariants across every transition.
4. **ITF Trace Conformance Replay ([`quint-conformance.test.ts`](../test/quint-conformance.test.ts)):** Decodes committed Quint ITF traces strictly via module-hoisted `Effect/Schema` codecs ([`quint-itf.ts`](../scripts/lib/quint-itf.ts)) and replays every transition step-for-step against the real Effect `WarehouseStore` service on `TestClock`, asserting exact `Exit` outcome/error tag, exact 4-cart state equivalence, and exact `nextBatchNumber` equivalence at every step.

---

## 2. Measured Deliverables & Benchmark Results

All counts and timings below were directly measured on this worktree:

| Artifact                                                                                                            | Purpose                                                                                             | Lines |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----: |
| [`verification/quint/warehouse_workflow.qnt`](../verification/quint/warehouse_workflow.qnt)                         | Concurrent warehouse MVU + `WarehouseStore` spec, 5 invariants, 6 `run` tests                       | 2,044 |
| [`verification/quint/ssr_hydration_query.qnt`](../verification/quint/ssr_hydration_query.qnt)                       | SSR status, zero-flash hydration, locale isolation, `QueryResult` spec, 4 invariants, 5 `run` tests |   630 |
| [`scripts/lib/quint-itf.ts`](../scripts/lib/quint-itf.ts)                                                           | Strict module-hoisted `Effect/Schema` ITF JSON codecs & domain mappers                              |   237 |
| [`scripts/verify-quint.ts`](../scripts/verify-quint.ts)                                                             | Runs `quint test`, `quint run` (1,000x20), and deterministic ITF equivalence verification           |   153 |
| [`test/quint-conformance.test.ts`](../test/quint-conformance.test.ts)                                               | `@effect/vitest` `it.effect.each` ITF replay against live `WarehouseStore` on `TestClock`           |   301 |
| [`verification/quint/traces/warehouse_trace.itf.json`](../verification/quint/traces/warehouse_trace.itf.json)       | Deterministic `--mbt` simulation trace (`--seed=0x5155494e54`, 21 states / 20 steps)                | 2,749 |
| [`verification/quint/traces/warehouse_scenario.itf.json`](../verification/quint/traces/warehouse_scenario.itf.json) | Deterministic multi-operator scenario trace (`conformanceScenarioTest`, 25 states / 24 steps)       | 2,971 |

### Verification Execution Metrics (`pnpm verify:quint` + Vitest)

- **`pnpm verify:quint` total wall-clock duration:** `14.711s` (includes `quint typecheck` on both specs, `quint test`, `quint run`, and ITF comparison in pure Node.js via `--backend=typescript`, zero JVM or external binary downloads):
  - `warehouse_workflow.qnt`: **6 passing `run` tests** (`1312ms`), **1,000 random traces x 20 steps** checking `allInvariants` (`4081ms`, 0 violations).
  - `ssr_hydration_query.qnt`: **5 passing `run` tests** (`604ms`), **1,000 random traces x 20 steps** checking `allInvariants` (`3560ms`, 0 violations).
  - **ITF trace verification:** Freshly generated traces from `--seed=0x5155494e54` match committed [`warehouse_trace.itf.json`](../verification/quint/traces/warehouse_trace.itf.json) (21 states) and [`warehouse_scenario.itf.json`](../verification/quint/traces/warehouse_scenario.itf.json) (25 states) structurally after stripping volatile `#meta.timestamp` / `#meta.description`.
- **`test/quint-conformance.test.ts` Vitest replay:** **2/2 trace suites passed in 17ms**, replaying **44 total transitions** (`20` randomized MBT steps + `24` scenario steps) against live `WarehouseStore` on `TestClock` with zero state or error mismatches.

---

## 3. Shared Bug Fix & Negative Controls Verified

### 3.1 `WarehouseStore` Multi-Operator TOCTOU & Representation Invariants

Prior to this fix, `WarehouseStore.ts` performed `Ref.get` checks followed by separate `Ref.update`/`Ref.modify` writes, left `station` / `blockReason` unvalidated on `unblockCart` / `releaseCart` / `dispatchCartStep`, and omitted `Blocked` / `InUse` guards in `preflightReleaseCart`, `releaseCart`, and `dispatchCartStep`:

- **Inv 1 (`cartRepresentationInv`):** `cart.status !== "Blocked" ==> cart.blockReason === null`
- **Inv 2 (`cartRepresentationInv`):** `cart.status !== "InUse" ==> cart.station === null`
- **Inv 3 (`noDispatchedWhileBlockedOrInUse`):** Neither `releaseCart` nor `dispatchCartStep` can succeed when `cart.status === "InUse"` or `cart.status === "Blocked"`, and rejected `dispatchCartStep` calls consume zero `BATCH-*` sequence numbers (`batchMonotonicity`).

### 3.2 Negative Controls in Quint & Vitest

1. **`unguardedDispatchCounterexampleTest` (`warehouse_workflow.qnt`):** Models the pre-fix unguarded `"erp"` dispatch step (`buggyUnguardedDispatchErp`) running after a second operator blocks `cart-101`. Quint directly exhibits the violating state (`status == Dispatched` while `blockReason == ReasonDamage`), falsifying both `cartRepresentationInv` and `noDispatchedWhileBlockedOrInUse`.
2. **`unguardedHydrationFlashCounterexampleTest` (`ssr_hydration_query.qnt`):** Models hydrating without awaiting `preloadRoute` (`buggyHydrateWithoutPreload`), falsifying `zeroFlashHydrationInv` (`fallbackFlashed == true` and `adoptedServerDom == false`).
3. **Vitest regressions ([`test/warehouse.test.ts`](../test/warehouse.test.ts)):** Proves both at the `WarehouseStore` API level and through a hydrated DOM + concurrent `RpcClient` `blockCart` race that mid-stream `DispatchCartBatch` aborts cleanly with `"Cart CART-101 is blocked"`, preserves `status: "Blocked"` and `blockReason: "damage"`, and allocates zero `BATCH-*` IDs.

---

## 4. Direct Comparison: Quint + ITF vs Raw TLA+ vs Lean 4

| Dimension                                        | Quint (`@informalsystems/quint`) + ITF                                                                                                                                                                                                                                              | Raw TLA+ (TLC / Apalache)                                                                                                                                                               | Lean 4                                                                                                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Syntax & Type System for TS/Effect Devs**      | Strong structural & algebraic types (`type CartStatus = Free \| ...`, `match`, `{ ...rec, k: v }`, static effect system `Pure` / `Read` / `Update`). Immediately familiar to TypeScript + `Schema` developers.                                                                      | Untyped set theory in ASCII-math (`EXCEPT ![k] = ...`, `UNCHANGED <<...>>`, primed variables everywhere). Steep syntax jump for web/TS teams; errors often surface only at TLC runtime. | Dependent type theory + tactics (`theorem`, `simp`, `omega`, `Decidable`). Expressive for pure math, verbose for stateful UI + concurrency boilerplate.               |
| **Toolchain & CI Setup**                         | **Zero JVM / zero external toolchain:** `pnpm add -D @informalsystems/quint` runs completely inside Node (`--backend=typescript`, `14.7s` in CI).                                                                                                                                   | Requires Java JDK + `tla2tools.jar` (TLC) or Apalache/Z3 download & caching in CI.                                                                                                      | Requires `elan` + Lean toolchain version pinning + compiling Lake dependencies.                                                                                       |
| **Verification Guarantee**                       | **Bounded randomized simulation** (`quint run`, 1,000x20 traces here) + deterministic scenario/negative tests (`quint test`). Can escalate to symbolic bounded model checking (`quint verify` via Apalache) without rewriting the spec.                                             | **Exhaustive finite-state BFS** (TLC) or symbolic SMT BMC (Apalache). Finds rare deep interleavings that random sampling might miss if the state space stays bounded.                   | **Unbounded deductive proof** across all reachable states and parameters (`forall n`, arbitrary trace lengths) — strongest assurance, highest proof engineering cost. |
| **Quint Effect Checker Friction**                | Noticeable upfront discipline: every arm of `match`/`if` in an `action` must update the identical variable set, which nudged the specs into a clean pure reducer (`WorldSnapshot -> TransitionResult`) + single `commitTransition` helper — making the spec read like MVU `update`. | More permissive per disjunct (`/\ x' = ... /\ UNCHANGED <<y, z>>`), though easy to forget an `UNCHANGED` variable.                                                                      | Pure functional `step` relations don't suffer from action-effect unification, but termination/proof obligations replace effect-checker errors.                        |
| **Implementation Refinement (`WarehouseStore`)** | **First-class via ITF + `Effect/Schema`:** `--mbt` + `--out-itf` emits standardized JSON (`#bigint`, `#map`, variant `{ tag, value }`, `mbt::actionTaken`) replayed directly in `@effect/vitest` in `17ms`. Drift between spec and `WarehouseStore` fails CI immediately.           | TLC exports human-readable trace text or custom JSON flags (`-dumpTrace json`), requiring ad-hoc parsers to map untyped TLA values back into TypeScript.                                | Requires FFI/code extraction or bespoke JSON test vector export; idiomatic Effect `Ref`/RPC services cannot be extracted automatically.                               |
| **Counterexample UX**                            | Pretty-printed typed state diffs (`[State 0] ... [State N]`), reproducible with a single `--seed=0x...` CLI flag.                                                                                                                                                                   | Full state trace printed; readable once learned, though nested records/functions are noisier without types.                                                                             | Type-checker goals / tactic failures during proof authoring rather than runtime counterexamples (`#eval` / `Plausible` optional).                                     |

---

## 5. Practical Recommendation

- **Where Quint + ITF shines in this repo:** Keeping domain/state-machine specs directly alongside `src/` in `pnpm` with zero extra runtime dependencies, using Quint's algebraic types to mirror `Schema.TaggedStruct` / `Schema.Literals`, and binding specs to real Effect services via **ITF trace conformance tests** (`test/quint-conformance.test.ts`). The ITF bridge prevents formal models from rotting into unmaintained documentation.
- **Limitation observed:** Because `quint run --backend=typescript` is a randomized simulator rather than an exhaustive model checker, deep narrow multi-step paths (such as 4 uninterrupted consecutive `dispatchStep` calls amidst random `historyRestore`/`cancelDispatch` actions) appeared rarely in pure uniform simulation (`0/200` unguided 25-step random traces reached `nextBatch >= 2`). Pairing `quint run` exploration traces (`warehouse_trace.itf.json`) with targeted `quint test` scenario traces (`conformanceScenarioTest` -> `warehouse_scenario.itf.json`) — or enabling `quint verify` (Apalache) in an optional heavyweight CI job — cleanly covers both broad fuzzing and deep multi-step sequences.
