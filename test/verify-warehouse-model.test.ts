import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Effect, Exit, Schema } from "effect"
import type * as Order from "../src/order/domain/Order.ts"
import * as OrderStore from "../src/server/services/OrderStore.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"

const makeOrderSubmission = (params: {
  readonly projectCode: string
  readonly contactEmail: string
  readonly promoCode: string
}): Order.OrderSubmission => ({
  projectCode: params.projectCode,
  contactEmail: params.contactEmail,
  promoCode: params.promoCode,
  billing: {
    _tag: "Card",
    cardholderName: "Ada Lovelace",
    billingZip: "94107"
  },
  items: [{ id: "line-1", sku: "SKU-100", quantity: 2, unitPriceDollars: 50 }],
  expedited: false,
  deliveryNote: "",
  acceptTerms: true
})

const parseSequentialId = (id: string, prefix: string): number => {
  expect(id.startsWith(prefix)).toBe(true)
  const numeric = id.slice(prefix.length)
  expect(/^\d{4}$/.test(numeric)).toBe(true)
  return Number(numeric)
}

const OrderActionSchema = Schema.Union([
  Schema.TaggedStruct("Submit", {
    projectCode: Schema.Literals([
      "alpha-01",
      "beta-02",
      "gamma-03",
      "delta-04",
      "taken-code",
      "race-conflict",
      "server-error"
    ]),
    promoCode: Schema.Literals(["", "STUDIO15", "WHOLESALE25", "BADCODE"]),
    blockedEmail: Schema.Boolean
  }),
  Schema.TaggedStruct("Check", {
    projectCode: Schema.Literals(["alpha-01", "beta-02", "gamma-03", "delta-04", "taken-code"])
  })
])

const RaceBatchSchema = Schema.Array(
  Schema.Literals(["alpha-01", "beta-02", "gamma-03", "delta-04", "taken-code", "race-conflict"])
).pipe(Schema.check(Schema.isMinLength(2), Schema.isMaxLength(12)))

describe("OrderStore stateful model invariants", () => {
  it.effect.prop(
    "at most one submitOrder succeeds per projectCode with unique monotonic ORD-XXXX IDs",
    [Arbitrary.array(Arbitrary.schema(OrderActionSchema), { minLength: 1, maxLength: 20 })],
    ([actions]) =>
      Effect.gen(function* () {
        const store = yield* OrderStore.OrderStore
        const succeededCodes = new Set<string>()
        const issuedNumbers: Array<number> = []

        for (const action of actions) {
          if (action._tag === "Check") {
            const check = yield* store.checkOrderCode(action.projectCode)
            if (succeededCodes.has(action.projectCode) || action.projectCode === "taken-code") {
              expect(check.available).toBe(false)
            }
            continue
          }

          const submission = makeOrderSubmission({
            projectCode: action.projectCode,
            contactEmail: action.blockedEmail ? "ops@blocked.test" : "ops@studio.test",
            promoCode: action.promoCode
          })

          const exit = yield* Effect.exit(store.submitOrder(submission))
          if (Exit.isSuccess(exit)) {
            expect(action.projectCode).not.toBe("taken-code")
            expect(action.projectCode).not.toBe("race-conflict")
            expect(action.projectCode).not.toBe("server-error")
            expect(action.blockedEmail).toBe(false)
            expect(action.promoCode).not.toBe("BADCODE")
            expect(succeededCodes.has(action.projectCode)).toBe(false)
            succeededCodes.add(action.projectCode)

            const orderNum = parseSequentialId(exit.value.orderId, "ORD-")
            const prev = issuedNumbers[issuedNumbers.length - 1]
            if (prev !== undefined) {
              expect(orderNum).toBe(prev + 1)
            } else {
              expect(orderNum).toBe(1)
            }
            issuedNumbers.push(orderNum)
          }
        }
      }).pipe(Effect.provide(OrderStore.OrderStore.layer)),
    { arbitrary: { runs: 80, seed: 20260501 } }
  )

  it.effect.prop(
    "concurrent submitOrder races on duplicate projectCodes allow at most 1 winner per code and unique monotonic ORD-XXXX IDs",
    [Arbitrary.schema(RaceBatchSchema)],
    ([projectCodes]) =>
      Effect.gen(function* () {
        const store = yield* OrderStore.OrderStore

        const exits = yield* Effect.forEach(
          projectCodes,
          (projectCode) =>
            Effect.exit(
              store.submitOrder(
                makeOrderSubmission({
                  projectCode,
                  contactEmail: "ops@studio.test",
                  promoCode: ""
                })
              )
            ),
          { concurrency: "unbounded" }
        )

        const winnersByCode = new Map<string, number>()
        const orderNumbers: Array<number> = []

        for (const exit of exits) {
          if (Exit.isSuccess(exit)) {
            const receipt = exit.value
            const count = (winnersByCode.get(receipt.projectCode) ?? 0) + 1
            winnersByCode.set(receipt.projectCode, count)
            orderNumbers.push(parseSequentialId(receipt.orderId, "ORD-"))
          }
        }

        for (const [code, count] of winnersByCode) {
          expect(code).not.toBe("taken-code")
          expect(code).not.toBe("race-conflict")
          expect(count).toBe(1)
        }

        const uniqueValidCodes = new Set(projectCodes.filter((c) => c !== "taken-code" && c !== "race-conflict"))
        expect(winnersByCode.size).toBe(uniqueValidCodes.size)

        const sorted = [...orderNumbers].sort((a, b) => a - b)
        expect(new Set(sorted).size).toBe(sorted.length)
        for (let i = 0; i < sorted.length; i++) {
          expect(sorted[i]).toBe(i + 1)
        }
      }).pipe(Effect.provide(OrderStore.OrderStore.layer)),
    { arbitrary: { runs: 80, seed: 20260502 } }
  )
})

const SafeOperatorActionSchema = Schema.Union([
  Schema.TaggedStruct("ProbeInUsePreflightRelease", {}),
  Schema.TaggedStruct("ProbeInUseRelease", {}),
  Schema.TaggedStruct("ProbeInUsePreflightDispatch", {}),
  Schema.TaggedStruct("DispatchFreeCart", {
    cartId: Schema.Literals(["cart-101", "cart-102"])
  }),
  Schema.TaggedStruct("UnblockCart", {
    cartId: Schema.Literals(["cart-101", "cart-102", "cart-309"])
  })
])

describe("WarehouseStore holding invariants", () => {
  it.effect.prop(
    "InUse cart-204 always rejects preflightReleaseCart, releaseCart, and preflightDispatchCart; BATCH-XXXX IDs are unique and monotonic",
    [Arbitrary.array(Arbitrary.schema(SafeOperatorActionSchema), { minLength: 1, maxLength: 16 })],
    ([actions]) =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore
        const batchNumbers: Array<number> = []

        for (const action of actions) {
          switch (action._tag) {
            case "ProbeInUsePreflightRelease": {
              const exit = yield* Effect.exit(
                store.preflightReleaseCart({ cartId: "cart-204", simulateExpired: false })
              )
              expect(Exit.isFailure(exit)).toBe(true)
              break
            }
            case "ProbeInUseRelease": {
              const exit = yield* Effect.exit(store.releaseCart({ cartId: "cart-204", simulateExpired: false }))
              expect(Exit.isFailure(exit)).toBe(true)
              break
            }
            case "ProbeInUsePreflightDispatch": {
              const exit = yield* Effect.exit(
                store.preflightDispatchCart({
                  cartId: "cart-204",
                  simulateConflict: false,
                  simulateExpired: false
                })
              )
              expect(Exit.isFailure(exit)).toBe(true)
              break
            }
            case "UnblockCart": {
              yield* Effect.exit(
                store.unblockCart({
                  cartId: action.cartId,
                  simulateConflict: false,
                  simulateExpired: false
                })
              )
              break
            }
            case "DispatchFreeCart": {
              const preflightExit = yield* Effect.exit(
                store.preflightDispatchCart({
                  cartId: action.cartId,
                  simulateConflict: false,
                  simulateExpired: false
                })
              )
              if (Exit.isSuccess(preflightExit)) {
                const auditNote = preflightExit.value.warningCount > 0 ? "Verified warnings" : ""
                for (const step of ["validate", "reserve", "print", "erp"] as const) {
                  const res = yield* store.dispatchCartStep({
                    cartId: action.cartId,
                    step,
                    auditNote,
                    simulateExpired: false
                  })
                  if (step === "erp") {
                    expect(res.batchId).not.toBeNull()
                    if (res.batchId !== null) {
                      const batchNum = parseSequentialId(res.batchId, "BATCH-")
                      const prev = batchNumbers[batchNumbers.length - 1]
                      if (prev !== undefined) {
                        expect(batchNum).toBe(prev + 1)
                      } else {
                        expect(batchNum).toBe(1)
                      }
                      batchNumbers.push(batchNum)
                    }
                  }
                }
              }
              break
            }
          }
        }
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer)),
    { arbitrary: { runs: 80, seed: 20260503 } }
  )
})

const CartActionSchema = Schema.Union([
  Schema.TaggedStruct("PreflightDispatch", {}),
  Schema.TaggedStruct("Block", { reason: Warehouse.BlockReason }),
  Schema.TaggedStruct("Unblock", {}),
  Schema.TaggedStruct("Release", {}),
  Schema.TaggedStruct("DispatchErp", {})
])

type CartAction = typeof CartActionSchema.Type

const executeCartTrace = (cartId: string, actions: ReadonlyArray<CartAction>) =>
  Effect.gen(function* () {
    const store = yield* WarehouseStore.WarehouseStore
    let preflighted = false

    for (const action of actions) {
      switch (action._tag) {
        case "PreflightDispatch": {
          const exit = yield* Effect.exit(
            store.preflightDispatchCart({
              cartId,
              simulateConflict: false,
              simulateExpired: false
            })
          )
          if (Exit.isSuccess(exit)) {
            preflighted = true
          }
          break
        }
        case "Block": {
          const note = action.reason === "damage" || action.reason === "other" ? "Damaged wheel" : ""
          yield* Effect.exit(
            store.blockCart({
              cartId,
              reason: action.reason,
              note,
              simulateExpired: false
            })
          )
          break
        }
        case "Unblock": {
          yield* Effect.exit(
            store.unblockCart({
              cartId,
              simulateConflict: false,
              simulateExpired: false
            })
          )
          break
        }
        case "Release": {
          yield* Effect.exit(store.releaseCart({ cartId, simulateExpired: false }))
          break
        }
        case "DispatchErp": {
          if (preflighted) {
            yield* Effect.exit(
              store.dispatchCartStep({
                cartId,
                step: "erp",
                auditNote: "",
                simulateExpired: false
              })
            )
          }
          break
        }
      }
    }

    const carts = yield* store.listCarts()
    const cart = carts.find((entry) => entry.id === cartId)
    return { cart, preflighted }
  }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))

describe("WarehouseStore real bug-witness checks (origin/main)", () => {
  it.effect(
    "Arbitrary.checkEffect catches releaseCart on Blocked cart-309 leaving Free with non-null blockReason",
    () =>
      Effect.gen(function* () {
        const actionsArb = Arbitrary.array(Arbitrary.schema(CartActionSchema), { minLength: 1, maxLength: 8 })

        const result = yield* Arbitrary.checkEffect(
          actionsArb,
          (actions) =>
            Effect.gen(function* () {
              const { cart } = yield* executeCartTrace("cart-309", actions)
              if (cart === undefined) return false
              return !(cart.status === "Free" && cart.blockReason !== null)
            }),
          { runs: 100, seed: 20260504, maxShrinks: 200 }
        )

        expect(result._tag).toBe("Falsified")
        if (result._tag === "Falsified") {
          expect(result.shrunkInput).toEqual([{ _tag: "Release" }])
          const { cart } = yield* executeCartTrace("cart-309", result.shrunkInput)
          expect(cart?.status).toBe("Free")
          expect(cart?.blockReason).toBe("maintenance")
        }
      })
  )

  it.effect(
    "Arbitrary.checkEffect catches preflightDispatchCart -> blockCart -> dispatchCartStep('erp') dispatching a Blocked cart with stale blockReason",
    () =>
      Effect.gen(function* () {
        const actionsArb = Arbitrary.array(Arbitrary.schema(CartActionSchema), { minLength: 1, maxLength: 10 })

        const result = yield* Arbitrary.checkEffect(
          actionsArb,
          (actions) =>
            Effect.gen(function* () {
              const { cart } = yield* executeCartTrace("cart-101", actions)
              if (cart === undefined) return false
              return !(cart.status === "Dispatched" && cart.blockReason !== null)
            }),
          { runs: 250, seed: 20260505, maxShrinks: 300 }
        )

        expect(result._tag).toBe("Falsified")
        if (result._tag === "Falsified") {
          expect(result.shrunkInput.map((step) => step._tag)).toEqual(["PreflightDispatch", "Block", "DispatchErp"])
          const { cart } = yield* executeCartTrace("cart-101", result.shrunkInput)
          expect(cart?.status).toBe("Dispatched")
          expect(cart?.blockReason).not.toBeNull()
        }
      })
  )
})

const BfsAlphabet: ReadonlyArray<CartAction> = [
  { _tag: "PreflightDispatch" },
  { _tag: "Block", reason: "maintenance" },
  { _tag: "Unblock" },
  { _tag: "Release" },
  { _tag: "DispatchErp" }
]

interface BfsExplorationResult {
  readonly statesExplored: number
  readonly transitionsEvaluated: number
  readonly freeWithBlockReasonWitness: ReadonlyArray<CartAction> | undefined
  readonly dispatchedWithBlockReasonWitness: ReadonlyArray<CartAction> | undefined
}

const canonicalCartStateKey = (cart: Warehouse.WarehouseCart, preflighted: boolean): string =>
  `${cart.status}|${cart.blockReason ?? "none"}|${cart.pickCount > 0 ? "picks" : "empty"}|${cart.lastBatchId !== null ? "batched" : "nobatch"}|${preflighted ? "pre" : "nopre"}`

const exploreSingleCartBfs = (cartId: string, maxDepth: number): Effect.Effect<BfsExplorationResult> =>
  Effect.gen(function* () {
    const initial = yield* executeCartTrace(cartId, [])
    if (initial.cart === undefined) {
      return {
        statesExplored: 0,
        transitionsEvaluated: 0,
        freeWithBlockReasonWitness: undefined,
        dispatchedWithBlockReasonWitness: undefined
      }
    }

    const visited = new Set<string>([canonicalCartStateKey(initial.cart, initial.preflighted)])
    const queue: Array<ReadonlyArray<CartAction>> = [[]]
    let transitionsEvaluated = 0
    let freeWithBlockReasonWitness: ReadonlyArray<CartAction> | undefined
    let dispatchedWithBlockReasonWitness: ReadonlyArray<CartAction> | undefined

    let cursor = 0
    while (cursor < queue.length) {
      const trace = queue[cursor]
      cursor++
      if (trace === undefined || trace.length >= maxDepth) continue

      for (const action of BfsAlphabet) {
        const nextTrace: ReadonlyArray<CartAction> = [...trace, action]
        transitionsEvaluated++
        const { cart, preflighted } = yield* executeCartTrace(cartId, nextTrace)
        if (cart === undefined) continue

        if (freeWithBlockReasonWitness === undefined && cart.status === "Free" && cart.blockReason !== null) {
          freeWithBlockReasonWitness = nextTrace
        }
        if (
          dispatchedWithBlockReasonWitness === undefined &&
          cart.status === "Dispatched" &&
          cart.blockReason !== null
        ) {
          dispatchedWithBlockReasonWitness = nextTrace
        }

        const key = canonicalCartStateKey(cart, preflighted)
        if (!visited.has(key)) {
          visited.add(key)
          queue.push(nextTrace)
        }
      }
    }

    return {
      statesExplored: visited.size,
      transitionsEvaluated,
      freeWithBlockReasonWitness,
      dispatchedWithBlockReasonWitness
    }
  })

describe("Bounded BFS state-space explorer over WarehouseStore", () => {
  it.effect(
    "exhaustively discovers minimal counterexample traces (length <= 3) and verifies explored state count",
    () =>
      Effect.gen(function* () {
        const blockedCartResult = yield* exploreSingleCartBfs("cart-309", 3)
        expect(blockedCartResult.statesExplored).toBeGreaterThanOrEqual(4)
        expect(blockedCartResult.transitionsEvaluated).toBeGreaterThan(0)
        expect(blockedCartResult.freeWithBlockReasonWitness).toEqual([{ _tag: "Release" }])

        const freeCartResult = yield* exploreSingleCartBfs("cart-101", 3)
        expect(freeCartResult.statesExplored).toBeGreaterThanOrEqual(6)
        expect(freeCartResult.transitionsEvaluated).toBeGreaterThan(0)
        expect(freeCartResult.freeWithBlockReasonWitness).toEqual([
          { _tag: "Block", reason: "maintenance" },
          { _tag: "Release" }
        ])
        expect(freeCartResult.dispatchedWithBlockReasonWitness).toEqual([
          { _tag: "PreflightDispatch" },
          { _tag: "Block", reason: "maintenance" },
          { _tag: "DispatchErp" }
        ])
        expect(freeCartResult.dispatchedWithBlockReasonWitness?.length).toBeLessThanOrEqual(3)
      })
  )
})
