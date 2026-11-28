import { Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Schema } from "effect"
import * as Design from "../design/classes.ts"
import * as I18n from "../i18n/I18n.ts"
import * as Routes from "../routes.ts"

/** Marker proving which chunk this page lands in (see scripts/verify-bundles.ts). */
const HOME_PAGE_CHUNK = "SENTINEL:home-page"

const HomePageMessage = UiSchema.TaggedEnum({
  ClickedCounter: {}
})

export const HomePage = Html.component({
  name: "HomePage",
  props: Schema.Struct({ locale: Schema.optionalKey(I18n.AppLocale) }),
  model: Schema.Struct({ clicks: Schema.Finite }),
  message: HomePageMessage
}).make({
  init: () => ({ clicks: 0 }),
  update: ($, message) =>
    HomePageMessage.match(message, {
      ClickedCounter: () => $.evolve({ clicks: (n) => n + 1 })
    }),
  head: ($) => [Head.title(I18n.translatorFor($.props.locale ?? "en").t("home.pageTitle"))],
  view: (h, model) => {
    const { t } = I18n.translatorFor(h.props.locale ?? "en")
    return h.section
      .attr("data-page-chunk", HOME_PAGE_CHUNK)
      .class(Design.ui.stack)
      .children(
        h.h1.class(Design.ui.title).children(t("home.heading")),
        h.p.class(Design.ui.muted).children(t("home.subtitle")),
        h.p.class(Design.ui.row).children(
          h.a
            .class(Design.ui.link)
            .attr("href", Routes.AppRoute.print(Routes.AppRoute.Products({ search: {} })))
            .children(t("home.linkProducts")),
          h.span.class(Design.ui.muted).children("·"),
          h.a
            .class(Design.ui.link)
            .attr("href", Routes.AppRoute.print(Routes.AppRoute.Analytics()))
            .children(t("home.linkAnalytics")),
          h.span.class(Design.ui.muted).children("·"),
          h.a
            .class(Design.ui.link)
            .attr("href", Routes.AppRoute.print(Routes.AppRoute.Order()))
            .children(t("home.linkOrder"))
        ),
        h.div.children(
          Button(h, { onPress: HomePageMessage.ClickedCounter() })
            .class(Design.ui.button)
            .attr("data-testid", "home-counter")
            .children(t("home.counterButton", { count: model.clicks }))
        )
      )
  }
})
