import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClientError } from "effect/http"
import { TestClock } from "effect/testing"
import * as Design from "../src/design/classes.ts"
import * as Helpers from "./helpers.ts"
import * as TestRpc from "./support/rpc.ts"

const roundTrip = Effect.gen(function* () {
  yield* Helpers.settleFrames
  yield* TestClock.adjust("5 millis")
  yield* Helpers.settleFrames
})

const settleMutation = Effect.andThen(roundTrip, roundTrip)

const advanceStreamStep = Effect.gen(function* () {
  yield* Helpers.settleFrames
  yield* TestClock.adjust("120 millis")
  yield* Helpers.settleFrames
  yield* TestClock.adjust("5 millis")
  yield* Helpers.settleFrames
})

describe("/warehouse Scanner Command Console", () => {
  it.layer(Helpers.browserEnv, { buildPerTest: true })("hydrated DOM workflows", (it) => {
    it.effect("SSR + zero-flash hydration in EN and DE preserves exact DOM nodes with 0 client refetches", () =>
      Effect.gen(function* () {
        const en = yield* Helpers.hydrateCapturing(
          "/warehouse",
          (container) => ({
            section: container.querySelector('[data-page-chunk="SENTINEL:warehouse-page"]')
          }),
          { locale: "en" }
        )
        expect(en.before.section).not.toBeNull()
        expect(en.container.querySelector('[data-page-chunk="SENTINEL:warehouse-page"]')).toBe(en.before.section)
        expect(en.container.textContent).toContain("Warehouse Command Console")
        expect(Helpers.byTestId(en.container, "cart-status-cart-309").textContent).toBe("Blocked")
        expect(en.fallbacksSeen()).toEqual([])
        expect(yield* Helpers.portCounts).toEqual(TestRpc.noCalls)
        yield* en.close

        const de = yield* Helpers.hydrateFromServer("/warehouse", { locale: "de" })
        expect(document.documentElement.lang).toBe("de")
        expect(de.container.textContent).toContain("Lager-Command-Konsole")
        expect(Helpers.byTestId(de.container, "unblock-cart-309").textContent).toBe("Entsperren")
        expect(de.fallbacksSeen()).toEqual([])
        expect(yield* Helpers.portCounts).toEqual(TestRpc.noCalls)
      })
    )

    it.effect(
      "optimistically unblocks a cart, rolls back with Ref trace badge on conflict, and succeeds on retry",
      () =>
        Effect.gen(function* () {
          const { container } = yield* Helpers.hydrateFromServer("/warehouse")

          // Enable simulated checkout conflict, then click Unblock on cart-309.
          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
          yield* Helpers.settleFrames

          // Optimistic patch flips status immediately before RPC settles.
          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

          // Let the RPC fail -> optimistic cache rolls back to Blocked + inline banner + Ref badge.
          yield* settleMutation
          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Blocked")
          const banner = Helpers.byTestId(container, "warehouse-error-banner")
          expect(banner.textContent).toContain("Bay-A2")
          expect(Helpers.byTestId(container, "command-trace-ref").textContent).toMatch(/^Ref /)

          // Turn off simulated conflict and retry from the error banner.
          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "command-error-retry"))
          yield* settleMutation

          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")
          expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("CART-309")

          const counts = yield* Helpers.portCounts
          expect(counts.unblockCart).toBe(2)
          expect(counts.getWarehouseCarts).toBe(2)
        })
    )

    it.effect("gates BlockCart with controlled Dialog + SchemaForm cross-field validation", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        expect(Helpers.byTestId(container, "block-dialog-popup")).not.toBeNull()

        // Selecting damage requires a >= 5-char note; empty submit blocks without hitting RPC.
        Helpers.click(Helpers.byTestId(container, "block-reason-damage"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* Helpers.settleFrames
        expect(Helpers.byTestId(container, "block-note-error").textContent).toContain("min 5 characters")
        expect((yield* Helpers.portCounts).blockCart).toBe(0)

        Helpers.type(Helpers.byTestId(container, "block-note-input"), "Broken caster wheel")
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* settleMutation

        expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Blocked")
        expect(Helpers.byTestId(container, "cart-card-cart-101").textContent).toContain("Broken caster wheel")
        expect((yield* Helpers.portCounts).blockCart).toBe(1)
      })
    )

    it.effect("rejects busy cart release via CartInUseError and commits safe release through AlertDialog", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        // Busy cart-204 fails preflight and never opens confirmation AlertDialog.
        Helpers.click(Helpers.byTestId(container, "release-cart-204"))
        yield* roundTrip
        expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "warehouse-error-banner").textContent).toContain("Packstation B")

        // Free cart-101 passes preflight -> opens AlertDialog -> populates Trace panel.
        Helpers.click(Helpers.byTestId(container, "release-cart-101"))
        yield* roundTrip
        expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()
        const originEl = Helpers.byTestId(container, "trace-origin-span")
        expect(originEl.textContent).toContain("Preflight / Origin span:")
        const originTraceId = originEl.getAttribute("data-trace-id")
        const originSpanId = originEl.getAttribute("data-span-id")
        expect(originTraceId).toBeTruthy()
        expect(originSpanId).toBeTruthy()
        expect(container.querySelector('[data-testid="trace-unified-badge"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
        yield* settleMutation
        expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")
        const execEl = Helpers.byTestId(container, "trace-exec-span")
        expect(execEl.textContent).toContain("Execution span:")
        expect(execEl.getAttribute("data-trace-id")).toBe(originTraceId)
        expect(execEl.getAttribute("data-span-id")).toBeTruthy()
        expect(execEl.getAttribute("data-span-id")).not.toBe(originSpanId)
        expect(Helpers.byTestId(container, "trace-unified-badge").textContent).toBe("Unified Trace ID")
      })
    )

    it.effect(
      "runs streaming DispatchCartBatch through warning Dialog and supports mid-stream Command.interrupt cancel",
      () =>
        Effect.gen(function* () {
          const { container } = yield* Helpers.hydrateFromServer("/warehouse")

          // cart-102 has 2 warnings -> opens supervisor audit note Dialog.
          Helpers.click(Helpers.byTestId(container, "dispatch-cart-102"))
          yield* roundTrip
          expect(Helpers.byTestId(container, "dispatch-warn-popup")).not.toBeNull()
          const dispatchOrigin = Helpers.byTestId(container, "trace-origin-span")
          const dispatchOriginTraceId = dispatchOrigin.getAttribute("data-trace-id")
          const dispatchOriginSpanId = dispatchOrigin.getAttribute("data-span-id")
          expect(dispatchOriginTraceId).toBeTruthy()
          expect(dispatchOriginSpanId).toBeTruthy()

          Helpers.click(Helpers.byTestId(container, "dispatch-warn-confirm"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "dispatch-audit-error").textContent).toContain("at least 5 characters")

          Helpers.type(Helpers.byTestId(container, "dispatch-audit-input"), "Verified cushions")
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "dispatch-warn-confirm"))
          yield* roundTrip

          // Step 1 ("validate") completed; steps 2..4 stream across 120ms + 5ms slices.
          expect(Helpers.byTestId(container, "dispatch-progress-panel").textContent).toContain("1/4")
          for (let step = 0; step < 3; step++) {
            yield* advanceStreamStep
          }
          // Invalidation refetch of GetWarehouseCarts.
          yield* roundTrip

          expect(container.querySelector('[data-testid="dispatch-progress-panel"]')).toBeNull()
          expect(Helpers.byTestId(container, "cart-status-cart-102").textContent).toBe("Dispatched")
          expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("BATCH-0001")
          const dispatchExec = Helpers.byTestId(container, "trace-exec-span")
          expect(dispatchExec.getAttribute("data-trace-id")).toBe(dispatchOriginTraceId)
          expect(dispatchExec.getAttribute("data-span-id")).toBeTruthy()
          expect(dispatchExec.getAttribute("data-span-id")).not.toBe(dispatchOriginSpanId)
          expect(Helpers.byTestId(container, "trace-unified-badge").textContent).toBe("Unified Trace ID")

          // cart-101 has 0 warnings -> opens AlertDialog -> cancel mid-stream interrupts fiber cleanly.
          const stepsBeforeCancel = (yield* Helpers.portCounts).dispatchCartStep
          Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
          yield* roundTrip
          expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()

          Helpers.click(Helpers.byTestId(container, "dispatch-confirm"))
          yield* roundTrip
          expect(Helpers.byTestId(container, "dispatch-progress-panel").textContent).toContain("1/4")

          Helpers.click(Helpers.byTestId(container, "command-progress-cancel"))
          yield* Helpers.settleFrames
          expect(container.querySelector('[data-testid="dispatch-progress-panel"]')).toBeNull()
          expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("Operation cancelled")

          yield* Helpers.runOutTheClock
          expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Free")
          expect((yield* Helpers.portCounts).dispatchCartStep - stepsBeforeCancel).toBe(1)
        })
    )

    it.effect("recovers from mid-flight SessionExpiredError via AlertDialog without losing dialog draft inputs", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
        yield* Helpers.settleFrames

        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-reason-damage"))
        yield* Helpers.settleFrames
        Helpers.type(Helpers.byTestId(container, "block-note-input"), "Bent handle")
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* roundTrip

        expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()
        const sessionOrigin = Helpers.byTestId(container, "trace-origin-span")
        const sessionOriginTraceId = sessionOrigin.getAttribute("data-trace-id")
        const sessionOriginSpanId = sessionOrigin.getAttribute("data-span-id")
        expect(sessionOriginTraceId).toBeTruthy()
        expect(sessionOriginSpanId).toBeTruthy()

        // Confirm re-authentication -> RefreshSession + automatic replay of BlockCart with preserved "Bent handle" draft.
        Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
        yield* roundTrip // refreshSession
        yield* settleMutation // replayed blockCart + GetWarehouseCarts refetch

        expect(container.querySelector('[data-testid="session-expired-popup"]')).toBeNull()
        expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Blocked")
        expect(Helpers.byTestId(container, "cart-card-cart-101").textContent).toContain("Bent handle")
        const sessionExec = Helpers.byTestId(container, "trace-exec-span")
        expect(sessionExec.getAttribute("data-trace-id")).toBe(sessionOriginTraceId)
        expect(sessionExec.getAttribute("data-span-id")).toBeTruthy()
        expect(sessionExec.getAttribute("data-span-id")).not.toBe(sessionOriginSpanId)
        expect(Helpers.byTestId(container, "trace-unified-badge").textContent).toBe("Unified Trace ID")

        const counts = yield* Helpers.portCounts
        expect(counts.refreshSession).toBe(1)
        expect(counts.blockCart).toBe(2)
      })
    )

    it.effect("keeps ToastProvider silent by default and emits toasts only when opted in", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")
        const viewport = Helpers.byTestId(container, "warehouse-toast-viewport")

        // Default off: unblocking emits 0 toasts.
        Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
        yield* settleMutation
        expect(viewport.querySelectorAll('[data-testid^="warehouse-toast-"]')).toHaveLength(0)

        // Toggle opt-in toasts ON and run BlockCart -> toast renders inside viewport.
        Helpers.click(Helpers.byTestId(container, "toggle-opt-in-toasts"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* settleMutation

        expect(viewport.querySelectorAll('[data-testid^="warehouse-toast-"]')).toHaveLength(1)
        expect(viewport.textContent).toContain("CART-101")

        // A failing non-dispatch action emits toastActionError when opted in.
        Helpers.click(Helpers.byTestId(container, "release-cart-204"))
        yield* roundTrip
        expect(viewport.querySelectorAll('[data-testid^="warehouse-toast-"]')).toHaveLength(2)
        expect(viewport.textContent).toContain("Packstation B")
      })
    )

    it.effect("recovers from SessionExpiredError during PreflightDispatch without leaving flow stuck in Running", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
        yield* Helpers.settleFrames

        Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
        yield* roundTrip
        expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

        Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
        yield* roundTrip // refreshSession
        yield* roundTrip // replayed preflightDispatchCart

        expect(container.querySelector('[data-testid="session-expired-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()
        expect(container.querySelector('[data-testid="dispatch-progress-panel"]')).toBeNull()
        expect(container.querySelector('[data-testid="warehouse-error-banner"]')).toBeNull()

        const counts = yield* Helpers.portCounts
        expect(counts.refreshSession).toBe(1)
        expect(counts.preflightDispatchCart).toBe(2)
      })
    )

    it.effect("shows Checking… only on the clicked preflight action while disabling sibling actions", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
        yield* Helpers.settleFrames

        const dispatchBtn = Helpers.byTestId(container, "dispatch-cart-101")
        const releaseBtn = Helpers.byTestId(container, "release-cart-101")
        const blockBtn = Helpers.byTestId(container, "block-cart-101")

        expect(dispatchBtn.getAttribute("aria-busy")).toBe("true")
        expect(dispatchBtn.textContent).toBe("Checking…")
        expect(releaseBtn.getAttribute("aria-busy")).toBeNull()
        expect(releaseBtn.textContent).toBe("Release…")
        expect(releaseBtn.hasAttribute("disabled")).toBe(true)
        expect(blockBtn.hasAttribute("disabled")).toBe(true)

        yield* roundTrip
        expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()
        expect(dispatchBtn.getAttribute("aria-busy")).toBeNull()
      })
    )

    it.effect("renders localized German trace panel with unified trace badge and zero English leaks", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse", { locale: "de" })

        Helpers.click(Helpers.byTestId(container, "release-cart-101"))
        yield* roundTrip
        const originEl = Helpers.byTestId(container, "trace-origin-span")
        const originTraceId = originEl.getAttribute("data-trace-id")
        const originSpanId = originEl.getAttribute("data-span-id")
        expect(originEl.textContent).toContain("Origin-/Vorprüfungs-Span:")
        expect(originTraceId).toBeTruthy()
        expect(originSpanId).toBeTruthy()
        expect(container.querySelector('[data-testid="trace-unified-badge"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
        yield* settleMutation

        const execEl = Helpers.byTestId(container, "trace-exec-span")
        expect(execEl.textContent).toContain("Ausführungs-Span:")
        expect(execEl.getAttribute("data-trace-id")).toBe(originTraceId)
        expect(execEl.getAttribute("data-span-id")).toBeTruthy()
        expect(execEl.getAttribute("data-span-id")).not.toBe(originSpanId)
        expect(Helpers.byTestId(container, "trace-unified-badge").textContent).toBe("Einheitliche Trace-ID")

        const panelText = Helpers.byTestId(container, "warehouse-trace-panel").textContent ?? ""
        expect(panelText).not.toContain("Unified Trace ID")
        expect(panelText).not.toContain("Preflight / Origin span")
        expect(panelText).not.toContain("Execution span")
      })
    )

    it.effect("toggles simulation and opt-in toast controls on and off via ui-kit Toggle", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")
        const controlTestIds = ["sim-session-expired", "sim-checkout-conflict", "toggle-opt-in-toasts"] as const

        for (const testId of controlTestIds) {
          const toggle = Helpers.byTestId(container, testId)
          expect(toggle.getAttribute("aria-pressed")).toBe("false")
          expect(toggle.hasAttribute("data-pressed")).toBe(false)

          Helpers.click(toggle)
          yield* Helpers.settleFrames
          expect(toggle.getAttribute("aria-pressed")).toBe("true")
          expect(toggle.hasAttribute("data-pressed")).toBe(true)

          // Reverse state: toggle back off.
          Helpers.click(toggle)
          yield* Helpers.settleFrames
          expect(toggle.getAttribute("aria-pressed")).toBe("false")
          expect(toggle.hasAttribute("data-pressed")).toBe(false)
        }
      })
    )

    it.effect("manages Block Cart reason selection with ui-kit RadioGroup roving focus and arrow-key navigation", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames

        const popup = Helpers.byTestId(container, "block-dialog-popup")
        const group = popup.querySelector('[role="radiogroup"]')
        expect(group).not.toBeNull()
        const labelledBy = group?.getAttribute("aria-labelledby")
        expect(labelledBy).toBe("block-reason-label")
        expect(popup.querySelector("#block-reason-label")?.textContent).toBeTruthy()
        expect(popup.querySelectorAll('[role="radio"]')).toHaveLength(4)

        const maintenance = Helpers.byTestId(popup, "block-reason-maintenance")
        const damage = Helpers.byTestId(popup, "block-reason-damage")

        expect(maintenance.getAttribute("role")).toBe("radio")
        expect(maintenance.getAttribute("aria-checked")).toBe("true")
        expect(maintenance.hasAttribute("data-checked")).toBe(true)
        expect(maintenance.hasAttribute("data-unchecked")).toBe(false)
        expect(maintenance.getAttribute("tabindex")).toBe("0")

        expect(damage.getAttribute("role")).toBe("radio")
        expect(damage.getAttribute("aria-checked")).toBe("false")
        expect(damage.hasAttribute("data-checked")).toBe(false)
        expect(damage.hasAttribute("data-unchecked")).toBe(true)
        expect(damage.getAttribute("tabindex")).toBe("-1")

        // ArrowRight moves focus and selects "damage".
        expect(maintenance instanceof HTMLElement).toBe(true)
        if (maintenance instanceof HTMLElement) maintenance.focus()
        maintenance.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
        yield* Helpers.settleFrames

        expect(damage.getAttribute("aria-checked")).toBe("true")
        expect(damage.hasAttribute("data-checked")).toBe(true)
        expect(damage.hasAttribute("data-unchecked")).toBe(false)
        expect(damage.getAttribute("tabindex")).toBe("0")
        expect(maintenance.getAttribute("aria-checked")).toBe("false")
        expect(maintenance.hasAttribute("data-checked")).toBe(false)
        expect(maintenance.hasAttribute("data-unchecked")).toBe(true)
        expect(maintenance.getAttribute("tabindex")).toBe("-1")
        expect(document.activeElement).toBe(damage)

        // Reverse switch: ArrowLeft moves focus and selects "maintenance" again.
        damage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }))
        yield* Helpers.settleFrames

        expect(maintenance.getAttribute("aria-checked")).toBe("true")
        expect(maintenance.hasAttribute("data-checked")).toBe(true)
        expect(maintenance.hasAttribute("data-unchecked")).toBe(false)
        expect(maintenance.getAttribute("tabindex")).toBe("0")
        expect(damage.getAttribute("aria-checked")).toBe("false")
        expect(damage.hasAttribute("data-checked")).toBe(false)
        expect(damage.hasAttribute("data-unchecked")).toBe(true)
        expect(damage.getAttribute("tabindex")).toBe("-1")
        expect(document.activeElement).toBe(maintenance)

        // Closing after picking "damage" and reopening resets selection cleanly back to "maintenance".
        Helpers.click(damage)
        yield* Helpers.settleFrames
        expect(damage.getAttribute("aria-checked")).toBe("true")

        Helpers.click(Helpers.byTestId(popup, "block-dialog-cancel"))
        yield* Helpers.settleFrames
        expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        const reopenedPopup = Helpers.byTestId(container, "block-dialog-popup")
        const reopenedMaintenance = Helpers.byTestId(reopenedPopup, "block-reason-maintenance")
        const reopenedDamage = Helpers.byTestId(reopenedPopup, "block-reason-damage")
        expect(reopenedMaintenance.getAttribute("aria-checked")).toBe("true")
        expect(reopenedMaintenance.hasAttribute("data-checked")).toBe(true)
        expect(reopenedMaintenance.getAttribute("tabindex")).toBe("0")
        expect(reopenedDamage.getAttribute("aria-checked")).toBe("false")
        expect(reopenedDamage.hasAttribute("data-unchecked")).toBe(true)
        expect(reopenedDamage.getAttribute("tabindex")).toBe("-1")
      })
    )
  })

  it.effect(
    "maps Warehouse RPC transport failures to closed-reason WarehouseTransportError without leaking raw messages",
    () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
        yield* settleMutation

        expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Blocked")
        const banner = Helpers.byTestId(container, "warehouse-error-banner")
        expect(banner.textContent).toContain("Warehouse RPC transport error: please check connectivity and retry.")
        expect(banner.textContent).not.toContain("10.0.42.9")
        expect(banner.textContent).not.toContain("ECONNREFUSED")

        // Block dialog failure renders inline error banner with non-zero Ref trace badge while preserving dialog.
        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* settleMutation

        const dialogPopup = Helpers.byTestId(container, "block-dialog-popup")
        expect(Helpers.byTestId(dialogPopup, "command-error-banner").textContent).toContain(
          "Warehouse RPC transport error: please check connectivity and retry."
        )
        const dialogTraceRef = Helpers.byTestId(dialogPopup, "command-trace-ref").textContent ?? ""
        expect(dialogTraceRef).toMatch(/^Ref [0-9a-f]{8}$/i)
        expect(dialogTraceRef).not.toBe("Ref 00000000")
      }).pipe(
        Effect.provide(
          TestHost.layer().pipe(
            Layer.provideMerge(
              TestRpc.makeCountingRpcProtocol({
                failRequest: (request) =>
                  request.url.includes("/rpc/warehouse")
                    ? new HttpClientError.HttpClientError({
                        reason: new HttpClientError.TransportError({
                          request,
                          cause: new Error("secret internal host 10.0.42.9:8080 ECONNREFUSED")
                        })
                      })
                    : undefined
              })
            )
          )
        )
      )
  )

  it("keeps Design.ui button and card recipes free of conflicting Tailwind color utilities", () => {
    const tokens = (classes: string) => new Set(classes.split(/\s+/).filter(Boolean))

    const primary = tokens(Design.ui.buttonPrimary)
    expect(primary.has("bg-neutral-900")).toBe(true)
    expect(primary.has("text-white")).toBe(true)
    expect(primary.has("bg-white")).toBe(false)
    expect(primary.has("text-neutral-900")).toBe(false)
    expect(primary.has("dark:bg-neutral-100")).toBe(true)
    expect(primary.has("dark:text-neutral-900")).toBe(true)
    expect(primary.has("dark:bg-neutral-900")).toBe(false)
    expect(primary.has("dark:text-neutral-100")).toBe(false)

    const danger = tokens(Design.ui.buttonDanger)
    expect(danger.has("border-red-300")).toBe(true)
    expect(danger.has("text-red-700")).toBe(true)
    expect(danger.has("border-neutral-300")).toBe(false)
    expect(danger.has("text-neutral-900")).toBe(false)

    for (const variant of [Design.ui.cardError, Design.ui.cardWarning, Design.ui.cardSuccess, Design.ui.cardInfo]) {
      const cardTokens = tokens(variant)
      expect(cardTokens.has("border-neutral-200")).toBe(false)
      expect(cardTokens.has("dark:border-neutral-800")).toBe(false)
    }
  })
})
