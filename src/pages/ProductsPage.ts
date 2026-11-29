import { Command, Component, Head, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import * as I18n from "../i18n/I18n.ts"
import * as Routes from "../routes.ts"
import * as SearchProducts from "../search/queries/SearchProducts.ts"
import * as ProductsView from "./ProductsView.tsrx"

/** Marker proving which chunk this page lands in (see scripts/verify-bundles.ts). */
const PRODUCTS_PAGE_CHUNK = "SENTINEL:products-page"

// A one-case subset of the union, so the page can take its whole route as props
// and pass it to `Router.patchSearch`.
const ProductsRoute = Routes.AppRoute.subset(["Products"])

const ProductsPageMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { text: Schema.String },
  ToggledCompare: { id: Schema.String },
  ClickedRefresh: {}
})

const RefreshProducts = Command.make("RefreshProducts", { args: { q: Schema.optional(Schema.String) } }, ({ q }) =>
  SearchProducts.SearchProducts.invalidate({ q }).pipe(Effect.as(Component.noop))
)

const productsViewActions: ProductsView.ProductsViewActions<typeof ProductsPageMessage.Type> = {
  onUpdateQuery: (text) => ProductsPageMessage.UpdatedQuery({ text }),
  onToggleCompare: (id) => ProductsPageMessage.ToggledCompare({ id }),
  onRefresh: () => ProductsPageMessage.ClickedRefresh()
}

const ProductsPageNoDeps = Html.component({
  name: "ProductsPage",
  props: Schema.Struct({
    route: ProductsRoute,
    locale: Schema.optionalKey(I18n.AppLocale)
  }),
  // The compare list is local state: it is serialized by the server and adopted
  // by the client on hydration, and survives search updates (no remount).
  model: Schema.Struct({ compared: Schema.Array(Schema.String) }),
  message: ProductsPageMessage,
  // The results are fetched by the query (and shipped in the server's `~query`),
  // never copied into the Model.
  queries: {
    results: {
      query: SearchProducts.SearchProducts,
      // The input writes every keystroke to the URL; wait for typing to pause before fetching.
      debounce: "300 millis",
      args: ({ props }) => ({ q: props.route.search.q })
    }
  }
}).make({
  init: () => ({ compared: [] }),
  update: ($, message) =>
    ProductsPageMessage.match(message, {
      // The URL is the only copy of the query: write it with `patchSearch` and
      // the new route comes back as props through the root.
      UpdatedQuery: ({ text }) =>
        $.run(Router.patchSearch(Routes.AppRoute, $.props.route, { q: text || undefined }).pipe(Command.asNoop)),
      ToggledCompare: ({ id }) =>
        $.evolve({
          compared: (compared) => (compared.includes(id) ? compared.filter((other) => other !== id) : [...compared, id])
        }),
      ClickedRefresh: () => $.run(RefreshProducts.make({ q: $.props.route.search.q }))
    }),
  head: ($) => [Head.title(I18n.translatorFor($.props.locale ?? "en").t("products.pageTitle"))],
  view: (h, model) =>
    ProductsView.renderProductsPage(h, {
      pageChunk: PRODUCTS_PAGE_CHUNK,
      queryText: h.props.route.search.q,
      results: h.queries.results,
      compared: model.compared,
      i18n: I18n.translatorFor(h.props.locale ?? "en"),
      actions: productsViewActions
    })
})

/**
 * The page with its own Layer: `SearchProducts` calls `SearchRpcs` over the
 * root-provided `RpcClient.Protocol`. `Component.provide` keeps the query and
 * its RPC group inside the Products chunk.
 */
export const ProductsPage = ProductsPageNoDeps.pipe(Component.provide(SearchProducts.SearchProducts.layer))
