import { BrowserHost } from "@effect/ui/html"
import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import * as I18n from "../src/i18n/I18n.ts"
import * as JsonString from "../src/lib/jsonString.ts"
import * as WarehousePage from "../src/pages/WarehousePage.ts"
import * as Rpc from "../src/server/rpc.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"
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

describe("Automatic dynamic runtime tracing (zero spans in Model/Messages)", () => {
  it.effect(
    "dynamically propagates each execution Command traceId through RPC server spans and invalidated query refetches, while separate user clicks start independent root traces with zero think-time inflation",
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
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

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

        // Preflight and confirm clicks each start their own independent root trace.
        expect(parentSpanIdOf(preflightRelease)).toBeUndefined()
        expect(parentSpanIdOf(executeRelease)).toBeUndefined()
        expect(executeRelease.traceId).not.toBe(preflightRelease.traceId)

        // Preflight propagates into its own RPC server span.
        expect(serverPreflightRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightRelease, preflightRelease.spanId)).toBe(true)

        // ReleaseCart dynamically propagates ONE traceId + parent chain through its RPC server span AND invalidated query refetch + server listCarts.
        expect(serverExecuteRelease.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverExecuteRelease, executeRelease.spanId)).toBe(true)
        expect(releaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(executeRelease.spanId)
        expect(serverReleaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverReleaseRefetch, releaseRefetch.spanId)).toBe(true)

        // Zero SpanLinks.
        expect(preflightRelease.links).toEqual([])
        expect(executeRelease.links).toEqual([])
        expect(releaseRefetch.links).toEqual([])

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

        // Preflight and confirm clicks start independent root traces.
        expect(parentSpanIdOf(preflightDispatch)).toBeUndefined()
        expect(parentSpanIdOf(executeDispatch)).toBeUndefined()
        expect(executeDispatch.traceId).not.toBe(preflightDispatch.traceId)

        expect(serverPreflightDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightDispatch, preflightDispatch.spanId)).toBe(true)

        // Streaming DispatchCartBatch dynamically propagates ONE traceId across all 4 RPC step spans + invalidated refetch + server listCarts.
        expect(dispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(parentSpanIdOf(dispatchRefetch)).toBe(executeDispatch.spanId)
        expect(serverDispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverDispatchRefetch, dispatchRefetch.spanId)).toBe(true)
        expect(executeDispatch.links).toEqual([])
        for (const stepSpan of serverDispatchSteps) {
          expect(stepSpan.traceId).toBe(executeDispatch.traceId)
          expect(hasAncestorSpan(spansById, stepSpan, executeDispatch.spanId)).toBe(true)
        }
        const dispatchThinkGap = executeDispatch.status.startTime - preflightDispatch.status.endTime
        expect(dispatchThinkGap >= 30_000_000_000n).toBe(true)
        expect(preflightDispatch.status.endTime - preflightDispatch.status.startTime < 1_000_000_000n).toBe(true)
      })
  )

  it.effect(
    "starts independent root traces for failed action, session refresh, and replayed Command with zero think-time inflation and zero SpanLinks",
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

            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames

            Helpers.click(Helpers.byTestId(container, "block-cart-101"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "block-dialog-submit"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("15 seconds")

            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "cart-status-cart-101").textContent).toBe("Blocked")

            container.remove()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))
        const blockSpans = spans.filter((s) => s.name === "warehouse/BlockCart")
        const refreshSpan = spans.find((s) => s.name === "warehouse/RefreshSession")
        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")
        const serverListSpans = spans.filter((s) => s.name === "WarehouseStore.listCarts")

        expect(blockSpans).toHaveLength(2)
        expect(refreshSpan).toBeDefined()
        expect(querySpans).toHaveLength(3)
        expect(serverListSpans).toHaveLength(3)

        const firstBlock = blockSpans[0]
        const replayedBlock = blockSpans[1]
        const refetchAfterFirstBlock = querySpans[1]
        const refetchAfterReplayedBlock = querySpans[2]
        const serverRefetchAfterReplayedBlock = serverListSpans[2]
        if (
          firstBlock?.status._tag !== "Ended" ||
          replayedBlock?.status._tag !== "Ended" ||
          refreshSpan?.status._tag !== "Ended" ||
          refetchAfterFirstBlock === undefined ||
          refetchAfterReplayedBlock === undefined ||
          serverRefetchAfterReplayedBlock === undefined
        ) {
          return
        }

        // Each phase starts its own independent root trace with zero manual span plumbing.
        expect(parentSpanIdOf(firstBlock)).toBeUndefined()
        expect(parentSpanIdOf(refreshSpan)).toBeUndefined()
        expect(parentSpanIdOf(replayedBlock)).toBeUndefined()
        const uniqueTraceIds = new Set([firstBlock.traceId, refreshSpan.traceId, replayedBlock.traceId])
        expect(uniqueTraceIds.size).toBe(3)

        // Each BlockCart run dynamically parents its own invalidated GetWarehouseCarts refetch + server listCarts.
        expect(refetchAfterFirstBlock.traceId).toBe(firstBlock.traceId)
        expect(parentSpanIdOf(refetchAfterFirstBlock)).toBe(firstBlock.spanId)
        expect(refetchAfterReplayedBlock.traceId).toBe(replayedBlock.traceId)
        expect(parentSpanIdOf(refetchAfterReplayedBlock)).toBe(replayedBlock.spanId)
        expect(serverRefetchAfterReplayedBlock.traceId).toBe(replayedBlock.traceId)
        expect(hasAncestorSpan(spansById, serverRefetchAfterReplayedBlock, refetchAfterReplayedBlock.spanId)).toBe(true)

        // Zero think-time inflation and zero SpanLinks.
        expect(refreshSpan.status.startTime - firstBlock.status.endTime >= 15_000_000_000n).toBe(true)
        expect(firstBlock.status.endTime - firstBlock.status.startTime < 1_000_000_000n).toBe(true)
        expect(refreshSpan.status.endTime - refreshSpan.status.startTime < 1_000_000_000n).toBe(true)
        expect(replayedBlock.status.endTime - replayedBlock.status.startTime < 1_000_000_000n).toBe(true)
        expect(firstBlock.links).toEqual([])
        expect(refreshSpan.links).toEqual([])
        expect(replayedBlock.links).toEqual([])
      })
  )
})
