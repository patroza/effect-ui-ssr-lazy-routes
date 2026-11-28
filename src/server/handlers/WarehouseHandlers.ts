import { Effect } from "effect"
import * as WarehouseRpcs from "../../warehouse/domain/WarehouseRpcs.ts"
import * as ServerLocale from "../locale.ts"
import * as WarehouseStore from "../services/WarehouseStore.ts"

/** Live RPC handlers for `WarehouseRpcs` — yields only `WarehouseStore`. */
export const WarehouseHandlersLayer = WarehouseRpcs.WarehouseRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* WarehouseStore.WarehouseStore
    return {
      getWarehouseCarts: () => Effect.flatMap(ServerLocale.requestLocale, (locale) => store.listCarts(locale)),
      unblockCart: (params) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => store.unblockCart(params, locale)),
      blockCart: (params) => Effect.flatMap(ServerLocale.requestLocale, (locale) => store.blockCart(params, locale)),
      preflightReleaseCart: (params) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => store.preflightReleaseCart(params, locale)),
      releaseCart: (params) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => store.releaseCart(params, locale)),
      preflightDispatchCart: (params) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => store.preflightDispatchCart(params, locale)),
      dispatchCartStep: (params) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => store.dispatchCartStep(params, locale)),
      refreshSession: () => store.refreshSession
    }
  })
)
