import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Cause, Effect, Exit, Schema } from "effect"
import * as WarehouseCartMachine from "../src/server/services/WarehouseCartMachine.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"

// ---------------------------------------------------------------------------
// Module-scoped Schemas & Arbitraries (hoisted per local/no-inline-schema-compile)
// ---------------------------------------------------------------------------

const OperatorSchema = Schema.Literals(["op-alpha", "op-beta", "op-gamma"])
const CartIdSchema = Schema.Literals(["cart-101", "cart-102", "cart-204", "cart-309", "cart-999"])
const LocaleSchema = Schema.Literals(["en", "de"])
const NoteEdgeSchema = Schema.Literals(["", "   ", "ok", "Forklift dent inspected", "  Caster wheel replaced  "])

const MbtCommandSchema = Schema.Union([
  Schema.TaggedStruct("Unblock", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("Block", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    reason: Warehouse.BlockReason,
    note: NoteEdgeSchema,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("PreflightRelease", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("Release", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("PreflightDispatch", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("DispatchStep", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: CartIdSchema,
    step: Warehouse.DispatchStepKey,
    auditNote: NoteEdgeSchema,
    simulateExpired: Schema.Boolean
  }),
  Schema.TaggedStruct("RefreshSession", {
    operator: OperatorSchema,
    locale: LocaleSchema
  })
])

type MbtCommand = typeof MbtCommandSchema.Type
const MbtCommandArb = Arbitrary.schema(MbtCommandSchema)
const MbtScheduleArb = Arbitrary.array(MbtCommandArb, { minLength: 1, maxLength: 24 })

const FreeCartIdSchema = Schema.Literals(["cart-101", "cart-102"])
const NegControlCommandSchema = Schema.Union([
  Schema.TaggedStruct("Block", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema,
    reason: Warehouse.BlockReason,
    note: NoteEdgeSchema
  }),
  Schema.TaggedStruct("Unblock", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema
  }),
  Schema.TaggedStruct("PreflightRelease", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema
  }),
  Schema.TaggedStruct("Release", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema
  }),
  Schema.TaggedStruct("PreflightDispatch", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema
  }),
  Schema.TaggedStruct("DispatchStep", {
    operator: OperatorSchema,
    locale: LocaleSchema,
    cartId: FreeCartIdSchema,
    step: Warehouse.DispatchStepKey,
    auditNote: NoteEdgeSchema
  })
])
type NegControlCommand = typeof NegControlCommandSchema.Type
const NegControlScheduleArb = Arbitrary.array(Arbitrary.schema(NegControlCommandSchema), {
  minLength: 1,
  maxLength: 16
})

const ToctouFocusSchema = Schema.Struct({
  cartId: FreeCartIdSchema,
  locale: LocaleSchema,
  auditNote: NoteEdgeSchema,
  interferingAction: Schema.Literals(["Block", "Release", "DispatchOtherErp"]),
  targetStep: Schema.Literals(["reserve", "print", "erp"])
})
const ToctouFocusArb = Arbitrary.schema(ToctouFocusSchema)

const isCartLifecycle = Schema.is(WarehouseCartMachine.CartLifecycle)
const isStoredNote = Schema.is(WarehouseCartMachine.StoredNote)

// ---------------------------------------------------------------------------
// Command Mapping & Real WarehouseStore Execution
// ---------------------------------------------------------------------------

const toMachineCommand = (cmd: MbtCommand): WarehouseCartMachine.CartMachineCommand => {
  switch (cmd._tag) {
    case "RefreshSession":
      return { _tag: "RefreshSession" }
    case "Unblock":
      return {
        _tag: "Unblock",
        cartId: cmd.cartId,
        simulateConflict: cmd.simulateConflict,
        simulateExpired: cmd.simulateExpired
      }
    case "Block":
      return {
        _tag: "Block",
        cartId: cmd.cartId,
        reason: cmd.reason,
        note: cmd.note,
        simulateExpired: cmd.simulateExpired
      }
    case "PreflightRelease":
      return {
        _tag: "PreflightRelease",
        cartId: cmd.cartId,
        simulateExpired: cmd.simulateExpired
      }
    case "Release":
      return {
        _tag: "Release",
        cartId: cmd.cartId,
        simulateExpired: cmd.simulateExpired
      }
    case "PreflightDispatch":
      return {
        _tag: "PreflightDispatch",
        cartId: cmd.cartId,
        simulateConflict: cmd.simulateConflict,
        simulateExpired: cmd.simulateExpired
      }
    case "DispatchStep":
      return {
        _tag: "DispatchStep",
        cartId: cmd.cartId,
        step: cmd.step,
        auditNote: cmd.auditNote,
        simulateExpired: cmd.simulateExpired
      }
  }
}

type ObservedOutcome =
  | { readonly _tag: "Success"; readonly value: unknown }
  | { readonly _tag: "Failure"; readonly error: Warehouse.WarehouseDomainError }

const toObservedOutcome = <A>(exit: Exit.Exit<A, Warehouse.WarehouseDomainError>): ObservedOutcome => {
  if (Exit.isSuccess(exit)) return { _tag: "Success", value: exit.value }
  const err = Cause.findErrorOption(exit.cause)
  if (err._tag === "Some") return { _tag: "Failure", error: err.value }
  throw new Error(`Unexpected defect in WarehouseStore: ${String(exit.cause)}`)
}

const runStoreCommand = Effect.fn("runStoreCommand")(function* (
  store: typeof WarehouseStore.WarehouseStore.Service,
  cmd: MbtCommand
) {
  switch (cmd._tag) {
    case "RefreshSession":
      return toObservedOutcome(yield* Effect.exit(store.refreshSession))
    case "Unblock":
      return toObservedOutcome(
        yield* Effect.exit(
          store.unblockCart(
            {
              cartId: cmd.cartId,
              simulateConflict: cmd.simulateConflict,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
    case "Block":
      return toObservedOutcome(
        yield* Effect.exit(
          store.blockCart(
            {
              cartId: cmd.cartId,
              reason: cmd.reason,
              note: cmd.note,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
    case "PreflightRelease":
      return toObservedOutcome(
        yield* Effect.exit(
          store.preflightReleaseCart(
            {
              cartId: cmd.cartId,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
    case "Release":
      return toObservedOutcome(
        yield* Effect.exit(
          store.releaseCart(
            {
              cartId: cmd.cartId,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
    case "PreflightDispatch":
      return toObservedOutcome(
        yield* Effect.exit(
          store.preflightDispatchCart(
            {
              cartId: cmd.cartId,
              simulateConflict: cmd.simulateConflict,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
    case "DispatchStep":
      return toObservedOutcome(
        yield* Effect.exit(
          store.dispatchCartStep(
            {
              cartId: cmd.cartId,
              step: cmd.step,
              auditNote: cmd.auditNote,
              simulateExpired: cmd.simulateExpired
            },
            cmd.locale
          )
        )
      )
  }
})

const assertCartRepresentationInvariants = (carts: ReadonlyArray<Warehouse.WarehouseCart>): void => {
  for (const cart of carts) {
    // Inv 1: Blocked <=> blockReason !== null
    if (cart.status !== "Blocked") {
      expect(cart.blockReason).toBeNull()
    } else {
      expect(cart.blockReason).not.toBeNull()
    }
    // Inv 2: InUse <=> station !== null
    if (cart.status !== "InUse") {
      expect(cart.station).toBeNull()
    } else {
      expect(cart.station).not.toBeNull()
    }
    // Inv 3: Dispatched => lastBatchId !== null && blockReason === null
    if (cart.status === "Dispatched") {
      expect(cart.lastBatchId).not.toBeNull()
      expect(cart.blockReason).toBeNull()
    }
  }
}

const isDispatchOrRelease = (cmd: MbtCommand): boolean =>
  cmd._tag === "PreflightRelease" ||
  cmd._tag === "Release" ||
  cmd._tag === "PreflightDispatch" ||
  cmd._tag === "DispatchStep"

const isValidDispatchResult = (value: unknown): value is Warehouse.DispatchStepResult =>
  typeof value === "object" && value !== null && "step" in value && "batchId" in value

const verifyScheduleAgainstRealStore = Effect.fn("verifyScheduleAgainstRealStore")(function* (
  schedule: ReadonlyArray<MbtCommand>
) {
  const store = yield* WarehouseStore.WarehouseStore
  let oracle = WarehouseCartMachine.initialCartMachineState()
  let expectedNextBatch = 1

  for (const cmd of schedule) {
    const preCart = oracle.carts.find((c) => c.id === ("cartId" in cmd ? cmd.cartId : ""))
    const [expectedOutcome, nextOracle] = WarehouseCartMachine.stepCartMachine(
      oracle,
      toMachineCommand(cmd),
      cmd.locale
    )
    const actualOutcome = yield* runStoreCommand(store, cmd)

    // Exact outcome refinement against shared WarehouseCartMachine oracle
    expect(actualOutcome._tag).toBe(expectedOutcome._tag)
    if (actualOutcome._tag === "Success" && expectedOutcome._tag === "Success") {
      expect(actualOutcome.value).toEqual(expectedOutcome.value)
    } else if (actualOutcome._tag === "Failure" && expectedOutcome._tag === "Failure") {
      expect(actualOutcome.error._tag).toBe(expectedOutcome.error._tag)
      expect(actualOutcome.error).toEqual(expectedOutcome.error)
    }

    // Inv 4: No dispatch or release can succeed when cart is Blocked or InUse
    if (preCart !== undefined && (preCart._tag === "Blocked" || preCart._tag === "InUse") && isDispatchOrRelease(cmd)) {
      expect(actualOutcome._tag).toBe("Failure")
    }

    // Inv 5: Direct "validate" or "erp" dispatch on a warning cart with short audit note must fail
    if (
      cmd._tag === "DispatchStep" &&
      (cmd.step === "validate" || cmd.step === "erp") &&
      preCart !== undefined &&
      preCart.warningCount > 0 &&
      cmd.auditNote.trim().length < 5
    ) {
      expect(actualOutcome._tag).toBe("Failure")
    }

    // BatchMonotonicity: strict monotonic BATCH-XXXX allocation with zero leaks on failure/non-erp
    if (cmd._tag === "DispatchStep") {
      if (actualOutcome._tag === "Success" && cmd.step === "erp" && isValidDispatchResult(actualOutcome.value)) {
        expect(actualOutcome.value.batchId).toBe(`BATCH-${String(expectedNextBatch).padStart(4, "0")}`)
        expectedNextBatch++
      } else if (actualOutcome._tag === "Success" && isValidDispatchResult(actualOutcome.value)) {
        expect(actualOutcome.value.batchId).toBeNull()
      }
      expect(nextOracle.nextBatchNumber).toBe(expectedNextBatch)
    }

    oracle = nextOracle

    // Every oracle cart conforms to the algebraic Schema.TaggedUnion CartLifecycle
    for (const cart of oracle.carts) {
      expect(isCartLifecycle(cart)).toBe(true)
      if (cart._tag === "Blocked") {
        expect(isStoredNote(cart.note)).toBe(true)
      }
    }

    // State refinement + localized representation invariants across EN & DE
    const cartsEn = yield* store.listCarts("en")
    const cartsDe = yield* store.listCarts("de")
    expect(cartsEn).toEqual(WarehouseCartMachine.listLocalizedCarts(oracle, "en"))
    expect(cartsDe).toEqual(oracle.carts.map((cart) => WarehouseCartMachine.toWarehouseCart(cart, "de")))
    assertCartRepresentationInvariants(cartsEn)
    assertCartRepresentationInvariants(cartsDe)
  }

  return true
})

// ---------------------------------------------------------------------------
// Negative Control: Unguarded Dispatch Oracle (pre-fix TOCTOU simulation)
// ---------------------------------------------------------------------------

const initialFreeMachineState = (): WarehouseCartMachine.CartMachineState => {
  const initial = WarehouseCartMachine.initialCartMachineState()
  return {
    carts: initial.carts.filter((cart) => cart._tag === "Free"),
    nextBatchNumber: initial.nextBatchNumber
  }
}

const toMbtCommandFromNeg = (cmd: NegControlCommand): MbtCommand => {
  switch (cmd._tag) {
    case "Block":
      return { ...cmd, simulateExpired: false }
    case "Unblock":
      return { ...cmd, simulateConflict: false, simulateExpired: false }
    case "PreflightRelease":
      return { ...cmd, simulateExpired: false }
    case "Release":
      return { ...cmd, simulateExpired: false }
    case "PreflightDispatch":
      return { ...cmd, simulateConflict: false, simulateExpired: false }
    case "DispatchStep":
      return { ...cmd, simulateExpired: false }
  }
}

const stepOrder: ReadonlyArray<Warehouse.DispatchStepKey> = ["validate", "reserve", "print", "erp"]

const stepUnguardedDispatchOracle = (
  state: WarehouseCartMachine.CartMachineState,
  cmd: MbtCommand
): readonly [WarehouseCartMachine.CartTransitionOutcome, WarehouseCartMachine.CartMachineState] => {
  if (cmd._tag !== "DispatchStep") {
    return WarehouseCartMachine.stepCartMachine(state, toMachineCommand(cmd), cmd.locale)
  }
  const cart = state.carts.find((entry) => entry.id === cmd.cartId)
  if (cart === undefined) {
    return WarehouseCartMachine.stepCartMachine(state, toMachineCommand(cmd), cmd.locale)
  }
  // Intentionally omit Blocked / InUse guard to model the pre-fix TOCTOU bug
  const completed = stepOrder.indexOf(cmd.step) + 1
  if (cmd.step !== "erp") {
    return [
      {
        _tag: "Success",
        value: { step: cmd.step, completed, total: stepOrder.length, batchId: null }
      },
      state
    ]
  }
  const batchId = `BATCH-${String(state.nextBatchNumber).padStart(4, "0")}`
  const trimmedAudit = cmd.auditNote.trim()
  const updated: WarehouseCartMachine.CartLifecycle = {
    _tag: "Dispatched",
    id: cart.id,
    code: cart.code,
    pickCount: cart.pickCount,
    valueCents: cart.valueCents,
    warningCount: cart.warningCount,
    lastBatchId: batchId,
    auditNote: trimmedAudit === "" ? null : trimmedAudit
  }
  return [
    {
      _tag: "Success",
      value: { step: cmd.step, completed, total: stepOrder.length, batchId }
    },
    {
      carts: state.carts.map((entry) => (entry.id === cmd.cartId ? updated : entry)),
      nextBatchNumber: state.nextBatchNumber + 1
    }
  ]
}

const checkNegControlSchedule = (schedule: ReadonlyArray<NegControlCommand>): boolean => {
  let state = initialFreeMachineState()
  for (const rawCmd of schedule) {
    const cmd = toMbtCommandFromNeg(rawCmd)
    const preCart = state.carts.find((c) => c.id === rawCmd.cartId)
    const [outcome, nextState] = stepUnguardedDispatchOracle(state, cmd)
    if (
      preCart !== undefined &&
      (preCart._tag === "Blocked" || preCart._tag === "InUse") &&
      isDispatchOrRelease(cmd) &&
      outcome._tag === "Success"
    ) {
      return false
    }
    state = nextState
  }
  return true
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe("WarehouseStore Stateful Model-Based Testing (Effect Arbitrary + Shared WarehouseCartMachine)", () => {
  it.effect("verifies 250 seeded multi-operator schedules against WarehouseCartMachine and real WarehouseStore", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        MbtScheduleArb,
        (schedule) =>
          verifyScheduleAgainstRealStore(schedule).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer)),
        { seed: 20261201, runs: 250, size: 24 }
      )
      expect(result._tag).toBe("Passed")
    })
  )

  it.effect.prop(
    "refines WarehouseStore across random interleaved schedules via @effect/vitest it.effect.prop",
    [MbtScheduleArb],
    ([schedule]) =>
      Effect.gen(function* () {
        const ok = yield* verifyScheduleAgainstRealStore(schedule).pipe(
          Effect.provide(WarehouseStore.WarehouseStore.layer)
        )
        expect(ok).toBe(true)
      }),
    { arbitrary: { seed: 424242, runs: 100, size: 20 } }
  )

  it.effect("verifies 150 focused mid-stream TOCTOU interleaving schedules against WarehouseStore", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        ToctouFocusArb,
        (focus) => {
          const interfering: MbtCommand =
            focus.interferingAction === "Block"
              ? {
                  _tag: "Block",
                  operator: "op-beta",
                  locale: focus.locale,
                  cartId: focus.cartId,
                  reason: "damage",
                  note: "Forklift dent inspected",
                  simulateExpired: false
                }
              : focus.interferingAction === "Release"
                ? {
                    _tag: "Release",
                    operator: "op-beta",
                    locale: focus.locale,
                    cartId: focus.cartId,
                    simulateExpired: false
                  }
                : {
                    _tag: "DispatchStep",
                    operator: "op-gamma",
                    locale: focus.locale,
                    cartId: focus.cartId,
                    step: "erp",
                    auditNote: "  Caster wheel replaced  ",
                    simulateExpired: false
                  }

          const auditNote: typeof NoteEdgeSchema.Type =
            focus.auditNote.trim().length < 5 ? "Forklift dent inspected" : focus.auditNote
          const schedule: ReadonlyArray<MbtCommand> = [
            {
              _tag: "PreflightDispatch",
              operator: "op-alpha",
              locale: focus.locale,
              cartId: focus.cartId,
              simulateConflict: false,
              simulateExpired: false
            },
            {
              _tag: "DispatchStep",
              operator: "op-alpha",
              locale: focus.locale,
              cartId: focus.cartId,
              step: "validate",
              auditNote,
              simulateExpired: false
            },
            interfering,
            {
              _tag: "DispatchStep",
              operator: "op-alpha",
              locale: focus.locale,
              cartId: focus.cartId,
              step: focus.targetStep,
              auditNote,
              simulateExpired: false
            },
            {
              _tag: "DispatchStep",
              operator: "op-alpha",
              locale: focus.locale,
              cartId: focus.cartId,
              step: "erp",
              auditNote,
              simulateExpired: false
            }
          ]
          return verifyScheduleAgainstRealStore(schedule).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
        },
        { seed: 9001, runs: 150, size: 12 }
      )
      expect(result._tag).toBe("Passed")
    })
  )

  it.effect(
    "negative control: unguarded dispatch oracle fails NoDispatchOfBlockedOrInUse and shrinks to minimal 2-step TOCTOU",
    () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(NegControlScheduleArb, checkNegControlSchedule, {
          seed: 1337,
          runs: 50,
          size: 12,
          maxShrinks: 500
        })

        expect(result._tag).toBe("Falsified")
        if (result._tag !== "Falsified") return
        expect(result.runs).toBe(29)
        expect(result.shrunkInput).toHaveLength(2)

        const first = result.shrunkInput[0]
        const second = result.shrunkInput[1]
        expect(first?._tag).toBe("Block")
        expect(second?._tag).toBe("DispatchStep")
        if (first !== undefined && second !== undefined) {
          expect(first.cartId).toBe(second.cartId)
        }

        // Verify deterministic replay reproduces the exact shrunk counterexample in 1 run
        const replayed = yield* Arbitrary.checkEffect(NegControlScheduleArb, checkNegControlSchedule, {
          replay: result.replay
        })
        expect(replayed._tag).toBe("Falsified")
        if (replayed._tag === "Falsified") {
          expect(replayed.shrunkInput).toEqual(result.shrunkInput)
        }
      })
  )
})
