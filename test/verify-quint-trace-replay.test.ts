import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"

const require = createRequire(import.meta.url)

const PackageBinSchema = Schema.Struct({
  bin: Schema.Struct({
    quint: Schema.String
  })
})

const decodePackageBin = Schema.decodeUnknownSync(PackageBinSchema)

const resolveQuintCli = (): string => {
  const pkgPath = require.resolve("@informalsystems/quint/package.json")
  const raw: unknown = JSON.parse(readFileSync(pkgPath, "utf8"))
  const parsed = decodePackageBin(raw)
  return path.resolve(path.dirname(pkgPath), parsed.bin.quint)
}

const QUINT_CLI = resolveQuintCli()
const SPEC_PATH = path.resolve("specs/quint/warehouse_protocol.qnt")

const ItfBigInt = Schema.Struct({
  "#bigint": Schema.String
})

const ItfCart = Schema.Struct({
  status: Warehouse.CartStatus,
  pickCount: ItfBigInt,
  warningCount: ItfBigInt,
  blockReason: Schema.Union([Schema.Literal("None"), Warehouse.BlockReason]),
  blockNote: Schema.String,
  lastBatchNumber: ItfBigInt
})

const ItfCartsMap = Schema.Struct({
  "#map": Schema.Array(Schema.Tuple([Schema.String, ItfCart]))
})

const ItfAction = Schema.Struct({
  kind: Schema.String,
  cartId: Schema.String,
  reason: Schema.String,
  note: Schema.String,
  step: Schema.String,
  auditNote: Schema.String
})

const ItfTrace = Schema.Struct({
  "#meta": Schema.Struct({
    format: Schema.Literal("ITF"),
    status: Schema.String
  }),
  vars: Schema.Array(Schema.String),
  states: Schema.Array(Schema.Record(Schema.String, Schema.Unknown))
})

type DecodedItfTrace = typeof ItfTrace.Type

const decodeItfTrace = Schema.decodeUnknownEffect(ItfTrace)
const decodeItfAction = Schema.decodeUnknownEffect(ItfAction)
const decodeItfCartsMap = Schema.decodeUnknownEffect(ItfCartsMap)
const decodeBlockReason = Schema.decodeUnknownEffect(Warehouse.BlockReason)
const decodeDispatchStepKey = Schema.decodeUnknownEffect(Warehouse.DispatchStepKey)

const formatBatchId = (batchNumber: number): string | null =>
  batchNumber === 0 ? null : `BATCH-${String(batchNumber).padStart(4, "0")}`

const generateItfTrace = (options: {
  readonly mainModule: "warehouse_fixed" | "warehouse_as_implemented"
  readonly invariant: string
  readonly maxSamples: number
  readonly maxSteps: number
  readonly seed: string
  readonly expectViolation: boolean
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(path.join(os.tmpdir(), "quint-itf-replay-"))),
        (dir) =>
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true })
          })
      )
      const outPath = path.join(tempDir, `${options.mainModule}.itf.json`)
      const result = spawnSync(
        process.execPath,
        [
          QUINT_CLI,
          "run",
          "--backend=typescript",
          `--main=${options.mainModule}`,
          `--invariant=${options.invariant}`,
          `--max-samples=${String(options.maxSamples)}`,
          `--max-steps=${String(options.maxSteps)}`,
          `--seed=${options.seed}`,
          "--verbosity=0",
          `--out-itf=${outPath}`,
          SPEC_PATH
        ],
        { encoding: "utf8", stdio: "pipe" }
      )

      expect(result.error).toBeUndefined()
      if (options.expectViolation) {
        expect(result.status).not.toBe(0)
      } else {
        expect(result.status).toBe(0)
      }

      const rawJson: unknown = JSON.parse(readFileSync(outPath, "utf8"))
      return yield* decodeItfTrace(rawJson)
    })
  )

const assertRefinement = (
  expectedCartsMap: typeof ItfCartsMap.Type,
  actualCarts: ReadonlyArray<Warehouse.WarehouseCart>
): void => {
  const actualById = new Map(actualCarts.map((cart) => [cart.id, cart]))
  expect(actualCarts).toHaveLength(expectedCartsMap["#map"].length)

  for (const [cartId, expected] of expectedCartsMap["#map"]) {
    const actual = actualById.get(cartId)
    expect(actual).toBeDefined()
    if (actual === undefined) continue
    expect(actual.status).toBe(expected.status)
    expect(actual.pickCount).toBe(Number(expected.pickCount["#bigint"]))
    expect(actual.warningCount).toBe(Number(expected.warningCount["#bigint"]))
    expect(actual.blockReason).toBe(expected.blockReason === "None" ? null : expected.blockReason)
    expect(actual.blockNote).toBe(expected.blockNote === "" ? null : expected.blockNote)
    expect(actual.lastBatchId).toBe(formatBatchId(Number(expected.lastBatchNumber["#bigint"])))
  }
}

const replayItfTrace = (trace: DecodedItfTrace, mainModule: "warehouse_fixed" | "warehouse_as_implemented") =>
  Effect.gen(function* () {
    const store = yield* WarehouseStore.WarehouseStore
    const cartsKey = `${mainModule}::warehouse_protocol_base::carts`
    const actionKey = `${mainModule}::warehouse_protocol_base::lastAction`

    let serverActionsExecuted = 0

    for (let index = 0; index < trace.states.length; index += 1) {
      const state = trace.states[index]
      expect(state).toBeDefined()
      if (state === undefined) continue

      const action = yield* decodeItfAction(state[actionKey])
      const expectedCarts = yield* decodeItfCartsMap(state[cartsKey])

      if (index > 0) {
        switch (action.kind) {
          case "Unblock":
            yield* store.unblockCart({
              cartId: action.cartId,
              simulateConflict: false,
              simulateExpired: false
            })
            serverActionsExecuted += 1
            break
          case "Block": {
            const reason = yield* decodeBlockReason(action.reason)
            yield* store.blockCart({
              cartId: action.cartId,
              reason,
              note: action.note,
              simulateExpired: false
            })
            serverActionsExecuted += 1
            break
          }
          case "Release":
            yield* store.releaseCart({
              cartId: action.cartId,
              simulateExpired: false
            })
            serverActionsExecuted += 1
            break
          case "DispatchStep": {
            const step = yield* decodeDispatchStepKey(action.step)
            yield* store.dispatchCartStep({
              cartId: action.cartId,
              step,
              auditNote: action.auditNote,
              simulateExpired: false
            })
            serverActionsExecuted += 1
            break
          }
          case "OpenBlockDialog":
          case "CloseBlockDialog":
          case "OpenReleaseAlert":
          case "CloseReleaseAlert":
          case "OpenDispatchModal":
          case "CloseDispatchModal":
            // Pure client modal transitions do not mutate WarehouseStore.
            break
          default:
            throw new Error(`Unexpected Quint ITF action kind: ${action.kind}`)
        }
      }

      const actualCarts = yield* store.listCarts("en")
      assertRefinement(expectedCarts, actualCarts)
    }

    const finalCarts = yield* store.listCarts("en")
    return {
      stepsReplayed: trace.states.length - 1,
      serverActionsExecuted,
      finalCarts
    }
  })

describe("Quint ITF trace replay against WarehouseStore", () => {
  it.layer(WarehouseStore.WarehouseStore.layer, { buildPerTest: true })("step-by-step state refinement", (it) => {
    it.effect(
      "replays a violating warehouse_as_implemented ITF trace and reproduces the real inconsistent blockReason bug",
      () =>
        Effect.gen(function* () {
          const trace = yield* generateItfTrace({
            mainModule: "warehouse_as_implemented",
            invariant: "cartStatusConsistency",
            maxSamples: 200,
            maxSteps: 15,
            seed: "0x1",
            expectViolation: true
          })

          expect(trace["#meta"].status).toBe("violation")
          const summary = yield* replayItfTrace(trace, "warehouse_as_implemented")
          expect(summary.stepsReplayed).toBeGreaterThan(0)
          expect(summary.serverActionsExecuted).toBeGreaterThan(0)

          const buggyCarts = summary.finalCarts.filter(
            (cart) => (cart.status === "Free" || cart.status === "Dispatched") && cart.blockReason !== null
          )
          expect(buggyCarts.length).toBeGreaterThan(0)
        })
    )

    it.effect(
      "replays a clean warehouse_fixed ITF trace with 1:1 state refinement and preserves cartStatusConsistency",
      () =>
        Effect.gen(function* () {
          const trace = yield* generateItfTrace({
            mainModule: "warehouse_fixed",
            invariant: "allInvariants",
            maxSamples: 1,
            maxSteps: 20,
            seed: "0x1",
            expectViolation: false
          })

          expect(trace["#meta"].status).toBe("ok")
          const summary = yield* replayItfTrace(trace, "warehouse_fixed")
          expect(summary.stepsReplayed).toBe(20)
          expect(summary.serverActionsExecuted).toBeGreaterThan(0)

          for (const cart of summary.finalCarts) {
            expect(cart.status === "Blocked").toBe(cart.blockReason !== null)
          }
        })
    )
  })
})
