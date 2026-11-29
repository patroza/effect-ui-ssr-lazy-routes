import { Command, MessageLog } from "@effect/ui"
import { BrowserHost } from "@effect/ui/html"
import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import * as I18n from "../src/i18n/I18n.ts"
import * as JsonString from "../src/lib/jsonString.ts"
import * as WarehousePage from "../src/pages/WarehousePage.ts"
import * as Rpc from "../src/server/rpc.ts"
import * as WarehouseCommands from "../src/warehouse/commands/WarehouseCommands.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"
import * as Helpers from "./helpers.ts"

const decodeWire = Schema.decodeUnknownSync(MessageLog.Wire)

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

describe("Command.withSpanLink & Command.withParentSpan workflow tracing", () => {
  it.effect(
    "links Release & streaming Dispatch Preflight -> 30s -> Confirm across distinct root traceIds via OTel SpanLinks with zero think-time stretch and MessageLog.CommandStarted.links",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()
        const log = MessageLog.makeMemory({ size: 1000 })
        yield* Effect.promise(() => I18n.preloadLocale("en"))

        yield* Effect.scoped(
          Effect.gen(function* () {
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
            yield* Helpers.settleFrames
            expect(container.querySelector('[data-testid="warehouse-trace-panel"]')).toBeNull()

            // 1. Release workflow: PreflightReleaseCart -> 30s think-time -> ReleaseCart -> invalidated GetWarehouseCarts
            Helpers.click(Helpers.byTestId(container, "release-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

            // Simulate 30 seconds of human reading time while AlertDialog is open.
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
        ).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(MessageLog.MessageLog, log),
          Effect.provide(inProcessWarehouseLayer())
        )

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))

        // Select spans strictly by name and chronological occurrence order.
        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")
        const serverListSpans = spans.filter((s) => s.name === "WarehouseStore.listCarts")
        expect(querySpans).toHaveLength(3)
        expect(serverListSpans).toHaveLength(3)

        // Verify Release workflow spans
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

        // Distinct root traceIds across the 30s human pause, correlated via OTel SpanLink.
        expect(executeRelease.traceId).not.toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(preflightRelease)).toBeUndefined()
        expect(parentSpanIdOf(executeRelease)).toBeUndefined()
        expect(preflightRelease.links).toEqual([])
        expect(executeRelease.links).toHaveLength(1)
        expect(executeRelease.links[0]?.span.traceId).toBe(preflightRelease.traceId)
        expect(executeRelease.links[0]?.span.spanId).toBe(preflightRelease.spanId)
        expect(executeRelease.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "confirm"
        })

        // RPC + invalidated GetWarehouseCarts refetch stay under the execution traceId.
        expect(serverPreflightRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightRelease, preflightRelease.spanId)).toBe(true)
        expect(serverExecuteRelease.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverExecuteRelease, executeRelease.spanId)).toBe(true)
        expect(releaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(executeRelease.spanId)
        expect(serverReleaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverReleaseRefetch, releaseRefetch.spanId)).toBe(true)

        // Zero duration inflation across the 30-second human think-time pause.
        const preflightDuration = preflightRelease.status.endTime - preflightRelease.status.startTime
        const executeDuration = executeRelease.status.endTime - executeRelease.status.startTime
        const thinkGap = executeRelease.status.startTime - preflightRelease.status.endTime
        expect(thinkGap >= 30_000_000_000n).toBe(true)
        expect(preflightDuration < 1_000_000_000n).toBe(true)
        expect(executeDuration < 1_000_000_000n).toBe(true)

        // Verify Dispatch stream workflow spans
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

        expect(executeDispatch.traceId).not.toBe(preflightDispatch.traceId)
        expect(parentSpanIdOf(executeDispatch)).toBeUndefined()
        expect(executeDispatch.links).toHaveLength(1)
        expect(executeDispatch.links[0]?.span.traceId).toBe(preflightDispatch.traceId)
        expect(executeDispatch.links[0]?.span.spanId).toBe(preflightDispatch.spanId)
        expect(executeDispatch.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "confirm"
        })

        expect(serverPreflightDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightDispatch, preflightDispatch.spanId)).toBe(true)
        expect(dispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(parentSpanIdOf(dispatchRefetch)).toBe(executeDispatch.spanId)
        expect(serverDispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverDispatchRefetch, dispatchRefetch.spanId)).toBe(true)
        for (const stepSpan of serverDispatchSteps) {
          expect(stepSpan.traceId).toBe(executeDispatch.traceId)
          expect(hasAncestorSpan(spansById, stepSpan, executeDispatch.spanId)).toBe(true)
        }
        const dispatchThinkGap = executeDispatch.status.startTime - preflightDispatch.status.endTime
        expect(dispatchThinkGap >= 30_000_000_000n).toBe(true)
        expect(preflightDispatch.status.endTime - preflightDispatch.status.startTime < 1_000_000_000n).toBe(true)

        // Verify MessageLog.CommandStarted carries `links` for linked Commands and omits them for unlinked ones.
        const startedEntries = log.entries().filter((e) => e._tag === "CommandStarted")
        const releaseStarted = startedEntries.find((e) => e.name === "warehouse/ReleaseCart")
        const dispatchStarted = startedEntries.find((e) => e.name === "warehouse/DispatchCartBatch")
        const preflightStarted = startedEntries.find((e) => e.name === "warehouse/PreflightReleaseCart")
        expect(preflightStarted?.links).toBeUndefined()
        expect(releaseStarted?.parentSpanId).toBeUndefined()
        expect(releaseStarted?.links).toEqual([
          {
            span: {
              traceId: preflightRelease.traceId,
              spanId: preflightRelease.spanId,
              sampled: preflightRelease.sampled
            },
            attributes: { "link.type": "follows-from", "workflow.phase": "confirm" }
          }
        ])
        expect(dispatchStarted?.parentSpanId).toBeUndefined()
        expect(dispatchStarted?.links).toEqual([
          {
            span: {
              traceId: preflightDispatch.traceId,
              spanId: preflightDispatch.spanId,
              sampled: preflightDispatch.sampled
            },
            attributes: { "link.type": "follows-from", "workflow.phase": "confirm" }
          }
        ])
      })
  )

  it.effect(
    "combines SpanLink across human pause with parent-child Command.withParentSpan on immediate session-refresh replay (Release & Unblock)",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()
        const log = MessageLog.makeMemory({ size: 1000 })
        yield* Effect.promise(() => I18n.preloadLocale("en"))

        yield* Effect.scoped(
          Effect.gen(function* () {
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
            yield* Helpers.settleFrames

            // 1. PreflightRelease -> Confirm Release (with expired session) -> RefreshSession -> replayed Release -> refetch
            Helpers.click(Helpers.byTestId(container, "release-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("15 seconds")
            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

            // 2. UnblockCart (with expired session) -> RefreshSession -> replayed UnblockCart
            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("10 seconds")
            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

            container.remove()
          })
        ).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(MessageLog.MessageLog, log),
          Effect.provide(inProcessWarehouseLayer())
        )

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))
        const preflightRelease = spans.find((s) => s.name === "warehouse/PreflightReleaseCart")
        const releaseSpans = spans.filter((s) => s.name === "warehouse/ReleaseCart")
        const refreshSpans = spans.filter((s) => s.name === "warehouse/RefreshSession")
        const unblockSpans = spans.filter((s) => s.name === "warehouse/UnblockCart")
        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")

        expect(preflightRelease).toBeDefined()
        expect(releaseSpans).toHaveLength(2)
        expect(refreshSpans).toHaveLength(2)
        expect(unblockSpans).toHaveLength(2)
        // [0] initial mount, [1] failed Release invalidation, [2] replayed Release invalidation,
        // [3] failed Unblock invalidation, [4] replayed Unblock invalidation
        expect(querySpans).toHaveLength(5)

        const firstRelease = releaseSpans[0]
        const replayedRelease = releaseSpans[1]
        const releaseRefresh = refreshSpans[0]
        const unblockRefresh = refreshSpans[1]
        const firstUnblock = unblockSpans[0]
        const replayedUnblock = unblockSpans[1]
        const releaseRefetch = querySpans[2]
        const unblockRefetch = querySpans[4]

        if (
          preflightRelease === undefined ||
          firstRelease === undefined ||
          replayedRelease === undefined ||
          releaseRefresh === undefined ||
          unblockRefresh === undefined ||
          firstUnblock === undefined ||
          replayedUnblock === undefined ||
          releaseRefetch === undefined ||
          unblockRefetch === undefined
        ) {
          return
        }

        // Release recovery chain: Preflight <- SpanLink — Release(failed) <- SpanLink — RefreshSession -> parent-child — Release(replayed) -> refetch
        expect(firstRelease.traceId).not.toBe(preflightRelease.traceId)
        expect(firstRelease.links[0]?.span.spanId).toBe(preflightRelease.spanId)
        expect(firstRelease.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "confirm"
        })

        expect(releaseRefresh.traceId).not.toBe(firstRelease.traceId)
        expect(parentSpanIdOf(releaseRefresh)).toBeUndefined()
        expect(releaseRefresh.links).toHaveLength(1)
        expect(releaseRefresh.links[0]?.span.traceId).toBe(firstRelease.traceId)
        expect(releaseRefresh.links[0]?.span.spanId).toBe(firstRelease.spanId)
        expect(releaseRefresh.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "session-refresh"
        })

        // Immediate zero-delay replay uses parent-child under RefreshSession's traceId.
        expect(replayedRelease.traceId).toBe(releaseRefresh.traceId)
        expect(parentSpanIdOf(replayedRelease)).toBe(releaseRefresh.spanId)
        expect(replayedRelease.links).toEqual([])
        expect(releaseRefetch.traceId).toBe(releaseRefresh.traceId)
        expect(hasAncestorSpan(spansById, releaseRefetch, replayedRelease.spanId)).toBe(true)

        // Unblock recovery chain: Unblock(failed) <- SpanLink — RefreshSession -> parent-child — Unblock(replayed)
        expect(unblockRefresh.traceId).not.toBe(firstUnblock.traceId)
        expect(unblockRefresh.links).toHaveLength(1)
        expect(unblockRefresh.links[0]?.span.traceId).toBe(firstUnblock.traceId)
        expect(unblockRefresh.links[0]?.span.spanId).toBe(firstUnblock.spanId)
        expect(unblockRefresh.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "session-refresh"
        })
        expect(replayedUnblock.traceId).toBe(unblockRefresh.traceId)
        expect(parentSpanIdOf(replayedUnblock)).toBe(unblockRefresh.spanId)
        expect(replayedUnblock.links).toEqual([])
        expect(unblockRefetch.traceId).toBe(unblockRefresh.traceId)
        expect(hasAncestorSpan(spansById, unblockRefetch, replayedUnblock.spanId)).toBe(true)

        // Verify MessageLog records parentSpanId on immediate replay and links on RefreshSession.
        const startedEntries = log.entries().filter((e) => e._tag === "CommandStarted")
        const startedRefresh = startedEntries.find((e) => e.spanId === releaseRefresh.spanId)
        const startedReplayedRelease = startedEntries.find((e) => e.spanId === replayedRelease.spanId)
        expect(startedRefresh?.links).toHaveLength(1)
        expect(startedRefresh?.parentSpanId).toBeUndefined()
        expect(startedReplayedRelease?.parentSpanId).toBe(releaseRefresh.spanId)
        expect(startedReplayedRelease?.links).toBeUndefined()
      })
  )

  it.effect("drops releaseAlert span on cancel and starts a fresh unlinked root trace on ClickedRetryLastError", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()
      yield* Effect.promise(() => I18n.preloadLocale("en"))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
          yield* Helpers.settleFrames

          // Open Release Alert, then cancel -> drops releaseAlert (and its span).
          Helpers.click(Helpers.byTestId(container, "release-cart-101"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()
          Helpers.click(Helpers.byTestId(container, "release-alert-cancel"))
          yield* Helpers.settleFrames
          expect(container.querySelector('[data-testid="release-alert-popup"]')).toBeNull()

          // Trigger a conflict error on UnblockCart, then retry via ClickedRetryLastError.
          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "warehouse-error-banner")).not.toBeNull()

          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "command-error-retry"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

      expect(spans.filter((s) => s.name === "warehouse/PreflightReleaseCart")).toHaveLength(1)
      expect(spans.filter((s) => s.name === "warehouse/ReleaseCart")).toHaveLength(0)

      const unblockSpans = spans.filter((s) => s.name === "warehouse/UnblockCart")
      expect(unblockSpans).toHaveLength(2)
      const firstUnblock = unblockSpans[0]
      const retriedUnblock = unblockSpans[1]
      if (firstUnblock === undefined || retriedUnblock === undefined) return

      expect(retriedUnblock.traceId).not.toBe(firstUnblock.traceId)
      expect(parentSpanIdOf(retriedUnblock)).toBeUndefined()
      expect(retriedUnblock.links).toEqual([])
    })
  )

  it("supports Command.withSpanLink guards, composition, and MessageLog.Wire encoding", () => {
    const Demo = Command.make("demo/Ping", { args: { id: Schema.String } }, () => Effect.void)
    const zeroSpan: Command.SpanContext = {
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      sampled: false
    }
    const spanA: Command.SpanContext = {
      traceId: "0000000000000000000000000000000a",
      spanId: "000000000000000a",
      sampled: true
    }
    const spanB: Command.SpanContext = {
      traceId: "0000000000000000000000000000000b",
      spanId: "000000000000000b",
      sampled: false
    }

    const base = Demo.make({ id: "1" })
    expect(base.spanLinks).toBeUndefined()

    // null, undefined, and all-zero noSpan are no-ops.
    expect(base.pipe(Command.withSpanLink(null))).toBe(base)
    expect(base.pipe(Command.withSpanLink(undefined))).toBe(base)
    expect(base.pipe(Command.withSpanLink(zeroSpan))).toBe(base)
    expect(Command.withSpanLink(base, zeroSpan, { ignored: true })).toBe(base)

    // Data-last + data-first stacking and preservation across map / withParentSpan.
    const linked = Command.withSpanLink(
      base.pipe(Command.withSpanLink(spanA, { "link.type": "follows-from", retries: 1, ok: true })),
      spanB
    ).pipe(
      Command.withParentSpan(spanA),
      Command.map(() => ({ _tag: "Done" as const }))
    )

    expect(linked.parentSpan).toEqual(spanA)
    expect(linked.spanLinks).toEqual([
      {
        span: spanA,
        attributes: { "link.type": "follows-from", retries: 1, ok: true }
      },
      { span: spanB }
    ])

    // Preserved across Command.Service match + afterRefetch as well.
    const serviceLinked = WarehouseCommands.UnblockCart.make({
      cartId: "cart-309",
      simulateConflict: false,
      simulateExpired: false
    }).pipe(
      Command.withSpanLink(spanA, { "link.type": "follows-from" }),
      Command.afterRefetch("1 second"),
      Command.match({
        onSuccess: () => ({ _tag: "Ok" as const }),
        onFailure: () => ({ _tag: "Err" as const })
      })
    )
    expect(serviceLinked.spanLinks).toEqual([{ span: spanA, attributes: { "link.type": "follows-from" } }])

    // Wire schema round-trips CommandStarted.links cleanly.
    const wireEntry = decodeWire({
      _tag: "CommandStarted",
      seq: 1,
      at: 0,
      session: "test",
      path: "/App",
      instance: 1,
      component: "Demo",
      name: "demo/Ping",
      issued: { seq: 0, index: 0 },
      spanId: "000000000000000c",
      traceId: "0000000000000000000000000000000c",
      links: linked.spanLinks
    })
    expect(wireEntry._tag).toBe("CommandStarted")
    if (wireEntry._tag === "CommandStarted") {
      expect(wireEntry.links).toEqual(linked.spanLinks)
    }
  })
})
