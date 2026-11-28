import type { Command } from "@effect/ui"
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
import * as CommandTrace from "../src/workflow/CommandTrace.ts"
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
    const origin: Command.SpanContext = {
      traceId: "11111111111111111111111111111111",
      spanId: "1111111111111111",
      sampled: true
    }
    const intent = { _tag: "Dispatch" as const, cartId: "cart-101" }

    const prompted = Flow.openPrompt(intent, { auditNote: "" }, origin)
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
      expect(running.originSpan).toEqual(origin)
    }

    const step2 = Flow.progressed(running, { completed: 2, total: 4, stepKey: "reserve" })
    if (step2._tag === "Running") {
      expect(step2.progress?.completed).toBe(2)
      expect(step2.progress?.stepKey).toBe("reserve")
    }

    const done = Flow.succeeded(step2, intent, { batchId: "BATCH-0001" })
    expect(done).toEqual({
      _tag: "Succeeded",
      intent,
      result: { batchId: "BATCH-0001" },
      span: origin
    })
  })

  it("preserves draft, originSpan, and increments attempt across failures", () => {
    const origin: Command.SpanContext = {
      traceId: "22222222222222222222222222222222",
      spanId: "2222222222222221",
      sampled: true
    }
    const failSpan: Command.SpanContext = {
      traceId: "22222222222222222222222222222222",
      spanId: "2222222222222222",
      sampled: true
    }
    const intent = { _tag: "Dispatch" as const, cartId: "cart-102" }

    const prompted = Flow.openPrompt(intent, { auditNote: "Keep this draft" }, origin)
    const failed = Flow.failed(prompted, {
      intent,
      error: { code: "CONFLICT", message: "Cart busy" },
      failureSpan: failSpan
    })
    expect(failed._tag).toBe("Failed")
    if (failed._tag === "Failed") {
      expect(failed.draft).toEqual({ auditNote: "Keep this draft" })
      expect(failed.originSpan).toEqual(origin)
      expect(failed.failureSpan).toEqual(failSpan)
      expect(failed.attempt).toBe(1)
    }

    const retried = Flow.start(failed, intent, failSpan)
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
    const origin: Command.SpanContext = {
      traceId: "33333333333333333333333333333333",
      spanId: "3333333333333333",
      sampled: true
    }

    const prompting = Flow.openPrompt(intent, { auditNote: "Restored note" }, origin)
    const decodedPrompt = Schema.decodeSync(codec)(Schema.encodeSync(codec)(prompting))
    expect(decodedPrompt).toEqual(prompting)
    expect(Flow.restore(decodedPrompt)).toEqual(Flow.idle)
    expect(PreservedPromptFlow.restore(decodedPrompt)).toEqual(prompting)

    const running = Flow.start(Flow.idle, intent, origin, { completed: 1, total: 4, stepKey: "validate" })
    expect(Flow.restore(running)).toEqual(Flow.idle)

    const succeeded = Flow.succeeded(running, intent, { batchId: "BATCH-0009" })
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

describe("CommandTrace helpers", () => {
  it("validates, normalizes, formats, and compares Command.SpanContext while rejecting all-zero noSpan", () => {
    const noSpan: Command.SpanContext = {
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      sampled: false
    }
    const spanA: Command.SpanContext = {
      traceId: "abcdef0123456789abcdef0123456789",
      spanId: "1111111111111111",
      sampled: true
    }
    const spanB: Command.SpanContext = {
      traceId: "abcdef0123456789abcdef0123456789",
      spanId: "2222222222222222",
      sampled: true
    }
    const spanOther: Command.SpanContext = {
      traceId: "fedcba9876543210fedcba9876543210",
      spanId: "3333333333333333",
      sampled: true
    }

    expect(CommandTrace.isValidSpan(null)).toBe(false)
    expect(CommandTrace.isValidSpan(undefined)).toBe(false)
    expect(CommandTrace.isValidSpan(noSpan)).toBe(false)
    expect(CommandTrace.isValidSpan({ traceId: spanA.traceId, spanId: noSpan.spanId, sampled: true })).toBe(false)
    expect(CommandTrace.isValidSpan({ traceId: noSpan.traceId, spanId: spanA.spanId, sampled: true })).toBe(false)
    expect(CommandTrace.isValidSpan({ traceId: "", spanId: spanA.spanId, sampled: true })).toBe(false)
    expect(CommandTrace.isValidSpan(spanA)).toBe(true)

    expect(CommandTrace.normalizeSpan(noSpan)).toBeNull()
    expect(CommandTrace.normalizeSpan(null)).toBeNull()
    expect(CommandTrace.normalizeSpan(spanA)).toEqual(spanA)

    expect(CommandTrace.shortTraceRef(noSpan)).toBeUndefined()
    expect(CommandTrace.shortTraceRef(null)).toBeUndefined()
    expect(CommandTrace.shortTraceRef(spanA)).toBe("abcdef01")

    expect(CommandTrace.sharesTrace(spanA, spanB)).toBe(true)
    expect(CommandTrace.sharesTrace(spanA, spanOther)).toBe(false)
    expect(CommandTrace.sharesTrace(noSpan, noSpan)).toBe(false)
    expect(CommandTrace.sharesTrace(spanA, null)).toBe(false)
  })
})

describe("Native Command.withParentSpan unified workflow tracing", () => {
  it.effect(
    "unifies preflight, 30s human think-time, execute, stream, invalidated query refetch, and RPC server spans under one traceId with zero duration inflation and zero SpanLinks",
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

        // Select spans strictly by name and chronological occurrence order (never by the traceId/parentSpanId being asserted).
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

        // Single unified traceId across preflight, execute, invalidated query refetch, and Effect RPC server spans.
        expect(executeRelease.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(executeRelease)).toBe(preflightRelease.spanId)
        expect(releaseRefetch.traceId).toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(executeRelease.spanId)
        expect(serverPreflightRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightRelease, preflightRelease.spanId)).toBe(true)
        expect(serverExecuteRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverExecuteRelease, executeRelease.spanId)).toBe(true)
        expect(serverReleaseRefetch.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverReleaseRefetch, releaseRefetch.spanId)).toBe(true)

        // Zero SpanLinks — native parenting replaces custom SpanLink wrappers.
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

        expect(executeDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(parentSpanIdOf(executeDispatch)).toBe(preflightDispatch.spanId)
        expect(dispatchRefetch.traceId).toBe(preflightDispatch.traceId)
        expect(parentSpanIdOf(dispatchRefetch)).toBe(executeDispatch.spanId)
        expect(serverPreflightDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightDispatch, preflightDispatch.spanId)).toBe(true)
        expect(serverDispatchRefetch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverDispatchRefetch, dispatchRefetch.spanId)).toBe(true)
        expect(executeDispatch.links).toEqual([])
        for (const stepSpan of serverDispatchSteps) {
          expect(stepSpan.traceId).toBe(preflightDispatch.traceId)
          expect(hasAncestorSpan(spansById, stepSpan, executeDispatch.spanId)).toBe(true)
        }
        const dispatchThinkGap = executeDispatch.status.startTime - preflightDispatch.status.endTime
        expect(dispatchThinkGap >= 30_000_000_000n).toBe(true)
        expect(preflightDispatch.status.endTime - preflightDispatch.status.startTime < 1_000_000_000n).toBe(true)
      })
  )

  it.effect(
    "unifies SessionExpiredError -> RefreshSession -> replayed Command under one traceId with 3 distinct spanIds",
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

        const blockSpans = spans.filter((s) => s.name === "warehouse/BlockCart")
        const refreshSpan = spans.find((s) => s.name === "warehouse/RefreshSession")

        expect(blockSpans).toHaveLength(2)
        expect(refreshSpan).toBeDefined()

        const firstBlock = blockSpans[0]
        const replayedBlock = blockSpans[1]
        if (firstBlock === undefined || replayedBlock === undefined || refreshSpan === undefined) return

        // All 3 phases share ONE traceId with 3 distinct spanIds and strict causal parent chain.
        expect(refreshSpan.traceId).toBe(firstBlock.traceId)
        expect(replayedBlock.traceId).toBe(firstBlock.traceId)
        expect(parentSpanIdOf(refreshSpan)).toBe(firstBlock.spanId)
        expect(parentSpanIdOf(replayedBlock)).toBe(refreshSpan.spanId)

        const uniqueSpanIds = new Set([firstBlock.spanId, refreshSpan.spanId, replayedBlock.spanId])
        expect(uniqueSpanIds.size).toBe(3)
        expect(firstBlock.links).toEqual([])
        expect(refreshSpan.links).toEqual([])
        expect(replayedBlock.links).toEqual([])
      })
  )
})
