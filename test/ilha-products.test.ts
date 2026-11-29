import { describe, expect, it } from "@effect/vitest"
import { Story } from "@ilha/model/test"
import { Effect, Layer } from "effect"
import { HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/http"
import { mount, renderToString } from "ilha"
import * as ProductsIsland from "../src/ilha/ProductsIsland.tsx"
import type * as Product from "../src/product/domain/Product.ts"
import * as Handler from "../src/server/handler.ts"

const sampleProducts: ReadonlyArray<Product.Product> = [
  { id: "1", name: "Ceramic pour-over", priceCents: 3400, blurb: "Slow coffee.", bookmarked: false },
  { id: "64", name: "Enamel camp mug", priceCents: 1600, blurb: "Light and durable.", bookmarked: false }
]

const filteredProducts: ReadonlyArray<Product.Product> = [
  { id: "64", name: "Enamel camp mug", priceCents: 1600, blurb: "Light and durable.", bookmarked: false }
]

const flushMicrotasks = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

describe("Ilha + @ilha/model ProductsIsland", () => {
  describe("Story.make pure state-machine tests", () => {
    it("initializes from props, toggles compare on and off, and issues/resolves search and refresh commands", () => {
      const initialProps: ProductsIsland.ProductsIslandProps = {
        locale: "en",
        initialQuery: "",
        initialProducts: sampleProducts
      }
      const story = Story.make(ProductsIsland.ProductsIsland, initialProps)

      expect(story.model.query).toBe("")
      expect(story.model.products).toHaveLength(2)
      expect(story.model.compared).toEqual([])
      expect(story.model.errorMessage).toBeNull()
      expect(story.commands).toEqual([])

      // Toggle compare on -> off (reverse state)
      story.send({ _tag: "ToggledCompare", id: "1" })
      expect(story.model.compared).toEqual(["1"])
      story.send({ _tag: "ToggledCompare", id: "1" })
      expect(story.model.compared).toEqual([])

      // Search input issues SearchProducts command
      story.send({ _tag: "UpdatedQuery", text: "mug" })
      expect(story.model.query).toBe("mug")
      expect(story.commands).toEqual([{ name: "SearchProducts", args: { query: "mug", locale: "en" } }])

      story.resolve(ProductsIsland.SearchProductsCommand, {
        _tag: "SearchSucceeded",
        products: filteredProducts
      })
      expect(story.commands).toEqual([])
      expect(story.model.products).toEqual(filteredProducts)
      expect(story.model.errorMessage).toBeNull()

      // Refresh failure -> retry recovery (reverse state)
      story.send({ _tag: "ClickedRefresh" })
      expect(story.commands).toEqual([{ name: "RefreshProducts", args: { query: "mug", locale: "en" } }])

      story.resolve(ProductsIsland.RefreshProductsCommand, {
        _tag: "SearchFailed",
        message: "RPC offline"
      })
      expect(story.model.errorMessage).toBe("RPC offline")
      expect(story.model.products).toEqual(filteredProducts)

      story.send({ _tag: "ClickedRefresh" })
      expect(story.model.errorMessage).toBeNull()
      story.resolve(ProductsIsland.RefreshProductsCommand, {
        _tag: "SearchSucceeded",
        products: sampleProducts
      })
      expect(story.model.products).toEqual(sampleProducts)
      expect(story.model.errorMessage).toBeNull()
    })
  })

  describe("SSR renderToString and GET /ilha/products", () => {
    it("renders localized EN and DE HTML with data-ilha-state snapshot", async () => {
      const enHtml = await renderToString(() =>
        ProductsIsland.ProductsIsland({
          props: { locale: "en", initialQuery: "", initialProducts: sampleProducts }
        })
      )
      expect(enHtml).toContain("data-ilha")
      expect(enHtml).toContain("data-ilha-state=")
      expect(enHtml).toContain("Products")
      expect(enHtml).toContain("Ceramic pour-over")
      expect(enHtml).toContain("$34.00")
      expect(enHtml).toContain("2 product(s).")

      const deHtml = await renderToString(() =>
        ProductsIsland.ProductsIsland({
          props: {
            locale: "de",
            initialQuery: "",
            initialProducts: [
              { id: "1", name: "Keramik-Handfilter", priceCents: 3400, blurb: "Langsamer Kaffee.", bookmarked: false }
            ]
          }
        })
      )
      expect(deHtml).toContain("data-ilha-state=")
      expect(deHtml).toContain("Produkte")
      expect(deHtml).toContain("Keramik-Handfilter")
      expect(deHtml).toContain("34,00")
      expect(deHtml).toContain("1 Produkt.")
    })

    it.effect("serves GET /ilha/products with preloaded CatalogStore data in EN and DE locales", () =>
      Effect.gen(function* () {
        const httpEffect = yield* Handler.makeHttpAppEffect({
          assetsFor: () => ({ scripts: [], modulePreloads: [], stylesheets: [] }),
          ilhaAssetsFor: (locale) => ({
            scripts: ["/assets/ilha-products.js"],
            modulePreloads: [`/assets/${locale}.js`],
            stylesheets: ["/assets/main.css"]
          })
        })

        const getHtml = (path: string, cookie?: string) => {
          const clientReq = HttpClientRequest.get(`http://localhost${path}`)
          const req = cookie === undefined ? clientReq : HttpClientRequest.setHeader(clientReq, "cookie", cookie)
          return httpEffect.pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromClientRequest(req)),
            Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).text())),
            Effect.scoped
          )
        }

        const enAll = yield* getHtml("/ilha/products")
        expect(enAll).toContain('<html lang="en">')
        expect(enAll).toContain("Ceramic pour-over")
        expect(enAll).toContain("data-ilha-state=")
        expect(enAll).toContain('id="ilha-props"')
        expect(enAll).toContain("/assets/ilha-products.js")
        expect(enAll).not.toContain("/assets/main.js")

        const enFiltered = yield* getHtml("/ilha/products?q=mug")
        expect(enFiltered).toContain("Enamel camp mug")
        expect(enFiltered).toContain("1 product(s).")
        expect(enFiltered).toContain('"initialQuery":"mug"')

        const deAll = yield* getHtml("/ilha/products", "locale=de")
        expect(deAll).toContain('<html lang="de">')
        expect(deAll).toContain("Keramik-Handfilter")
        expect(deAll).toContain("Feldnotizbuch")
        expect(deAll).toContain("data-ilha-state=")
      }).pipe(Effect.provide(Layer.fresh(Handler.serverRuntimeLayer)))
    )
  })

  describe("Client hydration (mount with hydrate: true)", () => {
    it("adopts SSR DOM in place without flash, toggles compare, and runs refresh command via test service layer", async () => {
      let shouldFail = false
      const calls: Array<{ readonly query: string | undefined; readonly locale: string }> = []
      const testLayer = Layer.succeed(ProductsIsland.IlhaSearchService, {
        search: (query, locale) => {
          calls.push({ query, locale })
          if (shouldFail) return Effect.fail("Simulated RPC failure")
          return Effect.succeed(filteredProducts)
        }
      })
      const TestIsland = ProductsIsland.makeProductsIsland(testLayer)
      const props: ProductsIsland.ProductsIslandProps = {
        locale: "en",
        initialQuery: "",
        initialProducts: sampleProducts
      }

      const ssrHtml = await renderToString(() => TestIsland({ props }))
      const wrapper = document.createElement("div")
      wrapper.id = "ilha-root"
      wrapper.innerHTML = ssrHtml
      document.body.append(wrapper)

      const host = wrapper.querySelector("[data-ilha]")
      const ssrSection = wrapper.querySelector('[data-ilha-island="products"]')
      expect(host).not.toBeNull()
      expect(ssrSection).not.toBeNull()
      if (host === null) throw new Error("expected [data-ilha] host")

      const unmount = mount(host, () => TestIsland({ props }), { hydrate: true })
      try {
        // Zero-flash in-place hydration: same <section> DOM node preserved.
        expect(wrapper.querySelector('[data-ilha-island="products"]')).toBe(ssrSection)
        expect(wrapper.querySelector('[data-testid="products-compared"]')?.textContent).toBe("Comparing 0 product(s)")

        // Compare toggle on -> off
        const compareBtn = wrapper.querySelector('[data-testid="compare-1"]')
        expect(compareBtn?.getAttribute("aria-pressed")).toBe("false")
        compareBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
        await flushMicrotasks()
        expect(wrapper.querySelector('[data-testid="compare-1"]')?.getAttribute("aria-pressed")).toBe("true")
        expect(wrapper.querySelector('[data-testid="products-compared"]')?.textContent).toBe("Comparing 1 product(s)")

        wrapper.querySelector('[data-testid="compare-1"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
        await flushMicrotasks()
        expect(wrapper.querySelector('[data-testid="compare-1"]')?.getAttribute("aria-pressed")).toBe("false")
        expect(wrapper.querySelector('[data-testid="products-compared"]')?.textContent).toBe("Comparing 0 product(s)")

        // Refresh failure shows error banner, then retry recovers
        shouldFail = true
        wrapper
          .querySelector('[data-testid="products-refresh"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
        await flushMicrotasks()
        expect(calls).toEqual([{ query: undefined, locale: "en" }])
        expect(wrapper.querySelector('[data-testid="products-error"]')?.textContent).toContain("Simulated RPC failure")

        shouldFail = false
        wrapper
          .querySelector('[data-testid="products-retry"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
        await flushMicrotasks()
        expect(calls).toHaveLength(2)
        expect(wrapper.querySelector('[data-testid="products-error"]')).toBeNull()
        expect(wrapper.querySelector('[data-testid="products-status"]')?.textContent).toBe("1 product(s).")
      } finally {
        unmount()
        wrapper.remove()
      }
    })
  })
})
