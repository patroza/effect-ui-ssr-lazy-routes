# Verification Evaluation: Effect-Native `Arbitrary` PBT + Bounded TS BFS Model Checker

Evaluation spike on `origin/main` (`patroza/effect-ui-ssr-lazy-routes`) testing built-in Effect 4 `Arbitrary` (`effect/Arbitrary` + `@effect/vitest`) and a pure-TypeScript bounded BFS state-space explorer directly against real production modules—with **zero production edits** and **zero new dependencies**.

## Footprint & Metrics

| Metric                                     | Value                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New dependencies added                     | **0** (`package.json` & `pnpm-lock.yaml` untouched; uses `effect@4.1.7` + `@effect/vitest@4.1.7`)                                                      |
| Production files modified                  | **0** (`src/` completely untouched)                                                                                                                    |
| Test LoC added                             | **1,028 lines** across 2 files (`539` in `test/verify-domain-properties.test.ts`, `489` in `test/verify-warehouse-model.test.ts`)                      |
| Test runtime (`vp test run` on both files) | **~160 ms** total test execution (`82 ms` domain properties + `78 ms` warehouse/order stateful model + BFS)                                            |
| Determinism                                | **100% deterministic** (explicit `seed` on every `it.prop`, `it.effect.prop`, and `Arbitrary.checkEffect`; fixed action alphabet & FIFO queue for BFS) |

## What Was Verified

### 1. Pure & State-Machine Domain Properties (`test/verify-domain-properties.test.ts`)

- **`SchemaForm.make`**:
  - `moveArrayItem(from, to)` followed by `moveArrayItem(to, from)` is an exact identity on `values`, `edited` (modulo `"items"` sentinel), `touched`, and `serverErrors` keys.
  - `removeArrayItem(idx)` drops index `idx`, shifts `> idx` by `-1`, preserves `< idx` and non-array keys, and leaves zero out-of-bounds keys.
  - `rebase` and `reset` always clear `isDirty` (`false`) and are idempotent.
- **`Order.calculateOrderTotals`**:
  - Non-negativity of `subtotalCents`, `discountCents`, `expeditedFeeCents`, `totalCents`.
  - Discount clamping (`< 0` matches `0`, `> 100` matches `100`, `0 <= discountCents <= subtotalCents`).
  - Exact arithmetic identity `totalCents === subtotalCents - discountCents + expeditedFeeCents`.
  - Exact `+2500` cents expedited fee delta.
  - Monotonicity of `subtotalCents`, `discountCents`, and `totalCents` when appending any valid positive line item.
- **`CommandFlow.makeCommandFlow`**:
  - `restore` idempotence (`restore(restore(s))` deep-equals `restore(s)`).
  - Post-`restore` is never `Running`, and never `Prompting` unless `preservePromptOnRestore: true`.
  - `attempt >= 1` monotonically increments on `start` and preserves/clamps on `failed` across arbitrary transition traces.
- **`QueryResult.read`**:
  - Exhaustive, mutually exclusive partition across all `AsyncResult` constructors (`Initial`, `Success`, `Failure` with/without `previousSuccess`) preserving `waiting`, `data`, and `refreshFailure`/`cause`.

### 2. Stateful Model Invariants & Real Bug Witnesses (`test/verify-warehouse-model.test.ts`)

#### Holding Invariants (Verified Passing)

- **`OrderStore.submitOrder`**:
  - Random sequential `Submit` / `Check` traces and concurrent `Effect.forEach(..., { concurrency: "unbounded" })` races on duplicate `projectCode`s allow at most 1 winner per `projectCode`, never accept `"taken-code"` / `"race-conflict"` / `"server-error"`, and issue strictly unique, contiguous, monotonic `ORD-XXXX` IDs.
- **`WarehouseStore` safe single-operator flows**:
  - `InUse` cart (`cart-204`) always rejects `preflightReleaseCart`, `releaseCart`, and `preflightDispatchCart`.
  - Completed dispatch flows issue strictly unique, monotonic `BATCH-XXXX` IDs.

#### Real Counterexamples Caught on `origin/main`

Both `Arbitrary.checkEffect` (asserting `result._tag === "Falsified"`) and the deterministic bounded BFS explorer (`maxDepth = 3`) independently caught two real state-integrity bugs in `src/server/services/WarehouseStore.ts`:

1. **Blocked cart released into `Free` with stale `blockReason`** (`releaseCart` checks `cart.status === "InUse"` but does not guard `"Blocked"` or clear `blockReason`/`blockNote`):
   - `Arbitrary.checkEffect` shrunk witness on `cart-309`: `[{ _tag: "Release" }]` (length 1, found & shrunk in **2 ms**).
   - Bounded BFS minimal witness on `cart-309`: `[{ _tag: "Release" }]` (length 1).
   - Bounded BFS minimal witness on `cart-101`: `[{ _tag: "Block", reason: "maintenance" }, { _tag: "Release" }]` (length 2).
   - Resulting inconsistent state: `status === "Free"` with `blockReason === "maintenance"`.

2. **TOCTOU dispatch bypass on `Blocked` cart** (`preflightDispatchCart` rejects `"Blocked"`, but `dispatchCartStep("erp")` never re-checks `cart.status`, transitioning a blocked cart straight to `"Dispatched"` with stale `blockReason`):
   - `Arbitrary.checkEffect` shrunk witness on `cart-101`: `["PreflightDispatch", "Block", "DispatchErp"]` (length 3, found & shrunk in **7 ms**).
   - Bounded BFS minimal witness on `cart-101`: `[{ _tag: "PreflightDispatch" }, { _tag: "Block", reason: "maintenance" }, { _tag: "DispatchErp" }]` (length 3, exhaustive exploration in **8 ms**).
   - Resulting inconsistent state: `status === "Dispatched"` with `blockReason === "maintenance"`.

## Pros & Cons

### Pros

- **Zero dependency & zero toolchain friction**: Ships inside `effect` + `@effect/vitest`, runs natively under `vp test run`, typechecks with `effect-tsgo`, and respects bundle isolation with zero extra packages or build steps.
- **Direct execution against real production code**: No separate TLA+/Quint spec to keep in sync—tests execute directly against `WarehouseStore.layer`, `OrderStore.layer`, `SchemaForm.make`, `CommandFlow.makeCommandFlow`, `Order.calculateOrderTotals`, and `QueryResult.read`.
- **Schema-first generation + shrinking**: Reuses existing Effect `Schema` definitions (`Warehouse.BlockReason`, `DefaultFlow.State`, bounded `Schema.Int`) via `Arbitrary.schema(...)`, and `Arbitrary.array` shrinks failing action traces down to minimal 1–3 step reproducers automatically.
- **Native Effect concurrency & isolation**: `it.effect.prop` and `Arbitrary.checkEffect` compose directly with `Effect.provide(Store.layer)` per evaluation and `Effect.forEach(..., { concurrency: "unbounded" })` for race testing.
- **Fast enough for every commit**: Both files combined run in ~160 ms, making them viable as default CI checks rather than nightly-only jobs.
- **Complementary BFS guarantees**: Where random PBT scales to large input domains (`SchemaForm`, `Order.calculateOrderTotals`, concurrent `OrderStore` batches), a ~70-line bounded BFS explorer guarantees exhaustive discovery of shortest counterexamples (`length <= 3`) for small finite state machines like single-cart lifecycles.

### Cons & Limitations

- **Unstable API surface**: `effect/Arbitrary` is marked `@stability unstable` in Effect 4.1.7 and has a smaller primitive set than `fast-check` (no `Arbitrary.oneOf` or `Arbitrary.int`; you express unions and bounded ints via `Schema.Union` / `Schema.Int.pipe(Schema.check(Schema.isBetween(...)))`).
- **Manual state abstraction for BFS**: State-space deduplication in the pure-TS BFS explorer requires hand-written canonical state keys (`canonicalCartStateKey`) and a bounded action alphabet; multi-cart or multi-actor interleavings can still face state explosion without symmetry reduction.
- **Single-threaded JS concurrency model**: `Effect.forEach(..., { concurrency: "unbounded" })` exercises Effect fiber interleavings around `Ref.modify` / `Effect` suspension points, but does not model arbitrary cross-process database races or network partitions unless explicitly simulated.
- **No temporal/liveness solver**: Unlike dedicated model checkers (TLA+/TLC, Quint), bounded BFS and PBT check safety invariants over finite depths rather than proving unbounded liveness/fairness properties.
