import { Effect } from "effect"
import * as OrderRpcs from "../../order/domain/OrderRpcs.ts"
import * as ServerLocale from "../locale.ts"
import * as OrderStore from "../services/OrderStore.ts"

/** Live RPC handlers for `OrderRpcs`, forwarding request locale to `OrderStore`. */
export const OrderHandlersLayer = OrderRpcs.OrderRpcs.toLayer(
  Effect.gen(function* () {
    const orders = yield* OrderStore.OrderStore
    return {
      checkOrderCode: ({ code }) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => orders.checkOrderCode(code, locale)),
      validatePromoCode: ({ code }) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => orders.validatePromoCode(code, locale)),
      submitOrder: ({ order }) =>
        Effect.flatMap(ServerLocale.requestLocale, (locale) => orders.submitOrder(order, locale))
    }
  })
)
