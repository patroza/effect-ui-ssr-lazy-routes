import { Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import * as Design from "../design/classes.ts"
import * as I18n from "../i18n/I18n.ts"
import * as Routes from "../routes.ts"

/** Marker proving which chunk this page lands in (see scripts/verify-bundles.ts). */
const NOT_FOUND_PAGE_CHUNK = "SENTINEL:not-found-page"

// `NotFoundPage` has no interaction of its own, so it takes the empty message.
export const NotFoundPage = Html.component({
  name: "NotFoundPage",
  props: Schema.Struct({
    path: Schema.String,
    locale: Schema.optionalKey(I18n.AppLocale)
  }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({})
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [Head.title(I18n.translatorFor($.props.locale ?? "en").t("notFound.pageTitle"))],
  view: (h) => {
    const { t } = I18n.translatorFor(h.props.locale ?? "en")
    return h.section
      .attr("data-page-chunk", NOT_FOUND_PAGE_CHUNK)
      .class(Design.ui.stack)
      .children(
        h.h1.class(Design.ui.title).children(t("notFound.heading")),
        h.p.class(Design.ui.muted).children(t("notFound.body", { path: h.props.path })),
        h.a
          .class(Design.ui.link)
          .attr("href", Routes.AppRoute.print(Routes.AppRoute.Home()))
          .children(t("notFound.backHome"))
      )
  }
})
