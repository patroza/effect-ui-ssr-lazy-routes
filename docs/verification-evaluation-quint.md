# Verification Evaluation: Quint (`@informalsystems/quint`)

Evaluation of [Quint](https://quint-lang.org/) (`@informalsystems/quint@0.35.0`) for protocol specification, Node-native randomized simulation, and Informal Trace Format (ITF) trace replay against the real `WarehouseStore` implementation on `origin/main`.

## Scope of the Spike

- **Spec:** `specs/quint/warehouse_protocol.qnt` — parameterized base module `warehouse_protocol_base` instantiated as:
  - `warehouse_fixed`: strict release guard (`status == "Free" or status == "Dispatched"` + clears `blockReason`/`blockNote`) and atomic status check (`status == "Free"`) on `dispatchCartStep("erp")`.
  - `warehouse_as_implemented`: faithful model of `origin/main`'s `WarehouseStore` where `releaseCart` leaves `blockReason` non-null and `dispatchCartStep("erp")` skips the status re-check.
- **Invariants checked:** `cartStatusConsistency` (`status == "Blocked" <=> blockReason != "None"`), `noDispatchOfBlockedCart`, `uniqueBatchIds`, and `modalExclusivity`.
- **CI runner:** `scripts/verify-quint.mjs` (`pnpm run verify:quint`), wired into `.github/workflows/ci.yml`.
- **ITF replay suite:** `test/verify-quint-trace-replay.test.ts`, generating deterministic ITF JSON traces into `os.tmpdir()` and replaying each action step-by-step against `WarehouseStore.layer` in `@effect/vitest`.
- **Production code touched:** none (`src/` unmodified; `pnpm verify:bundles` confirms 0 bytes leaked into `dist/client/` and `dist/server/`).

## Syntax Ergonomics

- **Familiar to TypeScript / Effect engineers:** Static types, records with spread updates (`{ ...cart, status: "Free" }`), `Map`/`Set` operations, and `all { ... }` / `any { ... }` action blocks read cleanly without TLA+'s ASCII math notation.
- **Static effect checker catches subtle bugs early:** Quint tracks `Read`, `Update`, and `Temporal` effects across every action. For example, forgetting parentheses around `dispatchedFromBlocked' = (dispatchedFromBlocked or cart.status == "Blocked")` is rejected immediately at `quint typecheck` with a clear effect/precedence diagnostic rather than silently misbehaving at runtime.
- **Clean parameterization:** `const STRICT_RELEASE_GUARD: bool` and `const CHECK_STATUS_ON_ERP: bool` allow a single protocol definition to instantiate both `warehouse_fixed` and `warehouse_as_implemented` without duplicating transitions or invariants.
- **Built-in `run` unit tests:** `quint test` executes deterministic scenario chains (`init.then(...).expect(...)`) directly inside the `.qnt` file, serving as executable documentation for both valid flows and bug witnesses.
- **Minor friction:** Every action must explicitly assign unchanged variables (`x' = x`), which adds boilerplate as state variables grow. String formatting is minimal, so formatted identifiers like `BATCH-0001` are cleanest to model as integers (`lastBatchNumber: int`) and map in the trace replayer.

## Node Runtime Speed & Backend Tradeoff

Measured locally on Node 24 (`specs/quint/warehouse_protocol.qnt`, seed `0x1`):

| Check                                                       | `--backend=typescript` (pure Node) | `--backend=rust` (native binary) |
| ----------------------------------------------------------- | ---------------------------------- | -------------------------------- |
| `quint typecheck`                                           | ~450 ms                            | ~450 ms                          |
| `quint test` (per module)                                   | ~500 ms                            | ~30–850 ms                       |
| `quint run` (`warehouse_fixed`, 2,000 samples × 25 steps)   | ~3.6 s (~550–740 traces/s)         | ~0.47 s (~4,228 traces/s)        |
| `quint run` (`warehouse_as_implemented`, falsify invariant) | ~430 ms CLI (~15 ms sim)           | ~400 ms                          |
| Full `pnpm run verify:quint` (6 invocations)                | ~7.4 s total                       | —                                |

**Important operational detail in Quint 0.35.0:** `--backend=rust` is the CLI default and auto-downloads a prebuilt Rust evaluator archive from GitHub Releases into `~/.quint/` on first run. Pinning `--backend=typescript` in `scripts/verify-quint.mjs` and `test/verify-quint-trace-replay.test.ts` avoids any runtime binary download, keeps CI 100% self-contained on Node 24 (zero JVM, zero external network fetch), and still completes 2,000 traces × 25 steps in under 4 seconds.

## Bridging Spec-Code Drift with ITF Trace Replay

A common failure mode of formal specs is **spec-code drift**: the spec stays green while the TypeScript implementation diverges. Quint's `--out-itf` flag addresses this directly:

1. Recording a small `lastAction` variable in the Quint state makes every ITF state self-describing (`kind`, `cartId`, `reason`, `note`, `step`, `auditNote`).
2. `test/verify-quint-trace-replay.test.ts` decodes the ITF JSON with Effect `Schema` (zero unsafe casts) and replays each step against the real `WarehouseStore.layer`.
3. After every step, the test asserts **exact 1:1 refinement** of every cart's `status`, `pickCount`, `warningCount`, `blockReason`, `blockNote`, and `lastBatchId`.
4. On `warehouse_as_implemented`, replaying the Quint-generated counterexample drives the real `WarehouseStore` into the exact inconsistent state (`status === "Free"` or `"Dispatched"` with non-null `blockReason`). On `warehouse_fixed`, a 20-step trace refines 1:1 and preserves `cartStatusConsistency` at every step.

## Simulation vs. Apalache Symbolic Model Checking

| Aspect                          | Quint Simulator (`quint run`)                            | Apalache (`quint verify`)                                   |
| ------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------- |
| Runtime                         | Pure Node (`--backend=typescript`) or Rust binary        | Requires JVM + Apalache server download                     |
| Guarantee                       | Randomized search (high confidence, not exhaustive)      | Bounded symbolic SMT proof up to depth `k`                  |
| Speed on small/medium protocols | Sub-second to a few seconds (ideal for every PR)         | Slower startup and SMT solving per bound                    |
| Best fit                        | Fast CI gate, rapid spec iteration, ITF trace generation | Deep rare interleavings, cryptographic/consensus invariants |

For application-level workflows like `WarehouseStore` (4–10 state variables, ~10 actions), Node randomized simulation finds both real bugs in ~15 ms and checks 2,000 × 25-step traces in ~3.6 s. Apalache remains an optional upgrade path on the **same `.qnt` file** if exhaustive bounded proofs are ever needed.

## Pros & Cons

### Pros

- Zero JVM required for `typecheck`, `test`, `run`, and `--out-itf` when using `--backend=typescript`.
- Clean npm devDependency integration (`@informalsystems/quint@0.35.0`), zero impact on client/server production bundles.
- Strong static type + effect checking catches spec mistakes immediately.
- ITF JSON output integrates seamlessly with Effect `Schema` and `@effect/vitest` to prevent spec-code drift and turn abstract counterexamples into concrete failing/regression tests against real stores.
- Seamless path to symbolic model checking (`quint verify`) without rewriting the spec.

### Cons

- Adds ~76 transitive devDependencies (including deprecated `yuku-core`/`yuku-parser` and `protobufjs`, which requires `allowBuilds: { protobufjs: false }` under pnpm v12).
- Default `--backend=rust` silently downloads a binary from GitHub Releases unless `--backend=typescript` is explicitly passed.
- Explicit frame conditions (`x' = x`) add verbosity to actions.
- Randomized simulation cannot prove the absence of ultra-rare bugs that require a specific long sequence of choices; those still require `quint verify` (Apalache/JVM).
