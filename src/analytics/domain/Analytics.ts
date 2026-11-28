import { Schema } from "effect"
import * as I18n from "../../i18n/I18n.ts"

/**
 * Analytics-only domain schemas and display helpers. Nothing outside
 * `AnalyticsPage` imports it, so it lands in the Analytics page chunk and
 * nowhere else. Seed datasets live strictly under `src/server/`.
 */
export const ANALYTICS_SCHEMA_CHUNK = "SENTINEL:analytics-schema"

export const Metric = Schema.Literals(["revenue", "orders"])
export type Metric = typeof Metric.Type

export const SeriesPoint = Schema.Struct({ label: Schema.String, value: Schema.Finite })
export type SeriesPoint = typeof SeriesPoint.Type

export const metrics: ReadonlyArray<Metric> = ["revenue", "orders"]

export const metricTitle = (metric: Metric, t: I18n.TranslateFn = I18n.translatorFor("en").t): string =>
  metric === "revenue" ? t("analytics.metricRevenue") : t("analytics.metricOrders")
