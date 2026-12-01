import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { type Cause, Effect, Exit } from "effect"
import { TestClock } from "effect/testing"
import * as QuintItf from "../scripts/lib/quint-itf.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import type * as Warehouse from "../src/warehouse/domain/Warehouse.ts"

const rootDir = process.cwd()

interface TraceCase {
  readonly label: string
  readonly file: string
  readonly trace: QuintItf.WarehouseItfTrace
}

const loadTraceCase = (label: string, relPath: string): TraceCase => ({
  label,
  file: relPath,
  trace: QuintItf.decodeWarehouseItfTrace(readFileSync(join(rootDir, relPath), "utf8"))
})

const traceCases: ReadonlyArray<TraceCase> = [
  loadTraceCase(
    "randomized MBT exploration trace (warehouse_trace.itf.json)",
    "verification/quint/traces/warehouse_trace.itf.json"
  ),
  loadTraceCase(
    "deterministic multi-operator scenario trace (warehouse_scenario.itf.json)",
    "verification/quint/traces/warehouse_scenario.itf.json"
  )
]

const toBlockReason = (label: string): Warehouse.BlockReason => {
  switch (label) {
    case "maintenance":
      return "maintenance"
    case "damage":
      return "damage"
    case "inventory":
      return "inventory"
    case "other":
      return "other"
    default:
      throw new Error(`Unexpected Quint block reason "${label}"`)
  }
}

const toDispatchStepKey = (stepKey: string): Warehouse.DispatchStepKey => {
  switch (stepKey) {
    case "validate":
      return "validate"
    case "reserve":
      return "reserve"
    case "print":
      return "print"
    case "erp":
      return "erp"
    default:
      throw new Error(`Unexpected Quint dispatch stepKey "${stepKey}"`)
  }
}

const extractFailureTag = (cause: Cause.Cause<Warehouse.WarehouseDomainError>): string | undefined => {
  for (const reason of cause.reasons) {
    if (reason._tag === "Fail") return reason.error._tag
  }
  return undefined
}

const expectedOutcomeTag = (outcome: string): string | undefined => {
  switch (outcome) {
    case "SessionExpired":
      return "SessionExpiredError"
    case "ConflictError":
      return "ResourceCheckoutConflictError"
    case "CartInUseError":
      return "CartInUseError"
    case "ApiError":
      return "ApiError"
    default:
      return undefined
  }
}

const expectedActionForKind: Readonly<Record<string, string>> = {
  StartUnblock: "startUnblock",
  UnblockCart: "settleUnblock",
  OpenBlockDialog: "openBlockDialog",
  UpdateBlockDialog: "updateBlockDialogNote",
  CloseDialog: "closeDialog",
  BlockCart: "submitBlockDialog",
  PreflightRelease: "preflightRelease",
  ReleaseCart: "confirmRelease",
  PreflightDispatch: "preflightDispatch",
  StartDispatchStream: "confirmDispatch",
  DispatchCartStep: "dispatchStep",
  CancelDispatch: "cancelDispatch",
  HistoryRestore: "historyRestore",
  ReplayBlockCart: "confirmSessionRefresh",
  ReplayUnblockCart: "confirmSessionRefresh",
  ReplayPreflightRelease: "confirmSessionRefresh",
  ReplayReleaseCart: "confirmSessionRefresh",
  ReplayPreflightDispatch: "confirmSessionRefresh",
  ReplayStartDispatch: "confirmSessionRefresh"
}

const assertCartsMatchQuint = (
  actualCarts: ReadonlyArray<Warehouse.WarehouseCart>,
  quintCartEntries: ReadonlyArray<readonly [string, QuintItf.QuintCart]>,
  stepLabel: string
): void => {
  const actualById = new Map(actualCarts.map((cart) => [cart.id, cart]))
  expect(actualCarts.length, `${stepLabel}: cart count`).toBe(quintCartEntries.length)

  for (const [cartId, qCart] of quintCartEntries) {
    const actual = actualById.get(cartId)
    expect(actual, `${stepLabel}: missing cart ${cartId}`).toBeDefined()
    if (actual === undefined) continue

    const qStatus = QuintItf.toCartStatus(qCart.status.tag)
    const qStation = QuintItf.toStation(qCart.station.tag)
    const qBlockReason = QuintItf.toBlockReason(qCart.blockReason.tag)
    const qBatchNum = QuintItf.parseItfBigInt(qCart.lastBatch)
    const qBatchId = qBatchNum > 0 ? `BATCH-${String(qBatchNum).padStart(4, "0")}` : null

    expect(actual.id, `${stepLabel} ${cartId} id`).toBe(qCart.id)
    expect(actual.status, `${stepLabel} ${cartId} status`).toBe(qStatus)
    expect(actual.station, `${stepLabel} ${cartId} station`).toBe(qStation)
    expect(actual.blockReason, `${stepLabel} ${cartId} blockReason`).toBe(qBlockReason)
    expect(actual.blockNote !== null, `${stepLabel} ${cartId} hasNote`).toBe(qCart.hasNote)
    expect(actual.pickCount, `${stepLabel} ${cartId} pickCount`).toBe(QuintItf.parseItfBigInt(qCart.pickCount))
    expect(actual.warningCount, `${stepLabel} ${cartId} warningCount`).toBe(QuintItf.parseItfBigInt(qCart.warningCount))
    expect(actual.lastBatchId, `${stepLabel} ${cartId} lastBatchId`).toBe(qBatchId)

    // Store representation invariants also hold on the live implementation at every step.
    if (actual.status !== "Blocked") expect(actual.blockReason, `${stepLabel} ${cartId} Inv1`).toBeNull()
    if (actual.status !== "InUse") expect(actual.station, `${stepLabel} ${cartId} Inv2`).toBeNull()
  }
}

const assertRpcExitMatchesOutcome = <A>(
  exit: Exit.Exit<A, Warehouse.WarehouseDomainError>,
  outcome: string,
  stepLabel: string
): void => {
  const failureTag = expectedOutcomeTag(outcome)
  if (failureTag === undefined) {
    expect(Exit.isSuccess(exit), `${stepLabel} expected success for outcome=${outcome}`).toBe(true)
    return
  }
  expect(Exit.isFailure(exit), `${stepLabel} expected failure ${failureTag}`).toBe(true)
  if (Exit.isFailure(exit)) {
    expect(extractFailureTag(exit.cause), `${stepLabel} failure tag`).toBe(failureTag)
  }
}

describe("Quint ITF trace conformance against WarehouseStore", () => {
  it.effect.each(traceCases)("replays $label step-for-step with exact state equivalence", (testCase) =>
    Effect.gen(function* () {
      const store = yield* WarehouseStore.WarehouseStore
      const states = testCase.trace.states
      const initialState = states[0]
      expect(initialState).toBeDefined()
      if (initialState === undefined) return

      expect(initialState.lastAction.kind).toBe("Init")
      assertCartsMatchQuint(yield* store.listCarts("en"), initialState.carts["#map"], `${testCase.file}#0`)
      expect(yield* store.getNextBatchNumber).toBe(QuintItf.parseItfBigInt(initialState.nextBatch))

      for (const state of states.slice(1)) {
        const index = state["#meta"].index
        const ev = state.lastAction
        const stepLabel = `${testCase.file}#${index} (${ev.kind} -> ${ev.outcome})`

        const mbtAction = state["mbt::actionTaken"]
        if (mbtAction !== undefined) {
          expect(mbtAction, `${stepLabel}: mbt::actionTaken`).toBe(expectedActionForKind[ev.kind])
        }

        const expectedNextBatch = QuintItf.parseItfBigInt(state.nextBatch)
        const expectedPrevBatch = QuintItf.parseItfBigInt(state.prevNextBatch)

        switch (ev.kind) {
          case "StartUnblock":
          case "OpenBlockDialog":
          case "UpdateBlockDialog":
          case "CloseDialog":
          case "StartDispatchStream":
          case "CancelDispatch":
          case "HistoryRestore":
          case "ReplayStartDispatch":
            // Pure client MVU / optimistic / cancellation / restore step: no server mutation.
            break

          case "ReplayUnblockCart":
          case "UnblockCart": {
            if (ev.kind === "ReplayUnblockCart") yield* store.refreshSession
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.unblockCart({
                cartId: ev.cartId,
                simulateConflict: ev.simulateConflict,
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            break
          }

          case "ReplayBlockCart":
          case "BlockCart": {
            if (ev.kind === "ReplayBlockCart") yield* store.refreshSession
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.blockCart({
                cartId: ev.cartId,
                reason: toBlockReason(ev.reason),
                note: ev.validNote ? "Verified supervisor note" : "",
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            break
          }

          case "ReplayPreflightRelease":
          case "PreflightRelease": {
            if (ev.kind === "ReplayPreflightRelease") yield* store.refreshSession
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.preflightReleaseCart({
                cartId: ev.cartId,
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            break
          }

          case "ReplayReleaseCart":
          case "ReleaseCart": {
            if (ev.kind === "ReplayReleaseCart") yield* store.refreshSession
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.releaseCart({
                cartId: ev.cartId,
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            break
          }

          case "ReplayPreflightDispatch":
          case "PreflightDispatch": {
            if (ev.kind === "ReplayPreflightDispatch") yield* store.refreshSession
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.preflightDispatchCart({
                cartId: ev.cartId,
                simulateConflict: ev.simulateConflict,
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            break
          }

          case "DispatchCartStep": {
            const step = toDispatchStepKey(ev.stepKey)
            if (step !== "validate") yield* TestClock.adjust("120 millis")
            yield* TestClock.adjust("5 millis")
            const exit = yield* Effect.exit(
              store.dispatchCartStep({
                cartId: ev.cartId,
                step,
                auditNote: ev.validNote ? "Verified supervisor audit" : "",
                simulateExpired: ev.simulateExpired
              })
            )
            assertRpcExitMatchesOutcome(exit, ev.outcome, stepLabel)
            if (ev.outcome === "CommittedDispatch" && Exit.isSuccess(exit)) {
              expect(exit.value.batchId, stepLabel).toBe(`BATCH-${String(expectedPrevBatch).padStart(4, "0")}`)
            } else if (ev.outcome === "StepOk" && Exit.isSuccess(exit)) {
              expect(exit.value.batchId, stepLabel).toBeNull()
            }
            break
          }

          default:
            throw new Error(`Unhandled Quint action kind "${ev.kind}" at ${stepLabel}`)
        }

        assertCartsMatchQuint(yield* store.listCarts("en"), state.carts["#map"], stepLabel)
        expect(yield* store.getNextBatchNumber, `${stepLabel}: nextBatchNumber`).toBe(expectedNextBatch)
      }
    }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
  )
})
