import { Router } from "@effect/ui"
import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClientError } from "effect/http"
import { TestClock } from "effect/testing"
import * as ApiError from "../src/rpc/domain/ApiError.ts"
import * as Routes from "../src/routes.ts"
import * as Helpers from "./helpers.ts"
import * as TestRpc from "./support/rpc.ts"

const analyticsPath = "/App/AnalyticsPage[/analytics]"

/** The ports' round trip is 5 ms: this completes whatever a step started. */
const roundTrip = Effect.andThen(TestClock.adjust("5 millis"), TestHost.settle)

const serverDocument = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, "text/html")

describe("@effect/ui-kit primitives: SSR (Ssr.ssr renders, hydrates and checks the two agree)", () => {
  it.effect(
    "Analytics: renders Tabs (active tab selected, one panel) and a closed Collapsible, plus its `~query`",
    () =>
      Effect.gen(function* () {
        const { result } = yield* Helpers.ssrAt("/analytics")
        const doc = serverDocument(result.html)
        expect(doc.querySelectorAll('[role="tab"]')).toHaveLength(2)
        expect(doc.querySelector('[data-testid="tab-revenue"]')?.getAttribute("aria-selected")).toBe("true")
        expect(doc.querySelector('[data-testid="tab-orders"]')?.getAttribute("aria-selected")).toBe("false")
        expect(doc.querySelectorAll('[role="tabpanel"]')).toHaveLength(1)
        expect(doc.querySelector('[data-testid="about-trigger"]')?.getAttribute("aria-expanded")).toBe("false")
        expect(doc.querySelector('[data-testid="about-panel"]')).toBeNull()
        expect(JSON.stringify(result.state["~query"])).toContain("analytics/GetAnalytics")
      }).pipe(Effect.provide(Helpers.appAt("/analytics")))
  )

  it.effect("ProductDetail: renders the Dialog trigger closed (no <dialog> in the HTML) and kit Buttons", () =>
    Effect.gen(function* () {
      const { result } = yield* Helpers.ssrAt("/products/42")
      const doc = serverDocument(result.html)
      expect(doc.querySelector('[data-testid="inquiry-trigger"]')).not.toBeNull()
      expect(doc.querySelector("dialog")).toBeNull()
      expect(doc.querySelector('[data-testid="detail-bookmark"]')?.textContent).toBe("Bookmark")
    }).pipe(Effect.provide(Helpers.appAt("/products/42")))
  )

  it.effect(
    "ProductDetail: RpcClientError flows straight through GetProduct, round-trips through SSR ~query JSON, and renders cleanly",
    () =>
      Effect.gen(function* () {
        const { result } = yield* Helpers.ssrAt("/products/42")
        const doc = serverDocument(result.html)
        expect(doc.querySelector("h1")?.textContent).toBe("Couldn't load the product")
        expect(result.html).not.toContain("socket closed")
        const serializedQuery = JSON.stringify(result.state["~query"])
        expect(serializedQuery).toContain("RpcClientError")
        expect(serializedQuery).toContain("TransportError")
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Router.memory({ routes: Routes.AppRoute, url: "/products/42" }), TestHost.layer()).pipe(
            Layer.provideMerge(
              TestRpc.makeCountingRpcProtocol({
                failRequest: (request) =>
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause: new Error("socket closed")
                    })
                  })
              })
            )
          )
        )
      )
  )
})

describe("@effect/ui-kit primitives: zero-flash hydration", () => {
  it.layer(Helpers.browserEnv, { buildPerTest: true })("on the browser", (it) => {
    it.effect("Analytics: adopts the Tabs and Collapsible nodes, the `~query` entry, and never refetches", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/analytics", (container) => ({
          section: container.querySelector("section"),
          list: container.querySelector('[role="tablist"]'),
          revenue: container.querySelector('[data-testid="tab-revenue"]'),
          orders: container.querySelector('[data-testid="tab-orders"]'),
          panel: container.querySelector('[role="tabpanel"]'),
          chart: container.querySelector('[data-testid="analytics-chart"]'),
          about: container.querySelector('[data-testid="about-trigger"]')
        }))
        for (const [name, node] of Object.entries(browser.before))
          expect(node, `${name} was server-rendered`).not.toBeNull()
        const { container, before } = browser
        expect(container.querySelector("section")).toBe(before.section)
        expect(container.querySelector('[role="tablist"]')).toBe(before.list)
        expect(Helpers.byTestId(container, "tab-revenue")).toBe(before.revenue)
        expect(Helpers.byTestId(container, "tab-orders")).toBe(before.orders)
        expect(container.querySelector('[role="tabpanel"]')).toBe(before.panel)
        expect(Helpers.byTestId(container, "analytics-chart")).toBe(before.chart)
        expect(Helpers.byTestId(container, "about-trigger")).toBe(before.about)

        yield* Helpers.runOutTheClock
        expect((yield* Helpers.portCounts).getAnalytics).toBe(0)
        expect(browser.fallbacksSeen()).toEqual([])
      })
    )

    it.effect("Analytics: adopts the server's Collapsible state from the serialized Model", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/analytics", {
          editState: Helpers.withModel(analyticsPath, { metric: "revenue", aboutOpen: true })
        })
        expect(Helpers.byTestId(browser.container, "about-trigger").getAttribute("aria-expanded")).toBe("true")
        expect(Helpers.text(browser.container, '[data-testid="about-trigger"]')).toBe("Hide data notes")
      })
    )

    it.effect("ProductDetail: adopts the Dialog trigger and kit Button nodes", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/products/42", (container) => ({
          trigger: container.querySelector('[data-testid="inquiry-trigger"]'),
          more: container.querySelector('[data-testid="detail-more"]'),
          bookmark: container.querySelector('[data-testid="detail-bookmark"]')
        }))
        for (const [name, node] of Object.entries(browser.before))
          expect(node, `${name} was server-rendered`).not.toBeNull()
        expect(Helpers.byTestId(browser.container, "inquiry-trigger")).toBe(browser.before.trigger)
        expect(Helpers.byTestId(browser.container, "detail-more")).toBe(browser.before.more)
        expect(Helpers.byTestId(browser.container, "detail-bookmark")).toBe(browser.before.bookmark)
        yield* Helpers.runOutTheClock
        expect((yield* Helpers.portCounts).getProduct).toBe(0)
        expect(browser.fallbacksSeen()).toEqual([])
      })
    )
  })
})

describe("@effect/ui-kit primitives: interactive after hydration", () => {
  it.layer(Helpers.browserEnv, { buildPerTest: true })("on the browser", (it) => {
    it.effect("Tabs: switching tabs on the hydrated DOM keeps the adopted nodes and loads the other series", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/analytics", (container) => ({
          list: container.querySelector('[role="tablist"]'),
          revenue: container.querySelector('[data-testid="tab-revenue"]'),
          orders: container.querySelector('[data-testid="tab-orders"]')
        }))
        const { container, before } = browser
        expect(Helpers.text(container, '[data-testid="analytics-total"]')).toBe("Total Revenue (USD): 237,500")

        Helpers.click(Helpers.byTestId(container, "tab-orders"))
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(Helpers.text(container, '[data-testid="analytics-total"]')).toBe("Total Orders: 5,664")
        expect(container.querySelector('[role="tablist"]')).toBe(before.list)
        expect(Helpers.byTestId(container, "tab-revenue")).toBe(before.revenue)
        expect(Helpers.byTestId(container, "tab-orders")).toBe(before.orders)
        expect(before.orders?.getAttribute("aria-selected")).toBe("true")
        expect(before.revenue?.getAttribute("aria-selected")).toBe("false")
        expect((yield* Helpers.portCounts).getAnalytics).toBe(1) // only the series the server did not ship

        Helpers.click(Helpers.byTestId(container, "tab-revenue")) // back: served from the (adopted) query cache
        yield* Helpers.settleFrames
        expect(Helpers.text(container, '[data-testid="analytics-total"]')).toBe("Total Revenue (USD): 237,500")
        yield* Helpers.runOutTheClock
        expect((yield* Helpers.portCounts).getAnalytics).toBe(1)
      })
    )

    it.effect("Collapsible: opens and closes its panel on the adopted trigger", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/analytics", (container) =>
          container.querySelector('[data-testid="about-trigger"]')
        )
        const { container } = browser
        const trigger = browser.before
        expect(container.querySelector('[data-testid="about-panel"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "about-trigger"))
        yield* Helpers.settleFrames
        expect(container.querySelector('[data-testid="about-panel"]')).not.toBeNull()
        expect(trigger?.getAttribute("aria-expanded")).toBe("true")
        expect(Helpers.byTestId(container, "about-trigger")).toBe(trigger)

        Helpers.click(Helpers.byTestId(container, "about-trigger"))
        yield* Helpers.settleFrames
        expect(container.querySelector('[data-testid="about-panel"]')).toBeNull()
        expect(trigger?.getAttribute("aria-expanded")).toBe("false")
      })
    )

    it.effect("Dialog + Input: opens from the adopted trigger, takes a question, sends and closes", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/products/42", (container) =>
          container.querySelector('[data-testid="inquiry-trigger"]')
        )
        const { container } = browser
        const trigger = browser.before
        expect(container.querySelector('[role="dialog"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "inquiry-trigger"))
        yield* Helpers.settleFrames
        const dialog = container.querySelector('[role="dialog"]')
        expect(dialog).not.toBeNull()
        expect(dialog?.getAttribute("aria-modal")).toBe("true")
        expect(Helpers.byTestId(container, "inquiry-trigger")).toBe(trigger) // the trigger was adopted, not rebuilt
        // The popup is the portaled role="dialog", labelled by the product's name.
        expect(dialog).toBe(Helpers.byTestId(container, "inquiry-popup"))
        expect(Helpers.byTestId(container, "inquiry-popup").textContent).toContain("About Field notebook")

        Helpers.type(Helpers.byTestId(container, "inquiry-input"), "Is it dot grid?")
        yield* Helpers.settleFrames
        expect(Helpers.inputValue(Helpers.byTestId(container, "inquiry-input"))).toBe("Is it dot grid?")
        Helpers.click(Helpers.byTestId(container, "inquiry-send"))
        yield* Helpers.settleFrames
        expect(Helpers.text(container, '[data-testid="inquiry-sent"]')).toBe("Question sent: “Is it dot grid?”")
        expect(container.querySelector('[role="dialog"]')).toBeNull()
        expect(Helpers.byTestId(container, "inquiry-trigger")).toBe(trigger)
      })
    )

    it.effect("Dialog: the Cancel button closes it without sending", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/products/42")
        const { container } = browser
        Helpers.click(Helpers.byTestId(container, "inquiry-trigger"))
        yield* Helpers.settleFrames
        expect(container.querySelector('[role="dialog"]')).not.toBeNull()
        Helpers.click(Helpers.byTestId(container, "inquiry-close"))
        yield* Helpers.settleFrames
        expect(container.querySelector('[role="dialog"]')).toBeNull()
        expect(container.querySelector('[data-testid="inquiry-sent"]')).toBeNull()
      })
    )

    it.effect("Command.Service: BookmarkProduct runs once on click and its mapped message reaches update", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/products/42", (container) =>
          container.querySelector('[data-testid="detail-bookmark"]')
        )
        const { container } = browser
        const button = browser.before
        expect(button?.textContent).toBe("Bookmark")
        expect((yield* Helpers.portCounts).bookmarkProduct).toBe(0)

        Helpers.click(Helpers.byTestId(container, "detail-bookmark"))
        yield* Helpers.settleFrames
        expect(button?.textContent).toBe("Saving…") // the command is in flight on the port's round trip
        yield* roundTrip
        expect(button?.textContent).toBe("Bookmarked ✓")
        expect((yield* Helpers.portCounts).bookmarkProduct).toBe(1)
        expect(button?.hasAttribute("disabled")).toBe(true)
        expect(Helpers.byTestId(container, "detail-bookmark")).toBe(button) // same node

        Helpers.click(Helpers.byTestId(container, "detail-bookmark")) // a disabled button sends nothing
        yield* Helpers.runOutTheClock
        expect((yield* Helpers.portCounts).bookmarkProduct).toBe(1)
      })
    )

    it.effect("Command.Service: BookmarkProduct handles ApiError failure and allows retry", () => {
      let attempts = 0
      return Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/products/42")
        const button = Helpers.byTestId(browser.container, "detail-bookmark")
        Helpers.click(button)
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(button.textContent).toBe("Bookmark failed — retry")
        expect(button.hasAttribute("disabled")).toBe(false)

        Helpers.click(button)
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(button.textContent).toBe("Bookmarked ✓")
        expect(attempts).toBe(2)
      }).pipe(
        Effect.provide(
          TestRpc.makeCountingRpcProtocol({
            bookmarkProduct: () => {
              attempts++
              return attempts === 1
                ? Effect.fail(new ApiError.ApiError({ message: "offline", cause: new Error("db unreachable") }))
                : Effect.void
            }
          })
        )
      )
    })

    it.effect("Command.Service: BookmarkProduct handles RpcClientError transport failure and allows retry", () => {
      let attempts = 0
      return Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/products/42")
        const button = Helpers.byTestId(browser.container, "detail-bookmark")
        Helpers.click(button)
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(button.textContent).toBe("Bookmark failed — retry")
        expect(button.hasAttribute("disabled")).toBe(false)

        Helpers.click(button)
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(button.textContent).toBe("Bookmarked ✓")
        expect(attempts).toBe(2)
      }).pipe(
        Effect.provide(
          TestRpc.makeCountingRpcProtocol({
            failRequest: (request) => {
              if (request.url.includes("/rpc/product")) {
                attempts++
                if (attempts === 1) {
                  return new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause: new Error("ECONNREFUSED")
                    })
                  })
                }
              }
              return undefined
            }
          })
        )
      )
    })

    it.effect("Toggle + Input on Products: compare toggles on and off in place, typing updates the URL", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateCapturing("/products", (container) => ({
          input: container.querySelector("input[type=search]"),
          button: container.querySelector("li button")
        }))
        const { container, before } = browser
        expect(before.button).not.toBeNull()
        if (before.button === null) return

        expect(before.button.getAttribute("aria-pressed")).toBe("false")
        expect(before.button.hasAttribute("data-pressed")).toBe(false)
        expect(before.button.textContent).toBe("Compare")

        Helpers.click(before.button)
        yield* Helpers.settleFrames
        expect(before.button.getAttribute("aria-pressed")).toBe("true")
        expect(before.button.hasAttribute("data-pressed")).toBe(true)
        expect(before.button.textContent).toBe("Compare")
        expect(Helpers.text(container, '[data-testid="products-compared"]')).toBe("Comparing 1 product(s)")

        // Reverse state: toggle compare back off.
        Helpers.click(before.button)
        yield* Helpers.settleFrames
        expect(before.button.getAttribute("aria-pressed")).toBe("false")
        expect(before.button.hasAttribute("data-pressed")).toBe(false)
        expect(before.button.textContent).toBe("Compare")
        expect(Helpers.text(container, '[data-testid="products-compared"]')).toBe("Comparing 0 product(s)")

        const input = Helpers.byTestId(container, "products-search")
        expect(input).toBe(before.input)
        Helpers.type(input, "mug")
        yield* Helpers.settleFrames
        expect(window.location.search).toBe("?q=mug") // the URL is written at once
        expect(container.querySelectorAll("li")).toHaveLength(6)
        yield* TestClock.adjust("300 millis") // the debounce
        yield* Helpers.settleFrames
        yield* roundTrip
        expect(container.querySelectorAll("li")).toHaveLength(1)
        expect(container.querySelector("input[type=search]")).toBe(before.input)
      })
    )

    it.effect(
      "NavigationLinks on Status: marks active link with aria-current and data-active, moves focus on arrow keys, and renders EN/DE",
      () =>
        Effect.gen(function* () {
          const en = yield* Helpers.hydrateFromServer("/status", { locale: "en" })
          const navEn = Helpers.byTestId(en.container, "status-scenarios-nav")
          expect(navEn.tagName).toBe("NAV")
          expect(navEn.getAttribute("aria-label")).toBe("Status scenarios")

          const okLink = Helpers.byTestId(en.container, "status-scenario-ok")
          const failSsrLink = Helpers.byTestId(en.container, "status-scenario-fail-ssr")
          const failSsrRecoverLink = Helpers.byTestId(en.container, "status-scenario-fail-ssr-recover")
          const failRefreshLink = Helpers.byTestId(en.container, "status-scenario-fail-refresh")

          expect(okLink.getAttribute("aria-current")).toBe("page")
          expect(okLink.hasAttribute("data-active")).toBe(true)
          expect(failSsrLink.getAttribute("aria-current")).toBeNull()
          expect(failSsrLink.hasAttribute("data-active")).toBe(false)
          expect(failSsrRecoverLink.getAttribute("aria-current")).toBeNull()
          expect(failSsrRecoverLink.hasAttribute("data-active")).toBe(false)
          expect(failRefreshLink.getAttribute("aria-current")).toBeNull()
          expect(failRefreshLink.hasAttribute("data-active")).toBe(false)

          // ArrowRight moves focus to next link; ArrowLeft moves focus back.
          expect(okLink instanceof HTMLElement).toBe(true)
          if (okLink instanceof HTMLElement) okLink.focus()
          okLink.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
          yield* Helpers.settleFrames
          expect(document.activeElement).toBe(failSsrLink)

          failSsrLink.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }))
          yield* Helpers.settleFrames
          expect(document.activeElement).toBe(okLink)
          yield* en.close

          const enRecover = yield* Helpers.hydrateFromServer("/status?mode=fail-ssr-recover", { locale: "en" })
          const enRecoverLink = Helpers.byTestId(enRecover.container, "status-scenario-fail-ssr-recover")
          expect(enRecoverLink.textContent).toBe("SSR error → CSR recovery")
          expect(enRecoverLink.getAttribute("aria-current")).toBe("page")
          expect(enRecoverLink.hasAttribute("data-active")).toBe(true)
          expect(Helpers.byTestId(enRecover.container, "status-scenario-ok").getAttribute("aria-current")).toBeNull()
          expect(Helpers.byTestId(enRecover.container, "status-scenario-fail-ssr").hasAttribute("data-active")).toBe(
            false
          )
          yield* enRecover.close

          const de = yield* Helpers.hydrateFromServer("/status?mode=fail-ssr", { locale: "de" })
          const navDe = Helpers.byTestId(de.container, "status-scenarios-nav")
          expect(navDe.tagName).toBe("NAV")
          expect(navDe.getAttribute("aria-label")).toBe("Status-Szenarien")

          const deOk = Helpers.byTestId(de.container, "status-scenario-ok")
          const deFailSsr = Helpers.byTestId(de.container, "status-scenario-fail-ssr")
          const deFailSsrRecover = Helpers.byTestId(de.container, "status-scenario-fail-ssr-recover")
          const deFailRefresh = Helpers.byTestId(de.container, "status-scenario-fail-refresh")
          expect(deFailSsr.textContent).toBe("SSR-Fehler")
          expect(deFailSsr.getAttribute("aria-current")).toBe("page")
          expect(deFailSsr.hasAttribute("data-active")).toBe(true)
          expect(deFailSsrRecover.textContent).toBe("SSR-Fehler → CSR OK")
          expect(deFailSsrRecover.getAttribute("aria-current")).toBeNull()
          expect(deFailSsrRecover.hasAttribute("data-active")).toBe(false)
          expect(deOk.getAttribute("aria-current")).toBeNull()
          expect(deOk.hasAttribute("data-active")).toBe(false)
          expect(deFailRefresh.getAttribute("aria-current")).toBeNull()
          expect(deFailRefresh.hasAttribute("data-active")).toBe(false)
        })
    )
  })
})
