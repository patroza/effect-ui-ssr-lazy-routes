import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { NavigationLinks } from "@effect/ui-kit"
import { Effect, Schema } from "effect"
import * as Design from "../design/classes.ts"
import * as QueryResult from "../design/queryResult.ts"
import * as I18n from "../i18n/I18n.ts"
import * as Routes from "../routes.ts"
import * as Status from "../status/domain/Status.ts"
import * as GetStatus from "../status/queries/GetStatus.ts"

/** Marker proving which chunk this page lands in (see scripts/verify-bundles.ts). */
const STATUS_PAGE_CHUNK = "SENTINEL:status-page"

const StatusPageMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {}
})

const RefreshStatus = Command.make("RefreshStatus", { args: { mode: Status.StatusMode } }, ({ mode }) =>
  GetStatus.GetStatus.invalidate({ mode }).pipe(Effect.as(Component.noop))
)

/**
 * Pure content branch: only runs after `QueryResult.read` narrowed past `isInitial`/`isFailure` and proved `data`
 * exists (either a fresh `Success` or a preserved `previousSuccess` after a
 * failed refresh). Zero `undefined` / `is defined` checks live here.
 */
const renderStatusContent = (
  h: Html.H<typeof StatusPageMessage.Type>,
  status: QueryResult.ReadyQuery<Status.SystemStatus, unknown>,
  t: I18n.TranslateFn
) =>
  h.div
    .key("status-content")
    .class(Design.ui.stack)
    .attr("aria-busy", status.waiting ? "true" : "false")
    .children(
      h.div.class(`${Design.ui.row} justify-between`).children(
        h.div.children(
          h.p
            .class("font-medium")
            .attr("data-testid", "status-revision")
            .children(t("status.revision", { revision: status.data.revision })),
          h.p.class(Design.ui.muted).attr("data-testid", "status-note").children(status.data.note)
        ),
        QueryResult.refreshButton(h, status, {
          onRefresh: StatusPageMessage.ClickedRefresh(),
          t
        })
      ),
      h.ul
        .class("flex flex-col divide-y divide-neutral-200 dark:divide-neutral-800")
        .attrs({ "data-testid": "status-services" })
        .children(
          status.data.services.map((service) =>
            h.li
              .key(service.name)
              .class("flex items-center justify-between py-2 text-sm")
              .children(
                h.span.children(service.name),
                h.span
                  .class(Design.ui.muted)
                  .children(
                    service.healthy
                      ? t("status.serviceHealthy", { latencyMs: service.latencyMs })
                      : t("status.serviceDown", { latencyMs: service.latencyMs })
                  )
              )
          )
        )
    )

const StatusPageNoDeps = Html.component({
  name: "StatusPage",
  props: Schema.Struct({
    mode: Schema.optional(Status.StatusMode),
    locale: Schema.optionalKey(I18n.AppLocale)
  }),
  model: Schema.Struct({}),
  message: StatusPageMessage,
  queries: {
    status: {
      query: GetStatus.GetStatus,
      args: ({ props }) => ({ mode: props.mode ?? "ok" })
    }
  }
}).make({
  init: () => ({}),
  update: ($, message) =>
    StatusPageMessage.match(message, {
      ClickedRefresh: () => $.run(RefreshStatus.make({ mode: $.props.mode ?? "ok" }))
    }),
  head: ($) => [Head.title(I18n.translatorFor($.props.locale ?? "en").t("status.pageTitle"))],
  view: (h) => {
    const { t } = I18n.translatorFor(h.props.locale ?? "en")
    const mode = h.props.mode ?? "ok"
    const scenarios: ReadonlyArray<{ readonly id: Status.StatusMode; readonly href: string; readonly label: string }> =
      [
        {
          id: "ok",
          href: Routes.AppRoute.print(Routes.AppRoute.Status({ search: {} })),
          label: t("status.scenarioOk")
        },
        {
          id: "fail-ssr",
          href: Routes.AppRoute.print(Routes.AppRoute.Status({ search: { mode: "fail-ssr" } })),
          label: t("status.scenarioFailSsr")
        },
        {
          id: "fail-ssr-recover",
          href: Routes.AppRoute.print(Routes.AppRoute.Status({ search: { mode: "fail-ssr-recover" } })),
          label: t("status.scenarioFailSsrRecover")
        },
        {
          id: "fail-refresh",
          href: Routes.AppRoute.print(Routes.AppRoute.Status({ search: { mode: "fail-refresh" } })),
          label: t("status.scenarioFailRefresh")
        }
      ]
    const scenarioLinkClass = `${Design.ui.link} px-2 py-0.5 text-sm data-[active]:bg-neutral-900 data-[active]:text-white data-[active]:no-underline dark:data-[active]:bg-neutral-100 dark:data-[active]:text-neutral-900`
    const modeLinks = NavigationLinks(h, {
      view: (nav) =>
        nav
          .root(h.nav.attr("aria-label", t("status.scenariosAria")).attr("data-testid", "status-scenarios-nav"))
          .children(
            nav.list(h.ul.class(`${Design.ui.row} list-none p-0`)).children(
              scenarios.map((scenario) =>
                nav.item(h.li.key(scenario.id)).children(
                  nav
                    .link({
                      element: h.a
                        .class(scenarioLinkClass)
                        .attr("href", scenario.href)
                        .attr("data-testid", `status-scenario-${scenario.id}`),
                      active: mode === scenario.id
                    })
                    .children(scenario.label)
                )
              )
            )
          )
    })

    const shell = h.section
      .attr("data-page-chunk", STATUS_PAGE_CHUNK)
      .attr("data-status-schema", Status.STATUS_SCHEMA_CHUNK)
      .attr("data-query", GetStatus.GET_STATUS_QUERY_CHUNK)
      .class(Design.ui.stack)

    const heading = h.h1.class(Design.ui.title).children(t("status.heading"))
    const status = QueryResult.read(h.queries.status)
    if (QueryResult.isInitial(status)) {
      return shell.children(
        heading,
        modeLinks,
        h.p.class(Design.ui.muted).attr("data-testid", "status-loading").children(t("status.loading"))
      )
    }
    if (QueryResult.isFailure(status)) {
      return shell.children(
        heading,
        modeLinks,
        QueryResult.errorPanel(h, status, {
          title: t("status.loadErrorTitle"),
          heading: 2,
          httpStatus: "503",
          onRetry: StatusPageMessage.ClickedRefresh(),
          t
        })
      )
    }

    return shell.children(
      heading,
      modeLinks,
      QueryResult.refreshErrorBanner(h, status, {
        onRetry: StatusPageMessage.ClickedRefresh(),
        t
      }),
      renderStatusContent(h, status, t)
    )
  }
})

/**
 * Golden boundary demo: proves SSR failure rendering (HTTP 503), SSR 503 -> CSR
 * retry recovery (`fail-ssr-recover`), SSR-to-client error preservation on failed
 * refreshes (`Failure.previousSuccess`), manual invalidation, and flat ready-path
 * content free of `undefined` checks.
 */
export const StatusPage = StatusPageNoDeps.pipe(Component.provide(GetStatus.GetStatus.layer))
