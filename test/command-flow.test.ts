import * as Fs from "node:fs"
import * as Path from "node:path"
import { Command, type MessageLog, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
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

const listTsFiles = (dir: string): Array<string> => {
  const results: Array<string> = []
  for (const entry of Fs.readdirSync(dir, { withFileTypes: true })) {
    const full = Path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full)
    }
  }
  return results
}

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

describe("Zero-string Command.linkFrom / Command.continueFrom runtime tracing", () => {
  it.effect(
    "links Release and streaming Dispatch Preflight -> 30s -> Confirm across distinct root traceIds via OTel SpanLink and MessageLog",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()
        yield* Effect.promise(() => I18n.preloadLocale("en"))

        const logEntries = yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* TestHost.TestHost
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
            yield* Helpers.settleFrames
            expect(container.querySelector('[data-testid="warehouse-trace-panel"]')).toBeNull()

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
            return host.log.entries()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

        const spansById = new Map(spans.map((span) => [span.spanId, span] as const))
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

        // Distinct root traceIds linked via OTel SpanLink (not parent-child across human think-time).
        expect(executeRelease.traceId).not.toBe(preflightRelease.traceId)
        expect(parentSpanIdOf(executeRelease)).toBeUndefined()
        expect(executeRelease.links).toHaveLength(1)
        expect(executeRelease.links[0]?.span.traceId).toBe(preflightRelease.traceId)
        expect(executeRelease.links[0]?.span.spanId).toBe(preflightRelease.spanId)
        expect(executeRelease.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "confirm"
        })

        // RPC + invalidated GetWarehouseCarts refetch stay under each Command's own trace.
        expect(serverPreflightRelease.traceId).toBe(preflightRelease.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightRelease, preflightRelease.spanId)).toBe(true)
        expect(serverExecuteRelease.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverExecuteRelease, executeRelease.spanId)).toBe(true)
        expect(releaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(executeRelease.spanId)
        expect(serverReleaseRefetch.traceId).toBe(executeRelease.traceId)
        expect(hasAncestorSpan(spansById, serverReleaseRefetch, releaseRefetch.spanId)).toBe(true)

        // Zero duration inflation across the 30-second human think-time pause.
        expect(executeRelease.status.startTime - preflightRelease.status.endTime >= 30_000_000_000n).toBe(true)
        expect(preflightRelease.status.endTime - preflightRelease.status.startTime < 1_000_000_000n).toBe(true)
        expect(executeRelease.status.endTime - executeRelease.status.startTime < 1_000_000_000n).toBe(true)

        // Verify Dispatch stream workflow spans
        const preflightDispatch = spans.find((s) => s.name === "warehouse/PreflightDispatchCart")
        const executeDispatch = spans.find((s) => s.name === "warehouse/DispatchCartBatch")
        const serverPreflightDispatch = spans.find((s) => s.name === "WarehouseStore.preflightDispatchCart")
        const serverDispatchSteps = spans.filter((s) => s.name === "WarehouseStore.dispatchCartStep")
        const dispatchRefetch = querySpans[2]
        const serverDispatchRefetch = serverListSpans[2]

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
        expect(dispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(parentSpanIdOf(dispatchRefetch)).toBe(executeDispatch.spanId)
        expect(serverPreflightDispatch.traceId).toBe(preflightDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverPreflightDispatch, preflightDispatch.spanId)).toBe(true)
        expect(serverDispatchRefetch.traceId).toBe(executeDispatch.traceId)
        expect(hasAncestorSpan(spansById, serverDispatchRefetch, dispatchRefetch.spanId)).toBe(true)
        for (const stepSpan of serverDispatchSteps) {
          expect(stepSpan.traceId).toBe(executeDispatch.traceId)
          expect(hasAncestorSpan(spansById, stepSpan, executeDispatch.spanId)).toBe(true)
        }
        expect(executeDispatch.status.startTime - preflightDispatch.status.endTime >= 30_000_000_000n).toBe(true)

        // Verify MessageLog.CommandStarted carries resolved links.
        const startedEntries = logEntries.filter(
          (entry): entry is MessageLog.CommandStarted => entry._tag === "CommandStarted"
        )
        const releaseStarted = startedEntries.find((e) => e.name === "warehouse/ReleaseCart")
        const dispatchStarted = startedEntries.find((e) => e.name === "warehouse/DispatchCartBatch")
        expect(releaseStarted?.links).toEqual([
          {
            traceId: preflightRelease.traceId,
            spanId: preflightRelease.spanId,
            attributes: { "link.type": "follows-from", "workflow.phase": "confirm" }
          }
        ])
        expect(dispatchStarted?.links).toEqual([
          {
            traceId: preflightDispatch.traceId,
            spanId: preflightDispatch.spanId,
            attributes: { "link.type": "follows-from", "workflow.phase": "confirm" }
          }
        ])
      })
  )

  it.effect("isolates multi-cart preflight spans by Command group ({ cartId }) and consumes them on confirm", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()

      const Preflight = Command.make(
        "test/PreflightCart",
        { args: { cartId: Schema.String }, group: ["cartId"] },
        ({ cartId }) => Effect.succeed(cartId)
      )
      const Confirm = Command.make(
        "test/ConfirmCart",
        { args: { cartId: Schema.String }, group: ["cartId"] },
        ({ cartId }) => Effect.succeed(cartId)
      )

      const Msg = UiSchema.TaggedEnum({
        RunPreflight: { cartId: Schema.String },
        RunConfirm: { cartId: Schema.String },
        Done: { cartId: Schema.String }
      })

      const MultiCartSpec = Html.component({
        name: "MultiCartTest",
        model: Schema.Struct({ doneCount: Schema.Finite }),
        message: Msg
      })

      const MultiCart = MultiCartSpec.make({
        init: MultiCartSpec.init(() => ({ doneCount: 0 })),
        update: MultiCartSpec.update(($, msg) =>
          Msg.match(msg, {
            RunPreflight: ({ cartId }) =>
              $.run(Preflight.make({ cartId }).pipe(Command.map((id) => Msg.Done({ cartId: id })))),
            RunConfirm: ({ cartId }) =>
              $.run(
                Confirm.make({ cartId }).pipe(
                  Command.linkFrom(Preflight, {
                    group: { cartId },
                    attributes: { "cart.id": cartId }
                  }),
                  Command.map((id) => Msg.Done({ cartId: id }))
                )
              ),
            Done: () => $.evolve({ doneCount: $.model.doneCount + 1 })
          })
        ),
        view: MultiCartSpec.view((h) =>
          h.div.children(
            h.button.attr("data-testid", "pre-101").on("click", () => Msg.RunPreflight({ cartId: "cart-101" })),
            h.button.attr("data-testid", "pre-102").on("click", () => Msg.RunPreflight({ cartId: "cart-102" })),
            h.button.attr("data-testid", "cfm-101").on("click", () => Msg.RunConfirm({ cartId: "cart-101" })),
            h.button.attr("data-testid", "cfm-102").on("click", () => Msg.RunConfirm({ cartId: "cart-102" }))
          )
        )
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(MultiCart, {}, container)
          yield* Helpers.settleFrames

          // Preflight cart-101, then cart-102, then confirm cart-101 -> must link to cart-101's preflight!
          Helpers.click(Helpers.byTestId(container, "pre-101"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "pre-102"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "cfm-101"))
          yield* Helpers.settleFrames
          // Second confirm on cart-101 without a new preflight -> consumed, so links: []
          Helpers.click(Helpers.byTestId(container, "cfm-101"))
          yield* Helpers.settleFrames
          // Confirm cart-102 -> still linked to cart-102's preflight!
          Helpers.click(Helpers.byTestId(container, "cfm-102"))
          yield* Helpers.settleFrames

          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(TestHost.layer()))

      const preSpans = spans.filter((s) => s.name === "test/PreflightCart")
      const cfmSpans = spans.filter((s) => s.name === "test/ConfirmCart")
      expect(preSpans).toHaveLength(2)
      expect(cfmSpans).toHaveLength(3)

      const pre101 = preSpans[0]
      const pre102 = preSpans[1]
      const cfm101First = cfmSpans[0]
      const cfm101Second = cfmSpans[1]
      const cfm102 = cfmSpans[2]
      if (
        pre101 === undefined ||
        pre102 === undefined ||
        cfm101First === undefined ||
        cfm101Second === undefined ||
        cfm102 === undefined
      ) {
        return
      }

      expect(cfm101First.links).toHaveLength(1)
      expect(cfm101First.links[0]?.span.traceId).toBe(pre101.traceId)
      expect(cfm101First.links[0]?.span.spanId).toBe(pre101.spanId)
      expect(cfm101First.links[0]?.attributes).toEqual({ "cart.id": "cart-101" })

      expect(cfm101Second.links).toEqual([])

      expect(cfm102.links).toHaveLength(1)
      expect(cfm102.links[0]?.span.traceId).toBe(pre102.traceId)
      expect(cfm102.links[0]?.span.spanId).toBe(pre102.spanId)
      expect(cfm102.links[0]?.attributes).toEqual({ "cart.id": "cart-102" })
    })
  )

  it.effect("overwrites preflight span cleanly on cancel + reopen Release with zero stale links", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()
      yield* Effect.promise(() => I18n.preloadLocale("en"))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
          yield* Helpers.settleFrames

          // First preflight -> cancel
          Helpers.click(Helpers.byTestId(container, "release-cart-101"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()
          Helpers.click(Helpers.byTestId(container, "release-alert-cancel"))
          yield* Helpers.settleFrames

          // Second preflight -> confirm
          Helpers.click(Helpers.byTestId(container, "release-cart-101"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

      const preflights = spans.filter((s) => s.name === "warehouse/PreflightReleaseCart")
      const executeRelease = spans.find((s) => s.name === "warehouse/ReleaseCart")
      expect(preflights).toHaveLength(2)
      expect(executeRelease).toBeDefined()

      const firstPreflight = preflights[0]
      const secondPreflight = preflights[1]
      if (firstPreflight === undefined || secondPreflight === undefined || executeRelease === undefined) return

      // Linked exclusively to the second preflight — zero stale link to the cancelled first attempt.
      expect(executeRelease.links).toHaveLength(1)
      expect(executeRelease.links[0]?.span.traceId).toBe(secondPreflight.traceId)
      expect(executeRelease.links[0]?.span.spanId).toBe(secondPreflight.spanId)
      expect(executeRelease.links[0]?.span.spanId).not.toBe(firstPreflight.spanId)
    })
  )

  it.effect(
    "correlates full session recovery (Preflight -> Release(failed) <- SpanLink — RefreshSession -> parent-child — Release(replayed) -> refetch) and UnblockCart session recovery",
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

            // Part A: ReleaseCart session recovery
            Helpers.click(Helpers.byTestId(container, "release-cart-101"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "release-alert-popup")).not.toBeNull()

            // Expire session before confirming ReleaseCart
            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "release-alert-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            yield* TestClock.adjust("15 seconds")

            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "warehouse-success-banner").textContent).toContain("6 picks cleared")

            // Part B: UnblockCart session recovery on cart-309
            Helpers.click(Helpers.byTestId(container, "sim-session-expired"))
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "session-expired-popup")).not.toBeNull()

            Helpers.click(Helpers.byTestId(container, "session-expired-confirm"))
            yield* Helpers.settleFrames
            expect(Helpers.byTestId(container, "cart-status-cart-309").textContent).toBe("Free")

            container.remove()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(inProcessWarehouseLayer()))

        const preflightRelease = spans.find((s) => s.name === "warehouse/PreflightReleaseCart")
        const releaseSpans = spans.filter((s) => s.name === "warehouse/ReleaseCart")
        const refreshSpans = spans.filter((s) => s.name === "warehouse/RefreshSession")
        const unblockSpans = spans.filter((s) => s.name === "warehouse/UnblockCart")
        const querySpans = spans.filter((s) => s.name === "warehouse/GetWarehouseCarts")

        expect(preflightRelease).toBeDefined()
        expect(releaseSpans).toHaveLength(2)
        expect(refreshSpans).toHaveLength(2)
        expect(unblockSpans).toHaveLength(2)
        expect(querySpans.length).toBeGreaterThanOrEqual(3)

        const failedRelease = releaseSpans[0]
        const replayedRelease = releaseSpans[1]
        const firstRefresh = refreshSpans[0]
        const releaseRefetch =
          replayedRelease === undefined
            ? undefined
            : querySpans.find((s) => parentSpanIdOf(s) === replayedRelease.spanId)
        expect(releaseRefetch).toBeDefined()

        const failedUnblock = unblockSpans[0]
        const replayedUnblock = unblockSpans[1]
        const secondRefresh = refreshSpans[1]

        if (
          preflightRelease === undefined ||
          failedRelease === undefined ||
          replayedRelease === undefined ||
          firstRefresh === undefined ||
          releaseRefetch === undefined ||
          failedUnblock === undefined ||
          replayedUnblock === undefined ||
          secondRefresh === undefined
        ) {
          return
        }

        // Part A causal chain:
        // 1. Failed Release links to PreflightReleaseCart
        expect(failedRelease.links).toHaveLength(1)
        expect(failedRelease.links[0]?.span.traceId).toBe(preflightRelease.traceId)
        expect(failedRelease.links[0]?.span.spanId).toBe(preflightRelease.spanId)

        // 2. RefreshSession starts a new root trace linked via SpanLink to the failed Release
        expect(firstRefresh.traceId).not.toBe(failedRelease.traceId)
        expect(parentSpanIdOf(firstRefresh)).toBeUndefined()
        expect(firstRefresh.links).toHaveLength(1)
        expect(firstRefresh.links[0]?.span.traceId).toBe(failedRelease.traceId)
        expect(firstRefresh.links[0]?.span.spanId).toBe(failedRelease.spanId)
        expect(firstRefresh.links[0]?.attributes).toEqual({
          "link.type": "follows-from",
          "workflow.phase": "session-refresh"
        })

        // 3. Replayed Release continues RefreshSession as parent-child (same traceId) -> refetch is child of replayed Release
        expect(replayedRelease.traceId).toBe(firstRefresh.traceId)
        expect(parentSpanIdOf(replayedRelease)).toBe(firstRefresh.spanId)
        expect(replayedRelease.links).toEqual([])
        expect(releaseRefetch.traceId).toBe(firstRefresh.traceId)
        expect(parentSpanIdOf(releaseRefetch)).toBe(replayedRelease.spanId)

        // Part B causal chain (UnblockCart):
        expect(secondRefresh.traceId).not.toBe(failedUnblock.traceId)
        expect(secondRefresh.links).toHaveLength(1)
        expect(secondRefresh.links[0]?.span.traceId).toBe(failedUnblock.traceId)
        expect(secondRefresh.links[0]?.span.spanId).toBe(failedUnblock.spanId)
        expect(replayedUnblock.traceId).toBe(secondRefresh.traceId)
        expect(parentSpanIdOf(replayedUnblock)).toBe(secondRefresh.spanId)
      })
  )

  it.effect("starts a fresh unlinked trace on ClickedRetryLastError after CheckoutConflictError", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()
      yield* Effect.promise(() => I18n.preloadLocale("en"))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(WarehousePage.WarehousePage, { locale: "en" }, container)
          yield* Helpers.settleFrames

          Helpers.click(Helpers.byTestId(container, "sim-checkout-conflict"))
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "unblock-cart-309"))
          yield* Helpers.settleFrames
          expect(Helpers.byTestId(container, "warehouse-error-banner")).not.toBeNull()

          // Disable simulated conflict and click Retry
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

      const failedAttempt = unblockSpans[0]
      const retriedAttempt = unblockSpans[1]
      if (failedAttempt === undefined || retriedAttempt === undefined) return

      expect(retriedAttempt.traceId).not.toBe(failedAttempt.traceId)
      expect(parentSpanIdOf(retriedAttempt)).toBeUndefined()
      expect(retriedAttempt.links).toEqual([])
    })
  )

  it.effect("clears lastSpans and lastFailureSpan on unmount/remount", () =>
    Effect.gen(function* () {
      const { spans, tracer } = makeRecordingTracer()

      class FailCmd extends Command.Service<FailCmd>()("test/FailCmd", {
        args: {},
        success: Schema.String,
        error: Schema.String
      }) {
        static readonly layer = this.toLayer(() => Effect.fail("boom"))
      }

      const OkCmd = Command.make("test/OkCmd", { args: {} }, () => Effect.succeed("ok"))
      const FollowCmd = Command.make("test/FollowCmd", { args: {} }, () => Effect.succeed("follow"))

      const Msg = UiSchema.TaggedEnum({
        RunSeed: {},
        RunFollow: {},
        Done: {}
      })

      const Spec = Html.component({
        name: "UnmountClearTest",
        model: Schema.Struct({ count: Schema.Finite }),
        message: Msg
      })

      const TestComp = Spec.make({
        init: Spec.init(() => ({ count: 0 })),
        update: Spec.update(($, msg) =>
          Msg.match(msg, {
            RunSeed: () =>
              $.run(
                OkCmd.make().pipe(Command.as(Msg.Done())),
                FailCmd.make().pipe(
                  Command.match({
                    onSuccess: () => Msg.Done(),
                    onFailure: () => Msg.Done()
                  })
                )
              ),
            RunFollow: () =>
              $.run(
                FollowCmd.make().pipe(Command.linkFrom(OkCmd), Command.linkFromLastFailure(), Command.as(Msg.Done()))
              ),
            Done: () => $.evolve({ count: $.model.count + 1 })
          })
        ),
        view: Spec.view((h) =>
          h.div.children(
            h.button.attr("data-testid", "seed").on("click", () => Msg.RunSeed()),
            h.button.attr("data-testid", "follow").on("click", () => Msg.RunFollow())
          )
        )
      })

      const testLayer = TestHost.layer().pipe(Layer.provideMerge(FailCmd.layer))

      // Mount #1: populate lastSpans + lastFailureSpan, then unmount
      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(TestComp, {}, container)
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "seed"))
          yield* Helpers.settleFrames
          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(testLayer))

      // Mount #2: fresh instance must see empty lastSpans & lastFailureSpan
      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = document.createElement("div")
          document.body.append(container)
          yield* BrowserHost.mountEffect(TestComp, {}, container)
          yield* Helpers.settleFrames
          Helpers.click(Helpers.byTestId(container, "follow"))
          yield* Helpers.settleFrames
          container.remove()
        })
      ).pipe(Effect.withTracer(tracer), Effect.provide(testLayer))

      const followSpan = spans.find((s) => s.name === "test/FollowCmd")
      expect(followSpan).toBeDefined()
      expect(followSpan?.links).toEqual([])
    })
  )

  it.effect(
    "guards Command.withSpanLink against null/undefined/noSpan and logs links in MessageLog.CommandStarted",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeRecordingTracer()

        const Ping = Command.make("test/Ping", { args: {} }, () => Effect.succeed("pong"))
        const noSpan: Command.SpanContext = {
          traceId: "00000000000000000000000000000000",
          spanId: "0000000000000000",
          sampled: false
        }
        const validSpan: Command.SpanContext = {
          traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          spanId: "bbbbbbbbbbbbbbbb",
          sampled: true
        }

        // Guard checks on issued Command values
        expect(Ping.make().pipe(Command.withSpanLink(null)).spanLinks).toBeUndefined()
        expect(Ping.make().pipe(Command.withSpanLink(undefined)).spanLinks).toBeUndefined()
        expect(Ping.make().pipe(Command.withSpanLink(noSpan)).spanLinks).toBeUndefined()

        const linked = Ping.make().pipe(
          Command.withSpanLink(validSpan, { "link.type": "follows-from", attempt: 2, ok: true }),
          Command.map((s) => s.toUpperCase())
        )
        expect(linked.spanLinks).toEqual([
          {
            span: validSpan,
            attributes: { "link.type": "follows-from", attempt: 2, ok: true }
          }
        ])

        const Msg = UiSchema.TaggedEnum({ Go: {}, Done: {} })
        const Spec = Html.component({
          name: "WithSpanLinkTest",
          model: Schema.Struct({ done: Schema.Boolean }),
          message: Msg
        })
        const Comp = Spec.make({
          init: Spec.init(() => ({ done: false })),
          update: Spec.update(($, msg) =>
            Msg.match(msg, {
              Go: () =>
                $.run(
                  Ping.make().pipe(
                    Command.withSpanLink(null),
                    Command.withSpanLink(noSpan),
                    Command.withSpanLink(validSpan, { "link.type": "manual", retry: 1 }),
                    Command.as(Msg.Done())
                  )
                ),
              Done: () => $.evolve({ done: true })
            })
          ),
          view: Spec.view((h) => h.button.attr("data-testid", "go").on("click", () => Msg.Go()))
        })

        const logEntries = yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* TestHost.TestHost
            const container = document.createElement("div")
            document.body.append(container)
            yield* BrowserHost.mountEffect(Comp, {}, container)
            yield* Helpers.settleFrames
            Helpers.click(Helpers.byTestId(container, "go"))
            yield* Helpers.settleFrames
            container.remove()
            return host.log.entries()
          })
        ).pipe(Effect.withTracer(tracer), Effect.provide(TestHost.layer()))

        const pingSpan = spans.find((s) => s.name === "test/Ping")
        expect(pingSpan?.links).toHaveLength(1)
        expect(pingSpan?.links[0]?.span.traceId).toBe(validSpan.traceId)
        expect(pingSpan?.links[0]?.span.spanId).toBe(validSpan.spanId)
        expect(pingSpan?.links[0]?.attributes).toEqual({ "link.type": "manual", retry: 1 })

        const started = logEntries.find(
          (e): e is MessageLog.CommandStarted => e._tag === "CommandStarted" && e.name === "test/Ping"
        )
        expect(started?.links).toEqual([
          {
            traceId: validSpan.traceId,
            spanId: validSpan.spanId,
            attributes: { "link.type": "manual", retry: 1 }
          }
        ])
      })
  )

  it("keeps src/ free of SpanContext, withParentSpan, and string trace-slot boilerplate", () => {
    const srcRoot = Path.resolve(import.meta.dirname, "../src")
    const files = listTsFiles(srcRoot)
    expect(files.length).toBeGreaterThan(0)

    const violations: Array<string> = []
    for (const file of files) {
      const content = Fs.readFileSync(file, "utf8")
      if (content.includes("SpanContext")) violations.push(`${Path.relative(srcRoot, file)}: SpanContext`)
      if (content.includes("withParentSpan")) violations.push(`${Path.relative(srcRoot, file)}: withParentSpan`)
    }
    expect(violations).toEqual([])

    const warehouseState = Fs.readFileSync(Path.join(srcRoot, "warehouse/WarehouseState.ts"), "utf8")
    expect(warehouseState).not.toMatch(/TRACE_[A-Z_]+/)
    expect(warehouseState).not.toContain("recordTrace")
    expect(warehouseState).not.toContain("clearTrace")
  })
})
