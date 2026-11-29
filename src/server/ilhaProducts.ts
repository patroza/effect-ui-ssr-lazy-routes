import { Effect, Schema } from "effect"
import { renderToString } from "ilha"
import * as I18n from "../i18n/I18n.ts"
import * as ProductsIsland from "../ilha/ProductsIsland.tsx"
import * as JsonString from "../lib/jsonString.ts"
import * as Assets from "./assets.ts"
import * as CatalogStore from "./services/CatalogStore.ts"

const encodeProps = Schema.encodeSync(JsonString.jsonString(ProductsIsland.ProductsIslandProps))

const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

const serializeInlineJson = (value: ProductsIsland.ProductsIslandProps): string =>
  encodeProps(value).replaceAll("<", "\\u003c")

/**
 * Server-renders `/ilha/products` as a standalone Ilha island.
 *
 * Unlike `@effect/ui`'s `HtmlServer.renderToHtml` (which awaits `Query.Service`
 * fetches and ships them in `~query`), Ilha's `renderToString` does NOT execute
 * `@ilha/model` `init` commands or await async data loads during SSR. Therefore
 * the server preloads initial products directly from `CatalogStore` and passes
 * them via `props` (serialized into `#ilha-props` for client hydration), while
 * `@ilha/model` serializes the island's `model` snapshot into `data-ilha-state`.
 */
export const renderIlhaProductsPageEffect = Effect.fn("renderIlhaProductsPage")(function* (
  url: URL,
  assets: Assets.PageAssets,
  locale: I18n.AppLocale
) {
  const query = url.searchParams.get("q") ?? ""
  yield* Effect.promise(() => I18n.preloadLocale(locale))
  const catalog = yield* CatalogStore.CatalogStore
  const initialProducts = yield* catalog.search(query === "" ? undefined : query, locale)

  const props: ProductsIsland.ProductsIslandProps = {
    locale,
    initialQuery: query,
    initialProducts
  }

  const islandHtml = yield* Effect.promise(() => renderToString(() => ProductsIsland.ProductsIsland({ props })))
  const { t } = I18n.translatorFor(locale)
  const title = t("app.titleTemplate", { title: t("products.pageTitle") })
  const currentHref = `${url.pathname}${url.search}`

  const locales: ReadonlyArray<{ readonly code: I18n.AppLocale; readonly label: string }> = [
    { code: "en", label: t("nav.localeEn") },
    { code: "de", label: t("nav.localeDe") }
  ]
  const localeButtons = locales
    .map(
      (entry) =>
        `<button type="submit" name="locale" value="${entry.code}" aria-pressed="${String(entry.code === locale)}" class="rounded-md border px-2 py-1 text-xs font-medium ${
          entry.code === locale
            ? "border-neutral-900 bg-neutral-900 text-white dark:border-neutral-100 dark:bg-neutral-100 dark:text-neutral-900"
            : "border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
        }">${escapeHtml(entry.label)}</button>`
    )
    .join("")

  return `<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    ${Assets.renderAssetTags(assets)}
  </head>
  <body class="min-h-screen bg-white text-neutral-900 antialiased dark:bg-neutral-950 dark:text-neutral-100">
    <div class="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6">
      <header class="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <nav class="flex flex-wrap items-center gap-2" aria-label="${escapeHtml(t("nav.primaryAria"))}">
          <a href="/" class="rounded-md px-3 py-1.5 text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100">${escapeHtml(t("nav.home"))}</a>
          <a href="/products" class="rounded-md px-3 py-1.5 text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100">${escapeHtml(t("nav.products"))}</a>
          <span class="rounded-md bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-neutral-100 dark:text-neutral-900" aria-current="page">Ilha</span>
        </nav>
        <form method="post" action="/locale" class="flex items-center gap-1" aria-label="${escapeHtml(t("nav.languageLabel"))}">
          <input type="hidden" name="next" value="${escapeHtml(currentHref)}">
          ${localeButtons}
        </form>
      </header>
      <main id="ilha-root">${islandHtml}</main>
    </div>
    <script type="application/json" id="ilha-props">${serializeInlineJson(props)}</script>
  </body>
</html>
`
})
