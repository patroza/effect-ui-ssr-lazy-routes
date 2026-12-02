import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { type Command } from "@effect/ui"
import { Story, TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Cause, Effect, Exit, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { TestClock } from "effect/testing"
import { check, conform, type Observation } from "everystate"
import * as QueryResult from "../src/design/queryResult.ts"
import * as I18n from "../src/i18n/I18n.ts"
import * as Routes from "../src/routes.ts"
import * as Render from "../src/server/render.ts"
import * as WarehouseCartMachine from "../src/server/services/WarehouseCartMachine.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import type * as Warehouse from "../src/warehouse/domain/Warehouse.ts"
import * as WarehouseState from "../src/warehouse/WarehouseState.ts"
import * as Helpers from "./helpers.ts"

const ROOT_DIR = process.cwd()
const TLA_DIR = resolve(ROOT_DIR, "verification/tla")

const readTlaFile = (relativePath: string): string => readFileSync(resolve(TLA_DIR, relativePath), "utf8")

const WAREHOUSE_TLA = readTlaFile("WarehouseWorkflow.tla")
const WAREHOUSE_CFG = readTlaFile("WarehouseWorkflow.cfg")
const WAREHOUSE_BUGGY_CFG = readTlaFile("WarehouseWorkflowBuggy.cfg")
const SSR_TLA = readTlaFile("SsrHydrationQuery.tla")
const SSR_CFG = readTlaFile("SsrHydrationQuery.cfg")

const WAREHOUSE_REAL_TRACE_PATH = resolve(TLA_DIR, "traces/warehouse-real-run.jsonl")
const SSR_REAL_TRACE_PATH = resolve(TLA_DIR, "traces/ssr-hydration-real-run.jsonl")

const toJsonLines = (observations: ReadonlyArray<Observation>): string =>
  observations.map((obs) => JSON.stringify(obs)).join("\n")

// ---------------------------------------------------------------------------
// Suite 1 Helpers: Real WarehouseConsoleSpec + WarehouseStore -> TLA+ Projection
// ---------------------------------------------------------------------------

type OperatorId = "op1" | "op2"

const OP1_SPAN: Command.SpanContext = {
  traceId: "op1-1111111111111111111111111111",
  spanId: "1111111111111111",
  sampled: true
}

const OP2_SPAN: Command.SpanContext = {
  traceId: "op2-2222222222222222222222222222",
  spanId: "2222222222222222",
  sampled: true
}

const spanForOperator = (op: OperatorId): Command.SpanContext => (op === "op1" ? OP1_SPAN : OP2_SPAN)

const originTraceFromSpan = (span: Command.SpanContext | undefined): "none" | OperatorId => {
  if (span === undefined) return "none"
  if (span.traceId.startsWith("op1")) return "op1"
  if (span.traceId.startsWith("op2")) return "op2"
  return "none"
}

const WarehouseHarness = WarehouseState.WarehouseConsoleSpec.make({
  init: WarehouseState.initWarehouseModel,
  update: WarehouseState.updateWarehouseModel,
  view: (h) => h.div
})

interface OperatorTracker {
  readonly op: OperatorId
  model: WarehouseState.WarehouseModel
  phase: string
  pausedPhase: string
  lastFailedPhase: string
  originTrace: "none" | OperatorId
  activeTrace: "none" | OperatorId
  replayedUnderParent: boolean
  justRestored: boolean
  started: boolean
  retried: boolean
  expiredOnce: boolean
  restoredOnce: boolean
}

const makeOperatorTracker = (op: OperatorId): OperatorTracker => ({
  op,
  model: Story.start(WarehouseHarness, {}).model,
  phase: "None",
  pausedPhase: "None",
  lastFailedPhase: "None",
  originTrace: "none",
  activeTrace: "none",
  replayedUnderParent: false,
  justRestored: false,
  started: false,
  retried: false,
  expiredOnce: false,
  restoredOnce: false
})

const mapFlowTag = (model: WarehouseState.WarehouseModel): string => {
  if (model.sessionPrompt !== null) return model.sessionPrompt.refreshing ? "Running" : "Prompting"
  if (model.preparing !== null) return "Running"
  if (model.blockDialog !== null) return model.blockDialog.submitting ? "Running" : "Prompting"
  if (model.releaseAlert !== null) return model.releaseAlert.submitting ? "Running" : "Prompting"
  if (model.dispatchModal !== null) return "Prompting"
  return model.flow._tag
}

const mapStreamStep = (model: WarehouseState.WarehouseModel): number => {
  if (model.flow._tag === "Running" && model.flow.intent._tag === "Dispatch" && model.flow.progress !== null) {
    return (model.flow.progress.completed + 1) % 5
  }
  return 0
}

const mapCacheView = (model: WarehouseState.WarehouseModel, phase: string): string =>
  model.flow._tag === "Running" && model.flow.intent._tag === "Unblock" && phase === "Unblocking"
    ? "OptimisticFree"
    : "Synced"

const sendMvu = (
  tracker: OperatorTracker,
  carts: ReadonlyArray<Warehouse.WarehouseCart>,
  msg: WarehouseState.WarehouseMsg
): WarehouseState.WarehouseModel => {
  const next = Story.start(WarehouseHarness, {})
    .given(tracker.model, { carts }, [[I18n.I18nProvider, I18n.configForLocale("en")]])
    .send(msg).model
  tracker.model = next
  return next
}

const restoreMvu = (tracker: OperatorTracker): WarehouseState.WarehouseModel => {
  const restoreFn = WarehouseState.WarehouseConsoleSpec.restore
  const next = typeof restoreFn === "function" ? restoreFn(tracker.model, {}) : tracker.model
  tracker.model = next
  return next
}

const mapBlockReason = (reason: Warehouse.BlockReason | null): "none" | "maintenance" | "damage" => {
  if (reason === "maintenance") return "maintenance"
  if (reason === "damage") return "damage"
  return "none"
}

const mapStation = (station: string | null): "none" | "PackB" => (station === null ? "none" : "PackB")

const parseBatchNumber = (lastBatchId: string | null): number => {
  if (lastBatchId === null) return 0
  const parsed = Number.parseInt(lastBatchId.replace("BATCH-", ""), 10)
  return Number.isNaN(parsed) ? 0 : parsed
}

interface StoreTracker {
  readonly trackedCartId: string
  readonly trackedCartCode: string
  nextBatch: number
  prevNextBatch: number
  lastCommitPreStatus: "none" | Warehouse.CartStatus
  stationUsed: boolean
}

const makeStoreTracker = (trackedCartId: string, trackedCartCode: string): StoreTracker => ({
  trackedCartId,
  trackedCartCode,
  nextBatch: 1,
  prevNextBatch: 1,
  lastCommitPreStatus: "none",
  stationUsed: false
})

const findTrackedCart = (carts: ReadonlyArray<Warehouse.WarehouseCart>, cartId: string): Warehouse.WarehouseCart => {
  const found = carts.find((cart) => cart.id === cartId)
  if (found === undefined) {
    throw new Error(`Tracked cart ${cartId} missing from WarehouseStore`)
  }
  return found
}

const projectWarehouseState = (
  cart: Warehouse.WarehouseCart,
  storeTracker: StoreTracker,
  op1: OperatorTracker,
  op2: OperatorTracker
): Record<string, unknown> => ({
  cartStatus: cart.status,
  cartBlockReason: mapBlockReason(cart.blockReason),
  cartStation: mapStation(cart.station),
  nextBatch: storeTracker.nextBatch,
  prevNextBatch: storeTracker.prevNextBatch,
  cartLastBatch: parseBatchNumber(cart.lastBatchId),
  lastCommitPreStatus: storeTracker.lastCommitPreStatus,
  stationUsed: storeTracker.stationUsed,
  flowTag: { op1: mapFlowTag(op1.model), op2: mapFlowTag(op2.model) },
  phase: { op1: op1.phase, op2: op2.phase },
  streamStep: { op1: mapStreamStep(op1.model), op2: mapStreamStep(op2.model) },
  pausedPhase: { op1: op1.pausedPhase, op2: op2.pausedPhase },
  lastFailedPhase: { op1: op1.lastFailedPhase, op2: op2.lastFailedPhase },
  cacheView: { op1: mapCacheView(op1.model, op1.phase), op2: mapCacheView(op2.model, op2.phase) },
  originTrace: { op1: op1.originTrace, op2: op2.originTrace },
  activeTrace: { op1: op1.activeTrace, op2: op2.activeTrace },
  replayedUnderParent: { op1: op1.replayedUnderParent, op2: op2.replayedUnderParent },
  justRestored: { op1: op1.justRestored, op2: op2.justRestored },
  started: { op1: op1.started, op2: op2.started },
  retried: { op1: op1.retried, op2: op2.retried },
  expiredOnce: { op1: op1.expiredOnce, op2: op2.expiredOnce },
  restoredOnce: { op1: op1.restoredOnce, op2: op2.restoredOnce }
})

const extractDomainError = (
  exit: Exit.Exit<unknown, Warehouse.WarehouseDomainError>
): Warehouse.WarehouseDomainError | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const err = Cause.findErrorOption(exit.cause)
  return Option.isSome(err) ? err.value : undefined
}

interface WarehouseHarnessContext {
  readonly store: typeof WarehouseStore.WarehouseStore.Service
  readonly storeTracker: StoreTracker
  readonly op1: OperatorTracker
  readonly op2: OperatorTracker
  readonly observations: Array<Observation>
}

const createWarehouseContext = Effect.fn("createWarehouseContext")(function* (
  trackedCartId: string,
  trackedCartCode: string
) {
  const store = yield* WarehouseStore.WarehouseStore
  const storeTracker = makeStoreTracker(trackedCartId, trackedCartCode)
  const op1 = makeOperatorTracker("op1")
  const op2 = makeOperatorTracker("op2")
  const carts = yield* store.listCarts("en")
  const tracked = findTrackedCart(carts, trackedCartId)
  const observations: Array<Observation> = [
    {
      note: `Init(${trackedCartId})`,
      state: projectWarehouseState(tracked, storeTracker, op1, op2)
    }
  ]
  return { store, storeTracker, op1, op2, observations } satisfies WarehouseHarnessContext
})

const recordWarehouseObs = Effect.fn("recordWarehouseObs")(function* (
  ctx: WarehouseHarnessContext,
  action: string,
  op: OperatorId | undefined
) {
  const carts = yield* ctx.store.listCarts("en")
  const tracked = findTrackedCart(carts, ctx.storeTracker.trackedCartId)
  ctx.observations.push({
    action,
    ...(op === undefined ? {} : { params: [op] }),
    state: projectWarehouseState(tracked, ctx.storeTracker, ctx.op1, ctx.op2)
  })
  return tracked
})

const getOp = (ctx: WarehouseHarnessContext, op: OperatorId): OperatorTracker => (op === "op1" ? ctx.op1 : ctx.op2)

const resetOpTraces = (tracker: OperatorTracker): void => {
  tracker.originTrace = "none"
  tracker.activeTrace = "none"
  tracker.replayedUnderParent = false
}

const stepStartUnblock = Effect.fn("stepStartUnblock")(function* (ctx: WarehouseHarnessContext, op: OperatorId) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(
    tracker,
    carts,
    WarehouseState.WarehouseMessage.ClickedUnblock({
      cartId: ctx.storeTracker.trackedCartId,
      cartCode: ctx.storeTracker.trackedCartCode
    })
  )
  tracker.started = true
  tracker.justRestored = false
  tracker.lastFailedPhase = "None"
  tracker.phase = "Unblocking"
  tracker.originTrace = op
  tracker.activeTrace = op
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "StartUnblock", op)
})

const stepExecuteUnblock = Effect.fn("stepExecuteUnblock")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId,
  options: { readonly simulateConflict: boolean; readonly simulateExpired: boolean }
) {
  const tracker = getOp(ctx, op)
  const exit = yield* Effect.exit(
    ctx.store.unblockCart({
      cartId: ctx.storeTracker.trackedCartId,
      simulateConflict: options.simulateConflict,
      simulateExpired: options.simulateExpired
    })
  )
  const carts = yield* ctx.store.listCarts("en")
  const err = extractDomainError(exit)
  const span = spanForOperator(op)
  if (err === undefined && Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      carts,
      WarehouseState.WarehouseMessage.SucceededUnblock({
        cartId: exit.value.id,
        cartCode: exit.value.code
      })
    )
    tracker.phase = "None"
    resetOpTraces(tracker)
    yield* recordWarehouseObs(ctx, "ResolveUnblockOk", op)
    return
  }
  if (err === undefined) throw new Error("Expected domain error on failed unblock")
  sendMvu(
    tracker,
    carts,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: {
        _tag: "RetryUnblock",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      intent: {
        _tag: "Unblock",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span,
      fromBlockDialog: false
    })
  )
  if (err._tag === "SessionExpiredError") {
    tracker.expiredOnce = true
    tracker.pausedPhase = tracker.phase
    tracker.phase = "SessionPrompt"
    tracker.originTrace = originTraceFromSpan(tracker.model.sessionPrompt?.span)
    tracker.activeTrace = "none"
    tracker.replayedUnderParent = false
    yield* recordWarehouseObs(ctx, "ExpireSession", op)
  } else {
    tracker.lastFailedPhase = tracker.phase
    tracker.phase = "None"
    resetOpTraces(tracker)
    yield* recordWarehouseObs(ctx, "ResolveUnblockConflict", op)
  }
})

const stepRetryFailedAction = Effect.fn("stepRetryFailedAction")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.ClickedRetryLastError())
  tracker.retried = true
  tracker.justRestored = false
  tracker.phase = tracker.lastFailedPhase
  tracker.lastFailedPhase = "None"
  tracker.originTrace = op
  tracker.activeTrace = op
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "RetryFailedAction", op)
})

const stepSessionRefreshCycle = Effect.fn("stepSessionRefreshCycle")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  const parentSpan = tracker.model.sessionPrompt?.span ?? spanForOperator(op)
  sendMvu(tracker, cartsBefore, WarehouseState.WarehouseMessage.ConfirmedSessionRefresh())
  tracker.phase = "RefreshingSession"
  tracker.activeTrace = tracker.originTrace
  tracker.replayedUnderParent = true
  yield* recordWarehouseObs(ctx, "ConfirmSessionRefresh", op)

  const refreshExit = yield* Effect.exit(ctx.store.refreshSession)
  expect(Exit.isSuccess(refreshExit)).toBe(true)
  const cartsAfter = yield* ctx.store.listCarts("en")
  sendMvu(tracker, cartsAfter, WarehouseState.WarehouseMessage.SucceededSessionRefresh({ span: parentSpan }))
  tracker.phase = tracker.pausedPhase
  tracker.pausedPhase = "None"
  tracker.activeTrace = tracker.originTrace
  tracker.replayedUnderParent = true
  yield* recordWarehouseObs(ctx, "ResolveSessionRefresh", op)
})

const stepDeclineSessionRefresh = Effect.fn("stepDeclineSessionRefresh")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.RequestedCloseSessionPrompt())
  const wasPaused = tracker.pausedPhase
  tracker.lastFailedPhase = wasPaused
  tracker.pausedPhase = "None"
  if (wasPaused === "Blocking") {
    tracker.phase = "BlockDialog"
    resetOpTraces(tracker)
  } else if (wasPaused === "Releasing") {
    tracker.phase = "ReleaseDialog"
    tracker.activeTrace = "none"
    tracker.replayedUnderParent = false
  } else {
    tracker.phase = "None"
    resetOpTraces(tracker)
  }
  yield* recordWarehouseObs(ctx, "DeclineSessionRefresh", op)
})

const stepOpenBlockDialog = Effect.fn("stepOpenBlockDialog")(function* (ctx: WarehouseHarnessContext, op: OperatorId) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(
    tracker,
    carts,
    WarehouseState.WarehouseMessage.ClickedOpenBlockDialog({
      cartId: ctx.storeTracker.trackedCartId,
      cartCode: ctx.storeTracker.trackedCartCode
    })
  )
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.ChangedBlockReason({ reason: "damage" }))
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.ChangedBlockNote({ note: "Broken caster wheel" }))
  tracker.started = true
  tracker.justRestored = false
  tracker.lastFailedPhase = "None"
  tracker.phase = "BlockDialog"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "OpenBlockDialog", op)
})

const stepCancelBlockDialog = Effect.fn("stepCancelBlockDialog")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.RequestedCloseBlockDialog())
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "CancelBlockDialog", op)
})

const stepSubmitAndResolveBlock = Effect.fn("stepSubmitAndResolveBlock")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId,
  options?: { readonly simulateExpired?: boolean }
) {
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  sendMvu(tracker, cartsBefore, WarehouseState.WarehouseMessage.SubmittedBlockForm())
  tracker.phase = "Blocking"
  tracker.originTrace = op
  tracker.activeTrace = op
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "SubmitBlock", op)

  const exit = yield* Effect.exit(
    ctx.store.blockCart({
      cartId: ctx.storeTracker.trackedCartId,
      reason: "damage",
      note: "Broken caster wheel",
      simulateExpired: options?.simulateExpired ?? false
    })
  )
  const cartsAfter = yield* ctx.store.listCarts("en")
  const err = extractDomainError(exit)
  if (err === undefined && Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      cartsAfter,
      WarehouseState.WarehouseMessage.SucceededBlock({
        cartCode: exit.value.code,
        reason: "damage"
      })
    )
    tracker.phase = "None"
    resetOpTraces(tracker)
    yield* recordWarehouseObs(ctx, "ResolveBlockOk", op)
    return
  }
  if (err === undefined || err._tag !== "SessionExpiredError") {
    throw new Error("Expected SessionExpiredError on failed block")
  }
  sendMvu(
    tracker,
    cartsAfter,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: {
        _tag: "RetryBlock",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode,
        reason: "damage",
        note: "Broken caster wheel"
      },
      intent: {
        _tag: "Block",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span: spanForOperator(op),
      fromBlockDialog: true
    })
  )
  tracker.expiredOnce = true
  tracker.pausedPhase = tracker.phase
  tracker.phase = "SessionPrompt"
  tracker.activeTrace = "none"
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "ExpireSession", op)
})

const stepReleasePreflight = Effect.fn("stepReleasePreflight")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  sendMvu(
    tracker,
    cartsBefore,
    WarehouseState.WarehouseMessage.ClickedReleaseCart({
      cartId: ctx.storeTracker.trackedCartId,
      cartCode: ctx.storeTracker.trackedCartCode
    })
  )
  tracker.started = true
  tracker.justRestored = false
  tracker.lastFailedPhase = "None"
  tracker.phase = "PreflightRelease"
  tracker.originTrace = op
  tracker.activeTrace = op
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "StartPreflightRelease", op)

  const exit = yield* Effect.exit(
    ctx.store.preflightReleaseCart({
      cartId: ctx.storeTracker.trackedCartId,
      simulateExpired: false
    })
  )
  const cartsAfter = yield* ctx.store.listCarts("en")
  const span = spanForOperator(op)
  if (Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      cartsAfter,
      WarehouseState.WarehouseMessage.SucceededPreflightRelease({ preflight: exit.value, span })
    )
    tracker.phase = "ReleaseDialog"
    tracker.activeTrace = "none"
    tracker.replayedUnderParent = false
    yield* recordWarehouseObs(ctx, "ResolvePreflightReleaseOk", op)
    return true
  }
  const err = extractDomainError(exit)
  if (err === undefined) throw new Error("Expected domain error in preflightRelease")
  sendMvu(
    tracker,
    cartsAfter,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: {
        _tag: "RetryPreflightRelease",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      intent: {
        _tag: "Release",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span,
      fromBlockDialog: false
    })
  )
  tracker.lastFailedPhase = "PreflightRelease"
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "ResolvePreflightReleaseFail", op)
  return false
})

const stepCloseReleaseDialog = Effect.fn("stepCloseReleaseDialog")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.RequestedCloseReleaseAlert())
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "CloseReleaseDialog", op)
})

const stepConfirmAndResolveRelease = Effect.fn("stepConfirmAndResolveRelease")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  const preStatus = findTrackedCart(cartsBefore, ctx.storeTracker.trackedCartId).status
  sendMvu(tracker, cartsBefore, WarehouseState.WarehouseMessage.ConfirmedReleaseCart())
  tracker.phase = "Releasing"
  tracker.activeTrace = tracker.originTrace
  tracker.replayedUnderParent = true
  yield* recordWarehouseObs(ctx, "ConfirmRelease", op)

  const exit = yield* Effect.exit(
    ctx.store.releaseCart({
      cartId: ctx.storeTracker.trackedCartId,
      simulateExpired: false
    })
  )
  const cartsAfter = yield* ctx.store.listCarts("en")
  if (Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      cartsAfter,
      WarehouseState.WarehouseMessage.SucceededRelease({
        cartCode: exit.value.cart.code,
        clearedPicks: exit.value.clearedPicks
      })
    )
    ctx.storeTracker.lastCommitPreStatus = preStatus
    tracker.phase = "None"
    resetOpTraces(tracker)
    yield* recordWarehouseObs(ctx, "ResolveReleaseOk", op)
    return true
  }
  const err = extractDomainError(exit)
  if (err === undefined) throw new Error("Expected domain error in release")
  const preflight: Warehouse.PreflightReleaseResult = {
    cartId: ctx.storeTracker.trackedCartId,
    cartCode: ctx.storeTracker.trackedCartCode,
    pickCount: 0
  }
  sendMvu(
    tracker,
    cartsAfter,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: { _tag: "RetryRelease", preflight },
      intent: {
        _tag: "Release",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span: spanForOperator(op),
      fromBlockDialog: false
    })
  )
  tracker.lastFailedPhase = "Releasing"
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "ResolveReleaseFail", op)
  return false
})

const stepDispatchPreflight = Effect.fn("stepDispatchPreflight")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId,
  options?: { readonly simulateExpired?: boolean }
) {
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  sendMvu(
    tracker,
    cartsBefore,
    WarehouseState.WarehouseMessage.ClickedDispatchCart({
      cartId: ctx.storeTracker.trackedCartId,
      cartCode: ctx.storeTracker.trackedCartCode
    })
  )
  tracker.started = true
  tracker.justRestored = false
  tracker.lastFailedPhase = "None"
  tracker.phase = "PreflightDispatch"
  tracker.originTrace = op
  tracker.activeTrace = op
  tracker.replayedUnderParent = false
  yield* recordWarehouseObs(ctx, "StartPreflightDispatch", op)

  const exit = yield* Effect.exit(
    ctx.store.preflightDispatchCart({
      cartId: ctx.storeTracker.trackedCartId,
      simulateConflict: false,
      simulateExpired: options?.simulateExpired ?? false
    })
  )
  const cartsAfter = yield* ctx.store.listCarts("en")
  const span = spanForOperator(op)
  if (Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      cartsAfter,
      WarehouseState.WarehouseMessage.SucceededPreflightDispatch({ preflight: exit.value, span })
    )
    tracker.phase = "DispatchDialog"
    tracker.activeTrace = "none"
    tracker.replayedUnderParent = false
    yield* recordWarehouseObs(ctx, "ResolvePreflightDispatchOk", op)
    return true
  }
  const err = extractDomainError(exit)
  if (err === undefined) throw new Error("Expected domain error in preflightDispatch")
  sendMvu(
    tracker,
    cartsAfter,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: {
        _tag: "RetryPreflightDispatch",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      intent: {
        _tag: "Dispatch",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span,
      fromBlockDialog: false
    })
  )
  if (err._tag === "SessionExpiredError") {
    tracker.expiredOnce = true
    tracker.pausedPhase = tracker.phase
    tracker.phase = "SessionPrompt"
    tracker.originTrace = originTraceFromSpan(tracker.model.sessionPrompt?.span)
    tracker.activeTrace = "none"
    tracker.replayedUnderParent = false
    yield* recordWarehouseObs(ctx, "ExpireSession", op)
  } else {
    tracker.lastFailedPhase = "PreflightDispatch"
    tracker.phase = "None"
    resetOpTraces(tracker)
    yield* recordWarehouseObs(ctx, "ResolvePreflightDispatchFail", op)
  }
  return false
})

const stepCloseDispatchDialog = Effect.fn("stepCloseDispatchDialog")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId
) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.RequestedCloseDispatchModal())
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "CloseDispatchDialog", op)
})

const stepConfirmDispatch = Effect.fn("stepConfirmDispatch")(function* (ctx: WarehouseHarnessContext, op: OperatorId) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  if (tracker.model.dispatchModal !== null && tracker.model.dispatchModal.preflight.warningCount > 0) {
    sendMvu(tracker, carts, WarehouseState.WarehouseMessage.ChangedDispatchAuditNote({ note: "Verified supervisor" }))
  }
  sendMvu(tracker, carts, WarehouseState.WarehouseMessage.ConfirmedDispatchCart())
  tracker.phase = "DispatchStream"
  tracker.activeTrace = tracker.originTrace
  tracker.replayedUnderParent = true
  yield* recordWarehouseObs(ctx, "ConfirmDispatch", op)
})

const DISPATCH_SEQUENCE: ReadonlyArray<Warehouse.DispatchStepKey> = ["validate", "reserve", "print", "erp"]

const stepDispatchNext = Effect.fn("stepDispatchNext")(function* (
  ctx: WarehouseHarnessContext,
  op: OperatorId,
  step: Warehouse.DispatchStepKey,
  auditNote?: string
) {
  const resolvedAuditNote = auditNote ?? "Verified supervisor"
  const tracker = getOp(ctx, op)
  const cartsBefore = yield* ctx.store.listCarts("en")
  const preStatus = findTrackedCart(cartsBefore, ctx.storeTracker.trackedCartId).status
  const exit = yield* Effect.exit(
    ctx.store.dispatchCartStep({
      cartId: ctx.storeTracker.trackedCartId,
      step,
      auditNote: resolvedAuditNote,
      simulateExpired: false
    })
  )
  const cartsAfter = yield* ctx.store.listCarts("en")
  if (Exit.isSuccess(exit)) {
    sendMvu(
      tracker,
      cartsAfter,
      WarehouseState.WarehouseMessage.ProgressedDispatch({
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode,
        step: exit.value.step,
        completed: exit.value.completed,
        total: exit.value.total,
        batchId: exit.value.batchId
      })
    )
    if (step === "erp") {
      ctx.storeTracker.lastCommitPreStatus = preStatus
      ctx.storeTracker.prevNextBatch = ctx.storeTracker.nextBatch
      ctx.storeTracker.nextBatch = ctx.storeTracker.nextBatch + 1
      tracker.phase = "None"
      resetOpTraces(tracker)
    }
    yield* recordWarehouseObs(ctx, "DispatchStep", op)
    return true
  }
  const err = extractDomainError(exit)
  if (err === undefined) throw new Error("Expected domain error in dispatchCartStep")
  const preflight: Warehouse.PreflightDispatchResult = {
    cartId: ctx.storeTracker.trackedCartId,
    cartCode: ctx.storeTracker.trackedCartCode,
    pickCount: 0,
    valueCents: 0,
    warningCount: 0
  }
  sendMvu(
    tracker,
    cartsAfter,
    WarehouseState.WarehouseMessage.FailedAction({
      retry: { _tag: "RetryDispatchStream", preflight, auditNote: resolvedAuditNote },
      intent: {
        _tag: "Dispatch",
        cartId: ctx.storeTracker.trackedCartId,
        cartCode: ctx.storeTracker.trackedCartCode
      },
      error: err,
      span: spanForOperator(op),
      fromBlockDialog: false
    })
  )
  tracker.lastFailedPhase = "DispatchStream"
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "DispatchStep", op)
  return false
})

const stepCancelDispatch = Effect.fn("stepCancelDispatch")(function* (ctx: WarehouseHarnessContext, op: OperatorId) {
  const tracker = getOp(ctx, op)
  const carts = yield* ctx.store.listCarts("en")
  sendMvu(
    tracker,
    carts,
    WarehouseState.WarehouseMessage.ClickedCancelDispatch({ cartId: ctx.storeTracker.trackedCartId })
  )
  tracker.phase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "CancelDispatch", op)
})

const stepHistoryRestore = Effect.fn("stepHistoryRestore")(function* (ctx: WarehouseHarnessContext, op: OperatorId) {
  const tracker = getOp(ctx, op)
  const restored = restoreMvu(tracker)
  expect(restored.flow._tag).not.toBe("Running")
  expect(restored.preparing).toBeNull()
  tracker.restoredOnce = true
  tracker.justRestored = true
  tracker.phase = "None"
  tracker.pausedPhase = "None"
  tracker.lastFailedPhase = "None"
  resetOpTraces(tracker)
  yield* recordWarehouseObs(ctx, "HistoryRestore", op)
})

// ---------------------------------------------------------------------------
// Module-scoped Arbitrary Schedule for Randomized Trace Conformance
// ---------------------------------------------------------------------------

const ScheduleSeedSchema = Schema.Struct({
  cartChoice: Schema.Literals(["free", "blocked"]),
  op1Mode: Schema.Literals(["unblock_conflict_retry", "block_then_cancel", "dispatch_full", "dispatch_cancel"]),
  op2Mode: Schema.Literals(["block_damage", "release_full", "dispatch_restore", "release_decline_session"]),
  interleaveOp2BeforeOp1Finish: Schema.Boolean
})
type ScheduleSeed = typeof ScheduleSeedSchema.Type
const ScheduleSeedArb = Arbitrary.schema(ScheduleSeedSchema)

const runSampledSchedule = Effect.fn("runSampledSchedule")(function* (seed: ScheduleSeed) {
  const cartId = seed.cartChoice === "blocked" ? "cart-309" : "cart-101"
  const cartCode = seed.cartChoice === "blocked" ? "CART-309" : "CART-101"
  const ctx = yield* createWarehouseContext(cartId, cartCode)

  if (seed.cartChoice === "blocked") {
    // op1 unblocks first (optionally via conflict -> retry), op2 can concurrently try release or wait until free.
    if (seed.op1Mode === "unblock_conflict_retry") {
      yield* stepStartUnblock(ctx, "op1")
      if (seed.interleaveOp2BeforeOp1Finish) {
        yield* stepStartUnblock(ctx, "op2")
        yield* stepExecuteUnblock(ctx, "op2", { simulateConflict: true, simulateExpired: false })
      }
      yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: true, simulateExpired: false })
      yield* stepRetryFailedAction(ctx, "op1")
      yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: false, simulateExpired: false })
    } else {
      yield* stepStartUnblock(ctx, "op1")
      yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: false, simulateExpired: false })
    }
    if (!seed.interleaveOp2BeforeOp1Finish) {
      if (seed.op2Mode === "block_damage") {
        yield* stepOpenBlockDialog(ctx, "op2")
        yield* stepSubmitAndResolveBlock(ctx, "op2")
      } else if (seed.op2Mode === "release_full") {
        const ok = yield* stepReleasePreflight(ctx, "op2")
        if (ok) yield* stepConfirmAndResolveRelease(ctx, "op2")
      } else if (seed.op2Mode === "dispatch_restore") {
        const ok = yield* stepDispatchPreflight(ctx, "op2")
        if (ok) {
          yield* stepConfirmDispatch(ctx, "op2")
          yield* stepDispatchNext(ctx, "op2", "validate")
          yield* stepHistoryRestore(ctx, "op2")
        }
      } else {
        yield* stepDispatchPreflight(ctx, "op2", { simulateExpired: true })
        yield* stepDeclineSessionRefresh(ctx, "op2")
      }
    }
  } else {
    // Starts Free (cart-101)
    if (seed.op1Mode === "block_then_cancel") {
      yield* stepOpenBlockDialog(ctx, "op1")
      yield* stepCancelBlockDialog(ctx, "op1")
    } else if (seed.op1Mode === "dispatch_full") {
      const ok = yield* stepDispatchPreflight(ctx, "op1")
      if (ok) {
        yield* stepConfirmDispatch(ctx, "op1")
        for (const step of DISPATCH_SEQUENCE) {
          yield* stepDispatchNext(ctx, "op1", step)
        }
      }
    } else if (seed.op1Mode === "dispatch_cancel") {
      const ok = yield* stepDispatchPreflight(ctx, "op1")
      if (ok) {
        yield* stepConfirmDispatch(ctx, "op1")
        yield* stepDispatchNext(ctx, "op1", "validate")
        if (seed.interleaveOp2BeforeOp1Finish) {
          yield* stepOpenBlockDialog(ctx, "op2")
          yield* stepSubmitAndResolveBlock(ctx, "op2")
        }
        yield* stepCancelDispatch(ctx, "op1")
      }
    } else {
      const ok = yield* stepReleasePreflight(ctx, "op1")
      if (ok) yield* stepConfirmAndResolveRelease(ctx, "op1")
    }

    if (!seed.interleaveOp2BeforeOp1Finish) {
      const carts = yield* ctx.store.listCarts("en")
      const currentStatus = findTrackedCart(carts, cartId).status
      if (seed.op2Mode === "block_damage" && currentStatus !== "Blocked") {
        yield* stepOpenBlockDialog(ctx, "op2")
        yield* stepSubmitAndResolveBlock(ctx, "op2")
      } else if (seed.op2Mode === "release_full" && currentStatus !== "Blocked") {
        const ok = yield* stepReleasePreflight(ctx, "op2")
        if (ok) yield* stepConfirmAndResolveRelease(ctx, "op2")
      } else if (seed.op2Mode === "dispatch_restore" && (currentStatus === "Free" || currentStatus === "Dispatched")) {
        const ok = yield* stepDispatchPreflight(ctx, "op2")
        if (ok) {
          yield* stepConfirmDispatch(ctx, "op2")
          yield* stepHistoryRestore(ctx, "op2")
        }
      } else if (currentStatus !== "Blocked") {
        yield* stepOpenBlockDialog(ctx, "op2")
        yield* stepCancelBlockDialog(ctx, "op2")
      }
    }
  }

  return ctx.observations
})

// ---------------------------------------------------------------------------
// Suite 2 Helpers: Real Route / SSR / Hydration / QueryResult -> TLA+ Projection
// ---------------------------------------------------------------------------

type SsrUrlClass =
  | "malformed"
  | "openRedirect"
  | "trailingSlash"
  | "invalidSearch"
  | "canonicalPage"
  | "missingRecord"
  | "catchAllNotFound"

interface SsrTraceState {
  url: SsrUrlClass
  locale: I18n.AppLocale
  redirectHops: number
  outcomeTag: "Pending" | "BadRequest" | "Redirect" | "Page"
  httpStatus: 0 | 200 | 301 | 302 | 400 | 404 | 503
  redirectLocation: "none" | SsrUrlClass
  ssrAsyncTag: "None" | "Success" | "Failure" | "NotApplicable"
  ssrData: "none" | "v1" | "v2" | "missing"
  ssrPrevSuccess: "none" | "v1" | "v2" | "missing"
  serializedState: "None" | "Valid" | "Corrupt"
  bootMode: "None" | "Preloaded" | "UnguardedNegativeControl"
  routeChunkLoaded: boolean
  localeChunkLoaded: boolean
  hydrated: boolean
  bootFinished: boolean
  domAdopted: boolean
  fallbackFlashed: boolean
  hydrationRefetches: 0 | 1
  clientAsyncTag: "Initial" | "Success" | "Failure"
  clientData: "none" | "v1" | "v2" | "missing"
  clientPrevSuccess: "none" | "v1" | "v2" | "missing"
  clientWaiting: boolean
  everHadSuccess: boolean
  refreshCount: number
}

const initSsrTraceState = (url: SsrUrlClass, locale: I18n.AppLocale): SsrTraceState => ({
  url,
  locale,
  redirectHops: 0,
  outcomeTag: "Pending",
  httpStatus: 0,
  redirectLocation: "none",
  ssrAsyncTag: "None",
  ssrData: "none",
  ssrPrevSuccess: "none",
  serializedState: "None",
  bootMode: "None",
  routeChunkLoaded: false,
  localeChunkLoaded: false,
  hydrated: false,
  bootFinished: false,
  domAdopted: false,
  fallbackFlashed: false,
  hydrationRefetches: 0,
  clientAsyncTag: "Initial",
  clientData: "none",
  clientPrevSuccess: "none",
  clientWaiting: false,
  everHadSuccess: false,
  refreshCount: 0
})

const snapshotSsr = (s: SsrTraceState): Record<string, unknown> => ({ ...s })

const assertQueryResultAlignment = <A, E>(
  result: AsyncResult.AsyncResult<A, E>,
  expectedTag: "Initial" | "Ready" | "Failure",
  expectRefreshError: boolean
): void => {
  const projected = QueryResult.read(result)
  expect(projected._tag).toBe(expectedTag)
  if (QueryResult.isReady(projected)) {
    expect(projected.refreshFailure !== undefined).toBe(expectRefreshError)
  }
}

const ssrRoundTrip = Effect.andThen(TestClock.adjust("5 millis"), TestHost.settle)

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe("everystate WASM model checking & real-code trace conformance", () => {
  describe("In-process WASM check() parity", () => {
    it("verifies WarehouseWorkflow, SsrHydrationQuery, and rejects WarehouseWorkflowBuggy", () => {
      const ww = check({
        root: "WarehouseWorkflow",
        modules: { WarehouseWorkflow: WAREHOUSE_TLA },
        config: WAREHOUSE_CFG
      })
      expect(ww.result.status).toBe("ok")
      expect(ww.result.generated).toBe(135_533)
      expect(ww.result.distinct).toBe(31_045)
      expect(ww.result.depth).toBe(23)

      const ssr = check({
        root: "SsrHydrationQuery",
        modules: { SsrHydrationQuery: SSR_TLA },
        config: SSR_CFG
      })
      expect(ssr.result.status).toBe("ok")
      expect(ssr.result.generated).toBe(1240)
      expect(ssr.result.distinct).toBe(654)
      expect(ssr.result.depth).toBe(10)

      const buggy = check({
        root: "WarehouseWorkflow",
        modules: { WarehouseWorkflow: WAREHOUSE_TLA },
        config: WAREHOUSE_BUGGY_CFG
      })
      expect(buggy.result.status).toBe("invariant")
      expect(buggy.result.name).toBe("CartRepresentationInv")
    })
  })

  describe("Suite 1: Real WarehouseConsoleSpec + WarehouseStore -> WarehouseWorkflow.tla", () => {
    it.effect(
      "conforms full real run (optimistic Unblock + conflict retry + SessionExpired replay + 4-step DispatchCartBatch) and matches committed warehouse-real-run.jsonl",
      () =>
        Effect.gen(function* () {
          const ctx = yield* createWarehouseContext("cart-309", "CART-309")

          // op1: Unblock -> Conflict rollback -> Retry -> SessionExpired -> RefreshSession -> Replay under parent span -> Ok
          yield* stepStartUnblock(ctx, "op1")
          expect(ctx.op1.model.flow._tag).toBe("Running")
          yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: true, simulateExpired: false })
          expect(ctx.op1.model.flow._tag).toBe("Failed")
          yield* stepRetryFailedAction(ctx, "op1")
          yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: false, simulateExpired: true })
          expect(ctx.op1.model.sessionPrompt).not.toBeNull()
          yield* stepSessionRefreshCycle(ctx, "op1")
          yield* stepExecuteUnblock(ctx, "op1", { simulateConflict: false, simulateExpired: false })
          expect(ctx.op1.model.flow._tag).toBe("Succeeded")

          // op2: PreflightDispatch -> DispatchDialog -> ConfirmDispatch -> 4-step DispatchCartBatch -> Dispatched (BATCH-0001)
          const preflightOk = yield* stepDispatchPreflight(ctx, "op2")
          expect(preflightOk).toBe(true)
          expect(ctx.op2.model.dispatchModal).not.toBeNull()
          yield* stepConfirmDispatch(ctx, "op2")
          for (const step of DISPATCH_SEQUENCE) {
            const ok = yield* stepDispatchNext(ctx, "op2", step, "Verified dispatch")
            expect(ok).toBe(true)
          }
          const finalCarts = yield* ctx.store.listCarts("en")
          const finalCart = findTrackedCart(finalCarts, "cart-309")
          expect(finalCart.status).toBe("Dispatched")
          expect(finalCart.lastBatchId).toBe("BATCH-0001")

          const res = conform({
            root: "WarehouseWorkflow",
            modules: { WarehouseWorkflow: WAREHOUSE_TLA },
            config: WAREHOUSE_CFG,
            trace: ctx.observations,
            hidden: 0
          })
          expect(res.status).toBe("conforms")
          expect(res.matched).toBe(ctx.observations.length)

          const committed = readFileSync(WAREHOUSE_REAL_TRACE_PATH, "utf8").trimEnd()
          expect(toJsonLines(ctx.observations)).toBe(committed)
        }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect(
      "conforms Release (Preflight -> ConfirmRelease -> Ok) + Block dialog (SchemaForm damage + ResolveBlockOk) and cancel paths",
      () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const ctx = yield* createWarehouseContext("cart-101", "CART-101")

            // op1 releases Free cart-101
            expect(yield* stepReleasePreflight(ctx, "op1")).toBe(true)
            expect(ctx.op1.model.releaseAlert).not.toBeNull()
            expect(yield* stepConfirmAndResolveRelease(ctx, "op1")).toBe(true)

            // op2 opens BlockDialog, validates reason="damage" + note, blocks cart-101
            yield* stepOpenBlockDialog(ctx, "op2")
            expect(ctx.op2.model.blockDialog?.form.values.reason).toBe("damage")
            yield* stepSubmitAndResolveBlock(ctx, "op2")
            const finalCart = findTrackedCart(yield* ctx.store.listCarts("en"), "cart-101")
            expect(finalCart.status).toBe("Blocked")
            expect(finalCart.blockReason).toBe("damage")

            const res = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: ctx.observations,
              hidden: 0
            })
            expect(res.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))

          // Reverse dialog cancel paths: CloseReleaseDialog + CloseDispatchDialog (fresh store)
          yield* Effect.gen(function* () {
            const cancelCtx = yield* createWarehouseContext("cart-101", "CART-101")
            expect(yield* stepReleasePreflight(cancelCtx, "op1")).toBe(true)
            yield* stepCloseReleaseDialog(cancelCtx, "op1")
            expect(yield* stepDispatchPreflight(cancelCtx, "op2")).toBe(true)
            yield* stepCloseDispatchDialog(cancelCtx, "op2")
            const cancelRes = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: cancelCtx.observations,
              hidden: 0
            })
            expect(cancelRes.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))
        })
    )

    it.effect(
      "conforms mid-stream CancelDispatch, HistoryRestore, and mid-stream TOCTOU Block guard + InUse Packstation interleaving",
      () =>
        Effect.gen(function* () {
          // 1. Mid-stream TOCTOU rejection on Blocked cart
          yield* Effect.gen(function* () {
            const ctx = yield* createWarehouseContext("cart-101", "CART-101")
            expect(yield* stepDispatchPreflight(ctx, "op1")).toBe(true)
            yield* stepConfirmDispatch(ctx, "op1")
            expect(yield* stepDispatchNext(ctx, "op1", "validate")).toBe(true)

            // Concurrent op2 blocks cart-101 mid-dispatch -> op1's next dispatchCartStep fails cleanly!
            yield* stepOpenBlockDialog(ctx, "op2")
            yield* stepSubmitAndResolveBlock(ctx, "op2")
            expect(yield* stepDispatchNext(ctx, "op1", "reserve")).toBe(false)
            expect(ctx.op1.model.flow._tag).toBe("Failed")

            const resToctou = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: ctx.observations,
              hidden: 0
            })
            expect(resToctou.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))

          // 2. CancelDispatch + HistoryRestore trace (fresh store)
          yield* Effect.gen(function* () {
            const cancelRestoreCtx = yield* createWarehouseContext("cart-101", "CART-101")
            expect(yield* stepDispatchPreflight(cancelRestoreCtx, "op1")).toBe(true)
            yield* stepConfirmDispatch(cancelRestoreCtx, "op1")
            expect(yield* stepDispatchNext(cancelRestoreCtx, "op1", "validate")).toBe(true)
            yield* stepCancelDispatch(cancelRestoreCtx, "op1")
            expect(yield* stepDispatchPreflight(cancelRestoreCtx, "op2")).toBe(true)
            yield* stepConfirmDispatch(cancelRestoreCtx, "op2")
            yield* stepHistoryRestore(cancelRestoreCtx, "op2")

            const resCancelRestore = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: cancelRestoreCtx.observations,
              hidden: 0
            })
            expect(resCancelRestore.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))

          // 3. External Packstation InUse (WarehouseCartMachine + real WarehouseStore on busy cart-204)
          yield* Effect.gen(function* () {
            const store = yield* WarehouseStore.WarehouseStore
            const busyExit = yield* Effect.exit(
              store.preflightDispatchCart({ cartId: "cart-204", simulateConflict: false, simulateExpired: false })
            )
            expect(extractDomainError(busyExit)?._tag).toBe("ResourceCheckoutConflictError")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))

          const machineInit = WarehouseCartMachine.initialCartMachineState()
          const freeCart = machineInit.carts.find((c) => c.id === "cart-101")
          expect(freeCart?._tag).toBe("Free")
          if (freeCart === undefined) return
          const packInUseCart: WarehouseCartMachine.CartLifecycle = {
            _tag: "InUse",
            id: freeCart.id,
            code: freeCart.code,
            pickCount: freeCart.pickCount,
            valueCents: freeCart.valueCents,
            warningCount: freeCart.warningCount,
            lastBatchId: freeCart.lastBatchId,
            station: "PackB"
          }
          const inUseState: WarehouseCartMachine.CartMachineState = {
            ...machineInit,
            carts: machineInit.carts.map((c) => (c.id === "cart-101" ? packInUseCart : c))
          }
          const [releaseFail] = WarehouseCartMachine.stepCartMachine(inUseState, {
            _tag: "PreflightRelease",
            cartId: "cart-101",
            simulateExpired: false
          })
          expect(releaseFail._tag).toBe("Failure")
          const [dispatchFail] = WarehouseCartMachine.stepCartMachine(inUseState, {
            _tag: "PreflightDispatch",
            cartId: "cart-101",
            simulateConflict: false,
            simulateExpired: false
          })
          expect(dispatchFail._tag).toBe("Failure")
          const packTrace: Array<Observation> = [
            {
              state: {
                cartStatus: "Free",
                cartBlockReason: "none",
                cartStation: "none",
                stationUsed: false
              }
            },
            {
              action: "StartPreflightDispatch",
              params: ["op2"],
              state: { phase: { op1: "None", op2: "PreflightDispatch" }, flowTag: { op1: "Idle", op2: "Running" } }
            },
            {
              action: "StationCheckout",
              state: {
                cartStatus: "InUse",
                cartBlockReason: "none",
                cartStation: "PackB",
                stationUsed: true
              }
            },
            {
              action: "ResolvePreflightDispatchFail",
              params: ["op2"],
              state: { phase: { op1: "None", op2: "None" }, flowTag: { op1: "Idle", op2: "Failed" } }
            },
            {
              action: "StartPreflightRelease",
              params: ["op1"],
              state: { phase: { op1: "PreflightRelease", op2: "None" }, flowTag: { op1: "Running", op2: "Failed" } }
            },
            {
              action: "ResolvePreflightReleaseFail",
              params: ["op1"],
              state: { phase: { op1: "None", op2: "None" }, flowTag: { op1: "Failed", op2: "Failed" } }
            },
            {
              action: "StationFinish",
              state: {
                cartStatus: "Free",
                cartBlockReason: "none",
                cartStation: "none",
                stationUsed: true
              }
            }
          ]
          expect(
            conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: packTrace,
              hidden: 0
            }).status
          ).toBe("conforms")
        })
    )

    it.effect(
      "conforms BlockDialog session-expiry decline (preserving dialog + draft) across both cancel -> error-banner retry and direct resubmit",
      () =>
        Effect.gen(function* () {
          // 1. Decline SessionPrompt -> blockDialog stays mounted -> CancelBlockDialog reveals Failed banner -> RetryLastError succeeds
          yield* Effect.gen(function* () {
            const ctx = yield* createWarehouseContext("cart-101", "CART-101")
            yield* stepOpenBlockDialog(ctx, "op1")
            yield* stepSubmitAndResolveBlock(ctx, "op1", { simulateExpired: true })
            expect(ctx.op1.model.sessionPrompt).not.toBeNull()
            expect(ctx.op1.model.blockDialog).not.toBeNull()

            yield* stepDeclineSessionRefresh(ctx, "op1")
            expect(ctx.op1.model.sessionPrompt).toBeNull()
            expect(ctx.op1.model.blockDialog).not.toBeNull()
            expect(ctx.op1.model.flow._tag).toBe("Failed")

            yield* stepCancelBlockDialog(ctx, "op1")
            expect(ctx.op1.model.blockDialog).toBeNull()
            expect(ctx.op1.model.flow._tag).toBe("Failed")

            yield* stepRetryFailedAction(ctx, "op1")
            const retryExit = yield* Effect.exit(
              ctx.store.blockCart({
                cartId: ctx.storeTracker.trackedCartId,
                reason: "damage",
                note: "Broken caster wheel",
                simulateExpired: false
              })
            )
            expect(Exit.isSuccess(retryExit)).toBe(true)
            if (Exit.isSuccess(retryExit)) {
              const cartsAfter = yield* ctx.store.listCarts("en")
              sendMvu(
                ctx.op1,
                cartsAfter,
                WarehouseState.WarehouseMessage.SucceededBlock({
                  cartCode: retryExit.value.code,
                  reason: "damage"
                })
              )
              ctx.op1.phase = "None"
              resetOpTraces(ctx.op1)
              yield* recordWarehouseObs(ctx, "ResolveBlockOk", "op1")
            }
            expect(ctx.op1.model.flow._tag).toBe("Succeeded")

            const resCancelRetry = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: ctx.observations,
              hidden: 0
            })
            expect(resCancelRetry.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))

          // 2. Decline SessionPrompt -> directly resubmit preserved blockDialog draft -> SucceededBlock
          yield* Effect.gen(function* () {
            const ctx = yield* createWarehouseContext("cart-101", "CART-101")
            yield* stepOpenBlockDialog(ctx, "op2")
            yield* stepSubmitAndResolveBlock(ctx, "op2", { simulateExpired: true })
            yield* stepDeclineSessionRefresh(ctx, "op2")
            expect(ctx.op2.model.blockDialog?.form.values.note).toBe("Broken caster wheel")

            yield* stepSubmitAndResolveBlock(ctx, "op2", { simulateExpired: false })
            expect(ctx.op2.model.blockDialog).toBeNull()
            expect(ctx.op2.model.flow._tag).toBe("Succeeded")

            const resDirectResubmit = conform({
              root: "WarehouseWorkflow",
              modules: { WarehouseWorkflow: WAREHOUSE_TLA },
              config: WAREHOUSE_CFG,
              trace: ctx.observations,
              hidden: 0
            })
            expect(resDirectResubmit.status).toBe("conforms")
          }).pipe(Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer)))
        })
    )

    it.effect("server-only partial logging rejects at hidden: 0 / hidden: 2 and conforms at hidden: 3", () =>
      Effect.gen(function* () {
        const ctx = yield* createWarehouseContext("cart-101", "CART-101")
        // Execute full client+server flows against real WarehouseStore + Story, but record ONLY initial + server commits!
        const serverOnlyTrace: Array<Observation> = [
          {
            state: {
              cartStatus: "Free",
              cartBlockReason: "none",
              cartStation: "none",
              nextBatch: 1,
              cartLastBatch: 0,
              flowTag: { op1: "Idle", op2: "Idle" },
              phase: { op1: "None", op2: "None" }
            }
          }
        ]

        // op1: StartPreflightRelease -> ResolvePreflightReleaseOk -> ConfirmRelease -> ResolveReleaseOk (3 unlogged steps)
        expect(yield* stepReleasePreflight(ctx, "op1")).toBe(true)
        expect(yield* stepConfirmAndResolveRelease(ctx, "op1")).toBe(true)
        const afterRelease = findTrackedCart(yield* ctx.store.listCarts("en"), "cart-101")
        serverOnlyTrace.push({
          action: "ResolveReleaseOk",
          params: ["op1"],
          state: {
            cartStatus: afterRelease.status,
            cartBlockReason: mapBlockReason(afterRelease.blockReason),
            lastCommitPreStatus: "Free"
          }
        })

        // op2: OpenBlockDialog -> SubmitBlock -> ResolveBlockOk (2 unlogged steps)
        yield* stepOpenBlockDialog(ctx, "op2")
        yield* stepSubmitAndResolveBlock(ctx, "op2")
        const afterBlock = findTrackedCart(yield* ctx.store.listCarts("en"), "cart-101")
        serverOnlyTrace.push({
          action: "ResolveBlockOk",
          params: ["op2"],
          state: {
            cartStatus: afterBlock.status,
            cartBlockReason: mapBlockReason(afterBlock.blockReason)
          }
        })

        const strictZero = conform({
          root: "WarehouseWorkflow",
          modules: { WarehouseWorkflow: WAREHOUSE_TLA },
          config: WAREHOUSE_CFG,
          trace: serverOnlyTrace,
          hidden: 0
        })
        expect(strictZero.status).toBe("mismatch")

        const tooSmallHidden = conform({
          root: "WarehouseWorkflow",
          modules: { WarehouseWorkflow: WAREHOUSE_TLA },
          config: WAREHOUSE_CFG,
          trace: serverOnlyTrace,
          hidden: 2
        })
        expect(tooSmallHidden.status).toBe("mismatch")

        const serverOnlyConform = conform({
          root: "WarehouseWorkflow",
          modules: { WarehouseWorkflow: WAREHOUSE_TLA },
          config: WAREHOUSE_CFG,
          trace: serverOnlyTrace,
          hidden: 3
        })
        expect(serverOnlyConform.status).toBe("conforms")
        expect(serverOnlyConform.matched).toBe(serverOnlyTrace.length)
      }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
    )

    it.effect("conforms 40 Arbitrary-sampled multi-operator real WarehouseStore schedules", () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          ScheduleSeedArb,
          (seed) =>
            Effect.gen(function* () {
              const observations = yield* runSampledSchedule(seed).pipe(
                Effect.provide(Layer.fresh(WarehouseStore.WarehouseStore.layer))
              )
              const verdict = conform({
                root: "WarehouseWorkflow",
                modules: { WarehouseWorkflow: WAREHOUSE_TLA },
                config: WAREHOUSE_CFG,
                trace: observations,
                hidden: 0
              })
              expect(verdict.status, JSON.stringify({ seed, failed: verdict.failed, nearest: verdict.nearest })).toBe(
                "conforms"
              )
              return verdict.status === "conforms"
            }),
          { seed: 20261202, runs: 40 }
        )
        expect(result._tag).toBe("Passed")
      })
    )

    it("negative control: rejects illegal unguarded Dispatched transition and flags TOCTOU invariant on buggy cfg", () => {
      // 1. Illegal unguarded transition (reaching Dispatched while Blocked) rejected against WarehouseWorkflow.cfg
      const illegalDispatchTrace: Array<Observation> = [
        {
          state: {
            cartStatus: "Blocked",
            cartBlockReason: "maintenance",
            cartStation: "none",
            nextBatch: 1,
            prevNextBatch: 1,
            cartLastBatch: 0,
            lastCommitPreStatus: "none",
            stationUsed: false
          }
        },
        {
          action: "StartPreflightDispatch",
          params: ["op1"],
          state: {
            cartStatus: "Dispatched",
            cartBlockReason: "damage"
          }
        }
      ]
      const mismatch = conform({
        root: "WarehouseWorkflow",
        modules: { WarehouseWorkflow: WAREHOUSE_TLA },
        config: WAREHOUSE_CFG,
        trace: illegalDispatchTrace,
        hidden: 0
      })
      expect(mismatch.status).toBe("mismatch")
      expect(mismatch.failed).toBeDefined()
      expect(mismatch.failed?.line).toBe(2)
      expect((mismatch.nearest ?? []).length).toBeGreaterThan(0)
      expect((mismatch.enabled ?? []).length).toBeGreaterThan(0)

      // 2. 9-step TOCTOU trace is allowed by WarehouseWorkflowBuggy.cfg semantics and flagged as invariant CartRepresentationInv
      const buggyTrace: Array<Observation> = [
        { state: { cartStatus: "Free", cartBlockReason: "none", cartStation: "none", nextBatch: 1, cartLastBatch: 0 } },
        {
          action: "StartPreflightDispatch",
          params: ["op1"],
          state: { phase: { op1: "PreflightDispatch", op2: "None" } }
        },
        {
          action: "ResolvePreflightDispatchOk",
          params: ["op1"],
          state: { phase: { op1: "DispatchDialog", op2: "None" } }
        },
        { action: "StationCheckout", state: { cartStatus: "InUse", cartStation: "PackB", stationUsed: true } },
        { action: "ConfirmDispatch", params: ["op1"], state: { phase: { op1: "DispatchStream", op2: "None" } } },
        { action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 2, op2: 0 } } },
        { action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 3, op2: 0 } } },
        { action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 4, op2: 0 } } },
        {
          action: "DispatchStep",
          params: ["op1"],
          state: {
            cartStatus: "Dispatched",
            cartStation: "PackB",
            lastCommitPreStatus: "InUse",
            cartLastBatch: 1,
            nextBatch: 2
          }
        }
      ]
      const invariantFail = conform({
        root: "WarehouseWorkflow",
        modules: { WarehouseWorkflow: WAREHOUSE_TLA },
        config: WAREHOUSE_BUGGY_CFG,
        trace: buggyTrace,
        hidden: 0
      })
      expect(invariantFail.status).toBe("invariant")
      expect(invariantFail.name).toBe("CartRepresentationInv")
    })
  })

  describe("Suite 2: Real Route / SSR / Hydration / QueryResult -> SsrHydrationQuery.tla", () => {
    it.effect(
      "conforms full lifecycle (301 redirect -> 200 SSR -> preloaded zero-flash hydration -> refresh failure preserving Ready -> retry recovery) and matches ssr-hydration-real-run.jsonl",
      () =>
        Effect.gen(function* () {
          const state = initSsrTraceState("trailingSlash", "en")
          const observations: Array<Observation> = [{ note: "Init(/status/)", state: snapshotSsr(state) }]

          // 1. Canonical redirect (301 /status/ -> /status) via real Render.renderPageEffect
          const redirectOutcome = yield* Helpers.renderOutcome("/status/")
          expect(redirectOutcome).toEqual({ _tag: "Redirect", status: 301, location: "/status" })
          state.outcomeTag = "Redirect"
          state.httpStatus = 301
          state.redirectLocation = "canonicalPage"
          observations.push({ action: "ResolveRedirect", state: snapshotSsr(state) })

          // 2. FollowRedirect to /status?mode=fail-refresh
          state.url = "canonicalPage"
          state.redirectHops = 1
          state.outcomeTag = "Pending"
          state.httpStatus = 0
          state.redirectLocation = "none"
          observations.push({ action: "FollowRedirect", state: snapshotSsr(state) })

          // 3. Server render 200 + Valid #state + zero-flash hydration via Helpers.ssrAt (shared StatusStore)
          const targetUrl = "/status?mode=fail-refresh"
          const { result } = yield* Helpers.ssrAt(targetUrl)
          expect(result.html).toContain("Revision 1")
          expect(result.html).not.toContain("data-fallback")
          expect(result.root.frames()).toEqual(["page"])
          expect(result.root.fetches()).toEqual([])
          expect(result.misses).toEqual([])

          let queryRes: AsyncResult.AsyncResult<string, string> = AsyncResult.success("Revision 1")
          assertQueryResultAlignment(queryRes, "Ready", false)

          state.outcomeTag = "Page"
          state.httpStatus = 200
          state.ssrAsyncTag = "Success"
          state.ssrData = "v1"
          state.ssrPrevSuccess = "v1"
          state.serializedState = "Valid"
          observations.push({ action: "RenderQuerySuccess", state: snapshotSsr(state) })

          state.bootMode = "Preloaded"
          state.routeChunkLoaded = true
          state.localeChunkLoaded = true
          observations.push({ action: "PreloadChunks", state: snapshotSsr(state) })

          state.bootFinished = true
          state.hydrated = true
          state.domAdopted = true
          state.fallbackFlashed = false
          state.hydrationRefetches = 0
          state.clientAsyncTag = "Success"
          state.clientData = "v1"
          state.clientPrevSuccess = "v1"
          state.everHadSuccess = true
          observations.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(state) })

          // 4. First manual refresh triggers ApiError on /status?mode=fail-refresh, preserving Revision 1 + showing refresh-error banner
          Helpers.click(Helpers.byTestId(result.container, "refresh-button"))
          yield* Helpers.settleFrames
          queryRes = AsyncResult.waitingFrom(Option.some(queryRes))
          assertQueryResultAlignment(queryRes, "Ready", false)

          state.refreshCount = 1
          state.clientWaiting = true
          observations.push({ action: "StartClientRefresh", state: snapshotSsr(state) })

          yield* ssrRoundTrip
          expect(Helpers.text(result.container, '[data-testid="status-revision"]')).toBe("Revision 1")
          expect(Helpers.text(result.container, '[data-testid="refresh-error-message"]')).toContain(
            "Client refresh failed: upstream status timeout"
          )
          expect(result.container.querySelector('[data-testid="query-error"]')).toBeNull()

          queryRes = AsyncResult.fromExitWithPrevious(
            Exit.fail("Client refresh failed: upstream status timeout"),
            Option.some(queryRes)
          )
          assertQueryResultAlignment(queryRes, "Ready", true)

          state.clientAsyncTag = "Failure"
          state.clientData = "none"
          state.clientWaiting = false
          observations.push({ action: "ResolveClientRefreshFail", state: snapshotSsr(state) })

          // 5. Retry refresh recovers to Revision 2 and dismisses refresh-error banner
          Helpers.click(Helpers.byTestId(result.container, "refresh-error-retry"))
          yield* Helpers.settleFrames
          queryRes = AsyncResult.waitingFrom(Option.some(queryRes))

          state.refreshCount = 2
          state.clientWaiting = true
          observations.push({ action: "StartClientRefresh", state: snapshotSsr(state) })

          yield* ssrRoundTrip
          expect(Helpers.text(result.container, '[data-testid="status-revision"]')).toBe("Revision 2")
          expect(result.container.querySelector('[data-testid="refresh-error"]')).toBeNull()

          queryRes = AsyncResult.fromExitWithPrevious(Exit.succeed("Revision 2"), Option.some(queryRes))
          assertQueryResultAlignment(queryRes, "Ready", false)

          state.clientAsyncTag = "Success"
          state.clientData = "v2"
          state.clientPrevSuccess = "v2"
          state.clientWaiting = false
          state.everHadSuccess = true
          observations.push({ action: "ResolveClientRefreshOk", state: snapshotSsr(state) })

          const res = conform({
            root: "SsrHydrationQuery",
            modules: { SsrHydrationQuery: SSR_TLA },
            config: SSR_CFG,
            trace: observations,
            hidden: 0
          })
          expect(res.status).toBe("conforms")
          expect(res.matched).toBe(observations.length)

          const committed = readFileSync(SSR_REAL_TRACE_PATH, "utf8").trimEnd()
          expect(toJsonLines(observations)).toBe(committed)
        }).pipe(Effect.provide(Helpers.appAt("/status?mode=fail-refresh")))
    )

    it.layer(Helpers.browserEnv, { buildPerTest: true })(
      "route variants, 503 recovery, and negative controls",
      (it) => {
        it.effect(
          "conforms 302 invalid-search redirect, 400 malformed/open-redirect, 404 missing/catch-all (EN & DE), and 503 SSR failure -> CSR recovery",
          () =>
            Effect.gen(function* () {
              // A. 302 invalid search redirect (/products?q=a&q=b -> /products) + DE hydration
              const redirOutcome = yield* Helpers.renderOutcome("/products?q=a&q=b")
              expect(redirOutcome).toEqual({ _tag: "Redirect", status: 302, location: "/products" })
              const productsDe = yield* Helpers.hydrateFromServer("/products", { locale: "de" })
              expect(productsDe.fallbacksSeen()).toEqual([])
              yield* productsDe.close
              const s302 = initSsrTraceState("invalidSearch", "de")
              const t302: Array<Observation> = [{ state: snapshotSsr(s302) }]
              s302.outcomeTag = "Redirect"
              s302.httpStatus = 302
              s302.redirectLocation = "canonicalPage"
              t302.push({ action: "ResolveRedirect", state: snapshotSsr(s302) })
              s302.url = "canonicalPage"
              s302.redirectHops = 1
              s302.outcomeTag = "Pending"
              s302.httpStatus = 0
              s302.redirectLocation = "none"
              t302.push({ action: "FollowRedirect", state: snapshotSsr(s302) })
              s302.outcomeTag = "Page"
              s302.httpStatus = 200
              s302.ssrAsyncTag = "Success"
              s302.ssrData = "v1"
              s302.ssrPrevSuccess = "v1"
              s302.serializedState = "Valid"
              t302.push({ action: "RenderQuerySuccess", state: snapshotSsr(s302) })
              expect(
                conform({
                  root: "SsrHydrationQuery",
                  modules: { SsrHydrationQuery: SSR_TLA },
                  config: SSR_CFG,
                  trace: t302
                }).status
              ).toBe("conforms")

              // B. 400 malformed percent-escape & open-redirect rejection
              const badPercent = yield* Helpers.renderOutcome("/%E0%A4%A")
              expect(badPercent).toEqual({ _tag: "BadRequest", status: 400 })
              expect(Option.isNone(Routes.AppRoute.resolve("/%E0%A4%A"))).toBe(true)
              expect(Render.isSafeRelativeLocation("//evil.example/path")).toBe(false)

              const sMalformed = initSsrTraceState("malformed", "en")
              const sOpenRedirect = initSsrTraceState("openRedirect", "de")
              for (const badState of [sMalformed, sOpenRedirect]) {
                const trace: Array<Observation> = [{ state: snapshotSsr(badState) }]
                badState.outcomeTag = "BadRequest"
                badState.httpStatus = 400
                trace.push({ action: "ResolveBadRequest", state: snapshotSsr(badState) })
                expect(
                  conform({
                    root: "SsrHydrationQuery",
                    modules: { SsrHydrationQuery: SSR_TLA },
                    config: SSR_CFG,
                    trace
                  }).status
                ).toBe("conforms")
              }

              // C. 404 missing record (/products/999) + 404 catch-all (/definitely/not/here) across EN & DE
              const missingServer = yield* Helpers.serverRender("/products/999", { locale: "en" })
              expect(missingServer.status).toBe(404)
              const missingBrowser = yield* Helpers.hydrateFromServer("/products/999", { locale: "en" })
              expect(missingBrowser.fallbacksSeen()).toEqual([])
              expect((yield* Helpers.portCounts).getProduct).toBe(0)
              yield* missingBrowser.close

              const sMissing = initSsrTraceState("missingRecord", "en")
              const tMissing: Array<Observation> = [{ state: snapshotSsr(sMissing) }]
              sMissing.outcomeTag = "Page"
              sMissing.httpStatus = 404
              sMissing.ssrAsyncTag = "Success"
              sMissing.ssrData = "missing"
              sMissing.ssrPrevSuccess = "missing"
              sMissing.serializedState = "Valid"
              tMissing.push({ action: "RenderQuerySuccess", state: snapshotSsr(sMissing) })
              sMissing.bootMode = "Preloaded"
              sMissing.routeChunkLoaded = true
              sMissing.localeChunkLoaded = true
              tMissing.push({ action: "PreloadChunks", state: snapshotSsr(sMissing) })
              sMissing.bootFinished = true
              sMissing.hydrated = true
              sMissing.domAdopted = true
              sMissing.clientAsyncTag = "Success"
              sMissing.clientData = "missing"
              sMissing.clientPrevSuccess = "missing"
              sMissing.everHadSuccess = true
              tMissing.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(sMissing) })
              expect(
                conform({
                  root: "SsrHydrationQuery",
                  modules: { SsrHydrationQuery: SSR_TLA },
                  config: SSR_CFG,
                  trace: tMissing
                }).status
              ).toBe("conforms")

              const catchAllServer = yield* Helpers.serverRender("/definitely/not/here", { locale: "de" })
              expect(catchAllServer.status).toBe(404)
              const sCatchAll = initSsrTraceState("catchAllNotFound", "de")
              const tCatchAll: Array<Observation> = [{ state: snapshotSsr(sCatchAll) }]
              sCatchAll.outcomeTag = "Page"
              sCatchAll.httpStatus = 404
              sCatchAll.ssrAsyncTag = "NotApplicable"
              sCatchAll.serializedState = "Valid"
              tCatchAll.push({ action: "RenderStaticNotFound", state: snapshotSsr(sCatchAll) })
              sCatchAll.bootMode = "Preloaded"
              sCatchAll.routeChunkLoaded = true
              sCatchAll.localeChunkLoaded = true
              tCatchAll.push({ action: "PreloadChunks", state: snapshotSsr(sCatchAll) })
              sCatchAll.bootFinished = true
              sCatchAll.hydrated = true
              sCatchAll.domAdopted = true
              tCatchAll.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(sCatchAll) })
              expect(
                conform({
                  root: "SsrHydrationQuery",
                  modules: { SsrHydrationQuery: SSR_TLA },
                  config: SSR_CFG,
                  trace: tCatchAll
                }).status
              ).toBe("conforms")

              // D. 503 initial SSR failure (/status?mode=fail-ssr-recover) -> hydrated ErrorPanel -> browser retry recovery
              const fail503Server = yield* Helpers.serverRender("/status?mode=fail-ssr-recover", { locale: "en" })
              expect(fail503Server.status).toBe(503)
              const fail503Browser = yield* Helpers.hydrateCapturing("/status?mode=fail-ssr-recover", (c) =>
                c.querySelector('[data-testid="query-error"]')
              )
              expect(fail503Browser.before).not.toBeNull()
              expect(fail503Browser.fallbacksSeen()).toEqual([])
              assertQueryResultAlignment(AsyncResult.fail("503"), "Failure", false)

              const s503 = initSsrTraceState("canonicalPage", "en")
              const t503: Array<Observation> = [{ state: snapshotSsr(s503) }]
              s503.outcomeTag = "Page"
              s503.httpStatus = 503
              s503.ssrAsyncTag = "Failure"
              s503.serializedState = "Valid"
              t503.push({ action: "RenderQueryFailure", state: snapshotSsr(s503) })
              s503.bootMode = "Preloaded"
              s503.routeChunkLoaded = true
              s503.localeChunkLoaded = true
              t503.push({ action: "PreloadChunks", state: snapshotSsr(s503) })
              s503.bootFinished = true
              s503.hydrated = true
              s503.domAdopted = true
              s503.clientAsyncTag = "Failure"
              t503.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(s503) })

              Helpers.click(Helpers.byTestId(fail503Browser.container, "query-error-retry"))
              yield* Helpers.settleFrames
              s503.refreshCount = 1
              s503.clientWaiting = true
              t503.push({ action: "StartClientRefresh", state: snapshotSsr(s503) })

              yield* ssrRoundTrip
              expect(Helpers.text(fail503Browser.container, '[data-testid="status-revision"]')).toBe("Revision 1")
              expect(fail503Browser.container.querySelector('[data-testid="query-error"]')).toBeNull()
              assertQueryResultAlignment(AsyncResult.success("Revision 1"), "Ready", false)
              yield* fail503Browser.close

              s503.clientAsyncTag = "Success"
              s503.clientData = "v1"
              s503.clientPrevSuccess = "v1"
              s503.clientWaiting = false
              s503.everHadSuccess = true
              t503.push({ action: "ResolveClientRefreshOk", state: snapshotSsr(s503) })

              expect(
                conform({
                  root: "SsrHydrationQuery",
                  modules: { SsrHydrationQuery: SSR_TLA },
                  config: SSR_CFG,
                  trace: t503
                }).status
              ).toBe("conforms")
            })
        )

        it("negative controls: rejects fallback flash under Preloaded and dropped previousSuccess after refresh failure", () => {
          // 1. Mutated fallback flash under bootMode = "Preloaded" + serializedState = "Valid"
          const sFlash = initSsrTraceState("canonicalPage", "en")
          const flashTrace: Array<Observation> = [{ state: snapshotSsr(sFlash) }]
          sFlash.outcomeTag = "Page"
          sFlash.httpStatus = 200
          sFlash.ssrAsyncTag = "Success"
          sFlash.ssrData = "v1"
          sFlash.ssrPrevSuccess = "v1"
          sFlash.serializedState = "Valid"
          flashTrace.push({ action: "RenderQuerySuccess", state: snapshotSsr(sFlash) })
          sFlash.bootMode = "Preloaded"
          sFlash.routeChunkLoaded = true
          sFlash.localeChunkLoaded = true
          flashTrace.push({ action: "PreloadChunks", state: snapshotSsr(sFlash) })
          sFlash.bootFinished = true
          sFlash.hydrated = true
          sFlash.domAdopted = true
          sFlash.fallbackFlashed = true // Illegal flash mutation
          flashTrace.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(sFlash) })

          const flashResult = conform({
            root: "SsrHydrationQuery",
            modules: { SsrHydrationQuery: SSR_TLA },
            config: SSR_CFG,
            trace: flashTrace
          })
          expect(flashResult.status).toBe("mismatch")
          expect(flashResult.failed?.line).toBe(4)

          // 2. Dropped previousSuccess ("none" instead of "v1") after StartClientRefresh failure
          const sDrop = initSsrTraceState("canonicalPage", "en")
          const dropTrace: Array<Observation> = [{ state: snapshotSsr(sDrop) }]
          sDrop.outcomeTag = "Page"
          sDrop.httpStatus = 200
          sDrop.ssrAsyncTag = "Success"
          sDrop.ssrData = "v1"
          sDrop.ssrPrevSuccess = "v1"
          sDrop.serializedState = "Valid"
          dropTrace.push({ action: "RenderQuerySuccess", state: snapshotSsr(sDrop) })
          sDrop.bootMode = "Preloaded"
          sDrop.routeChunkLoaded = true
          sDrop.localeChunkLoaded = true
          dropTrace.push({ action: "PreloadChunks", state: snapshotSsr(sDrop) })
          sDrop.bootFinished = true
          sDrop.hydrated = true
          sDrop.domAdopted = true
          sDrop.clientAsyncTag = "Success"
          sDrop.clientData = "v1"
          sDrop.clientPrevSuccess = "v1"
          sDrop.everHadSuccess = true
          dropTrace.push({ action: "HydrateOrMountPreloaded", state: snapshotSsr(sDrop) })
          sDrop.refreshCount = 1
          sDrop.clientWaiting = true
          dropTrace.push({ action: "StartClientRefresh", state: snapshotSsr(sDrop) })
          sDrop.clientAsyncTag = "Failure"
          sDrop.clientData = "none"
          sDrop.clientPrevSuccess = "none" // Illegal drop of previousSuccess
          sDrop.clientWaiting = false
          dropTrace.push({ action: "ResolveClientRefreshFail", state: snapshotSsr(sDrop) })

          const dropResult = conform({
            root: "SsrHydrationQuery",
            modules: { SsrHydrationQuery: SSR_TLA },
            config: SSR_CFG,
            trace: dropTrace
          })
          expect(dropResult.status).toBe("mismatch")
          expect(dropResult.failed?.line).toBe(6)
        })
      }
    )
  })
})
