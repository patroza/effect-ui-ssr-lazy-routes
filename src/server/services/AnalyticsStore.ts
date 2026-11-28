import { Context, Effect, Layer } from "effect"
import type * as Analytics from "../../analytics/domain/Analytics.ts"
import type * as I18n from "../../i18n/I18n.ts"

const monthsByLocale: Readonly<Record<I18n.AppLocale, ReadonlyArray<string>>> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  de: ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"]
}
const revenue = [12400, 13900, 15100, 14800, 17200, 19600, 18900, 21400, 23800, 22500, 26700, 31200]
const orders = [310, 342, 377, 361, 420, 468, 452, 509, 561, 538, 622, 704]

/**
 * Server-only analytics store. Holds the monthly datasets strictly on the
 * server so no analytics dataset ever ships to `dist/client/`.
 */
export class AnalyticsStore extends Context.Service<AnalyticsStore>()(
  "effect-ui-ssr-lazy-routes/server/services/AnalyticsStore",
  {
    make: Effect.gen(function* () {
      const series = Effect.fn("AnalyticsStore.series")(function* (
        metric: Analytics.Metric,
        locale: I18n.AppLocale = "en"
      ) {
        const values = metric === "revenue" ? revenue : orders
        const months = monthsByLocale[locale]
        return months.map((label, index): Analytics.SeriesPoint => ({ label, value: values[index] ?? 0 }))
      })

      return { series } as const
    })
  }
) {
  static readonly layer = Layer.effect(this, this.make)
}
