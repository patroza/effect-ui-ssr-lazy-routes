import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer } from "effect"
import { HttpClientError } from "effect/http"
import { RpcClient } from "effect/rpc"
import { TestClock } from "effect/testing"
import * as Design from "../src/design/classes.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as WarehouseRpcs from "../src/warehouse/domain/WarehouseRpcs.ts"
import * as Helpers from "./helpers.ts"
import * as TestRpc from "./support/rpc.ts"

const expectFail = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect)
    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) throw new Error("expected failure exit")
    const reason = exit.cause.reasons[0]
    if (reason === undefined || reason._tag !== "Fail") throw new Error("expected typed Fail cause")
    return reason.error
  })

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
      "rejects mid-stream dispatch when another operator blocks the cart concurrently without consuming batch IDs",
      () =>
        Effect.gen(function* () {
          const { container } = yield* Helpers.hydrateFromServer("/warehouse")

          // Operator A starts dispatch on cart-101 and finishes step 1 ("validate").
          Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
          yield* roundTrip
          expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()

          Helpers.click(Helpers.byTestId(container, "dispatch-confirm"))
          yield* roundTrip
          expect(Helpers.byTestId(container, "dispatch-progress-panel").textContent).toContain("1/4")

          // Operator B concurrently blocks cart-101 while Operator A's stream sleeps before step 2.
          const blockFiber = yield* Effect.forkChild(
            Effect.scoped(
              Effect.flatMap(RpcClient.make(WarehouseRpcs.WarehouseRpcs), (client) =>
                client.blockCart({
                  cartId: "cart-101",
                  reason: "damage",
                  note: "Wheel jammed",
                  simulateExpired: false
                })
              ).pipe(Effect.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
            )
          )
          yield* roundTrip
          yield* Fiber.join(blockFiber)

          // Advance remaining slice to step 2 ("reserve") -> rejected atomically by WarehouseStore.
          yield* advanceStreamStep
          yield* roundTrip

          expect(container.querySelector('[data-testid="dispatch-progress-panel"]')).toBeNull()
          expect(Helpers.byTestId(container, "warehouse-error-banner").textContent).toContain(
            "Cart CART-101 is blocked"
          )
          expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Blocked")
        })
    )
  })

  it.effect(
    "enforces atomic WarehouseStore TOCTOU guards and cart representation invariants across concurrent operations",
    () =>
      Effect.gen(function* () {
        const store = yield* WarehouseStore.WarehouseStore

        // Operator A passes dispatch preflight and completes step 1 on free cart-101.
        const preflight = yield* store.preflightDispatchCart({
          cartId: "cart-101",
          simulateConflict: false,
          simulateExpired: false
        })
        expect(preflight.cartCode).toBe("CART-101")

        const step1 = yield* store.dispatchCartStep({
          cartId: "cart-101",
          step: "validate",
          auditNote: "",
          simulateExpired: false
        })
        expect(step1.completed).toBe(1)
        expect(step1.batchId).toBeNull()

        // Operator B blocks cart-101 before step 2 / "erp" executes.
        const blocked = yield* store.blockCart({
          cartId: "cart-101",
          reason: "damage",
          note: "Forklift dent",
          simulateExpired: false
        })
        expect(blocked.status).toBe("Blocked")
        expect(blocked.blockReason).toBe("damage")
        expect(blocked.station).toBeNull()

        // Both mid-stream step ("reserve") and commit step ("erp") must fail without mutating state or batch counter.
        const reserveErr = yield* expectFail(
          store.dispatchCartStep({
            cartId: "cart-101",
            step: "reserve",
            auditNote: "",
            simulateExpired: false
          })
        )
        expect(reserveErr._tag).toBe("ApiError")
        if (reserveErr._tag === "ApiError") {
          expect(reserveErr.message).toBe("Cart CART-101 is blocked")
        }

        const erpErrDe = yield* expectFail(
          store.dispatchCartStep(
            {
              cartId: "cart-101",
              step: "erp",
              auditNote: "",
              simulateExpired: false
            },
            "de"
          )
        )
        expect(erpErrDe._tag).toBe("ApiError")
        if (erpErrDe._tag === "ApiError") {
          expect(erpErrDe.message).toBe("Wagen CART-101 ist gesperrt")
        }

        // preflightReleaseCart and releaseCart must also reject blocked carts.
        const preReleaseBlocked = yield* expectFail(
          store.preflightReleaseCart({ cartId: "cart-101", simulateExpired: false })
        )
        expect(preReleaseBlocked._tag).toBe("ApiError")

        const releaseBlocked = yield* expectFail(store.releaseCart({ cartId: "cart-101", simulateExpired: false }))
        expect(releaseBlocked._tag).toBe("ApiError")

        // InUse cart-204 rejects unblockCart, releaseCart, and dispatchCartStep.
        const unblockInUse = yield* expectFail(
          store.unblockCart({ cartId: "cart-204", simulateConflict: false, simulateExpired: false })
        )
        expect(unblockInUse._tag).toBe("ResourceCheckoutConflictError")

        const releaseInUse = yield* expectFail(store.releaseCart({ cartId: "cart-204", simulateExpired: false }))
        expect(releaseInUse._tag).toBe("CartInUseError")

        const dispatchInUse = yield* expectFail(
          store.dispatchCartStep({
            cartId: "cart-204",
            step: "erp",
            auditNote: "",
            simulateExpired: false
          })
        )
        expect(dispatchInUse._tag).toBe("ResourceCheckoutConflictError")

        // Verify cart-101 remained Blocked with intact reason/note and every cart obeys Inv 1 & Inv 2.
        const afterRejections = yield* store.listCarts("en")
        const cart101 = afterRejections.find((c) => c.id === "cart-101")
        expect(cart101?.status).toBe("Blocked")
        expect(cart101?.blockReason).toBe("damage")
        expect(cart101?.blockNote).toBe("Forklift dent")
        expect(cart101?.lastBatchId).toBeNull()
        for (const cart of afterRejections) {
          expect(cart.status === "Blocked" ? cart.blockReason !== null : cart.blockReason === null).toBe(true)
          expect(cart.status === "InUse" ? cart.station !== null : cart.station === null).toBe(true)
        }

        // Unblocking cart-101 and dispatching commits BATCH-0001 (0 batch numbers wasted on rejections).
        yield* store.unblockCart({ cartId: "cart-101", simulateConflict: false, simulateExpired: false })
        const committed = yield* store.dispatchCartStep({
          cartId: "cart-101",
          step: "erp",
          auditNote: "Supervisor cleared",
          simulateExpired: false
        })
        expect(committed.batchId).toBe("BATCH-0001")

        // Releasing cart-102 resets picks/warnings and preserves representation invariants.
        const released = yield* store.releaseCart({ cartId: "cart-102", simulateExpired: false })
        expect(released.cart.status).toBe("Free")
        expect(released.cart.station).toBeNull()
        expect(released.cart.blockReason).toBeNull()
        expect(released.cart.blockNote).toBeNull()
        expect(released.cart.pickCount).toBe(0)
        expect(released.cart.warningCount).toBe(0)
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
  )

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
})
