import { Context, Effect, Layer, Option } from "effect"
import type * as I18n from "../../i18n/I18n.ts"
import type * as Product from "../../product/domain/Product.ts"
import * as BookmarkStore from "./BookmarkStore.ts"

interface LocalizedCopy {
  readonly name: string
  readonly blurb: string
}

interface SeedProduct {
  readonly id: string
  readonly priceCents: number
  readonly copy: Readonly<Record<I18n.AppLocale, LocalizedCopy>>
}

const seedProducts: ReadonlyArray<SeedProduct> = [
  {
    id: "1",
    priceCents: 3400,
    copy: {
      en: { name: "Ceramic pour-over", blurb: "Slow coffee, tidy cleanup." },
      de: { name: "Keramik-Handfilter", blurb: "Langsamer Kaffee, sauberes Aufräumen." }
    }
  },
  {
    id: "7",
    priceCents: 4900,
    copy: {
      en: { name: "Walnut desk tray", blurb: "Keeps small things in one place." },
      de: { name: "Nussbaum-Schreibtischablage", blurb: "Hält Kleinteile ordentlich an einem Platz." }
    }
  },
  {
    id: "13",
    priceCents: 5200,
    copy: {
      en: { name: "Linen apron", blurb: "Washes soft, wears long." },
      de: { name: "Leinenschürze", blurb: "Wird beim Waschen weich und hält lange." }
    }
  },
  {
    id: "21",
    priceCents: 1800,
    copy: {
      en: { name: "Brass bookmark", blurb: "A page-keeper that ages well." },
      de: { name: "Messing-Lesezeichen", blurb: "Ein Lesezeichen, das schön altert." }
    }
  },
  {
    id: "42",
    priceCents: 1200,
    copy: {
      en: { name: "Field notebook", blurb: "Dot grid, lay-flat binding." },
      de: { name: "Feldnotizbuch", blurb: "Punktraster, flach aufliegende Bindung." }
    }
  },
  {
    id: "64",
    priceCents: 1600,
    copy: {
      en: { name: "Enamel camp mug", blurb: "Light, loud, and unbreakable." },
      de: { name: "Emaille-Campingbecher", blurb: "Leicht, robust und unzerbrechlich." }
    }
  }
]

const toLocalizedProduct = (
  item: SeedProduct,
  locale: I18n.AppLocale,
  bookmarked: ReadonlySet<string>
): Product.Product => {
  const { blurb, name } = item.copy[locale]
  return {
    id: item.id,
    name,
    priceCents: item.priceCents,
    blurb,
    bookmarked: bookmarked.has(item.id)
  }
}

/**
 * Server-only product catalog store. Holds the seed dataset and joins it with
 * `BookmarkStore` so bookmark mutations are reflected in subsequent reads.
 */
export class CatalogStore extends Context.Service<CatalogStore>()(
  "effect-ui-ssr-lazy-routes/server/services/CatalogStore",
  {
    make: Effect.gen(function* () {
      const bookmarks = yield* BookmarkStore.BookmarkStore

      const search = Effect.fn("CatalogStore.search")(function* (
        query: string | undefined,
        locale: I18n.AppLocale = "en"
      ) {
        const needle = query?.trim().toLowerCase() ?? ""
        const bookmarked = yield* bookmarks.all
        const matched =
          needle === ""
            ? seedProducts
            : seedProducts.filter((product) => {
                const { blurb, name } = product.copy[locale]
                return `${name} ${blurb}`.toLowerCase().includes(needle)
              })
        return matched.map((item) => toLocalizedProduct(item, locale, bookmarked))
      })

      const find = Effect.fn("CatalogStore.find")(function* (id: string, locale: I18n.AppLocale = "en") {
        const item = seedProducts.find((product) => product.id === id)
        if (item === undefined) return Option.none<Product.Product>()
        const bookmarked = yield* bookmarks.all
        return Option.some(toLocalizedProduct(item, locale, bookmarked))
      })

      const exists = Effect.fn("CatalogStore.exists")(function* (id: string) {
        return seedProducts.some((product) => product.id === id)
      })

      return { search, find, exists } as const
    })
  }
) {
  static readonly layer = Layer.effect(this, this.make)
}
