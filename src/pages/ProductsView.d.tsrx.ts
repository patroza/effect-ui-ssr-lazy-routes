import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { AsyncResult } from "effect/reactivity"
import type * as I18n from "../i18n/I18n.ts"
import type * as Product from "../product/domain/Product.ts"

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

export declare const renderProductsPage: <Msg, E>(
  h: Html.H<Msg>,
  viewProps: ProductsPageViewProps<Msg, E>
) => View.Content<Msg>
