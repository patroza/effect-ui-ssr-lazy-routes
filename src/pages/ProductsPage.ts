import { Command, Component, Head, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Input, Toggle } from "@effect/ui-kit"
import { Effect, Schema } from "effect"
import type { AsyncResult } from "effect/reactivity"
import * as Design from "../design/classes.ts"
import * as QueryResult from "../design/queryResult.ts"
import * as I18n from "../i18n/I18n.ts"
import * as Product from "../product/domain/Product.ts"
import * as Routes from "../routes.ts"
import * as SearchProducts from "../search/queries/SearchProducts.ts"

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

const renderProductResults = (
  h: Html.H<typeof ProductsPageMessage.Type>,
  products: ReadonlyArray<Product.Product>,
  compared: ReadonlyArray<string>,
  waiting: boolean,
  i18n: I18n.I18nTranslator
) => {
  const { formatCurrency, t } = i18n
  const status =
    products.length === 0 ? t("products.emptyStatus") : t("products.countStatus", { count: products.length })
  return h.div
    .key("products-content")
    .class(Design.ui.stack)
    .attr("aria-busy", String(waiting))
    .children(
      h.ul.class("flex flex-col divide-y divide-neutral-200 dark:divide-neutral-800").children(
        products.map((product) =>
          h.li
            .key(product.id)
            .class("flex items-center justify-between gap-3 py-3")
            .children(
              h.div.children(
                h.a
                  .class(Design.ui.link)
                  .attr("href", Routes.AppRoute.print(Routes.AppRoute.ProductDetail({ params: { id: product.id } })))
                  .children(product.name),
                h.span.class(Design.ui.muted).children(` — ${formatCurrency(product.priceCents)}`)
              ),
              Toggle(h, {
                props: { pressed: compared.includes(product.id) },
                onToggle: () => ProductsPageMessage.ToggledCompare({ id: product.id })
              })
                .class(
                  `${Design.ui.button} data-[pressed]:border-neutral-900 data-[pressed]:bg-neutral-900 data-[pressed]:text-white dark:data-[pressed]:border-neutral-100 dark:data-[pressed]:bg-neutral-100 dark:data-[pressed]:text-neutral-900`
                )
                .children(compared.includes(product.id) ? t("products.removeFromCompare") : t("products.compare"))
            )
        )
      ),
      h.p.class(Design.ui.muted).attr("data-testid", "products-status").children(status)
    )
}

const renderResultsSection = <E>(
  h: Html.H<typeof ProductsPageMessage.Type>,
  query: AsyncResult.AsyncResult<Parameters<typeof renderProductResults>[1], E>,
  compared: ReadonlyArray<string>,
  i18n: I18n.I18nTranslator
) => {
  const { t } = i18n
  const results = QueryResult.read(query)
  if (QueryResult.isInitial(results)) {
    return h.p.class(Design.ui.muted).attr("data-testid", "products-status").children(t("products.searching"))
  }
  if (QueryResult.isFailure(results)) {
    return QueryResult.errorPanel(h, results, {
      title: t("products.loadErrorTitle"),
      heading: 2,
      onRetry: ProductsPageMessage.ClickedRefresh(),
      t
    })
  }
  return h.div.class(Design.ui.stack).children(
    QueryResult.refreshErrorBanner(h, results, {
      onRetry: ProductsPageMessage.ClickedRefresh(),
      t
    }),
    renderProductResults(h, results.data, compared, results.waiting, i18n)
  )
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
  view: (h, model) => {
    const i18n = I18n.translatorFor(h.props.locale ?? "en")
    const { t } = i18n
    const q = h.props.route.search.q
    return h.section
      .attr("data-page-chunk", PRODUCTS_PAGE_CHUNK)
      .attr("data-product-schema", Product.PRODUCT_SCHEMA_CHUNK)
      .attr("data-query", SearchProducts.SEARCH_PRODUCTS_QUERY_CHUNK)
      .class(Design.ui.stack)
      .children(
        h.div.class(`${Design.ui.row} justify-between`).children(
          h.h1.class(Design.ui.title).children(t("products.heading")),
          QueryResult.refreshButton(h, h.queries.results, {
            onRefresh: ProductsPageMessage.ClickedRefresh(),
            testId: "products-refresh",
            t
          })
        ),
        Input(h, {
          props: { value: q ?? "" },
          onUpdate: ({ value }) => ProductsPageMessage.UpdatedQuery({ text: value })
        })
          .class(Design.ui.input)
          .attrs({
            type: "search",
            placeholder: t("products.searchPlaceholder"),
            "aria-label": t("products.searchAria"),
            "data-testid": "products-search"
          }),
        h.p
          .class(Design.ui.muted)
          .attr("data-testid", "products-compared")
          .children(t("products.comparedCount", { count: model.compared.length })),
        renderResultsSection(h, h.queries.results, model.compared, i18n)
      )
  }
})

/**
 * The page with its own Layer: `SearchProducts` calls `SearchRpcs` over the
 * root-provided `RpcClient.Protocol`. `Component.provide` keeps the query and
 * its RPC group inside the Products chunk.
 */
export const ProductsPage = ProductsPageNoDeps.pipe(Component.provide(SearchProducts.SearchProducts.layer))
