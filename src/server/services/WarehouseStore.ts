import { Context, Effect, Layer, Ref } from "effect"
import type * as I18n from "../../i18n/I18n.ts"
import * as ApiError from "../../rpc/domain/ApiError.ts"
import * as Warehouse from "../../warehouse/domain/Warehouse.ts"

type StoredNote = string | { readonly en: string; readonly de: string } | null

interface StoredWarehouseCart extends Omit<Warehouse.WarehouseCart, "blockNote"> {
  readonly blockNote: StoredNote
}

const resolveNote = (note: StoredNote, locale: I18n.AppLocale): string | null => {
  if (note === null || typeof note === "string") return note
  return note[locale]
}

const toLocalizedCart = (cart: StoredWarehouseCart, locale: I18n.AppLocale): Warehouse.WarehouseCart => ({
  ...cart,
  blockNote: resolveNote(cart.blockNote, locale)
})

const unknownCartError = (cartId: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Unbekannter Wagen „${cartId}“` : `Unknown cart "${cartId}"`
  })

const cartBlockedError = (cartCode: string, locale: I18n.AppLocale): ApiError.ApiError =>
  new ApiError.ApiError({
    message: locale === "de" ? `Wagen ${cartCode} ist gesperrt` : `Cart ${cartCode} is blocked`
  })

const replaceCart = (
  carts: ReadonlyArray<StoredWarehouseCart>,
  updated: StoredWarehouseCart
): ReadonlyArray<StoredWarehouseCart> => carts.map((entry) => (entry.id === updated.id ? updated : entry))

const trimToNull = (value: string): string | null => {
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

interface WarehouseStoreState {
  readonly carts: ReadonlyArray<StoredWarehouseCart>
  readonly nextBatchNumber: number
}

const seedCarts: ReadonlyArray<StoredWarehouseCart> = [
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

const stepOrder: ReadonlyArray<Warehouse.DispatchStepKey> = ["validate", "reserve", "print", "erp"]

/**
 * `Ref`-backed warehouse state for `/warehouse` and `POST /rpc/warehouse`.
 * Exercises conflict errors (`ResourceCheckoutConflictError`), busy cart errors
 * (`CartInUseError`), simulated session expiry (`SessionExpiredError`),
 * optimistic unblocking, blocking forms, release confirmations, and 4-step
 * dispatch commits cleanly in-process and over HTTP.
 */
export class WarehouseStore extends Context.Service<WarehouseStore>()(
  "effect-ui-ssr-lazy-routes/server/services/WarehouseStore",
  {
    make: Effect.gen(function* () {
      const stateRef = yield* Ref.make<WarehouseStoreState>({
        carts: seedCarts,
        nextBatchNumber: 1
      })

      const findCart = (state: WarehouseStoreState, cartId: string): StoredWarehouseCart | undefined =>
        state.carts.find((cart) => cart.id === cartId)

      const listCarts = Effect.fn("WarehouseStore.listCarts")(function* (locale: I18n.AppLocale = "en") {
        const state = yield* Ref.get(stateRef)
        return state.carts.map((cart) => toLocalizedCart(cart, locale))
      })

      const getNextBatchNumber = Effect.map(Ref.get(stateRef), (state) => state.nextBatchNumber)

      const unblockCart = Effect.fn("WarehouseStore.unblockCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateConflict: boolean
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: "unblockCart" })
        }
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [Effect.Effect<Warehouse.WarehouseCart, Warehouse.WarehouseDomainError>, WarehouseStoreState] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            if (params.simulateConflict) {
              return [
                Effect.fail(
                  new Warehouse.ResourceCheckoutConflictError({
                    reason: "spot-has-cart",
                    resourceType: "packing-station",
                    resourceName: "Bay-A2"
                  })
                ),
                current
              ]
            }
            if (cart.status === "InUse") {
              return [
                Effect.fail(
                  new Warehouse.ResourceCheckoutConflictError({
                    reason: "resource-in-use",
                    resourceType: "cart",
                    resourceName: cart.code
                  })
                ),
                current
              ]
            }
            const updated: StoredWarehouseCart = {
              ...cart,
              status: "Free",
              station: null,
              blockReason: null,
              blockNote: null
            }
            return [
              Effect.succeed(toLocalizedCart(updated, locale)),
              { ...current, carts: replaceCart(current.carts, updated) }
            ]
          }
        )
        return yield* outcome
      })

      const blockCart = Effect.fn("WarehouseStore.blockCart")(function* (
        params: {
          readonly cartId: string
          readonly reason: Warehouse.BlockReason
          readonly note: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: "blockCart" })
        }
        if ((params.reason === "damage" || params.reason === "other") && params.note.trim().length < 5) {
          return yield* new ApiError.ApiError({
            message:
              locale === "de"
                ? "Bei Schaden oder Sonstigem ist eine Notiz (mind. 5 Zeichen) erforderlich"
                : "Notes are required (min 5 characters) for damage or other reasons"
          })
        }
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [Effect.Effect<Warehouse.WarehouseCart, Warehouse.WarehouseDomainError>, WarehouseStoreState] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            const updated: StoredWarehouseCart = {
              ...cart,
              status: "Blocked",
              station: null,
              blockReason: params.reason,
              blockNote: trimToNull(params.note)
            }
            return [
              Effect.succeed(toLocalizedCart(updated, locale)),
              { ...current, carts: replaceCart(current.carts, updated) }
            ]
          }
        )
        return yield* outcome
      })

      const preflightReleaseCart = Effect.fn("WarehouseStore.preflightReleaseCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: "releaseCart" })
        }
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [
            Effect.Effect<Warehouse.PreflightReleaseResult, Warehouse.WarehouseDomainError>,
            WarehouseStoreState
          ] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            if (cart.status === "InUse") {
              return [
                Effect.fail(
                  new Warehouse.CartInUseError({
                    cartCode: cart.code,
                    station: cart.station ?? "Packstation"
                  })
                ),
                current
              ]
            }
            if (cart.status === "Blocked") {
              return [Effect.fail(cartBlockedError(cart.code, locale)), current]
            }
            return [
              Effect.succeed({
                cartId: cart.id,
                cartCode: cart.code,
                pickCount: cart.pickCount
              } satisfies Warehouse.PreflightReleaseResult),
              current
            ]
          }
        )
        return yield* outcome
      })

      const releaseCart = Effect.fn("WarehouseStore.releaseCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: "releaseCart" })
        }
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [
            Effect.Effect<Warehouse.ReleaseCartResult, Warehouse.WarehouseDomainError>,
            WarehouseStoreState
          ] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            if (cart.status === "InUse") {
              return [
                Effect.fail(
                  new Warehouse.CartInUseError({
                    cartCode: cart.code,
                    station: cart.station ?? "Packstation"
                  })
                ),
                current
              ]
            }
            if (cart.status === "Blocked") {
              return [Effect.fail(cartBlockedError(cart.code, locale)), current]
            }
            const updated: StoredWarehouseCart = {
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
              Effect.succeed({
                cart: toLocalizedCart(updated, locale),
                clearedPicks: cart.pickCount
              } satisfies Warehouse.ReleaseCartResult),
              { ...current, carts: replaceCart(current.carts, updated) }
            ]
          }
        )
        return yield* outcome
      })

      const preflightDispatchCart = Effect.fn("WarehouseStore.preflightDispatchCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateConflict: boolean
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: "dispatchCart" })
        }
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [
            Effect.Effect<Warehouse.PreflightDispatchResult, Warehouse.WarehouseDomainError>,
            WarehouseStoreState
          ] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            if (params.simulateConflict || cart.status === "InUse") {
              return [
                Effect.fail(
                  new Warehouse.ResourceCheckoutConflictError({
                    reason: "resource-in-use",
                    resourceType: "cart",
                    resourceName: cart.code
                  })
                ),
                current
              ]
            }
            if (cart.status === "Blocked") {
              return [Effect.fail(cartBlockedError(cart.code, locale)), current]
            }
            return [
              Effect.succeed({
                cartId: cart.id,
                cartCode: cart.code,
                pickCount: cart.pickCount,
                valueCents: cart.valueCents,
                warningCount: cart.warningCount
              } satisfies Warehouse.PreflightDispatchResult),
              current
            ]
          }
        )
        return yield* outcome
      })

      const dispatchCartStep = Effect.fn("WarehouseStore.dispatchCartStep")(function* (
        params: {
          readonly cartId: string
          readonly step: Warehouse.DispatchStepKey
          readonly auditNote: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        if (params.simulateExpired) {
          return yield* new Warehouse.SessionExpiredError({ action: `dispatchCart:${params.step}` })
        }
        const completed = stepOrder.indexOf(params.step) + 1
        const outcome = yield* Ref.modify(
          stateRef,
          (
            current
          ): readonly [
            Effect.Effect<Warehouse.DispatchStepResult, Warehouse.WarehouseDomainError>,
            WarehouseStoreState
          ] => {
            const cart = findCart(current, params.cartId)
            if (cart === undefined) {
              return [Effect.fail(unknownCartError(params.cartId, locale)), current]
            }
            if (cart.status === "InUse") {
              return [
                Effect.fail(
                  new Warehouse.ResourceCheckoutConflictError({
                    reason: "resource-in-use",
                    resourceType: "cart",
                    resourceName: cart.code
                  })
                ),
                current
              ]
            }
            if (cart.status === "Blocked") {
              return [Effect.fail(cartBlockedError(cart.code, locale)), current]
            }
            if (params.step === "validate" && cart.warningCount > 0 && params.auditNote.trim().length < 5) {
              return [
                Effect.fail(
                  new ApiError.ApiError({
                    message:
                      locale === "de"
                        ? "Bei vorhandenen Warnungen sind mindestens 5 Zeichen für die Prüfnotiz erforderlich"
                        : "Audit note must be at least 5 characters when warnings are present"
                  })
                ),
                current
              ]
            }
            if (params.step !== "erp") {
              return [
                Effect.succeed({
                  step: params.step,
                  completed,
                  total: stepOrder.length,
                  batchId: null
                } satisfies Warehouse.DispatchStepResult),
                current
              ]
            }
            const id = `BATCH-${String(current.nextBatchNumber).padStart(4, "0")}`
            const updated: StoredWarehouseCart = {
              ...cart,
              status: "Dispatched",
              station: null,
              blockReason: null,
              blockNote: trimToNull(params.auditNote),
              lastBatchId: id
            }
            return [
              Effect.succeed({
                step: params.step,
                completed,
                total: stepOrder.length,
                batchId: id
              } satisfies Warehouse.DispatchStepResult),
              {
                carts: replaceCart(current.carts, updated),
                nextBatchNumber: current.nextBatchNumber + 1
              }
            ]
          }
        )
        return yield* outcome
      })

      const refreshSession = Effect.succeed({ renewed: true })

      return {
        listCarts,
        getNextBatchNumber,
        unblockCart,
        blockCart,
        preflightReleaseCart,
        releaseCart,
        preflightDispatchCart,
        dispatchCartStep,
        refreshSession
      } as const
    })
  }
) {
  static readonly layer = Layer.effect(this, this.make)
}
