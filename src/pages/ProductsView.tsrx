import type { Html } from "@effect/ui/html"
import { Input, Toggle } from "@effect/ui-kit"
import type { AsyncResult } from "effect/reactivity"
import * as Design from "../design/classes.ts"
import * as QueryResult from "../design/queryResult.ts"
import type * as I18n from "../i18n/I18n.ts"
import * as Product from "../product/domain/Product.ts"
import * as Routes from "../routes.ts"
import * as SearchProducts from "../search/queries/SearchProducts.ts"

export interface ProductsViewActions<Msg> {
  readonly onUpdateQuery: (text: string) => Msg
  readonly onToggleCompare: (id: string) => Msg
  readonly onRefresh: () => Msg
}

export interface ProductsPageViewProps<Msg, E> {
  readonly pageChunk: string
  readonly queryText: string | undefined
  readonly results: AsyncResult.AsyncResult<ReadonlyArray<Product.Product>, E>
  readonly compared: ReadonlyArray<string>
  readonly i18n: I18n.I18nTranslator
  readonly actions: ProductsViewActions<Msg>
}

const renderProductResults = <Msg,>(
  h: Html.H<Msg>,
  products: ReadonlyArray<Product.Product>,
  compared: ReadonlyArray<string>,
  waiting: boolean,
  i18n: I18n.I18nTranslator,
  actions: ProductsViewActions<Msg>
) => @{
  const { formatCurrency, t } = i18n
  const status =
    products.length === 0 ? t("products.emptyStatus") : t("products.countStatus", { count: products.length })
  <div key="products-content" class={Design.ui.stack} aria-busy={String(waiting)}>
    <ul class="flex flex-col divide-y divide-neutral-200 dark:divide-neutral-800">
      @for (const product of products; key product.id) {
        <li class="flex items-center justify-between gap-3 py-3">
          <div>
            <a
              class={Design.ui.link}
              href={Routes.AppRoute.print(Routes.AppRoute.ProductDetail({ params: { id: product.id } }))}
            >
              {product.name}
            </a>
            <span class={Design.ui.muted}>{` — ${formatCurrency(product.priceCents)}`}</span>
          </div>
          {Toggle(h, {
            props: { pressed: compared.includes(product.id) },
            onToggle: () => actions.onToggleCompare(product.id)
          })
            .class(Design.ui.button)
            .children(t("products.compare"))}
        </li>
      } @empty {
        <li class="py-3 text-sm text-neutral-500 dark:text-neutral-400" data-testid="products-empty">
          {t("products.emptyStatus")}
        </li>
      }
    </ul>
    <p class={Design.ui.muted} data-testid="products-status">{status}</p>
  </div>
}

const renderResultsSection = <Msg, E>(
  h: Html.H<Msg>,
  query: AsyncResult.AsyncResult<ReadonlyArray<Product.Product>, E>,
  compared: ReadonlyArray<string>,
  i18n: I18n.I18nTranslator,
  actions: ProductsViewActions<Msg>
) => @{
  const { t } = i18n
  const results = QueryResult.read(query)
  @if (QueryResult.isInitial(results)) {
    <p class={Design.ui.muted} data-testid="products-status">{t("products.searching")}</p>
  } @else if (QueryResult.isFailure(results)) {
    QueryResult.errorPanel(h, results, {
      title: t("products.loadErrorTitle"),
      heading: 2,
      onRetry: actions.onRefresh(),
      t
    })
  } @else {
    <div class={Design.ui.stack}>
      {QueryResult.refreshErrorBanner(h, results, {
        onRetry: actions.onRefresh(),
        t
      })}
      {renderProductResults(h, results.data, compared, results.waiting, i18n, actions)}
    </div>
  }
}

export const renderProductsPage = <Msg, E>(h: Html.H<Msg>, viewProps: ProductsPageViewProps<Msg, E>) => @{
  const { i18n, actions, compared, pageChunk, queryText, results } = viewProps
  const { t } = i18n
  <section
    data-page-chunk={pageChunk}
    data-product-schema={Product.PRODUCT_SCHEMA_CHUNK}
    data-query={SearchProducts.SEARCH_PRODUCTS_QUERY_CHUNK}
    class={Design.ui.stack}
  >
    <div class={`${Design.ui.row} justify-between`}>
      <h1 class={Design.ui.title}>{t("products.heading")}</h1>
      {QueryResult.refreshButton(h, results, {
        onRefresh: actions.onRefresh(),
        testId: "products-refresh",
        t
      })}
    </div>
    {Input(h, {
      props: { value: queryText ?? "" },
      onUpdate: ({ value }) => actions.onUpdateQuery(value)
    })
      .class(Design.ui.input)
      .attrs({
        type: "search",
        placeholder: t("products.searchPlaceholder"),
        "aria-label": t("products.searchAria"),
        "data-testid": "products-search"
      })}
    <p class={Design.ui.muted} data-testid="products-compared">
      {t("products.comparedCount", { count: compared.length })}
    </p>
    {renderResultsSection(h, results, compared, i18n, actions)}
  </section>
}
