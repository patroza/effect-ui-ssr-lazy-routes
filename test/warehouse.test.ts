import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { HttpClientError } from "effect/http"
import { RpcClient } from "effect/rpc"
import { TestClock } from "effect/testing"
import * as Design from "../src/design/classes.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as WarehouseRpcs from "../src/warehouse/domain/WarehouseRpcs.ts"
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
      "optimistically unblocks a cart, rolls back with inline error banner on conflict, and succeeds on retry",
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

          // Let the RPC fail -> optimistic cache rolls back to Blocked + inline banner (no DOM trace badge).
          yield* settleMutation
          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Blocked")
          const banner = Helpers.byTestId(container, "warehouse-error-banner")
          expect(banner.textContent).toContain("Bay-A2")
          expect(container.querySelector('[data-testid="command-trace-ref"]')).toBeNull()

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

        // Free cart-101 passes preflight -> opens AlertDialog -> commits release.
        Helpers.click(Helpers.byTestId(container, "release-cart-101"))
        yield* roundTrip
        expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()
        expect(container.querySelector('[data-testid="warehouse-trace-panel"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
        yield* settleMutation
        expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")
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

        // Confirm re-authentication -> RefreshSession + automatic replay of BlockCart with preserved "Bent handle" draft.
        Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
        yield* roundTrip // refreshSession
        yield* settleMutation // replayed blockCart + GetWarehouseCarts refetch

        expect(container.querySelector('[data-testid="session-expired-popup"]')).toBeNull()
        expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()
        expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Blocked")
        expect(Helpers.byTestId(container, "cart-card-cart-101").textContent).toContain("Bent handle")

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

    it.effect("runs localized German release workflow cleanly without trace panel DOM or English leaks", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse", { locale: "de" })
        expect(container.querySelector('[data-testid="warehouse-trace-panel"]')).toBeNull()

        Helpers.click(Helpers.byTestId(container, "release-cart-101"))
        yield* roundTrip
        const popup = Helpers.byTestId(container, "release-alert-popup")
        expect(popup.textContent).toContain("Wagen CART-101 freigeben?")
        expect(popup.textContent).not.toContain("Release cart")

        Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
        yield* settleMutation

        const bannerText = Helpers.byTestId(container, "warehouse-success-banner").textContent ?? ""
        expect(bannerText).toContain("Wagen CART-101 freigegeben")
        expect(bannerText).toContain("6 Positionen geleert")
        expect(bannerText).not.toContain("picks cleared")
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

    it.effect(
      "declining SessionExpiredError restores the underlying block dialog draft and cleanly closes back to 0 dialogs",
      () =>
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

          // Only the session-expired prompt is open; block dialog is hidden underneath.
          expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()
          expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()
          expect(container.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1)

          // Declining session refresh restores block-dialog-popup with the preserved "Bent handle" draft.
          Helpers.click(Helpers.byTestId(container, "session-expired-cancel"))
          yield* Helpers.settleFrames
          expect(container.querySelector('[data-testid="session-expired-popup"]')).toBeNull()
          expect(Helpers.byTestId(container, "block-dialog-popup")).not.toBeNull()
          expect(container.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1)
          const noteInput = Helpers.byTestId(container, "block-note-input")
          expect(noteInput instanceof HTMLInputElement && noteInput.value).toBe("Bent handle")

          // Cancelling the restored block dialog returns cleanly to 0 open dialogs.
          Helpers.click(Helpers.byTestId(container, "block-dialog-cancel"))
          yield* Helpers.settleFrames
          expect(container.querySelector('[data-testid="block-dialog-popup"]')).toBeNull()
          expect(container.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(0)
        })
    )

    it.effect("prevents overlapping modals when another cart action is clicked while block dialog is open", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        expect(Helpers.byTestId(container, "block-dialog-popup")).not.toBeNull()

        // Attempt to trigger sibling cart actions while blockDialog is active.
        Helpers.click(Helpers.byTestId(container, "release-cart-102"))
        Helpers.click(Helpers.byTestId(container, "dispatch-cart-102"))
        Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
        yield* roundTrip

        expect(Helpers.byTestId(container, "block-dialog-popup")).not.toBeNull()
        expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()
        expect(container.querySelector('[data-testid="dispatch-alert-popup"]')).toBeNull()
        expect(container.querySelector('[data-testid="dispatch-warn-popup"]')).toBeNull()
        expect(container.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1)

        const counts = yield* Helpers.portCounts
        expect(counts.preflightReleaseCart).toBe(0)
        expect(counts.preflightDispatchCart).toBe(0)
        expect(counts.unblockCart).toBe(0)
      })
    )

    it.effect("surfaces localized blocked error and keeps cart Blocked if blocked server-side mid-dispatch", () =>
      Effect.gen(function* () {
        const { container } = yield* Helpers.hydrateFromServer("/warehouse")

        // Preflight dispatch for cart-101 succeeds and opens confirmation dialog.
        Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
        yield* roundTrip
        expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()

        // Concurrently block cart-101 on the server before the operator confirms dispatch.
        const serverBlockFiber = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
            return yield* client.blockCart({
              cartId: "cart-101",
              reason: "damage",
              note: "Broken caster",
              simulateExpired: false
            })
          }).pipe(Effect.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
        ).pipe(Effect.forkChild)
        yield* roundTrip
        const blockedCart = yield* Fiber.join(serverBlockFiber)
        expect(blockedCart.status).toBe("Blocked")

        // Confirming dispatch surfaces the localized blocked error banner.
        Helpers.click(Helpers.byTestId(container, "dispatch-confirm"))
        yield* roundTrip
        expect(container.querySelector('[data-testid="dispatch-progress-panel"]')).toBeNull()
        expect(Helpers.byTestId(container, "warehouse-error-banner").textContent).toContain("Cart CART-101 is blocked")

        // Server state confirms cart-101 remains Blocked with no batch allocated.
        const serverCartsFiber = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
            return yield* client.getWarehouseCarts()
          }).pipe(Effect.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
        ).pipe(Effect.forkChild)
        yield* roundTrip
        const serverCarts = yield* Fiber.join(serverCartsFiber)
        const cart101 = serverCarts.find((cart) => cart.id === "cart-101")
        expect(cart101?.status).toBe("Blocked")
        expect(cart101?.blockReason).toBe("damage")
        expect(cart101?.lastBatchId).toBeNull()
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

        // Block dialog failure renders inline error banner without DOM trace badge while preserving dialog.
        Helpers.click(Helpers.byTestId(container, "block-cart-101"))
        yield* Helpers.settleFrames
        Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
        yield* settleMutation

        const dialogPopup = Helpers.byTestId(container, "block-dialog-popup")
        expect(Helpers.byTestId(dialogPopup, "command-error-banner").textContent).toContain(
          "Warehouse RPC transport error: please check connectivity and retry."
        )
        expect(dialogPopup.querySelector('[data-testid="command-trace-ref"]')).toBeNull()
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

  describe("WarehouseStore atomic transitions and invariants", () => {
    it.effect("rejects preflightReleaseCart and releaseCart on Blocked cart-309 in EN and DE without mutation", () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        const preflightEn = yield* Effect.flip(
          store.preflightReleaseCart({ cartId: "cart-309", simulateExpired: false }, "en")
        )
        expect(preflightEn._tag).toBe("ApiError")
        if (preflightEn._tag === "ApiError") {
          expect(preflightEn.message).toBe("Cart CART-309 is blocked")
        }

        const preflightDe = yield* Effect.flip(
          store.preflightReleaseCart({ cartId: "cart-309", simulateExpired: false }, "de")
        )
        expect(preflightDe._tag).toBe("ApiError")
        if (preflightDe._tag === "ApiError") {
          expect(preflightDe.message).toBe("Wagen CART-309 ist gesperrt")
        }

        const releaseEn = yield* Effect.flip(store.releaseCart({ cartId: "cart-309", simulateExpired: false }, "en"))
        expect(releaseEn._tag).toBe("ApiError")
        if (releaseEn._tag === "ApiError") {
          expect(releaseEn.message).toBe("Cart CART-309 is blocked")
        }

        const releaseDe = yield* Effect.flip(store.releaseCart({ cartId: "cart-309", simulateExpired: false }, "de"))
        expect(releaseDe._tag).toBe("ApiError")
        if (releaseDe._tag === "ApiError") {
          expect(releaseDe.message).toBe("Wagen CART-309 ist gesperrt")
        }

        const carts = yield* store.listCarts("en")
        const cart309 = carts.find((cart) => cart.id === "cart-309")
        expect(cart309?.status).toBe("Blocked")
        expect(cart309?.blockReason).toBe("maintenance")
        expect(cart309?.blockNote).toBe("Caster inspection")
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect("releaseCart on Free cart-101 clears picks, value, warnings, and block metadata", () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        const result = yield* store.releaseCart({ cartId: "cart-101", simulateExpired: false }, "en")
        expect(result.clearedPicks).toBe(6)
        expect(result.cart.status).toBe("Free")
        expect(result.cart.station).toBeNull()
        expect(result.cart.pickCount).toBe(0)
        expect(result.cart.valueCents).toBe(0)
        expect(result.cart.warningCount).toBe(0)
        expect(result.cart.blockReason).toBeNull()
        expect(result.cart.blockNote).toBeNull()
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect("blocks TOCTOU dispatch commit after cart is blocked without consuming nextBatchNumber", () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        const preflight = yield* store.preflightDispatchCart(
          { cartId: "cart-101", simulateConflict: false, simulateExpired: false },
          "en"
        )
        expect(preflight.cartId).toBe("cart-101")

        yield* store.blockCart(
          { cartId: "cart-101", reason: "damage", note: "Broken caster", simulateExpired: false },
          "en"
        )

        const err = yield* Effect.flip(
          store.dispatchCartStep({ cartId: "cart-101", step: "erp", auditNote: "", simulateExpired: false }, "en")
        )
        expect(err._tag).toBe("ApiError")
        if (err._tag === "ApiError") {
          expect(err.message).toBe("Cart CART-101 is blocked")
        }

        const carts = yield* store.listCarts("en")
        const cart101 = carts.find((cart) => cart.id === "cart-101")
        expect(cart101?.status).toBe("Blocked")
        expect(cart101?.blockReason).toBe("damage")
        expect(cart101?.lastBatchId).toBeNull()

        // nextBatchNumber was not incremented by the failed erp step.
        const nextDispatch = yield* store.dispatchCartStep(
          { cartId: "cart-102", step: "erp", auditNote: "Verified cushions", simulateExpired: false },
          "en"
        )
        expect(nextDispatch.batchId).toBe("BATCH-0001")
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect("rejects dispatchCartStep('erp') on warning cart-102 with short auditNote without calling validate", () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        const errEn = yield* Effect.flip(
          store.dispatchCartStep({ cartId: "cart-102", step: "erp", auditNote: "ok", simulateExpired: false }, "en")
        )
        expect(errEn._tag).toBe("ApiError")
        if (errEn._tag === "ApiError") {
          expect(errEn.message).toContain("at least 5 characters")
        }

        const errDe = yield* Effect.flip(
          store.dispatchCartStep({ cartId: "cart-102", step: "erp", auditNote: "ok", simulateExpired: false }, "de")
        )
        expect(errDe._tag).toBe("ApiError")
        if (errDe._tag === "ApiError") {
          expect(errDe.message).toContain("mindestens 5 Zeichen")
        }

        const carts = yield* store.listCarts("en")
        const cart102 = carts.find((cart) => cart.id === "cart-102")
        expect(cart102?.status).toBe("Free")
        expect(cart102?.lastBatchId).toBeNull()

        const nextDispatch = yield* store.dispatchCartStep(
          { cartId: "cart-101", step: "erp", auditNote: "", simulateExpired: false },
          "en"
        )
        expect(nextDispatch.batchId).toBe("BATCH-0001")
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect("preserves cart status and block metadata invariants under concurrent block/dispatch/release races", () =>
      Effect.gen(function* () {
        const assertInvariants = Effect.gen(function* () {
          const store = yield* WarehouseStore.WarehouseStore
          const carts = yield* store.listCarts("en")
          for (const cart of carts) {
            expect(cart.status === "Blocked").toBe(cart.blockReason !== null)
            if (cart.status === "Free") {
              expect(cart.blockReason).toBeNull()
              expect(cart.blockNote).toBeNull()
            }
            if (cart.status === "Dispatched") {
              expect(cart.blockReason).toBeNull()
              expect(cart.lastBatchId).not.toBeNull()
            }
          }
        })

        // Ordering 1: blockCart vs dispatchCartStep("erp") and blockCart vs releaseCart
        yield* Effect.gen(function* () {
          const store = yield* WarehouseStore.WarehouseStore
          yield* Effect.all(
            [
              Effect.exit(
                store.blockCart(
                  { cartId: "cart-101", reason: "damage", note: "Broken caster", simulateExpired: false },
                  "en"
                )
              ),
              Effect.exit(
                store.dispatchCartStep({ cartId: "cart-101", step: "erp", auditNote: "", simulateExpired: false }, "en")
              ),
              Effect.exit(
                store.blockCart(
                  { cartId: "cart-102", reason: "maintenance", note: "Wheel check", simulateExpired: false },
                  "en"
                )
              ),
              Effect.exit(store.releaseCart({ cartId: "cart-102", simulateExpired: false }, "en"))
            ],
            { concurrency: "unbounded" }
          )
          yield* assertInvariants
        }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))

        // Ordering 2: dispatchCartStep("erp") vs blockCart and releaseCart vs blockCart
        yield* Effect.gen(function* () {
          const store = yield* WarehouseStore.WarehouseStore
          yield* Effect.all(
            [
              Effect.exit(
                store.dispatchCartStep({ cartId: "cart-101", step: "erp", auditNote: "", simulateExpired: false }, "en")
              ),
              Effect.exit(
                store.blockCart(
                  { cartId: "cart-101", reason: "damage", note: "Broken caster", simulateExpired: false },
                  "en"
                )
              ),
              Effect.exit(store.releaseCart({ cartId: "cart-102", simulateExpired: false }, "en")),
              Effect.exit(
                store.blockCart(
                  { cartId: "cart-102", reason: "maintenance", note: "Wheel check", simulateExpired: false },
                  "en"
                )
              )
            ],
            { concurrency: "unbounded" }
          )
          yield* assertInvariants
        }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
      })
    )

    it.effect("rejects unblockCart on InUse cart-204 without clearing station", () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        const err = yield* Effect.flip(
          store.unblockCart({ cartId: "cart-204", simulateConflict: false, simulateExpired: false }, "en")
        )
        expect(err._tag).toBe("ResourceCheckoutConflictError")
        if (err._tag === "ResourceCheckoutConflictError") {
          expect(err.reason).toBe("resource-in-use")
          expect(err.resourceName).toBe("CART-204")
        }

        const carts = yield* store.listCarts("en")
        const cart204 = carts.find((cart) => cart.id === "cart-204")
        expect(cart204?.status).toBe("InUse")
        expect(cart204?.station).toBe("Packstation B")
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )
  })
})
