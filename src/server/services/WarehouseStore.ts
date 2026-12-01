import { Context, Effect, Layer, Ref } from "effect"
import type * as I18n from "../../i18n/I18n.ts"
import type * as Warehouse from "../../warehouse/domain/Warehouse.ts"
import * as WarehouseCartMachine from "./WarehouseCartMachine.ts"

const outcomeToEffect = <A, E>(outcome: WarehouseCartMachine.CartTransitionResult<A, E>): Effect.Effect<A, E> =>
  outcome._tag === "Success" ? Effect.succeed(outcome.value) : Effect.fail(outcome.error)

/**
 * `Ref`-backed warehouse state for `/warehouse` and `POST /rpc/warehouse`.
 * Delegates all transitions atomically inside `Ref.modify` to the pure
 * `WarehouseCartMachine` state machine, preserving typed conflict, busy-cart,
 * and session-expiry outcomes cleanly in-process and over HTTP.
 */
export class WarehouseStore extends Context.Service<WarehouseStore>()(
  "effect-ui-ssr-lazy-routes/server/services/WarehouseStore",
  {
    make: Effect.gen(function* () {
      const stateRef = yield* Ref.make<WarehouseCartMachine.CartMachineState>(
        WarehouseCartMachine.initialCartMachineState()
      )

      const listCarts = Effect.fn("WarehouseStore.listCarts")(function* (locale: I18n.AppLocale = "en") {
        const state = yield* Ref.get(stateRef)
        return WarehouseCartMachine.listLocalizedCarts(state, locale)
      })

      const unblockCart = Effect.fn("WarehouseStore.unblockCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateConflict: boolean
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "Unblock", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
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
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "Block", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
      })

      const preflightReleaseCart = Effect.fn("WarehouseStore.preflightReleaseCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "PreflightRelease", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
      })

      const releaseCart = Effect.fn("WarehouseStore.releaseCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "Release", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
      })

      const preflightDispatchCart = Effect.fn("WarehouseStore.preflightDispatchCart")(function* (
        params: {
          readonly cartId: string
          readonly simulateConflict: boolean
          readonly simulateExpired: boolean
        },
        locale: I18n.AppLocale = "en"
      ) {
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "PreflightDispatch", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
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
        const outcome = yield* Ref.modify(stateRef, (current) =>
          WarehouseCartMachine.stepCartMachine(current, { _tag: "DispatchStep", ...params }, locale)
        )
        return yield* outcomeToEffect(outcome)
      })

      const refreshSession = Ref.modify(stateRef, (current) =>
        WarehouseCartMachine.stepCartMachine(current, { _tag: "RefreshSession" })
      ).pipe(Effect.flatMap(outcomeToEffect))

      return {
        listCarts,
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
