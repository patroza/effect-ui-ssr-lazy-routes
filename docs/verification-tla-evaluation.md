# Evaluation Report: TLA+ & TLC Formal Verification (PR 1 of 4)

## 1. Executive Summary

This evaluation models and exhaustively checks the two highest-concurrency and cross-boundary invariants in `effect-ui-ssr-lazy-routes` using **TLA+ / TLC v2.19** (`tla2tools.jar` `v1.7.4`, SHA-256 verified on every run):

1. **`WarehouseWorkflow.tla`**: Two concurrent operators (`op1`, `op2`) plus an external packstation driving `WarehouseStore`, `WarehouseConsole` (`WarehouseState.ts`), `CommandFlow.ts`, optimistic cache updates (`UnblockCart`), 4-step streaming `DispatchCartBatch` + `Command.interrupt`, `SessionExpiredError -> RefreshSession -> Replay` under `Command.withParentSpan`, and browser history `restore`.
2. **`SsrHydrationQuery.tla`**: The full server-to-browser lifecycle (`renderPageEffect` in `src/server/render.ts` -> HTTP status extraction in `src/lib/status.ts` -> `boot` preload gate in `src/browser/bootstrap.ts` -> `QueryResult.read` in `src/design/queryResult.ts` across background client refreshes).

**Real Bug Caught & Fixed (`src/server/services/WarehouseStore.ts`):**

- Modeling multi-operator interleavings uncovered a genuine TOCTOU and state-representation bug in `WarehouseStore.ts`: `preflightDispatchCart` checked `cart.status`, while `dispatchCartStep` only read a stale snapshot via `Ref.get`, never re-verified `cart.status` inside `Ref.modify`, left `station` and `blockReason` un-cleared when setting `status: "Dispatched"`, and `releaseCart` / `preflightReleaseCart` / `unblockCart` similarly checked state outside atomic `Ref.modify` transitions (and failed to reject `"Blocked"` carts in `releaseCart`).
- We fixed all five operations in `src/server/services/WarehouseStore.ts` to validate and transition state atomically inside `Ref.modify` and added deterministic `@effect/vitest` regression tests in `test/warehouse.test.ts`.
- Keeping the pre-fix behavior toggleable via `CONSTANT EnforceAtomicDispatchGuard` (`WarehouseWorkflowBuggy.cfg`) provides an automated negative-control check in `pnpm verify:tla`.

---

## 2. Observed TLC Verification Results

Command: `pnpm verify:tla` (`node scripts/verify-tla.ts`, running `tlc2.TLC -workers auto -cleanup` via `nix shell nixpkgs#jdk21_headless` locally and Temurin JDK 21 in GitHub Actions):

| Suite / Config                                                            | `EnforceAtomicDispatchGuard` | Outcome                                         | States Generated | Distinct States | Graph Depth | Runtime |
| ------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------- | ---------------: | --------------: | ----------: | ------: |
| `WarehouseWorkflow.tla` / `WarehouseWorkflow.cfg`                         | `TRUE`                       | **PASSED (0 errors)**                           |          116,812 |          26,607 |          23 |   1.77s |
| `SsrHydrationQuery.tla` / `SsrHydrationQuery.cfg`                         | `n/a`                        | **PASSED (0 errors)**                           |            1,240 |             654 |          10 |   0.87s |
| `WarehouseWorkflow.tla` / `WarehouseWorkflowBuggy.cfg` (negative control) | `FALSE`                      | **REJECTED (`CartRepresentationInv` violated)** |           20,612 |           6,978 |          12 |   1.05s |

Total end-to-end verification runtime (warm `.cache/tla/tla2tools-1.7.4.jar`, SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`): **3.70s**.

---

## 3. Invariants & Temporal Properties Checked

### 3.1 `WarehouseWorkflow.tla`

- **`TypeOK`**: Domain bounds on shared `WarehouseStore` fields (`cartStatus`, `cartBlockReason`, `cartStation`, `nextBatch`, `cartLastBatch`) and per-operator `WarehouseConsole` / `CommandFlow` state.
- **`CartRepresentationInv`**: `(cartStatus = "Blocked") <=> (cartBlockReason # "none")` and `(cartStatus = "InUse") <=> (cartStation # "none")`.
- **`NoDispatchedWhileBlockedOrInUse`**: `lastCommitPreStatus \notin {"Blocked", "InUse"}` and `(cartStatus = "Dispatched") => (cartBlockReason = "none" /\ cartStation = "none")`.
- **`BatchMonotonicity`**: `nextBatch >= prevNextBatch` and `cartLastBatch` advances strictly in lockstep with `nextBatch`.
- **`NoRunningAfterRestore`**: Browser history `restore` clears `flowTag # "Running"`, `phase = "None"`, and `cacheView = "Synced"`; `flowTag = "Running"` iff `phase \in RunningPhases`.
- **`OptimisticCacheConverges`**: `cacheView[op] = "OptimisticFree"` can only exist while `UnblockCart` is actively running (`phase[op] = "Unblocking"`), rolling back to `"Synced"` on conflict, session expiry, or restore.
- **`UnifiedTraceParenting`**: `originTrace` is retained across `ReleaseDialog` / `DispatchDialog` / `SessionPrompt` while `activeTrace = "none"` during human think-time, and follow-up / replayed commands re-attach `activeTrace = originTrace`.
- **`EventualCommandConvergence`** (`<>[]`, under `WF_vars(FairStep)`): All operators eventually settle out of `Running`/`Prompting` back to `Idle`/`Succeeded`/`Failed` with `"Synced"` query cache.

### 3.2 `SsrHydrationQuery.tla`

- **`ZeroFlashWhenPreloaded`**: When `boot` runs `Pages.preloadRoute` + `I18n.preloadLocale` before `HtmlHydrate.hydrateEffect` on valid `#state`, `fallbackFlashed = FALSE`, `domAdopted = TRUE`, and `hydrationRefetches = 0`.
- **`Http503IffUnrecoveredInitialFailure`**: `httpStatus = 503` holds if and only if the initial SSR query failed with `ssrPrevSuccess = "none"`.
- **`ReadyNeverDropsPreviousSuccess`**: Once a query succeeds (`everHadSuccess = TRUE`), `QueryResult.read` stays `"Ready"` with non-empty `data`, exposing `refreshErrorBanner` instead of reverting to `"Failure"` when a client refresh fails.
- **`RedirectCanonicalIdempotence`**: `301`/`302` redirects target only safe canonical non-redirecting URLs (`redirectHops <= 1`).
- **`EventualLifecycleSettle`** (`<>[]`, under `WF_vars(FairLifecycleStep)`): Every request settles to `BadRequest` or `Page` with finished browser boot and non-waiting query state.

---

## 4. Negative-Control Counterexample (`WarehouseWorkflowBuggy.cfg`)

With `EnforceAtomicDispatchGuard = FALSE` (modeling the pre-fix `WarehouseStore.ts`), TLC immediately finds a **9-step counterexample** where an operator passes dispatch preflight on a `"Free"` cart, another actor (`StationCheckout`) checks out the cart into `"InUse"` (`cartStation = "PackB"`), and the unguarded `DispatchStep` still commits step 4 (`"erp"`):

```text
State 1 (<Initial predicate>): cartStatus = "Free", cartStation = "none", nextBatch = 1
State 2 (StartPreflightDispatch("op1")): op1.phase = "PreflightDispatch"
State 3 (ResolvePreflightDispatchOk("op1")): op1.phase = "DispatchDialog"
State 4 (StationCheckout): cartStatus = "InUse", cartStation = "PackB", stationUsed = TRUE
State 5..8 (ConfirmDispatch .. DispatchStep("op1")): op1 advances streamStep 1 -> 4 while cart is InUse
State 9 (DispatchStep("op1")):
  cartStatus = "Dispatched", cartStation = "PackB", lastCommitPreStatus = "InUse",
  cartLastBatch = 1, nextBatch = 2
  -> Error: Invariant CartRepresentationInv is violated.
     (Also violates NoDispatchedWhileBlockedOrInUse: dispatched from InUse with PackB still attached)
```

TLC finds this interleaving automatically in ~1s without having to guess the exact race window in a unit test.

---

## 5. Model-to-Implementation Mapping

| Formal Artifact                                                     | Codebase Counterpart                                                                                                                     |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `WarehouseWorkflow.tla` (`storeVars`, `DispatchStep`, `Resolve*`)   | [`src/server/services/WarehouseStore.ts`](../src/server/services/WarehouseStore.ts) (`Ref.modify` atomic transitions)                    |
| `WarehouseWorkflow.tla` (`flowTag`, `phase`, `HistoryRestore`)      | [`src/warehouse/WarehouseState.ts`](../src/warehouse/WarehouseState.ts), [`src/workflow/CommandFlow.ts`](../src/workflow/CommandFlow.ts) |
| `WarehouseWorkflow.tla` (`cacheView`, `originTrace`, `activeTrace`) | [`src/warehouse/commands/WarehouseCommands.ts`](../src/warehouse/commands/WarehouseCommands.ts) (`optimistic`), `Command.withParentSpan` |
| `SsrHydrationQuery.tla` (SSR outcome & status)                      | [`src/server/render.ts`](../src/server/render.ts), [`src/lib/status.ts`](../src/lib/status.ts)                                           |
| `SsrHydrationQuery.tla` (Preload gate & `QueryResult.read`)         | [`src/browser/bootstrap.ts`](../src/browser/bootstrap.ts), [`src/design/queryResult.ts`](../src/design/queryResult.ts)                   |

---

## 6. Authoring Experience, Pros & Cons

**Strengths observed:**

- **Exhaustive interleaving discovery:** Modeling two operators + packstation checkout immediately surfaced both the multi-step `dispatchCartStep` TOCTOU window and the `Dispatched` / `Free` stale-metadata representation leak that sequential Vitest DOM tests had not tripped.
- **Temporal liveness + zero bundle impact:** Checking `<>[]` convergence across human pauses, session expiry replays, and `HistoryRestore` took <2.5s and added 0 bytes to `dist/client/` or `dist/server/`.
- **Automated negative control:** Keeping `WarehouseWorkflowBuggy.cfg` in `pnpm verify:tla` proves the safety net actually rejects a broken store implementation.

**Trade-offs & friction:**

- **Manual spec-to-code gap:** TLA+ checks the mathematical model rather than TypeScript directly; keeping invariants coupled to implementation requires pairing TLC specs with concrete `@effect/vitest` regression tests (`test/warehouse.test.ts`).
- **State-space & fairness discipline:** Checking `<>[]` properties in TLC is incompatible with `SYMMETRY` sets and requires explicit monotonic exploration bounds (turning the non-quiescent transition graph into a finite DAG) plus explicit `UNCHANGED` tuples on 20+ variables.
- **Toolchain requirement:** Running TLC requires JDK 21+ (`actions/setup-java` in CI, `nix shell nixpkgs#jdk21_headless` fallback locally) and caching `tla2tools.jar` v1.7.4.
