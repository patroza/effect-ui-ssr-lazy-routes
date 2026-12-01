# Verification Evaluation: TLA+ / TLC for the Warehouse Protocol

## Summary

This spike evaluates **TLA+ / TLC** as a formal verification layer for the Warehouse client-server protocol (`src/server/services/WarehouseStore.ts`, `src/warehouse/WarehouseState.ts`, and `src/workflow/CommandFlow.ts`) without modifying production code or adding npm dependencies.

The specification (`specs/tla/WarehouseProtocol.tla`) models two carts (`c1`, `c2`), cart lifecycle statuses (`Free`, `InUse`, `Blocked`, `Dispatched`), block reasons, monotonic batch IDs (`MaxBatch = 3`), all four client modals (`blockDialog`, `releaseAlert`, `dispatchModal`, `sessionPrompt`), MVU `flow` states, in-flight `preflightDispatch` and 4-step `DispatchCartBatch` streaming, simulated session expiry, and `HistoryRestore`. A single `CONSTANT StrictGuards` boolean switches between the current `origin/main` behavior (`FALSE`) and the hardened protocol (`TRUE`).

## What TLC Verifies

### Hardened protocol (`WarehouseProtocol_Fixed.cfg`, `StrictGuards = TRUE`)

- **Exhaustive state space:** `110,801` states generated, `13,640` distinct states, search depth `27`, **0 deadlocks**, **0 violations**, completing in **< 1 second** under `tla2tools.jar` v1.7.4.
- **Safety invariants:**
  - `TypeOK` — all state variables stay within their modeled domains.
  - `CartStatusConsistency` — `status[c] = "Blocked" <=> blockReason[c] # "None"` and dispatched carts always have `lastBatch[c] > 0`.
  - `NoDispatchOfBlockedCart` — a blocked cart can never be dispatched, even under concurrent server-side blocking mid-dispatch.
  - `ModalExclusivity` — at most one of `blockDialog`, `releaseAlert`, `dispatchModal`, or `sessionPrompt` is open at any time.
  - `NoStuckRunningAfterRestore` — `HistoryRestore` always clears `flow = "Running"` and all in-flight dispatch/preflight state.
  - `BatchIdsMonotonic` — `nextBatch` is strictly greater than every cart's `lastBatch` and bounded within `1..MaxBatch`.
- **Temporal liveness:**
  - `EventuallySettles == (flow = "Running") ~> (flow # "Running")` verified exhaustively under weak fairness `WF_vars(AdvanceDispatchStep)`.

### Real bugs reproduced on `origin/main` (`WarehouseProtocol_CurrentMain.cfg`, `StrictGuards = FALSE`)

TLC immediately discovers real protocol defects present in `origin/main`:

1. **`CartStatusConsistency` (4-state counterexample):** `WarehouseStore.releaseCart` only rejects `status === "InUse"` and transitions `status` to `"Free"` without rejecting `"Blocked"` carts or clearing `blockReason`, leaving a `"Free"` cart with `blockReason = "Maintenance"`.
2. **`NoDispatchOfBlockedCart` (TOCTOU race):** `preflightDispatchCart` rejects `"Blocked"` carts, but `dispatchCartStep` never re-checks `cart.status` before committing `step === "erp"`. If another operator blocks a cart after preflight (or mid-stream), `dispatchCartStep` commits `status = "Dispatched"` on a blocked cart while leaving `blockReason` intact.
3. **`ModalExclusivity` (overlapping dialogs):** `WarehouseState` opens `blockDialog`, `releaseAlert`, and `dispatchModal` without checking or closing other open modals, and `FailedAction(SessionExpiredError)` opens `sessionPrompt` while explicitly keeping `blockDialog` / `releaseAlert` mounted.

## Trade-offs & Recommendation

| Aspect                                | Assessment                                                                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Exhaustive concurrency & liveness** | **High value.** TLC explores every interleaving (including TOCTOU races between preflight, concurrent server mutations, session expiry, and history restore) and verifies temporal liveness (`~>`) in < 1s.                             |
| **Spec-code drift**                   | **Primary risk.** TLA+ does not execute TypeScript directly; keeping `WarehouseProtocol.tla` aligned with `WarehouseStore.ts` and `WarehouseState.ts` requires discipline (or pairing with runtime property tests / trace validation).  |
| **Toolchain & CI overhead**           | **Moderate.** Requires Java 21 (Temurin) + `tla2tools.jar` (~14 MB, cached in CI). Kept out of `pnpm check` so local JS/TS contributors without a JVM stay unblocked, while running in parallel as the `verify-tla` GitHub Actions job. |
| **Zero npm footprint**                | **Clean.** No changes to `pnpm-lock.yaml` or `src/`; `scripts/verify-tla.mjs` uses only Node built-ins.                                                                                                                                 |

### Verdict

TLA+ / TLC is well-suited as a **targeted, parallel CI check** for high-value stateful client-server protocols (multi-step workflows, optimistic/concurrent mutations, modal/restore invariants, and liveness). It shines when designing or hardening a protocol, and pairs best with Vitest integration tests that lock the TypeScript implementation to the verified guards.
