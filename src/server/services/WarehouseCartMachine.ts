import { Schema } from "effect"
import type * as I18n from "../../i18n/I18n.ts"
import * as ApiError from "../../rpc/domain/ApiError.ts"
import * as Warehouse from "../../warehouse/domain/Warehouse.ts"

export const StoredNote = Schema.Union([
  Schema.String,
  Schema.Struct({
    en: Schema.String,
    de: Schema.String
  }),
  Schema.Null
])
export type StoredNote = typeof StoredNote.Type

const baseCartFields = {
  id: Schema.String,
  code: Schema.String,
  pickCount: Schema.Finite,
  valueCents: Schema.Finite,
  warningCount: Schema.Finite
}

/**
 * Pure algebraic cart lifecycle model.
 * Illegal cross-field combinations (e.g. a non-`InUse` cart holding a `station`,
 * a non-`Blocked` cart holding a `reason`, or a `Dispatched` cart lacking `lastBatchId`)
 * are unrepresentable at the type level.
 */
export const CartLifecycle = Schema.TaggedUnion({
  Free: {
    ...baseCartFields,
    lastBatchId: Schema.NullOr(Schema.String)
  },
  InUse: {
    ...baseCartFields,
    lastBatchId: Schema.NullOr(Schema.String),
    station: Schema.String
  },
  Blocked: {
    ...baseCartFields,
    lastBatchId: Schema.NullOr(Schema.String),
    reason: Warehouse.BlockReason,
    note: StoredNote
  },
  Dispatched: {
    ...baseCartFields,
    lastBatchId: Schema.String,
    auditNote: Schema.NullOr(Schema.String)
  }
})
export type CartLifecycle = typeof CartLifecycle.Type

export interface CartMachineState {
  readonly carts: ReadonlyArray<CartLifecycle>
  readonly nextBatchNumber: number
}

export type CartMachineCommand =
  | {
      readonly _tag: "Unblock"
      readonly cartId: string
      readonly simulateConflict: boolean
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "Block"
      readonly cartId: string
      readonly reason: Warehouse.BlockReason
      readonly note: string
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "PreflightRelease"
      readonly cartId: string
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "Release"
      readonly cartId: string
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "PreflightDispatch"
      readonly cartId: string
      readonly simulateConflict: boolean
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "DispatchStep"
      readonly cartId: string
      readonly step: Warehouse.DispatchStepKey
      readonly auditNote: string
      readonly simulateExpired: boolean
    }
  | {
      readonly _tag: "RefreshSession"
    }

export interface CartTransitionSuccess<A> {
  readonly _tag: "Success"
  readonly value: A
}

export interface CartTransitionFailure<E = Warehouse.WarehouseDomainError> {
  readonly _tag: "Failure"
  readonly error: E
}

export type CartTransitionResult<A, E = Warehouse.WarehouseDomainError> =
  | CartTransitionSuccess<A>
  | CartTransitionFailure<E>

export interface CartCommandOutcomeMap {
  readonly Unblock: CartTransitionResult<
    Warehouse.WarehouseCart,
    Warehouse.SessionExpiredError | ApiError.ApiError | Warehouse.ResourceCheckoutConflictError
  >
  readonly Block: CartTransitionResult<Warehouse.WarehouseCart, Warehouse.SessionExpiredError | ApiError.ApiError>
  readonly PreflightRelease: CartTransitionResult<
    Warehouse.PreflightReleaseResult,
    Warehouse.SessionExpiredError | ApiError.ApiError | Warehouse.CartInUseError
  >
  readonly Release: CartTransitionResult<
    Warehouse.ReleaseCartResult,
    Warehouse.SessionExpiredError | ApiError.ApiError | Warehouse.CartInUseError
  >
  readonly PreflightDispatch: CartTransitionResult<
    Warehouse.PreflightDispatchResult,
    Warehouse.SessionExpiredError | ApiError.ApiError | Warehouse.ResourceCheckoutConflictError
  >
  readonly DispatchStep: CartTransitionResult<
    Warehouse.DispatchStepResult,
    Warehouse.SessionExpiredError | ApiError.ApiError | Warehouse.ResourceCheckoutConflictError
  >
  readonly RefreshSession: CartTransitionResult<{ readonly renewed: boolean }, never>
}

export type CartTransitionOutcome = CartCommandOutcomeMap[CartMachineCommand["_tag"]]

const seedCarts: ReadonlyArray<CartLifecycle> = [
  {
    _tag: "Free",
    id: "cart-101",
    code: "CART-101",
    pickCount: 6,
    valueCents: 14_500,
    warningCount: 0,
    lastBatchId: null
  },
  {
    _tag: "Free",
    id: "cart-102",
    code: "CART-102",
    pickCount: 4,
    valueCents: 8_900,
    warningCount: 2,
    lastBatchId: null
  },
  {
    _tag: "InUse",
    id: "cart-204",
    code: "CART-204",
    pickCount: 8,
    valueCents: 21_200,
    warningCount: 0,
    lastBatchId: null,
    station: "Packstation B"
  },
  {
    _tag: "Blocked",
    id: "cart-309",
    code: "CART-309",
    pickCount: 0,
    valueCents: 0,
    warningCount: 0,
    lastBatchId: null,
    reason: "maintenance",
    note: { en: "Caster inspection", de: "Rollenprüfung" }
  }
]

const stepOrder: ReadonlyArray<Warehouse.DispatchStepKey> = ["validate", "reserve", "print", "erp"]

export const initialCartMachineState = (): CartMachineState => ({
  carts: seedCarts,
  nextBatchNumber: 1
})

const resolveNote = (note: StoredNote, locale: I18n.AppLocale): string | null => {
  if (note === null || typeof note === "string") return note
  return note[locale]
}

export const toWarehouseCart = (cart: CartLifecycle, locale: I18n.AppLocale): Warehouse.WarehouseCart =>
  CartLifecycle.match(cart, {
    Free: (c): Warehouse.WarehouseCart => ({
      id: c.id,
      code: c.code,
      station: null,
      status: "Free",
      pickCount: c.pickCount,
      valueCents: c.valueCents,
      warningCount: c.warningCount,
      blockReason: null,
      blockNote: null,
      lastBatchId: c.lastBatchId
    }),
    InUse: (c): Warehouse.WarehouseCart => ({
      id: c.id,
      code: c.code,
      station: c.station,
      status: "InUse",
      pickCount: c.pickCount,
      valueCents: c.valueCents,
      warningCount: c.warningCount,
      blockReason: null,
      blockNote: null,
      lastBatchId: c.lastBatchId
    }),
    Blocked: (c): Warehouse.WarehouseCart => ({
      id: c.id,
      code: c.code,
      station: null,
      status: "Blocked",
      pickCount: c.pickCount,
      valueCents: c.valueCents,
      warningCount: c.warningCount,
      blockReason: c.reason,
      blockNote: resolveNote(c.note, locale),
      lastBatchId: c.lastBatchId
    }),
    Dispatched: (c): Warehouse.WarehouseCart => ({
      id: c.id,
      code: c.code,
      station: null,
      status: "Dispatched",
      pickCount: c.pickCount,
      valueCents: c.valueCents,
      warningCount: c.warningCount,
      blockReason: null,
      blockNote: c.auditNote,
      lastBatchId: c.lastBatchId
    })
  })

export const listLocalizedCarts = (
  state: CartMachineState,
  locale: I18n.AppLocale
): ReadonlyArray<Warehouse.WarehouseCart> => state.carts.map((cart) => toWarehouseCart(cart, locale))

const findCart = (state: CartMachineState, cartId: string): CartLifecycle | undefined =>
  state.carts.find((cart) => cart.id === cartId)

const replaceCart = (carts: ReadonlyArray<CartLifecycle>, updated: CartLifecycle): ReadonlyArray<CartLifecycle> =>
  carts.map((entry) => (entry.id === updated.id ? updated : entry))

const unknownCartError = (cartId: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Unbekannter Wagen „${cartId}“` : `Unknown cart "${cartId}"`
  })

const blockedCartError = (cartCode: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Wagen ${cartCode} ist gesperrt` : `Cart ${cartCode} is blocked`
  })

const ok = <A>(value: A): CartTransitionSuccess<A> => ({ _tag: "Success", value })
const fail = <E>(error: E): CartTransitionFailure<E> => ({ _tag: "Failure", error })

export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "Unblock" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["Unblock"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "Block" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["Block"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "PreflightRelease" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["PreflightRelease"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "Release" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["Release"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "PreflightDispatch" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["PreflightDispatch"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "DispatchStep" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["DispatchStep"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: Extract<CartMachineCommand, { readonly _tag: "RefreshSession" }>,
  locale?: I18n.AppLocale
): readonly [CartCommandOutcomeMap["RefreshSession"], CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: CartMachineCommand,
  locale?: I18n.AppLocale
): readonly [CartTransitionOutcome, CartMachineState]
export function stepCartMachine(
  state: CartMachineState,
  command: CartMachineCommand,
  locale: I18n.AppLocale = "en"
): readonly [CartTransitionOutcome, CartMachineState] {
  switch (command._tag) {
    case "RefreshSession":
      return [ok({ renewed: true }), state]

    case "Unblock": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: "unblockCart" })), state]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      if (command.simulateConflict) {
        return [
          fail(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "spot-has-cart",
              resourceType: "packing-station",
              resourceName: "Bay-A2"
            })
          ),
          state
        ]
      }
      if (cart._tag === "InUse") {
        return [
          fail(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "resource-in-use",
              resourceType: "cart",
              resourceName: cart.code
            })
          ),
          state
        ]
      }
      const updated: CartLifecycle = {
        _tag: "Free",
        id: cart.id,
        code: cart.code,
        pickCount: cart.pickCount,
        valueCents: cart.valueCents,
        warningCount: cart.warningCount,
        lastBatchId: cart.lastBatchId
      }
      return [ok(toWarehouseCart(updated, locale)), { ...state, carts: replaceCart(state.carts, updated) }]
    }

    case "Block": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: "blockCart" })), state]
      }
      const trimmedNote = command.note.trim()
      if ((command.reason === "damage" || command.reason === "other") && trimmedNote.length < 5) {
        return [
          fail(
            new ApiError.ApiError({
              message:
                locale === "de"
                  ? "Bei Schaden oder Sonstigem ist eine Notiz (mind. 5 Zeichen) erforderlich"
                  : "Notes are required (min 5 characters) for damage or other reasons"
            })
          ),
          state
        ]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      const updated: CartLifecycle = {
        _tag: "Blocked",
        id: cart.id,
        code: cart.code,
        pickCount: cart.pickCount,
        valueCents: cart.valueCents,
        warningCount: cart.warningCount,
        lastBatchId: cart.lastBatchId,
        reason: command.reason,
        note: trimmedNote === "" ? null : trimmedNote
      }
      return [ok(toWarehouseCart(updated, locale)), { ...state, carts: replaceCart(state.carts, updated) }]
    }

    case "PreflightRelease": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: "releaseCart" })), state]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      if (cart._tag === "InUse") {
        return [
          fail(
            new Warehouse.CartInUseError({
              cartCode: cart.code,
              station: cart.station
            })
          ),
          state
        ]
      }
      if (cart._tag === "Blocked") {
        return [fail(blockedCartError(cart.code, locale)), state]
      }
      return [
        ok({
          cartId: cart.id,
          cartCode: cart.code,
          pickCount: cart.pickCount
        } satisfies Warehouse.PreflightReleaseResult),
        state
      ]
    }

    case "Release": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: "releaseCart" })), state]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      if (cart._tag === "InUse") {
        return [
          fail(
            new Warehouse.CartInUseError({
              cartCode: cart.code,
              station: cart.station
            })
          ),
          state
        ]
      }
      if (cart._tag === "Blocked") {
        return [fail(blockedCartError(cart.code, locale)), state]
      }
      const clearedPicks = cart.pickCount
      const updated: CartLifecycle = {
        _tag: "Free",
        id: cart.id,
        code: cart.code,
        pickCount: 0,
        valueCents: 0,
        warningCount: 0,
        lastBatchId: cart.lastBatchId
      }
      return [
        ok({
          cart: toWarehouseCart(updated, locale),
          clearedPicks
        } satisfies Warehouse.ReleaseCartResult),
        { ...state, carts: replaceCart(state.carts, updated) }
      ]
    }

    case "PreflightDispatch": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: "dispatchCart" })), state]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      if (command.simulateConflict || cart._tag === "InUse") {
        return [
          fail(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "resource-in-use",
              resourceType: "cart",
              resourceName: cart.code
            })
          ),
          state
        ]
      }
      if (cart._tag === "Blocked") {
        return [fail(blockedCartError(cart.code, locale)), state]
      }
      return [
        ok({
          cartId: cart.id,
          cartCode: cart.code,
          pickCount: cart.pickCount,
          valueCents: cart.valueCents,
          warningCount: cart.warningCount
        } satisfies Warehouse.PreflightDispatchResult),
        state
      ]
    }

    case "DispatchStep": {
      if (command.simulateExpired) {
        return [fail(new Warehouse.SessionExpiredError({ action: `dispatchCart:${command.step}` })), state]
      }
      const cart = findCart(state, command.cartId)
      if (cart === undefined) {
        return [fail(unknownCartError(command.cartId, locale)), state]
      }
      if (cart._tag === "InUse") {
        return [
          fail(
            new Warehouse.ResourceCheckoutConflictError({
              reason: "resource-in-use",
              resourceType: "cart",
              resourceName: cart.code
            })
          ),
          state
        ]
      }
      if (cart._tag === "Blocked") {
        return [fail(blockedCartError(cart.code, locale)), state]
      }
      const trimmedAudit = command.auditNote.trim()
      if ((command.step === "validate" || command.step === "erp") && cart.warningCount > 0 && trimmedAudit.length < 5) {
        return [
          fail(
            new ApiError.ApiError({
              message:
                locale === "de"
                  ? "Bei vorhandenen Warnungen sind mindestens 5 Zeichen für die Prüfnotiz erforderlich"
                  : "Audit note must be at least 5 characters when warnings are present"
            })
          ),
          state
        ]
      }
      const completed = stepOrder.indexOf(command.step) + 1
      if (command.step !== "erp") {
        return [
          ok({
            step: command.step,
            completed,
            total: stepOrder.length,
            batchId: null
          } satisfies Warehouse.DispatchStepResult),
          state
        ]
      }
      const batchId = `BATCH-${String(state.nextBatchNumber).padStart(4, "0")}`
      const updated: CartLifecycle = {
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
        ok({
          step: command.step,
          completed,
          total: stepOrder.length,
          batchId
        } satisfies Warehouse.DispatchStepResult),
        {
          carts: replaceCart(state.carts, updated),
          nextBatchNumber: state.nextBatchNumber + 1
        }
      ]
    }
  }
}
