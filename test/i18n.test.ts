import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema, SchemaIssue } from "effect"
import { TestClock } from "effect/testing"
import * as LocalizedValidation from "../src/form/localizedValidation.ts"
import * as I18n from "../src/i18n/I18n.ts"
import * as DeCatalog from "../src/i18n/catalogs/de.ts"
import * as EnCatalog from "../src/i18n/catalogs/en.ts"
import * as Messages from "../src/i18n/messages.ts"
import * as Order from "../src/order/domain/Order.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"
import * as Helpers from "./helpers.ts"
import * as TestRpc from "./support/rpc.ts"

describe("i18n catalogs & template formatter", () => {
  it("keeps exact key parity across MESSAGE_KEYS, en, and de with non-empty values", () => {
    const expectedKeys = [...Messages.MESSAGE_KEYS].sort()
    expect(Object.keys(EnCatalog.catalog).sort()).toEqual(expectedKeys)
    expect(Object.keys(DeCatalog.catalog).sort()).toEqual(expectedKeys)

    for (const key of Messages.MESSAGE_KEYS) {
      expect(EnCatalog.catalog[key].trim().length, `en:${key}`).toBeGreaterThan(0)
      expect(DeCatalog.catalog[key].trim().length, `de:${key}`).toBeGreaterThan(0)
    }
    expect(EnCatalog.chunkMarker).toBe("SENTINEL:i18n-en")
    expect(DeCatalog.chunkMarker).toBe("SENTINEL:i18n-de")
  })

  it("formats ICU parameter and plural blocks in EN & DE", () => {
    expect(Messages.formatTemplate(EnCatalog.catalog["validation.fixErrorsCount"], { count: 1 })).toBe("1 issue")
    expect(Messages.formatTemplate(EnCatalog.catalog["validation.fixErrorsCount"], { count: 3 })).toBe("3 issues")
    expect(Messages.formatTemplate(DeCatalog.catalog["validation.fixErrorsCount"], { count: 1 })).toBe("1 Problem")
    expect(Messages.formatTemplate(DeCatalog.catalog["validation.fixErrorsCount"], { count: 3 })).toBe("3 Probleme")

    expect(
      Messages.formatTemplate(DeCatalog.catalog["warehouse.errorCartInUse"], {
        cartCode: "CART-204",
        station: "Packstation B"
      })
    ).toBe("Wagen CART-204 ist aktuell an Packstation B belegt und kann nicht freigegeben werden.")
  })

  it("localizes SchemaForm labels, validation checks, and AST literal unions for de vs en", () => {
    const enForm = Order.getOrderSchemaForm("en")
    const deForm = Order.getOrderSchemaForm("de")

    expect(enForm.labelFor("projectCode")).toBe("Project code")
    expect(deForm.labelFor("projectCode")).toBe("Projektcode")
    expect(enForm.labelFor("billing.paymentTermsDays")).toBe("Payment terms")
    expect(deForm.labelFor("billing.paymentTermsDays")).toBe("Zahlungsziel")
    expect(deForm.labelFor("items.0.quantity")).toBe("Position #1 · Menge")

    const invalidSubmitted = deForm.submit(
      deForm.init({
        ...Order.defaultOrderFormValues,
        projectCode: "ab",
        contactEmail: "not-an-email"
      })
    )
    const derived = deForm.derive(invalidSubmitted)
    expect(derived.field("projectCode").errors).toContain("Projektcode muss mindestens 3 Zeichen lang sein")
    expect(derived.field("contactEmail").errors).toContain("Bitte geben Sie eine gültige E-Mail-Adresse ein")

    // Verify `annotateLiteralUnionMessages` rewrites `Schema.Literals` AST failure messages for active locale.
    const deTr = I18n.translatorFor("de")
    const deHooks = LocalizedValidation.makeLocalizedHooks(deTr.t)
    const TermsSchema = LocalizedValidation.annotateLiteralUnionMessages(Schema.Literals(["15", "30", "60"]), deTr.t)
    const formatter = SchemaIssue.makeFormatterStandardSchemaV1({
      leafHook: deHooks.leafHook,
      checkHook: deHooks.checkHook
    })
    const decodeTerms = Schema.decodeUnknownExit(TermsSchema)
    const exit = decodeTerms("90")
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const firstReason = exit.cause.reasons[0]
      if (firstReason?._tag === "Fail") {
        const formatted = formatter(firstReason.error.issue)
        expect(formatted.issues.map((item) => item.message)).toContain("Bitte wählen: 15, 30, 60")
      }
    }
  })

  it.effect("provides the I18n service layer with German currency formatting", () =>
    Effect.gen(function* () {
      const i18n = yield* I18n.I18n
      expect(i18n.config.locale).toBe("de")
      expect(i18n.t("nav.warehouse")).toBe("Lager")
      expect(i18n.formatCurrency(4800)).toContain("48,00")
    }).pipe(Effect.provide(I18n.I18n.layer("de")))
  )

  it("localizes Warehouse domain & transport errors in EN and DE", () => {
    const en = I18n.translatorFor("en").t
    const de = I18n.translatorFor("de").t

    const conflictFailure = new Warehouse.ResourceCheckoutConflictError({
      reason: "spot-has-cart",
      resourceType: "packing-station",
      resourceName: "Bay-A2"
    })
    expect(Warehouse.describeWarehouseFailure(en, conflictFailure)).toContain("Packing station: Bay-A2")
    expect(Warehouse.describeWarehouseFailure(de, conflictFailure)).toContain("Packstation: Bay-A2")

    const expiredFailure = new Warehouse.SessionExpiredError({ action: "blockCart" })
    expect(Warehouse.describeWarehouseFailure(en, expiredFailure)).toContain("Session expired")
    expect(Warehouse.describeWarehouseFailure(en, expiredFailure)).toContain("blocking the cart")
    expect(Warehouse.describeWarehouseFailure(de, expiredFailure)).toContain("Sitzung während der Aktion")
    expect(Warehouse.describeWarehouseFailure(de, expiredFailure)).toContain("Wagen sperren")

    const transportFailure = new Warehouse.WarehouseTransportError({ reason: "unavailable" })
    const renderedEn = Warehouse.describeWarehouseFailure(en, transportFailure)
    const renderedDe = Warehouse.describeWarehouseFailure(de, transportFailure)
    expect(renderedEn).toContain("Warehouse RPC transport error")
    expect(renderedDe).toContain("RPC-Verbindungsfehler")
    expect(renderedEn).not.toContain("ECONNRESET")
    expect(renderedDe).not.toContain("ECONNRESET")
  })
})

const extractDynamicEnglishLeaks = (): ReadonlyArray<string> => {
  const ambiguous = new Set(["Normal", "SKU", "Ref", "EN", "DE", "Revision", "Form", "Status", "Order", "Batch"])
  const leaks = new Set<string>()
  for (const key of Messages.MESSAGE_KEYS) {
    const enVal = EnCatalog.catalog[key]
    const deVal = DeCatalog.catalog[key]
    if (enVal === deVal) continue
    // Strip plural blocks and simple `{param}` placeholders, splitting into literal segments.
    const stripped = enVal
      .replace(/\{[^}]*plural[^}]*one\s*\{[^}]*\}\s*other\s*\{[^}]*\}\s*\}/g, "\n")
      .replace(/\{[^}]+\}/g, "\n")
    for (const rawSegment of stripped.split("\n")) {
      const segment = rawSegment.replace(/^[\s·—–:()\-„“"']+/, "").replace(/[\s·—–:()\-„“"'.,!?…]+$/, "")
      if (segment.length < 5) continue
      if (ambiguous.has(segment)) continue
      if (deVal.toLowerCase().includes(segment.toLowerCase())) continue
      leaks.add(segment)
    }
  }
  return [...leaks]
}

const collectRenderedStrings = (doc: Document, container: Element): string => {
  const parts: Array<string> = [doc.title, container.textContent ?? ""]
  for (const meta of doc.querySelectorAll('meta[name="description"]')) {
    const content = meta.getAttribute("content")
    if (content !== null && content !== "") parts.push(content)
  }
  for (const el of container.querySelectorAll("[placeholder], [aria-label], [alt], [title], [value]")) {
    for (const attr of ["placeholder", "aria-label", "alt", "title"]) {
      const value = el.getAttribute(attr)
      if (value !== null && value !== "") parts.push(value)
    }
    if (!el.matches('input[type="hidden"]')) {
      const value = el.getAttribute("value")
      if (value !== null && value !== "") parts.push(value)
    }
  }
  return parts.join("\n")
}

describe("end-to-end German SSR, hydration, and CSR across all routes", () => {
  const dynamicCatalogEnglishLeaks = extractDynamicEnglishLeaks()
  const serverSeedEnglishLeaks = [
    "Ceramic pour-over",
    "Walnut desk tray",
    "Linen apron",
    "Brass bookmark",
    "Field notebook",
    "Enamel camp mug",
    "All services healthy",
    "Status backend unavailable during SSR",
    "Recovered in browser after SSR failure",
    "Client refresh failed",
    "Caster inspection",
    "Catalog RPC",
    "SSR Renderer",
    "Query Cache",
    "Ada Lovelace",
    "Leave at loading dock B"
  ] as const

  const deSsrCases = [
    {
      url: "/",
      title: "Start · Effect UI Lazy-Routes",
      expected: ["Produkte durchsuchen", "Analysen ansehen", "Sonderbestellung aufgeben", "0 Mal geklickt"]
    },
    {
      url: "/products?q=becher",
      title: "Produkte · Effect UI Lazy-Routes",
      expected: ["Emaille-Campingbecher", "16,00", "Vergleichen", "1 Produkt."]
    },
    {
      url: "/products/42",
      title: "Feldnotizbuch · Effect UI Lazy-Routes",
      expected: ["Feldnotizbuch", "Punktraster", "12,00", "Frage stellen", "← Alle Produkte"]
    },
    {
      url: "/analytics",
      title: "Analysen · Effect UI Lazy-Routes",
      expected: ["Umsatz (EUR)", "Bestellungen", "Umsatz (EUR) gesamt: 237.500", "Über diese Daten"]
    },
    {
      url: "/status",
      title: "Systemstatus · Effect UI Lazy-Routes",
      expected: [
        "Systemstatus",
        "Alle Dienste betriebsbereit",
        "Katalog-RPC",
        "Betriebsbereit (12 ms)",
        "Aktualisieren"
      ]
    },
    {
      url: "/status?mode=fail-ssr",
      title: "Systemstatus · Effect UI Lazy-Routes",
      expected: [
        "Systemstatus konnte nicht geladen werden",
        "Status-Backend während SSR nicht verfügbar",
        "Erneut versuchen"
      ]
    },
    {
      url: "/status?mode=fail-refresh",
      title: "Systemstatus · Effect UI Lazy-Routes",
      expected: ["SSR OK → Aktualisierungsfehler", "Aktualisieren", "Betriebsbereit (12 ms)"]
    },
    {
      url: "/order",
      title: "Sonderbestellung · Effect UI Lazy-Routes",
      expected: ["Individuelle Studiobestellung", "48,00", "Erika Mustermann", "An Laderampe B abstellen"]
    },
    {
      url: "/warehouse",
      title: "Lagerkonsole · Effect UI Lazy-Routes",
      expected: ["Lager-Command-Konsole", "Rollenprüfung", "Entsperren", "Freigeben…", "Sperren…"]
    },
    {
      url: "/nope",
      title: "Seite nicht gefunden · Effect UI Lazy-Routes",
      expected: ["Seite nicht gefunden", "Unter /nope wurde nichts gefunden.", "Zurück zur Startseite"]
    }
  ] as const

  it.effect.each(deSsrCases)(
    "renders and adopts German SSR for $url with 0 fallbacks, 0 refetches, and no English leaks",
    ({ expected, title, url }) =>
      Effect.gen(function* () {
        const { result } = yield* Helpers.ssrAt(url, { locale: "de" })
        expect(result.document.documentElement.lang).toBe("de")
        expect(result.document.title).toBe(title)
        expect(result.html).toContain('data-i18n-chunk="SENTINEL:i18n-de"')
        expect(result.root.frames()).toEqual(["page"])
        expect(result.root.fetches()).toEqual([])
        expect(result.misses).toEqual([])
        for (const snippet of expected) {
          expect(result.html, `${url} missing "${snippet}"`).toContain(snippet)
        }
        const renderedSurface = collectRenderedStrings(result.document, result.container)
        for (const leak of dynamicCatalogEnglishLeaks) {
          expect(renderedSurface, `${url} leaked EN catalog copy "${leak}"`).not.toContain(leak)
        }
        for (const leak of serverSeedEnglishLeaks) {
          expect(result.html, `${url} leaked EN server/seed copy "${leak}"`).not.toContain(leak)
        }
      }).pipe(Effect.provide(Helpers.appAt(url)))
  )

  it.effect("hydrates /status?mode=fail-refresh in DE, shows German refresh error & retry, and recovers cleanly", () =>
    Effect.gen(function* () {
      const { result } = yield* Helpers.ssrAt("/status?mode=fail-refresh", { locale: "de" })
      expect(Helpers.text(result.container, '[data-testid="status-revision"]')).toBe("Revision 1")

      Helpers.click(Helpers.byTestId(result.container, "refresh-button"))
      yield* Helpers.settleFrames
      yield* TestClock.adjust("5 millis")
      yield* TestHost.settle

      const bannerMsg = Helpers.text(result.container, '[data-testid="refresh-error-message"]') ?? ""
      expect(bannerMsg).toContain("Aktualisierung fehlgeschlagen")
      expect(bannerMsg).toContain("Zeitüberschreitung beim Upstream-Status")
      expect(Helpers.text(result.container, '[data-testid="refresh-error-retry"]')).toBe("Erneut aktualisieren")

      Helpers.click(Helpers.byTestId(result.container, "refresh-error-retry"))
      yield* Helpers.settleFrames
      yield* TestClock.adjust("5 millis")
      yield* TestHost.settle
      expect(Helpers.text(result.container, '[data-testid="status-revision"]')).toBe("Revision 2")
      expect(result.container.querySelector('[data-testid="refresh-error"]')).toBeNull()
    }).pipe(Effect.provide(Helpers.appAt("/status?mode=fail-refresh")))
  )

  it.layer(Helpers.browserEnv, { buildPerTest: true })("browser hydration & CSR navigation in locale=de", (it) => {
    it.effect(
      "renders German SSR 503 for /status?mode=fail-ssr-recover, shows German retrying state, and recovers in DE",
      () =>
        Effect.gen(function* () {
          const server = yield* Helpers.serverRender("/status?mode=fail-ssr-recover", { locale: "de" })
          expect(server.status).toBe(503)
          expect(server.appHtml).toContain('data-http-status="503"')
          expect(server.appHtml).toContain(
            "Status-Backend während SSR nicht verfügbar; im Browser erneut versuchen zum Wiederherstellen"
          )
          for (const leak of serverSeedEnglishLeaks) {
            expect(server.html).not.toContain(leak)
          }

          const browser = yield* Helpers.hydrateCapturing(
            "/status?mode=fail-ssr-recover",
            (container) => container.querySelector('[data-testid="query-error"]'),
            { locale: "de" }
          )
          expect(browser.before).not.toBeNull()
          expect(browser.fallbacksSeen()).toEqual([])
          expect(browser.container.querySelector('[data-testid="query-error"]')).toBe(browser.before)
          expect((yield* Helpers.portCounts).getStatus).toBe(0)

          const retryButton = Helpers.byTestId(browser.container, "query-error-retry")
          expect(retryButton.textContent).toBe("Erneut versuchen")
          expect(retryButton.hasAttribute("disabled")).toBe(false)

          Helpers.click(retryButton)
          yield* Helpers.settleFrames
          const retryingButton = Helpers.byTestId(browser.container, "query-error-retry")
          expect(retryingButton.hasAttribute("disabled")).toBe(true)
          expect(retryingButton.textContent).toBe("Wird erneut versucht…")

          yield* TestClock.adjust("5 millis")
          yield* TestHost.settle
          expect((yield* Helpers.portCounts).getStatus).toBe(1)
          expect(browser.container.querySelector('[data-testid="query-error"]')).toBeNull()
          expect(Helpers.text(browser.container, '[data-testid="status-revision"]')).toBe("Revision 1")
          expect(Helpers.text(browser.container, '[data-testid="status-note"]')).toBe(
            "Nach SSR-Fehler im Browser wiederhergestellt"
          )
          expect(browser.container.textContent).toContain("Betriebsbereit (12 ms)")
          for (const leak of serverSeedEnglishLeaks) {
            expect(browser.container.textContent).not.toContain(leak)
          }
        })
    )

    it.effect("hydrates German /order DOM without losing nodes or triggering RPCs", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/order", { locale: "de" })
        expect(document.documentElement.lang).toBe("de")
        expect(browser.container.textContent).toContain("Individuelle Studiobestellung")
        const subtotal = Helpers.byTestId(browser.container, "summary-subtotal").textContent ?? ""
        expect(subtotal).toContain("48,00")
        expect(subtotal).toContain("€")
        expect(yield* Helpers.portCounts).toEqual(TestRpc.noCalls)
        expect(browser.fallbacksSeen()).toEqual([])

        // Hydrated browser forwards Accept-Language: de-DE so server RPC checks return German messages.
        Helpers.type(Helpers.byTestId(browser.container, "project-code-input"), "taken-code")
        yield* TestHost.settle
        yield* TestClock.adjust("300 millis")
        yield* TestHost.settle
        yield* TestClock.adjust("5 millis")
        yield* TestHost.settle
        expect(Helpers.text(browser.container, '[data-testid="project-code-error"]')).toContain("bereits vergeben")
      })
    )

    it.effect("keeps German UI and German RPC payloads across CSR navigation through every route", () =>
      Effect.gen(function* () {
        const browser = yield* Helpers.hydrateFromServer("/", { locale: "de" })
        expect(browser.container.textContent).toContain("Produkte durchsuchen")

        yield* Helpers.follow(browser, "/status")
        expect(browser.container.textContent).toContain("Alle Dienste betriebsbereit")
        expect(browser.container.textContent).toContain("Katalog-RPC")
        expect(browser.container.textContent).toContain("Betriebsbereit (12 ms)")

        yield* Helpers.follow(browser, "/products")
        expect(browser.container.textContent).toContain("Feldnotizbuch")
        expect(browser.container.textContent).toContain("Emaille-Campingbecher")
        expect(browser.container.textContent).toContain("6 Produkte.")

        yield* Helpers.follow(browser, "/products/42")
        expect(Helpers.text(browser.container, "h1")).toBe("Feldnotizbuch")
        expect(browser.container.textContent).toContain("Frage stellen")
        expect(browser.container.textContent).toContain("12,00")

        yield* Helpers.follow(browser, "/analytics")
        expect(Helpers.text(browser.container, '[data-testid="analytics-total"]')).toBe("Umsatz (EUR) gesamt: 237.500")
        expect(browser.container.textContent).toContain("Über diese Daten")
        const chartSrc = Helpers.byTestId(browser.container, "analytics-chart").getAttribute("src") ?? ""
        expect(decodeURIComponent(chartSrc)).toContain(">Mär</text>")
        expect(decodeURIComponent(chartSrc)).toContain(">Okt</text>")

        // Navigate programmatically to an unknown route to verify localized NotFoundPage over CSR.
        const missingLink = document.createElement("a")
        missingLink.setAttribute("href", "/nope")
        browser.container.append(missingLink)
        Helpers.click(missingLink)
        yield* TestHost.settle
        yield* Helpers.chunkLoaded(browser.side, "/nope")
        expect(Helpers.text(browser.container, "h1")).toBe("Seite nicht gefunden")
        expect(browser.container.textContent).toContain("Unter /nope wurde nichts gefunden.")
      })
    )
  })
})
