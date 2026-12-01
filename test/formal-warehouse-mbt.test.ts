import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Cause, Effect, Exit, Schema } from "effect"
import type * as I18n from "../src/i18n/I18n.ts"
import * as ApiError from "../src/rpc/domain/ApiError.ts"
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

// ---------------------------------------------------------------------------
// Pure Reference Oracle
// ---------------------------------------------------------------------------

type StoredNote = string | { readonly en: string; readonly de: string } | null

interface OracleCart extends Omit<Warehouse.WarehouseCart, "blockNote"> {
  readonly blockNote: StoredNote
}

interface OracleState {
  readonly carts: ReadonlyArray<OracleCart>
  readonly nextBatchNumber: number
}

const seedOracleCarts: ReadonlyArray<OracleCart> = [
  {
    id: "cart-101",
    code: "CART-101",
    station: null,
    status: "Free",
    pickCount: 6,
    valueCents: 14_500,
    warningCount: 0,
    blockReason: null,
    blockNote: null,
    lastBatchId: null
  },
  {
    id: "cart-102",
    code: "CART-102",
    station: null,
    status: "Free",
    pickCount: 4,
    valueCents: 8_900,
    warningCount: 2,
    blockReason: null,
    blockNote: null,
    lastBatchId: null
  },
  {
    id: "cart-204",
    code: "CART-204",
    station: "Packstation B",
    status: "InUse",
    pickCount: 8,
    valueCents: 21_200,
    warningCount: 0,
    blockReason: null,
    blockNote: null,
    lastBatchId: null
  },
  {
    id: "cart-309",
    code: "CART-309",
    station: null,
    status: "Blocked",
    pickCount: 0,
    valueCents: 0,
    warningCount: 0,
    blockReason: "maintenance",
    blockNote: { en: "Caster inspection", de: "Rollenprüfung" },
    lastBatchId: null
  }
]

const initialOracleState = (): OracleState => ({
  carts: seedOracleCarts,
  nextBatchNumber: 1
})

const initialFreeOracleState = (): OracleState => ({
  carts: [
    seedOracleCarts[0] ?? {
      id: "cart-101",
      code: "CART-101",
      station: null,
      status: "Free",
      pickCount: 6,
      valueCents: 14_500,
      warningCount: 0,
      blockReason: null,
      blockNote: null,
      lastBatchId: null
    },
    seedOracleCarts[1] ?? {
      id: "cart-102",
      code: "CART-102",
      station: null,
      status: "Free",
      pickCount: 4,
      valueCents: 8_900,
      warningCount: 2,
      blockReason: null,
      blockNote: null,
      lastBatchId: null
    }
  ],
  nextBatchNumber: 1
})

const resolveNote = (note: StoredNote, locale: I18n.AppLocale): string | null => {
  if (note === null || typeof note === "string") return note
  return note[locale]
}

const toLocalizedCart = (cart: OracleCart, locale: I18n.AppLocale): Warehouse.WarehouseCart => ({
  ...cart,
  blockNote: resolveNote(cart.blockNote, locale)
})

const projectLocalizedCarts = (state: OracleState, locale: I18n.AppLocale): ReadonlyArray<Warehouse.WarehouseCart> =>
  state.carts.map((cart) => toLocalizedCart(cart, locale))

type StepOutcome =
  | { readonly _tag: "Success"; readonly value: unknown }
  | { readonly _tag: "Failure"; readonly error: Warehouse.WarehouseDomainError }

const stepOrder: ReadonlyArray<Warehouse.DispatchStepKey> = ["validate", "reserve", "print", "erp"]

const unknownCartErr = (cartId: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Unbekannter Wagen „${cartId}“` : `Unknown cart "${cartId}"`
  })

const blockedCartErr = (cartCode: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Wagen ${cartCode} ist gesperrt` : `Cart ${cartCode} is blocked`
  })

const failOutcome = (error: Warehouse.WarehouseDomainError): StepOutcome => ({ _tag: "Failure", error })
const okOutcome = (value: unknown): StepOutcome => ({ _tag: "Success", value })

const stepOracle = (
  state: OracleState,
  cmd: MbtCommand,
  options: { readonly allowUnguardedDispatch?: boolean | undefined } = {}
): readonly [StepOutcome, OracleState] => {
  const find = (id: string) => state.carts.find((c) => c.id === id)
  const replace = (id: string, next: OracleCart): ReadonlyArray<OracleCart> =>
    state.carts.map((c) => (c.id === id ? next : c))

  switch (cmd._tag) {
    case "RefreshSession":
      return [okOutcome({ renewed: true }), state]

    case "Unblock": {
      if (cmd.simulateExpired) return [failOutcome(new Warehouse.SessionExpiredError({ action: "unblockCart" })), state]
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      if (cmd.simulateConflict) {
        return [
          failOutcome(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "spot-has-cart",
              resourceType: "packing-station",
              resourceName: "Bay-A2"
            })
          ),
          state
        ]
      }
      if (cart.status === "InUse") {
        return [
          failOutcome(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "resource-in-use",
              resourceType: "cart",
              resourceName: cart.code
            })
          ),
          state
        ]
      }
      const updated: OracleCart = { ...cart, status: "Free", station: null, blockReason: null, blockNote: null }
      return [okOutcome(toLocalizedCart(updated, cmd.locale)), { ...state, carts: replace(cmd.cartId, updated) }]
    }

    case "Block": {
      if (cmd.simulateExpired) return [failOutcome(new Warehouse.SessionExpiredError({ action: "blockCart" })), state]
      const trimmed = cmd.note.trim()
      if ((cmd.reason === "damage" || cmd.reason === "other") && trimmed.length < 5) {
        return [
          failOutcome(
            new ApiError.ApiError({
              message:
                cmd.locale === "de"
                  ? "Bei Schaden oder Sonstigem ist eine Notiz (mind. 5 Zeichen) erforderlich"
                  : "Notes are required (min 5 characters) for damage or other reasons"
            })
          ),
          state
        ]
      }
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      const updated: OracleCart = {
        ...cart,
        status: "Blocked",
        station: null,
        blockReason: cmd.reason,
        blockNote: trimmed === "" ? null : trimmed
      }
      return [okOutcome(toLocalizedCart(updated, cmd.locale)), { ...state, carts: replace(cmd.cartId, updated) }]
    }

    case "PreflightRelease": {
      if (cmd.simulateExpired) return [failOutcome(new Warehouse.SessionExpiredError({ action: "releaseCart" })), state]
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      if (cart.status === "InUse") {
        return [
          failOutcome(new Warehouse.CartInUseError({ cartCode: cart.code, station: cart.station ?? "Packstation" })),
          state
        ]
      }
      if (cart.status === "Blocked") return [failOutcome(blockedCartErr(cart.code, cmd.locale)), state]
      return [okOutcome({ cartId: cart.id, cartCode: cart.code, pickCount: cart.pickCount }), state]
    }

    case "Release": {
      if (cmd.simulateExpired) return [failOutcome(new Warehouse.SessionExpiredError({ action: "releaseCart" })), state]
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      if (cart.status === "InUse") {
        return [
          failOutcome(new Warehouse.CartInUseError({ cartCode: cart.code, station: cart.station ?? "Packstation" })),
          state
        ]
      }
      if (cart.status === "Blocked") return [failOutcome(blockedCartErr(cart.code, cmd.locale)), state]
      const updated: OracleCart = {
        ...cart,
        status: "Free",
        station: null,
        pickCount: 0,
        valueCents: 0,
        warningCount: 0,
        blockReason: null,
        blockNote: null
      }
      return [
        okOutcome({ cart: toLocalizedCart(updated, cmd.locale), clearedPicks: cart.pickCount }),
        { ...state, carts: replace(cmd.cartId, updated) }
      ]
    }

    case "PreflightDispatch": {
      if (cmd.simulateExpired)
        return [failOutcome(new Warehouse.SessionExpiredError({ action: "dispatchCart" })), state]
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      if (cmd.simulateConflict || cart.status === "InUse") {
        return [
          failOutcome(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "resource-in-use",
              resourceType: "cart",
              resourceName: cart.code
            })
          ),
          state
        ]
      }
      if (cart.status === "Blocked") return [failOutcome(blockedCartErr(cart.code, cmd.locale)), state]
      return [
        okOutcome({
          cartId: cart.id,
          cartCode: cart.code,
          pickCount: cart.pickCount,
          valueCents: cart.valueCents,
          warningCount: cart.warningCount
        }),
        state
      ]
    }

    case "DispatchStep": {
      if (cmd.simulateExpired) {
        return [failOutcome(new Warehouse.SessionExpiredError({ action: `dispatchCart:${cmd.step}` })), state]
      }
      const cart = find(cmd.cartId)
      if (cart === undefined) return [failOutcome(unknownCartErr(cmd.cartId, cmd.locale)), state]
      if (options.allowUnguardedDispatch !== true) {
        if (cart.status === "InUse") {
          return [
            failOutcome(
              new Warehouse.ResourceCheckoutConflictError({
                reason: "resource-in-use",
                resourceType: "cart",
                resourceName: cart.code
              })
            ),
            state
          ]
        }
        if (cart.status === "Blocked") return [failOutcome(blockedCartErr(cart.code, cmd.locale)), state]
      }
      const trimmedAudit = cmd.auditNote.trim()
      if (cmd.step === "validate" && cart.warningCount > 0 && trimmedAudit.length < 5) {
        return [
          failOutcome(
            new ApiError.ApiError({
              message:
                cmd.locale === "de"
                  ? "Bei vorhandenen Warnungen sind mindestens 5 Zeichen für die Prüfnotiz erforderlich"
                  : "Audit note must be at least 5 characters when warnings are present"
            })
          ),
          state
        ]
      }
      const completed = stepOrder.indexOf(cmd.step) + 1
      if (cmd.step !== "erp") {
        return [okOutcome({ step: cmd.step, completed, total: stepOrder.length, batchId: null }), state]
      }
      const id = `BATCH-${String(state.nextBatchNumber).padStart(4, "0")}`
      const updated: OracleCart = {
        ...cart,
        status: "Dispatched",
        station: null,
        blockReason: null,
        blockNote: trimmedAudit === "" ? null : trimmedAudit,
        lastBatchId: id
      }
      return [
        okOutcome({ step: cmd.step, completed, total: stepOrder.length, batchId: id }),
        { carts: replace(cmd.cartId, updated), nextBatchNumber: state.nextBatchNumber + 1 }
      ]
    }
  }
}

// ---------------------------------------------------------------------------
// Real WarehouseStore Execution + Step/State Invariants
// ---------------------------------------------------------------------------

const toStepOutcome = <A>(exit: Exit.Exit<A, Warehouse.WarehouseDomainError>): StepOutcome => {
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
      return toStepOutcome(yield* Effect.exit(store.refreshSession))
    case "Unblock":
      return toStepOutcome(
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
      return toStepOutcome(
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
      return toStepOutcome(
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
      return toStepOutcome(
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
      return toStepOutcome(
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
      return toStepOutcome(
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
    // Inv 1: cart.status !== "Blocked" ==> cart.blockReason === null (and Blocked ==> blockReason !== null)
    if (cart.status !== "Blocked") {
      expect(cart.blockReason).toBeNull()
    } else {
      expect(cart.blockReason).not.toBeNull()
    }
    // Inv 2: cart.status !== "InUse" ==> cart.station === null (and InUse ==> station !== null)
    if (cart.status !== "InUse") {
      expect(cart.station).toBeNull()
    } else {
      expect(cart.station).not.toBeNull()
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
  let oracle = initialOracleState()
  let expectedNextBatch = 1

  for (const cmd of schedule) {
    const preCart = oracle.carts.find((c) => c.id === ("cartId" in cmd ? cmd.cartId : ""))
    const [expectedOutcome, nextOracle] = stepOracle(oracle, cmd)
    const actualOutcome = yield* runStoreCommand(store, cmd)

    // Exact outcome refinement
    expect(actualOutcome._tag).toBe(expectedOutcome._tag)
    if (actualOutcome._tag === "Success" && expectedOutcome._tag === "Success") {
      expect(actualOutcome.value).toEqual(expectedOutcome.value)
    } else if (actualOutcome._tag === "Failure" && expectedOutcome._tag === "Failure") {
      expect(actualOutcome.error._tag).toBe(expectedOutcome.error._tag)
      expect(actualOutcome.error).toEqual(expectedOutcome.error)
    }

    // Inv 3: No dispatch or release can succeed when cart.status === "Blocked" or "InUse"
    if (
      preCart !== undefined &&
      (preCart.status === "Blocked" || preCart.status === "InUse") &&
      isDispatchOrRelease(cmd)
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

    // State refinement + representation invariants across EN & DE
    const cartsEn = yield* store.listCarts("en")
    const cartsDe = yield* store.listCarts("de")
    expect(cartsEn).toEqual(projectLocalizedCarts(oracle, "en"))
    expect(cartsDe).toEqual(projectLocalizedCarts(oracle, "de"))
    assertCartRepresentationInvariants(cartsEn)
    assertCartRepresentationInvariants(cartsDe)
  }

  return true
})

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

const checkNegControlSchedule = (schedule: ReadonlyArray<NegControlCommand>): boolean => {
  let state = initialFreeOracleState()
  for (const rawCmd of schedule) {
    const cmd = toMbtCommandFromNeg(rawCmd)
    const preCart = state.carts.find((c) => c.id === rawCmd.cartId)
    const [outcome, nextState] = stepOracle(state, cmd, { allowUnguardedDispatch: true })
    if (
      preCart !== undefined &&
      (preCart.status === "Blocked" || preCart.status === "InUse") &&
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

describe("WarehouseStore Stateful Model-Based Testing (Effect Arbitrary + Ref Oracle)", () => {
  it.effect("verifies 250 seeded multi-operator schedules against both ReferenceOracle and real WarehouseStore", () =>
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
