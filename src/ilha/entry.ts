import { Schema } from "effect"
import { mount } from "ilha"
import * as I18n from "../i18n/I18n.ts"
import * as JsonString from "../lib/jsonString.ts"
import * as ProductsIsland from "./ProductsIsland.tsx"

const decodeProps = Schema.decodeUnknownSync(JsonString.jsonString(ProductsIsland.ProductsIslandProps))

const hydrateIsland = async (): Promise<void> => {
  const propsScript = document.getElementById("ilha-props")
  const rawProps = propsScript?.textContent
  if (rawProps === undefined || rawProps === null || rawProps.trim() === "") return

  const host = document.querySelector("#ilha-root > [data-ilha]") ?? document.getElementById("ilha-root")
  if (host === null) return

  const props = decodeProps(rawProps)
  await I18n.preloadLocale(props.locale)

  mount(host, () => ProductsIsland.ProductsIsland({ props }), { hydrate: true })
}

void hydrateIsland()
