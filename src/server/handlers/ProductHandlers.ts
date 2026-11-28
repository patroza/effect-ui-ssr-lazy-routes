import { Effect } from "effect"
import * as ProductRpcs from "../../product/domain/ProductRpcs.ts"
import * as ApiError from "../../rpc/domain/ApiError.ts"
import * as ServerLocale from "../locale.ts"
import * as BookmarkStore from "../services/BookmarkStore.ts"
import * as CatalogStore from "../services/CatalogStore.ts"

/** Live RPC handlers for `ProductRpcs` — yields only `CatalogStore` and `BookmarkStore`. */
export const ProductHandlersLayer = ProductRpcs.ProductRpcs.toLayer(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.CatalogStore
    const bookmarks = yield* BookmarkStore.BookmarkStore
    return {
      getProduct: ({ id }) => Effect.flatMap(ServerLocale.requestLocale, (locale) => catalog.find(id, locale)),
      bookmarkProduct: ({ id }) =>
        Effect.gen(function* () {
          const locale = yield* ServerLocale.requestLocale
          if (!(yield* catalog.exists(id))) {
            return yield* new ApiError.ApiError({
              message: locale === "de" ? `Produkt „${id}“ nicht gefunden` : `Product "${id}" not found`
            })
          }
          yield* bookmarks.bookmark(id)
        })
    }
  })
)
