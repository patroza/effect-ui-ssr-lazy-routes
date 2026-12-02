# TLA+ Model Checking & Real-Code Trace Conformance (`everystate`)

This repository pairs **in-repo Effect verification** ([test/formal-properties.test.ts](../test/formal-properties.test.ts), [test/formal-state-explorer.test.ts](../test/formal-state-explorer.test.ts), [test/formal-warehouse-mbt.test.ts](../test/formal-warehouse-mbt.test.ts), and [WarehouseCartMachine.ts](../src/server/services/WarehouseCartMachine.ts)) with **zero-JVM TLA+ model checking and real-code trace conformance** powered by [`everystate`](https://github.com/mattzcarey/everystate).

---

## Why Both Layers Exist

| Concern                 | Effect PBT + BFS + `WarehouseCartMachine`                                                                                             | TLA+ (`verification/tla/`) + `everystate conform`                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scope**               | Single-boundary algebraic invariants, unbounded inputs (`SchemaForm`, URLs/routes), and single-component MVU via `@effect/ui` `Story` | **Cross-boundary multi-actor protocols** (2 concurrent warehouse operators + external packstation + client MVU/dialogs; SSR HTTP -> preload gate -> hydration -> `QueryResult`)  |
| **Temporal guarantees** | Safety invariants + bounded replay                                                                                                    | Exhaustive state-space search **plus** full `<>[]` temporal liveness under weak fairness (`WF_vars`)                                                                             |
| **Spec-to-code link**   | Direct execution against TypeScript                                                                                                   | **`everystate conform`** replays real `Story` / `WarehouseStore` / `Render.renderPageEffect` / `QueryResult.read` observation logs against the TLA+ spec inside `@effect/vitest` |
| **CI runtime & deps**   | Zero extra deps (~1.7s inside `vp test run`)                                                                                          | Zero JVM (`~0.5s` native CLI + `~1.4s` WASM Vitest suite)                                                                                                                        |

---

## Specifications & Traces (`verification/tla/`)

### 1. [WarehouseWorkflow.tla](../verification/tla/WarehouseWorkflow.tla)

Models two concurrent operators (`"op1"`, `"op2"`), external packstation checkout (`"PackB"`), and [WarehouseStore.ts](../src/server/services/WarehouseStore.ts) / [WarehouseState.ts](../src/warehouse/WarehouseState.ts) / [CommandFlow.ts](../src/workflow/CommandFlow.ts):

- **Parameterization (`CONSTANT EnforceAtomicDispatchGuard`):**
  - [WarehouseWorkflow.cfg](../verification/tla/WarehouseWorkflow.cfg) (`TRUE`): exhaustively checks `135,533` states (`31,045` distinct, depth `23`) for `TypeOK`, `CartRepresentationInv`, `NoDispatchedWhileBlockedOrInUse`, `BatchMonotonicity`, `NoRunningAfterRestore`, `OptimisticCacheConverges`, `UnifiedTraceParenting`, and temporal liveness `EventualCommandConvergence`.
  - [WarehouseWorkflowBuggy.cfg](../verification/tla/WarehouseWorkflowBuggy.cfg) (`FALSE`): negative control proving an unguarded `DispatchStep` race breaks `CartRepresentationInv` in `9` steps (exit `12`).
- **Draft-preserving session recovery parity:** `DeclineSessionRefresh` keeps `BlockDialog` or `ReleaseDialog` mounted with `flowTag = "Prompting"` (while recording `lastFailedPhase`) and transitions to `flowTag = "Failed"` when the user cancels the underlying dialog, matching `RequestedCloseSessionPrompt` in [WarehouseState.ts](../src/warehouse/WarehouseState.ts).

### 2. [SsrHydrationQuery.tla](../verification/tla/SsrHydrationQuery.tla)

Models [render.ts](../src/server/render.ts), [bootstrap.ts](../src/browser/bootstrap.ts), and [queryResult.ts](../src/design/queryResult.ts):

- [SsrHydrationQuery.cfg](../verification/tla/SsrHydrationQuery.cfg): exhaustively checks `1,240` states (`654` distinct, depth `10`) for `TypeOK`, `ZeroFlashWhenPreloaded`, `Http503IffUnrecoveredInitialFailure`, `ReadyNeverDropsPreviousSuccess`, `RedirectCanonicalIdempotence`, and `EventualLifecycleSettle`.

### 3. Trace Conformance ([test/everystate-conform.test.ts](../test/everystate-conform.test.ts) & [scripts/verify-everystate.ts](../scripts/verify-everystate.ts))

- **Vitest (`pnpm test`):** Imports `check` and `conform` from `everystate` (WASM) directly inside `@effect/vitest` to check WASM parity with native TLC/everystate counts, real `WarehouseConsoleSpec` (`Story.start`) + `WarehouseStore` workflows (including `BlockDialog` session-expiry decline -> cancel/resubmit, mid-stream `Command.interrupt`, `HistoryRestore`, server-only `hidden: 3` partial logs, and `40` `Arbitrary`-sampled 2-operator schedules), live `Routes` / `Render.renderPageEffect` / `Helpers.ssrAt` / `QueryResult.read` runs, and negative-control rejection traces.
- **Native CLI (`pnpm verify:everystate`):** Runs inside `pnpm check` (after `vp run test`) to execute native multi-core checks (`-workers auto -lncheck final -json`) and validate the committed JSONL traces ([warehouse-real-run.jsonl](../verification/tla/traces/warehouse-real-run.jsonl), [ssr-hydration-real-run.jsonl](../verification/tla/traces/ssr-hydration-real-run.jsonl)) plus negative controls.

---

## Authoring Rules for `conform` Projections

1. **Map `null` to explicit TLA+ sentinels:** JSON `null` matches no TLA+ value. Project nullable TS fields (`blockReason`, `station`, `redirectLocation`, `ssrData`, `clientPrevSuccess`) to `"none"` / `"None"` matching `TypeOK`, or omit unconstrained fields.
2. **Respect finite-DAG liveness bounds:** `WarehouseWorkflow.tla` uses monotonic per-operator flags (`started`, `retried`, `expiredOnce`, `restoredOnce`) so `<>[]` liveness remains decidable; keep single traces to one workflow per operator (`"op1"`, `"op2"`).
3. **Keep negative controls:** Both `WarehouseWorkflowBuggy.cfg` (exit `12`) and synthetic illegal traces (exit `20` `mismatch` / exit `12` `invariant`) must stay failing in `scripts/verify-everystate.ts` and `test/everystate-conform.test.ts`.
