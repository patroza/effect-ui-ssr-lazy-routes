---
name: formal-verification
description: 'Model-check cross-boundary protocols with TLA+ and everystate (no Java needed) and verify real TypeScript traces with everystate conform. Use for multi-actor races, retries, optimistic cache rollback, streaming cancellation, session recovery, SSR/hydration handoffs, or when asked to "model-check this", "prove this invariant", or "check trace conformance".'
---

# Formal Verification with TLA+ & `everystate`

Property tests and bounded BFS (`test/formal-*.test.ts`) verify Effect code directly inside one boundary (such as `WarehouseCartMachine`, `SchemaForm`, `AppRoute`, and single-component MVU via `Story`). TLA+ and `everystate` complement them at **cross-boundary protocols** — multi-operator store interleavings and the multi-actor SSR → Preload Gate → Hydration → `QueryResult` lifecycle — and bridge spec-to-code via `everystate conform`.

## Repo Commands & Layout

- **Specs & traces:** [`verification/tla/`](../../../verification/tla/)
  - `WarehouseWorkflow.tla` (`WarehouseWorkflow.cfg`, negative control `WarehouseWorkflowBuggy.cfg`)
  - `SsrHydrationQuery.tla` (`SsrHydrationQuery.cfg`)
  - Committed JSONL traces under `verification/tla/traces/`
- **CLI runner:** `pnpm verify:everystate` (`node scripts/verify-everystate.ts`), included in `pnpm check`
- **In-process Vitest conformance (`@effect/vitest` + WASM):** `test/everystate-conform.test.ts` (part of `pnpm test`)

```sh
pnpm exec everystate -workers auto -lncheck final verification/tla/WarehouseWorkflow.tla
pnpm exec everystate -workers auto -lncheck final -json -config verification/tla/WarehouseWorkflowBuggy.cfg verification/tla/WarehouseWorkflow.tla
pnpm exec everystate conform -json -trace verification/tla/traces/warehouse-real-run.jsonl verification/tla/WarehouseWorkflow.tla
pnpm verify:everystate
```

| Exit          | Meaning                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| `0`           | Exhaustive check ok / trace conforms                                           |
| `10`          | An `ASSUME` is false                                                           |
| `11`          | Deadlock (a state with no next step)                                           |
| `12`          | Safety `INVARIANT` violated                                                    |
| `13`          | Temporal `PROPERTY` violated                                                   |
| `20`          | `conform` mismatch: trace took a step or produced values forbidden by the spec |
| `21` / `22`   | Malformed trace / state-candidate cap reached                                  |
| `150` / `151` | Parse error in `.tla` / `.cfg`                                                 |

## Modeling Workflow

1. **Pick the promise:** State the cross-actor guarantee concisely (e.g., "concurrent `Blocked` or `InUse` carts never commit `Dispatched` or consume `BATCH-*` IDs", "preloaded SSR hydration never flashes fallback or drops `previousSuccess`").
2. **Model indivisible steps, not lines of code:** Each non-atomic boundary (`Ref.modify`, RPC boundary, `preloadRoute` await, `hydrateEffect`) is its own TLA+ action so interleavings expose TOCTOU races. Comment each action with the TS function it corresponds to.
3. **Keep finite bounds & parenthesize TLC 2.19 precedence edges:** Keep operator counts, retry limits, and step counters finite in `.cfg` so both safety and `<>[]` temporal liveness remain decidable. Note `everystate` follows TLC `2026-11-06` (`d8fb231`) precedence where `SUBSET`, `UNION`, and `DOMAIN` bind more loosely than in older TLC 2.19 — always parenthesize expressions like `(UNION S) \cup T`.
4. **Always keep a failing negative control:** Maintain a broken `.cfg` (e.g., `WarehouseWorkflowBuggy.cfg` with `EnforceAtomicDispatchGuard = FALSE`) or synthetic mismatch trace so a check that stops failing is immediately caught.
5. **Do not weaken specs to mask code drift:** If `everystate conform` rejects a real trace, inspect whether the TypeScript code or the TLA+ abstraction drifted (as with `WarehouseState.ts` retaining `blockDialog` / `releaseAlert` beneath `sessionPrompt` when `DeclineSessionRefresh` fires).

## Checking Real TypeScript Code (`everystate conform`)

Use `import { check, conform, type Observation } from "everystate"` directly inside `@effect/vitest` tests (`test/everystate-conform.test.ts`), or write JSON Lines (`{ action, params, state }`) for CLI checks.

### Repo-Specific Rules for `conform()`

- **JSON `null` matches NO TLA+ value:** Always project nullable TS fields (`cart.blockReason`, `cart.station`, `redirectLocation`, `ssrData`, `clientPrevSuccess`) to explicit TLA+ sentinel strings (`"none"` / `"None"` matching `TypeOK`), or omit unconstrained variables from `state`.
- **Single-threaded WASM & stack limits:** WASM `check()` and `conform()` run single-threaded in-process (ideal for Vitest `conform()` and quick parity checks). Use the native binary via `scripts/verify-everystate.ts` (`-workers auto`) for full multi-core checking in `pnpm verify:everystate`, or `checkAsync()` from JS if recursion depth ever overflows the default stack.
- **Partial trace matching (`-hidden N` / `{ hidden: N }`):** When logging only server commits (`ResolveReleaseOk`, `ResolveBlockOk`) and omitting intermediate UI dialog/preflight transitions, pass `hidden: N` (for example `hidden: 3`) — and pair with a tighter negative control (`hidden: 0` or `hidden: 2`) so silent step skipping never weakens coverage unintentionally.
- **Remember finite-trace limits:** `conform` checks observed transitions, invariants (`12`), and initial/action `[][A]_v` predicates (`13`), while `<>[]` temporal liveness is verified exhaustively by `check` rather than on finite trace logs. Keep both `check` and `conform` together inside `pnpm verify:everystate`.
