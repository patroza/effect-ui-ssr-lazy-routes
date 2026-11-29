/** @jsxImportSource ilha */
import { Command, defineComponent } from "@ilha/model"
import { Context, Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"
import * as Design from "../design/classes.ts"
import * as I18n from "../i18n/I18n.ts"
import * as Product from "../product/domain/Product.ts"
import * as SearchRpcs from "../search/domain/SearchRpcs.ts"

/**
 * Effect service abstracting product search for the Ilha island.
 * The live layer calls the exact same `SearchRpcs` endpoint (`POST /rpc/search`)
 * that `@effect/ui`'s `ProductsPage` uses, while tests can supply a deterministic
 * in-memory layer via `makeProductsIsland(layer)`.
 */
export class IlhaSearchService extends Context.Service<
  IlhaSearchService,
  {
    readonly search: (
      query: string | undefined,
      locale: I18n.AppLocale
    ) => Effect.Effect<ReadonlyArray<Product.Product>, string>
  }
>()("effect-ui-ssr-lazy-routes/ilha/ProductsIsland/IlhaSearchService") {
  static readonly liveLayer = Layer.effect(
    IlhaSearchService,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient
      return {
        search: (query, locale) => {
          const bcp47 = I18n.configForLocale(locale).bcp47
          const localizedHttp = Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.mapRequest(
              baseClient,
              HttpClientRequest.setHeaders({
                "accept-language": bcp47,
                "x-app-locale": locale
              })
            )
          )
          const protocolLayer = RpcClient.layerProtocolHttp({ url: "/rpc/search" }).pipe(
            Layer.provide(localizedHttp),
            Layer.provide(RpcSerialization.layerJson)
          )
          return Effect.gen(function* () {
            const client = yield* RpcClient.make(SearchRpcs.SearchRpcs)
            return yield* client.searchProducts({ q: query })
          }).pipe(
            Effect.scoped,
            Effect.provide(protocolLayer),
            Effect.mapError((error) => error.message)
          )
        }
      } as const
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}

export const ProductsIslandProps = Schema.Struct({
  locale: I18n.AppLocale,
  initialQuery: Schema.String,
  initialProducts: Schema.Array(Product.Product)
})
export type ProductsIslandProps = typeof ProductsIslandProps.Type

const ProductsIslandModel = Schema.Struct({
  query: Schema.String,
  products: Schema.Array(Product.Product),
  compared: Schema.Array(Schema.String),
  errorMessage: Schema.NullOr(Schema.String)
})

export const ProductsIslandMessage = Schema.Union([
  Schema.TaggedStruct("UpdatedQuery", { text: Schema.String }),
  Schema.TaggedStruct("ToggledCompare", { id: Schema.String }),
  Schema.TaggedStruct("ClickedRefresh", {}),
  Schema.TaggedStruct("SearchSucceeded", { products: Schema.Array(Product.Product) }),
  Schema.TaggedStruct("SearchFailed", { message: Schema.String })
])
export type ProductsIslandMessage = typeof ProductsIslandMessage.Type

const syncUrlQuery = (text: string): void => {
  if (typeof globalThis.window === "undefined" || typeof globalThis.history === "undefined") return
  const nextUrl = new URL(globalThis.window.location.href)
  if (text === "") nextUrl.searchParams.delete("q")
  else nextUrl.searchParams.set("q", text)
  globalThis.history.replaceState(null, "", `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`)
}

const runSearch = (query: string, locale: I18n.AppLocale, debounceMs: number) =>
  Effect.gen(function* () {
    if (debounceMs > 0) {
      yield* Effect.sleep(`${debounceMs} millis`)
    }
    const searchService = yield* IlhaSearchService
    return yield* searchService.search(query === "" ? undefined : query, locale)
  }).pipe(
    Effect.match({
      onFailure: (message): ProductsIslandMessage => ({ _tag: "SearchFailed", message }),
      onSuccess: (products): ProductsIslandMessage => ({ _tag: "SearchSucceeded", products })
    })
  )

/**
 * Debounced switch-mode search command: rapid typing interrupts any previous
 * pending debounce or in-flight RPC request automatically.
 */
export const SearchProductsCommand = Command.make(
  "SearchProducts",
  { mode: "switch" },
  ({ query, locale }: { readonly query: string; readonly locale: I18n.AppLocale }) => runSearch(query, locale, 300)
)

/** Immediate refresh command (no debounce), also tracked via `h.isRunning(RefreshProductsCommand)`. */
export const RefreshProductsCommand = Command.make(
  "RefreshProducts",
  { mode: "switch" },
  ({ query, locale }: { readonly query: string; readonly locale: I18n.AppLocale }) => runSearch(query, locale, 0)
)

const ProductsIslandDefinition = defineComponent({
  name: "ProductsIsland",
  props: ProductsIslandProps,
  model: ProductsIslandModel,
  message: ProductsIslandMessage
})

export const makeProductsIsland = (layer: Layer.Layer<IlhaSearchService>) =>
  ProductsIslandDefinition.make({
    layer,
    init: (_$, props) => ({
      query: props.initialQuery,
      products: props.initialProducts,
      compared: [],
      errorMessage: null
    }),
    update: {
      UpdatedQuery: ($, { text }) => {
        syncUrlQuery(text)
        return $.evolve({ query: text, errorMessage: null }).run(
          SearchProductsCommand({ query: text, locale: $.props.locale })
        )
      },
      ToggledCompare: ($, { id }) =>
        $.evolve({
          compared: (compared) => (compared.includes(id) ? compared.filter((other) => other !== id) : [...compared, id])
        }),
      ClickedRefresh: ($) =>
        $.evolve({ errorMessage: null }).run(RefreshProductsCommand({ query: $.model.query, locale: $.props.locale })),
      SearchSucceeded: ($, { products }) => $.evolve({ products, errorMessage: null }),
      SearchFailed: ($, { message }) => $.evolve({ errorMessage: message })
    },
    view: (h, model) => {
      const i18n = I18n.translatorFor(h.props.locale)
      const { formatCurrency, t } = i18n
      const isSearching = h.isRunning(SearchProductsCommand)
      const isRefreshing = h.isRunning(RefreshProductsCommand)
      const busy = isSearching || isRefreshing
      const status =
        model.products.length === 0
          ? t("products.emptyStatus")
          : t("products.countStatus", { count: model.products.length })

      return (
        <section data-ilha-island="products" class={Design.ui.stack}>
          <div class={`${Design.ui.row} justify-between`}>
            <h1 class={Design.ui.title}>{t("products.heading")}</h1>
            <button
              type="button"
              class={Design.ui.button}
              disabled={busy}
              data-testid="products-refresh"
              onclick={h.send({ _tag: "ClickedRefresh" })}
            >
              {busy ? t("query.refreshing") : t("query.refresh")}
            </button>
          </div>

          <input
            type="search"
            class={Design.ui.input}
            value={model.query}
            placeholder={t("products.searchPlaceholder")}
            aria-label={t("products.searchAria")}
            data-testid="products-search"
            oninput={h.send((event: Event): ProductsIslandMessage | undefined => {
              const target = event.currentTarget
              if (!(target instanceof HTMLInputElement)) return undefined
              return { _tag: "UpdatedQuery", text: target.value }
            })}
          />

          <p class={Design.ui.muted} data-testid="products-compared">
            {t("products.comparedCount", { count: model.compared.length })}
          </p>

          {model.errorMessage !== null ? (
            <div role="alert" class={`${Design.ui.cardError} ${Design.ui.stack}`} data-testid="products-error">
              <div class={`${Design.ui.row} justify-between`}>
                <p class="text-sm font-medium text-red-900 dark:text-red-200">
                  {t("query.refreshFailed", { message: model.errorMessage })}
                </p>
                <button
                  type="button"
                  class={Design.ui.buttonDanger}
                  disabled={busy}
                  data-testid="products-retry"
                  onclick={h.send({ _tag: "ClickedRefresh" })}
                >
                  {t("query.retryRefresh")}
                </button>
              </div>
            </div>
          ) : null}

          <div key="products-content" class={Design.ui.stack} aria-busy={String(busy)}>
            <ul class="flex flex-col divide-y divide-neutral-200 dark:divide-neutral-800">
              {model.products.map((product) => {
                const isCompared = model.compared.includes(product.id)
                return (
                  <li key={product.id} class="flex items-center justify-between gap-3 py-3">
                    <div>
                      <a class={Design.ui.link} href={`/products/${encodeURIComponent(product.id)}`}>
                        {product.name}
                      </a>
                      <span class={Design.ui.muted}>{` — ${formatCurrency(product.priceCents)}`}</span>
                    </div>
                    <button
                      type="button"
                      class={Design.ui.button}
                      aria-pressed={String(isCompared)}
                      data-testid={`compare-${product.id}`}
                      onclick={h.send({ _tag: "ToggledCompare", id: product.id })}
                    >
                      {t("products.compare")}
                    </button>
                  </li>
                )
              })}
            </ul>
            <p class={Design.ui.muted} data-testid="products-status">
              {status}
            </p>
          </div>
        </section>
      )
    }
  })

export const ProductsIsland = makeProductsIsland(IlhaSearchService.liveLayer)
