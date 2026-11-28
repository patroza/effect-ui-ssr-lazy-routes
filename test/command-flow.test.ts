import * as Fs from "node:fs"
import * as Path from "node:path"
import { BrowserHost } from "@effect/ui/html"
import { TestHost } from "@effect/ui/testing"
import { ToastProvider } from "@effect/ui-kit"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import * as I18n from "../src/i18n/I18n.ts"
import * as JsonString from "../src/lib/jsonString.ts"
import * as WarehousePage from "../src/pages/WarehousePage.ts"
import * as Rpc from "../src/server/rpc.ts"
import * as WarehouseCommands from "../src/warehouse/commands/WarehouseCommands.ts"
import * as GetWarehouseCarts from "../src/warehouse/queries/GetWarehouseCarts.ts"
import * as WarehouseState from "../src/warehouse/WarehouseState.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"
import * as TraceFlows from "../src/workflow/TraceFlows.ts"
import * as Helpers from "./helpers.ts"

const TestIntent = Schema.TaggedStruct("Dispatch", { cartId: Schema.String })
const TestDraft = Schema.Struct({ auditNote: Schema.String })
const TestResult = Schema.Struct({ batchId: Schema.String })
const TestError = Schema.Struct({ code: Schema.String, message: Schema.String })

const Flow = CommandFlow.makeCommandFlow({
  intent: TestIntent,
  draft: TestDraft,
  progress: CommandFlow.ProgressSnapshot,
  result: TestResult,
  error: TestError
})

const PreservedPromptFlow = CommandFlow.makeCommandFlow({
  intent: TestIntent,
  draft: TestDraft,
  progress: CommandFlow.ProgressSnapshot,
  result: TestResult,
  error: TestError,
  preservePromptOnRestore: true
})

const makeRecordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

const parentSpanIdOf = (span: Tracer.NativeSpan): string | undefined =>
  Option.match(span.parent, {
    onNone: () => undefined,
    onSome: (parent) => parent.spanId
  })

const hasAncestorSpan = (
  spansById: ReadonlyMap<string, Tracer.NativeSpan>,
  span: Tracer.NativeSpan,
  ancestorSpanId: string
): boolean => {
  let current: Tracer.NativeSpan | undefined = span
  const seen = new Set<string>()
  while (current !== undefined && !seen.has(current.spanId)) {
    seen.add(current.spanId)
    const parentId = parentSpanIdOf(current)
    if (parentId === undefined) return false
    if (parentId === ancestorSpanId) return true
    current = spansById.get(parentId)
  }
  return false
}

const inProcessWarehouseLayer = () =>
  TestHost.layer().pipe(
    Layer.provideMerge(
      Rpc.InProcessRpcClientLayer.pipe(Layer.provide(Rpc.HandlersLayer), Layer.provide(Rpc.ServerStoresLayer))
    )
  )

describe("CommandFlow state machine", () => {
  it("transitions cleanly across Idle -> Prompting -> Running -> Succeeded", () => {
    const intent = { _tag: "Dispatch" as const, cartId: "cart-101" }

    const prompted = Flow.openPrompt(intent, { auditNote: "" })
    expect(prompted._tag).toBe("Prompting")

    const edited = Flow.updateDraft(prompted, () => ({ auditNote: "Checked fragile box" }))
    expect(edited._tag).toBe("Prompting")
    if (edited._tag === "Prompting") {
      expect(edited.draft.auditNote).toBe("Checked fragile box")
    }

    const running = Flow.startFromPrompt(edited, { completed: 0, total: 4, stepKey: "validate" })
    expect(running._tag).toBe("Running")
    if (running._tag === "Running") {
      expect(running.attempt).toBe(1)
    }

    const step2 = Flow.progressed(running, { completed: 2, total: 4, stepKey: "reserve" })
    if (step2._tag === "Running") {
      expect(step2.progress?.completed).toBe(2)
      expect(step2.progress?.stepKey).toBe("reserve")
    }

    const done = Flow.succeeded(intent, { batchId: "BATCH-0001" })
    expect(done).toEqual({
      _tag: "Succeeded",
      intent,
      result: { batchId: "BATCH-0001" }
    })
  })

  it("preserves draft and increments attempt across failures", () => {
    const intent = { _tag: "Dispatch" as const, cartId: "cart-102" }

    const prompted = Flow.openPrompt(intent, { auditNote: "Keep this draft" })
    const failed = Flow.failed(prompted, {
      intent,
      error: { code: "CONFLICT", message: "Cart busy" }
    })
    expect(failed._tag).toBe("Failed")
    if (failed._tag === "Failed") {
      expect(failed.draft).toEqual({ auditNote: "Keep this draft" })
      expect(failed.attempt).toBe(1)
    }

    const retried = Flow.start(failed, intent)
    expect(retried._tag).toBe("Running")
    if (retried._tag === "Running") {
      expect(retried.attempt).toBe(2)
    }

    expect(Flow.cancelPrompt(prompted)).toEqual(Flow.idle)
    expect(Flow.cancelRunning(retried)).toEqual(Flow.idle)
    expect(Flow.dismiss()).toEqual(Flow.idle)
  })

  it("round-trips Schema states through JsonString and cleans transient states on restore", () => {
    const codec = JsonString.jsonString(Flow.State)
    const intent = { _tag: "Dispatch" as const, cartId: "cart-204" }

    const prompting = Flow.openPrompt(intent, { auditNote: "Restored note" })
    const decodedPrompt = Schema.decodeSync(codec)(Schema.encodeSync(codec)(prompting))
    expect(decodedPrompt).toEqual(prompting)
    expect(Flow.restore(decodedPrompt)).toEqual(Flow.idle)
    expect(PreservedPromptFlow.restore(decodedPrompt)).toEqual(prompting)

    const running = Flow.start(Flow.idle, intent, { completed: 1, total: 4, stepKey: "validate" })
    expect(Flow.restore(running)).toEqual(Flow.idle)

    const succeeded = Flow.succeeded(intent, { batchId: "BATCH-0009" })
    const decodedSuccess = Schema.decodeSync(codec)(Schema.encodeSync(codec)(succeeded))
    expect(Flow.restore(decodedSuccess)).toEqual(succeeded)

    const failed = Flow.failed(running, {
      intent,
      error: { code: "TIMEOUT", message: "Timeout" },
      draft: { auditNote: "Keep" }
    })
    const decodedFailure = Schema.decodeSync(codec)(Schema.encodeSync(codec)(failed))
    expect(Flow.restore(decodedFailure)).toEqual(failed)
  })
})

describe("TraceFlows.withTraceFlows (Option 4 — thin MVU HOC hiding SpanContext)", () => {
  it.effect(
    "unifies Release and streaming Dispatch workflows under ONE traceId across 30s think-time with zero duration inflation and zero SpanLinks",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()
        yield* Effect.promise(() => I18n.preloadLocale("en"))

        yield* Effect.scoped(
          Effect.gen(function* () {
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
            yield* Helpers.settleFrames

            // 1. Release workflow: PreflightReleaseCart -> 30s think-time -> ReleaseCart -> invalidated GetWarehouseCarts
            Helpers.click(Helpers.byTestId(container, "release-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

            yield* TestClock.adjust("30 seconds")

            Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

            // 2. Dispatch stream workflow: PreflightDispatchCart -> 30s think-time -> DispatchCartBatch (4 steps) -> invalidated GetWarehouseCarts
            Helpers.click(Helpers.byTestId(container, "dispatch-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "dispatch-alert-popup")).not.toBeNull()

            yield* TestClock.adjust("30 seconds")

            Helpers.click(Helpers.byTestId(container, "dispatch-confirm"))
            yield* Helpers.settleFrames
            for (let step = 0; step < 3; step++) {
              yield* TestClock.adjust("120 millis")
              yield* Helpers.settleFrames
            }
            expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("BATCH-0001")

            container.remove()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))

        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")
        const serverListSpans = spans.filter((s) => s.name === "WarehouseStore.listCarts")
        expect(querySpans).toHaveLength(3)
        expect(serverListSpans).toHaveLength(3)

        // Verify Release workflow unifies under ONE traceId.
        const preflightRelease = spans.find((s) => s.name === "warehouse/PreflightReleaseCart")
        const executeRelease = spans.find((s) => s.name === "warehouse/ReleaseCart")
        const serverPreflightRelease = spans.find((s) => s.name === "WarehouseStore.preflightReleaseCart")
        const serverExecuteRelease = spans.find((s) => s.name === "WarehouseStore.releaseCart")
        const releaseRefetch = querySpans[1]
        const serverReleaseRefetch = serverListSpans[1]

        expect(preflightRelease?.status._tag).toBe("Ended")
        expect(executeRelease?.status._tag).toBe("Ended")
        expect(releaseRefetch?.status._tag).toBe("Ended")
        expect(serverPreflightRelease?.status._tag).toBe("Ended")
        expect(serverExecuteRelease?.status._tag).toBe("Ended")
        expect(serverReleaseRefetch?.status._tag).toBe("Ended")

        if (
          preflightRelease?.status._tag !== "Ended" ||
          executeRelease?.status._tag !== "Ended" ||
          releaseRefetch?.status._tag !== "Ended" ||
          serverPreflightRelease === undefined ||
          serverExecuteRelease === undefined ||
          serverReleaseRefetch === undefined
        ) {
          return
        }

        expect(parentSpanIdOf(preflightRelease)).toBeUndefined()
        expect(executeRelease.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(executeRelease)).toBe(preflightRelease.spanId)
        expect(serverPreflightRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightRelease, preflightRelease.spanId)).toBe(true)
        expect(serverExecuteRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverExecuteRelease, executeRelease.spanId)).toBe(true)
        expect(releaseRefetch.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(executeRelease.spanId)
        expect(serverReleaseRefetch.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverReleaseRefetch, releaseRefetch.spanId)).toBe(true)

        // Zero SpanLinks and zero duration inflation across 30s think-time.
        expect(preflightRelease.links).toEqual([])
        expect(executeRelease.links).toEqual([])
        expect(releaseRefetch.links).toEqual([])
        expect(executeRelease.status.startTime - preflightRelease.status.endTime >= 30_000_000_000n).toBe(true)
        expect(preflightRelease.status.endTime - preflightRelease.status.startTime < 1_000_000_000n).toBe(true)
        expect(executeRelease.status.endTime - executeRelease.status.startTime < 1_000_000_000n).toBe(true)

        // Verify Dispatch stream workflow unifies under ONE traceId (separate from Release).
        const preflightDispatch = spans.find((s) => s.name === "warehouse/PreflightDispatchCart")
        const executeDispatch = spans.find((s) => s.name === "warehouse/DispatchCartBatch")
        const serverPreflightDispatch = spans.find((s) => s.name === "WarehouseStore.preflightDispatchCart")
        const serverDispatchSteps = spans.filter((s) => s.name === "WarehouseStore.dispatchCartStep")
        const dispatchRefetch = querySpans[2]
        const serverDispatchRefetch = serverListSpans[2]

        expect(preflightDispatch?.status._tag).toBe("Ended")
        expect(executeDispatch?.status._tag).toBe("Ended")
        expect(serverPreflightDispatch?.status._tag).toBe("Ended")
        expect(dispatchRefetch?.status._tag).toBe("Ended")
        expect(serverDispatchRefetch?.status._tag).toBe("Ended")
        expect(serverDispatchSteps).toHaveLength(4)

        if (
          preflightDispatch?.status._tag !== "Ended" ||
          executeDispatch?.status._tag !== "Ended" ||
          serverPreflightDispatch === undefined ||
          dispatchRefetch === undefined ||
          serverDispatchRefetch === undefined
        ) {
          return
        }

        expect(parentSpanIdOf(preflightDispatch)).toBeUndefined()
        expect(preflightDispatch.traceId).not.toBe(preflightRelease.traceId)
        expect(executeDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(parentSpanIdOf(executeDispatch)).toBe(preflightDispatch.spanId)
        expect(serverPreflightDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightDispatch, preflightDispatch.spanId)).toBe(true)
        expect(dispatchRefetch.traceId).toBe(preflightDispatch.traceId)
        expect(parentSpanIdOf(dispatchRefetch)).toBe(executeDispatch.spanId)
        expect(serverDispatchRefetch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverDispatchRefetch, dispatchRefetch.spanId)).toBe(true)
        expect(executeDispatch.links).toEqual([])
        for (const stepSpan of serverDispatchSteps) {
          expect(stepSpan.traceId).toBe(preflightDispatch.traceId)
          expect(hasAncestorSpan(spansById, stepSpan, executeDispatch.spanId)).toBe(true)
        }
        expect(executeDispatch.status.startTime - preflightDispatch.status.endTime >= 30_000_000_000n).toBe(true)
        expect(preflightDispatch.status.endTime - preflightDispatch.status.startTime < 1_000_000_000n).toBe(true)
      })
  )

  it.effect("prunes hidden span on Release Alert cancel so a subsequent Release starts a fresh traceId", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()
      yield* Effect.promise(() => I18n.preloadLocale("en"))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
          yield* Helpers.settleFrames

          // First click opens Release Alert, then user cancels.
          Helpers.click(Helpers.byTestId(container, "release-cart-101"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

          Helpers.click(Helpers.byTestId(container, "release-alert-cancel"))
          yield* Helpers.settleFrames
          expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()

          // Second Release click + confirm must start a fresh traceId unrelated to the cancelled preflight.
          Helpers.click(Helpers.byTestId(container, "release-cart-101"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

          Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

      const preflightSpans = spans.filter((s) => s.name === "warehouse/PreflightReleaseCart")
      const releaseSpan = spans.find((s) => s.name === "warehouse/ReleaseCart")
      expect(preflightSpans).toHaveLength(2)
      expect(releaseSpan).toBeDefined()

      const firstPreflight = preflightSpans[0]
      const secondPreflight = preflightSpans[1]
      if (firstPreflight === undefined || secondPreflight === undefined || releaseSpan === undefined) return

      expect(parentSpanIdOf(firstPreflight)).toBeUndefined()
      expect(parentSpanIdOf(secondPreflight)).toBeUndefined()
      expect(secondPreflight.traceId).not.toBe(firstPreflight.traceId)
      expect(releaseSpan.traceId).toBe(secondPreflight.traceId)
      expect(parentSpanIdOf(releaseSpan)).toBe(secondPreflight.spanId)
    })
  )

  it.effect(
    "chains full causal session recovery: Preflight -> Release(failed) -> RefreshSession -> Release(replayed) -> refetch, plus UnblockCart recovery",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()
        yield* Effect.promise(() => I18n.preloadLocale("en"))

        yield* Effect.scoped(
          Effect.gen(function* () {
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
            yield* Helpers.settleFrames

            // 1. Release preflight succeeds, then session expires right before confirm.
            Helpers.click(Helpers.byTestId(container, "release-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("30 seconds")

            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

            // 2. UnblockCart session recovery: UnblockCart(failed) -> RefreshSession -> UnblockCart(replayed) -> refetch.
            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("15 seconds")

            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

            container.remove()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))

        // Release causal chain: Preflight -> Release(failed) -> RefreshSession -> Release(replayed) -> GetWarehouseCarts
        const preflightRelease = spans.find((s) => s.name === "warehouse/PreflightReleaseCart")
        const releaseSpans = spans.filter((s) => s.name === "warehouse/ReleaseCart")
        const refreshSpans = spans.filter((s) => s.name === "warehouse/RefreshSession")
        const unblockSpans = spans.filter((s) => s.name === "warehouse/UnblockCart")
        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")

        expect(preflightRelease).toBeDefined()
        expect(releaseSpans).toHaveLength(2)
        expect(refreshSpans).toHaveLength(2)
        expect(unblockSpans).toHaveLength(2)

        const failedRelease = releaseSpans[0]
        const replayedRelease = releaseSpans[1]
        const releaseRefresh = refreshSpans[0]
        const unblockRefresh = refreshSpans[1]
        const failedUnblock = unblockSpans[0]
        const replayedUnblock = unblockSpans[1]
        const releaseRefetch = querySpans.find((q) => parentSpanIdOf(q) === replayedRelease?.spanId)
        const unblockRefetch = querySpans.find((q) => parentSpanIdOf(q) === replayedUnblock?.spanId)

        if (
          preflightRelease?.status._tag !== "Ended" ||
          failedRelease?.status._tag !== "Ended" ||
          releaseRefresh?.status._tag !== "Ended" ||
          replayedRelease?.status._tag !== "Ended" ||
          failedUnblock?.status._tag !== "Ended" ||
          unblockRefresh?.status._tag !== "Ended" ||
          replayedUnblock?.status._tag !== "Ended" ||
          releaseRefetch === undefined ||
          unblockRefetch === undefined
        ) {
          return
        }

        // Exact causal parent chain for Release recovery under ONE traceId.
        expect(parentSpanIdOf(preflightRelease)).toBeUndefined()
        expect(failedRelease.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(failedRelease)).toBe(preflightRelease.spanId)
        expect(releaseRefresh.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(releaseRefresh)).toBe(failedRelease.spanId)
        expect(replayedRelease.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(replayedRelease)).toBe(releaseRefresh.spanId)
        expect(releaseRefetch.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, releaseRefetch, preflightRelease.spanId)).toBe(true)

        expect(releaseRefresh.status.startTime - failedRelease.status.endTime >= 30_000_000_000n).toBe(true)
        expect(failedRelease.status.endTime - failedRelease.status.startTime < 1_000_000_000n).toBe(true)
        expect(releaseRefresh.status.endTime - releaseRefresh.status.startTime < 1_000_000_000n).toBe(true)
        expect(replayedRelease.status.endTime - replayedRelease.status.startTime < 1_000_000_000n).toBe(true)

        // Exact causal parent chain for UnblockCart recovery under its own ONE traceId.
        expect(parentSpanIdOf(failedUnblock)).toBeUndefined()
        expect(failedUnblock.traceId).not.toBe(preflightRelease.traceId)
        expect(unblockRefresh.traceId).toBe(failedUnblock.traceId)
        expect(parentSpanIdOf(unblockRefresh)).toBe(failedUnblock.spanId)
        expect(replayedUnblock.traceId).toBe(failedUnblock.traceId)
        expect(parentSpanIdOf(replayedUnblock)).toBe(unblockRefresh.spanId)
        expect(unblockRefetch.traceId).toBe(failedUnblock.traceId)
        expect(hasAncestorSpan(spansById, unblockRefetch, failedUnblock.spanId)).toBe(true)
        expect(unblockRefresh.status.startTime - failedUnblock.status.endTime >= 15_000_000_000n).toBe(true)
      })
  )

  it.effect("starts a fresh root traceId on ClickedRetryLastError after a non-session failure", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()
      yield* Effect.promise(() => I18n.preloadLocale("en"))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
          yield* Helpers.settleFrames

          // Trigger a non-session failure (checkout conflict) on UnblockCart.
          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "warehouse-error-banner")).not.toBeNull()

          // Disable conflict and click Retry -> must start a fresh root traceId.
          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "command-error-retry"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

      const unblockSpans = spans.filter((s) => s.name === "warehouse/UnblockCart")
      expect(unblockSpans).toHaveLength(2)
      const firstUnblock = unblockSpans[0]
      const retriedUnblock = unblockSpans[1]
      if (firstUnblock === undefined || retriedUnblock === undefined) return

      expect(parentSpanIdOf(firstUnblock)).toBeUndefined()
      expect(parentSpanIdOf(retriedUnblock)).toBeUndefined()
      expect(retriedUnblock.traceId).not.toBe(firstUnblock.traceId)
    })
  )

  it("resets hidden spans to {} on restore while delegating to spec.restore", () => {
    const Wrapped = TraceFlows.withTraceFlows({
      spec: WarehouseState.WarehouseConsoleSpec,
      init: WarehouseState.initWarehouseModel,
      update: WarehouseState.updateWarehouseModel,
      reads: {
        i18n: I18n.I18nProvider,
        toastProvider: { owner: ToastProvider, optional: true }
      },
      queries: {
        carts: { query: GetWarehouseCarts.GetWarehouseCarts, args: () => ({}) }
      },
      sends: [ToastProvider],
      flows: [
        {
          key: "release",
          captureOn: (msg) => msg._tag === "SucceededPreflightRelease",
          continueCommands: [WarehouseCommands.ReleaseCart],
          isActive: (m) => m.releaseAlert !== null
        }
      ],
      view: (h) => h.text("")
    })

    const restore = Wrapped.definition.restore
    expect(typeof restore).toBe("function")
    if (typeof restore !== "function") return

    const initial = Wrapped.init({}).model.state
    const dirtyState: WarehouseState.WarehouseModel = {
      ...initial,
      preparing: { cartId: "cart-101", action: "release" },
      releaseAlert: {
        preflight: {
          cartId: "cart-101",
          cartCode: "CART-101",
          pickCount: 6
        },
        submitting: true
      }
    }

    const restored = restore(
      {
        state: dirtyState,
        spans: {
          release: {
            traceId: "11111111111111111111111111111111",
            spanId: "2222222222222222",
            sampled: true
          }
        }
      },
      {}
    )

    expect(restored).toEqual({
      state: {
        ...dirtyState,
        preparing: null,
        releaseAlert: {
          ...dirtyState.releaseAlert,
          submitting: false
        }
      },
      spans: {}
    })
  })

  it("keeps WarehouseState.ts and WarehouseDialogs.ts 100% free of SpanContext, withParentSpan, and TraceFlows", () => {
    const forbidden = ["SpanContext", "withParentSpan", "TraceFlows"] as const
    const files = ["src/warehouse/WarehouseState.ts", "src/warehouse/components/WarehouseDialogs.ts"] as const

    for (const relPath of files) {
      const source = Fs.readFileSync(Path.resolve(process.cwd(), relPath), "utf8")
      for (const token of forbidden) {
        expect(source).not.toContain(token)
      }
    }
  })
})
