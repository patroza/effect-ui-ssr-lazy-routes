import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button, Dialog, Input } from "@effect/ui-kit"
import { Effect, Layer, Option, Schema } from "effect"
import * as Design from "../../design/classes.ts"
import * as QueryResult from "../../design/queryResult.ts"
import * as I18n from "../../i18n/I18n.ts"
import * as Status from "../../lib/status.ts"
import * as BookmarkProduct from "../../product/commands/BookmarkProduct.ts"
import * as Product from "../../product/domain/Product.ts"
import * as GetProduct from "../../product/queries/GetProduct.ts"
import * as Routes from "../../routes.ts"

/** Marker proving which chunk this page lands in (see scripts/verify-bundles.ts). */
const PRODUCT_DETAIL_PAGE_CHUNK = "SENTINEL:product-detail-page"

const ProductDetailPageMessage = UiSchema.TaggedEnum({
  ClickedMoreQuantity: {},
  ClickedLessQuantity: {},
  ClickedBookmark: {},
  CompletedBookmarkProduct: {},
  FailedBookmarkProduct: {},
  RequestedOpenInquiry: {},
  RequestedCloseInquiry: {},
  UpdatedQuestion: { value: Schema.String },
  ClickedSendQuestion: {},
  ClickedRefresh: {}
})

const RefreshProduct = Command.make("RefreshProduct", { args: { id: Schema.String } }, ({ id }) =>
  GetProduct.GetProduct.invalidate({ id }).pipe(Effect.as(Component.noop))
)

const ProductDetailPageNoDeps = Html.component({
  name: "ProductDetailPage",
  props: Schema.Struct({
    id: Schema.String,
    locale: Schema.optionalKey(I18n.AppLocale)
  }),
  model: Schema.Struct({
    quantity: Schema.Finite,
    bookmark: Schema.Literals(["Idle", "Saving", "Saved", "Failed"]),
    inquiryOpen: Schema.Boolean,
    question: Schema.String,
    sentQuestion: Schema.NullOr(Schema.String)
  }),
  message: ProductDetailPageMessage,
  queries: {
    product: { query: GetProduct.GetProduct, args: ({ props }) => ({ id: props.id }) }
  }
}).make({
  init: () => ({ quantity: 1, bookmark: "Idle", inquiryOpen: false, question: "", sentQuestion: null }),
  update: ($, message) =>
    ProductDetailPageMessage.match(message, {
      ClickedMoreQuantity: () => $.evolve({ quantity: (n) => n + 1 }),
      ClickedLessQuantity: () => $.evolve({ quantity: (n) => Math.max(1, n - 1) }),
      ClickedBookmark: () =>
        $.model.bookmark === "Idle" || $.model.bookmark === "Failed"
          ? $.evolve({ bookmark: "Saving" }).run(
              BookmarkProduct.BookmarkProduct.make({ id: $.props.id }).pipe(
                // The command's domain result becomes this page's message here, so the command never imports the page.
                Command.match({
                  onSuccess: () => ProductDetailPageMessage.CompletedBookmarkProduct(),
                  onFailure: () => ProductDetailPageMessage.FailedBookmarkProduct()
                })
              )
            )
          : $.model,
      CompletedBookmarkProduct: () => $.evolve({ bookmark: "Saved" }),
      FailedBookmarkProduct: () => $.evolve({ bookmark: "Failed" }),
      RequestedOpenInquiry: () => $.evolve({ inquiryOpen: true }),
      RequestedCloseInquiry: () => $.evolve({ inquiryOpen: false }),
      UpdatedQuestion: ({ value }) => $.evolve({ question: value }),
      ClickedSendQuestion: () =>
        $.model.question.trim() === ""
          ? $.model
          : $.evolve({ inquiryOpen: false, sentQuestion: $.model.question.trim(), question: "" }),
      ClickedRefresh: () => $.run(RefreshProduct.make({ id: $.props.id }))
    }),
  head: ($) => {
    const { t } = I18n.translatorFor($.props.locale ?? "en")
    const product = QueryResult.read($.queries.product)
    if (!QueryResult.isReady(product)) {
      return [Head.title(t("productDetail.pageTitleFallback"))]
    }
    return [
      Head.title(
        Option.match(product.data, {
          onNone: () => t("productDetail.unknownTitle"),
          onSome: (p) => p.name
        })
      )
    ]
  },
  view: (h, model) => {
    const i18n = I18n.translatorFor(h.props.locale ?? "en")
    const { formatCurrency, t } = i18n
    const back = h.a
      .class(Design.ui.link)
      .attr("href", Routes.AppRoute.print(Routes.AppRoute.Products({ search: {} })))
      .children(t("productDetail.backToProducts"))
    const shell = h.section
      .attr("data-page-chunk", PRODUCT_DETAIL_PAGE_CHUNK)
      .attr("data-query", GetProduct.GET_PRODUCT_QUERY_CHUNK)
      .class(Design.ui.stack)

    const result = QueryResult.read(h.queries.product)
    if (QueryResult.isInitial(result)) {
      return shell.children(h.h1.class(Design.ui.title).children(t("productDetail.loadingHeading")), back)
    }
    if (QueryResult.isFailure(result)) {
      return shell.children(
        QueryResult.errorPanel(h, result, {
          title: t("productDetail.loadErrorTitle"),
          httpStatus: "503",
          onRetry: ProductDetailPageMessage.ClickedRefresh(),
          t
        }),
        back
      )
    }
    if (Option.isNone(result.data)) {
      // `data-http-status` is what `renderPage` reads back to answer 404 for exactly this render.
      return shell.attr(Status.HTTP_STATUS_ATTRIBUTE, "404").children(
        QueryResult.refreshErrorBanner(h, result, {
          onRetry: ProductDetailPageMessage.ClickedRefresh(),
          t
        }),
        h.h1.class(Design.ui.title).children(t("productDetail.unknownTitle")),
        h.p.class(Design.ui.muted).children(t("productDetail.unknownBody", { id: h.props.id })),
        back
      )
    }

    const product = result.data.value
    const bookmarked = model.bookmark === "Saved" || product.bookmarked
    return shell
      .attr("data-product-schema", Product.PRODUCT_SCHEMA_CHUNK)
      .attr("aria-busy", String(result.waiting))
      .children(
        QueryResult.refreshErrorBanner(h, result, {
          onRetry: ProductDetailPageMessage.ClickedRefresh(),
          t
        }),
        h.div
          .key("detail-content")
          .class(Design.ui.stack)
          .children(
            h.div.class(`${Design.ui.row} justify-between`).children(
              h.h1.class(Design.ui.title).children(product.name),
              QueryResult.refreshButton(h, result, {
                onRefresh: ProductDetailPageMessage.ClickedRefresh(),
                testId: "detail-refresh",
                t
              })
            ),
            h.p.class(Design.ui.muted).children(product.blurb),
            h.p
              .attr("data-testid", "detail-total")
              .children(
                `${model.quantity} × ${formatCurrency(product.priceCents)} = ${formatCurrency(model.quantity * product.priceCents)}`
              ),
            h.div.class(Design.ui.row).children(
              Button(h, { onPress: ProductDetailPageMessage.ClickedLessQuantity() })
                .class(Design.ui.button)
                .attr("aria-label", t("productDetail.quantityLess"))
                .attr("data-testid", "detail-less")
                .children("−"),
              Button(h, { onPress: ProductDetailPageMessage.ClickedMoreQuantity() })
                .class(Design.ui.button)
                .attr("aria-label", t("productDetail.quantityMore"))
                .attr("data-testid", "detail-more")
                .children("+"),
              Button(h, {
                props: { disabled: model.bookmark === "Saving" || bookmarked },
                onPress: ProductDetailPageMessage.ClickedBookmark()
              })
                .class(Design.ui.button)
                .attr("data-testid", "detail-bookmark")
                .children(
                  bookmarked
                    ? t("productDetail.bookmarkSaved")
                    : model.bookmark === "Saving"
                      ? t("productDetail.bookmarkSaving")
                      : model.bookmark === "Failed"
                        ? t("productDetail.bookmarkFailed")
                        : t("productDetail.bookmarkIdle")
                ),
              Dialog(h, {
                props: { open: model.inquiryOpen },
                onEmit: {
                  RequestedOpen: () => ProductDetailPageMessage.RequestedOpenInquiry(),
                  RequestedClose: () => ProductDetailPageMessage.RequestedCloseInquiry(),
                  Settled: () => undefined
                },
                view: (dialog) =>
                  h.div.class("contents").children(
                    dialog
                      .trigger(h.button.class(Design.ui.button))
                      .attr("data-testid", "inquiry-trigger")
                      .children(t("productDetail.inquiryTrigger")),
                    dialog.portal(h.dialog)?.children(
                      dialog.backdrop(h.div.class(Design.ui.dialogBackdrop)),
                      dialog.viewport(h.div.class(Design.ui.dialogViewport)).children(
                        dialog
                          .popup(h.div.class(Design.ui.dialogPopup))
                          .attr("data-testid", "inquiry-popup")
                          .children(
                            h.div.class(Design.ui.stack).children(
                              dialog
                                .title(h.h2.class("text-lg font-semibold"))
                                .children(t("productDetail.inquiryTitle", { name: product.name })),
                              dialog
                                .description(h.p.class(Design.ui.muted))
                                .children(t("productDetail.inquiryDescription")),
                              Input(h, {
                                props: { value: model.question },
                                onUpdate: ({ value }) => ProductDetailPageMessage.UpdatedQuestion({ value })
                              })
                                .class(Design.ui.input)
                                .attrs({
                                  placeholder: t("productDetail.inquiryPlaceholder"),
                                  "aria-label": t("productDetail.inquiryPlaceholder"),
                                  "data-testid": "inquiry-input"
                                }),
                              h.div
                                .class(`${Design.ui.row} justify-end`)
                                .children(
                                  dialog
                                    .close(h.button.class(Design.ui.button))
                                    .attr("data-testid", "inquiry-close")
                                    .children(t("common.cancel")),
                                  Button(h, { onPress: ProductDetailPageMessage.ClickedSendQuestion() })
                                    .class(Design.ui.button)
                                    .attr("data-testid", "inquiry-send")
                                    .children(t("productDetail.inquirySend"))
                                )
                            )
                          )
                      )
                    )
                  )
              })
            ),
            model.sentQuestion === null
              ? undefined
              : h.p
                  .class(Design.ui.muted)
                  .attr("data-testid", "inquiry-sent")
                  .children(t("productDetail.inquirySent", { question: model.sentQuestion })),
            back
          )
      )
  }
})

/**
 * The page with its own Layers: `GetProduct` and `BookmarkProduct` call
 * `ProductRpcs` over the root-provided `RpcClient.Protocol`, keeping the
 * feature's RPC definitions and query/command layers in the ProductDetail chunk.
 */
export const ProductDetailPage = ProductDetailPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(GetProduct.GetProduct.layer, BookmarkProduct.BookmarkProduct.layer))
)
