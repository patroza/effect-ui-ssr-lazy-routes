import { ToastProvider } from "@effect/ui-kit"
import { Story } from "@effect/ui/testing"
import { beforeAll, describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as I18n from "../src/i18n/I18n.ts"
import * as JsonString from "../src/lib/jsonString.ts"
import * as ApiError from "../src/rpc/domain/ApiError.ts"
import * as WarehouseCommands from "../src/warehouse/commands/WarehouseCommands.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"
import * as WarehouseState from "../src/warehouse/WarehouseState.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"

// ---------------------------------------------------------------------------
// Generic Bounded Breadth-First State-Space Explorer
// ---------------------------------------------------------------------------

interface Counterexample<State, Action> {
  readonly kind: "state" | "transition"
  readonly reason: string
  readonly state: State
  readonly trace: ReadonlyArray<Action>
}

interface ExplorationResult<State, Action> {
  readonly visitedStates: number
  readonly transitionsExplored: number
  readonly maxDepthReached: number
  readonly exhaustedWithinBound: boolean
  readonly counterexample: Counterexample<State, Action> | null
}

interface ExploreConfig<State, Action> {
  readonly initialStates: ReadonlyArray<State>
  readonly actions: (state: State) => ReadonlyArray<Action>
  readonly step: (state: State, action: Action) => State
  readonly canonicalize: (state: State) => string
  readonly stateInvariant: (state: State) => string | null
  readonly transitionInvariant?: (prev: State, action: Action, next: State) => string | null
  readonly maxDepth?: number | undefined
  readonly maxStates?: number | undefined
}

const exploreStateSpace = <State, Action>(config: ExploreConfig<State, Action>): ExplorationResult<State, Action> => {
  const maxDepth = config.maxDepth ?? 32
  const maxStates = config.maxStates ?? 50_000
  const visited = new Set<string>()

  interface QueueNode {
    readonly state: State
    readonly depth: number
    readonly trace: ReadonlyArray<Action>
  }

  const queue: Array<QueueNode> = []
  let head = 0
  let transitionsExplored = 0
  let maxDepthReached = 0
  let exhaustedWithinBound = true

  for (const init of config.initialStates) {
    const key = config.canonicalize(init)
    if (visited.has(key)) continue
    const violation = config.stateInvariant(init)
    if (violation !== null) {
      return {
        visitedStates: visited.size + 1,
        transitionsExplored: 0,
        maxDepthReached: 0,
        exhaustedWithinBound: false,
        counterexample: { kind: "state", reason: violation, state: init, trace: [] }
      }
    }
    visited.add(key)
    queue.push({ state: init, depth: 0, trace: [] })
  }

  while (head < queue.length) {
    const node = queue[head]
    head++
    if (node === undefined) break
    if (node.depth > maxDepthReached) maxDepthReached = node.depth
    if (node.depth >= maxDepth) {
      if (config.actions(node.state).length > 0) exhaustedWithinBound = false
      continue
    }

    for (const action of config.actions(node.state)) {
      transitionsExplored++
      const next = config.step(node.state, action)
      const nextTrace = [...node.trace, action]
      const transitionViolation = config.transitionInvariant?.(node.state, action, next) ?? null
      if (transitionViolation !== null) {
        return {
          visitedStates: visited.size,
          transitionsExplored,
          maxDepthReached,
          exhaustedWithinBound: false,
          counterexample: { kind: "transition", reason: transitionViolation, state: next, trace: nextTrace }
        }
      }
      const stateViolation = config.stateInvariant(next)
      if (stateViolation !== null) {
        return {
          visitedStates: visited.size,
          transitionsExplored,
          maxDepthReached,
          exhaustedWithinBound: false,
          counterexample: { kind: "state", reason: stateViolation, state: next, trace: nextTrace }
        }
      }
      const key = config.canonicalize(next)
      if (!visited.has(key)) {
        if (visited.size >= maxStates) {
          exhaustedWithinBound = false
          continue
        }
        visited.add(key)
        queue.push({ state: next, depth: node.depth + 1, trace: nextTrace })
      }
    }
  }

  return {
    visitedStates: visited.size,
    transitionsExplored,
    maxDepthReached,
    exhaustedWithinBound,
    counterexample: null
  }
}

// ---------------------------------------------------------------------------
// Module-scoped Schemas & Codecs (hoisted per local/no-inline-schema-compile)
// ---------------------------------------------------------------------------

const TestIntentSchema = Schema.TaggedStruct("Dispatch", { cartId: Schema.String })
const TestDraftSchema = Schema.Struct({ note: Schema.String })
const TestProgressSchema = Schema.Struct({ step: Schema.Finite })
const TestResultSchema = Schema.Struct({ batchId: Schema.String })
const TestErrorSchema = Schema.Struct({ code: Schema.String })

type TestIntent = typeof TestIntentSchema.Type
type TestDraft = typeof TestDraftSchema.Type
type TestProgress = typeof TestProgressSchema.Type
type TestResult = typeof TestResultSchema.Type
type TestError = typeof TestErrorSchema.Type

const StandardFlow = CommandFlow.makeCommandFlow({
  intent: TestIntentSchema,
  draft: TestDraftSchema,
  progress: TestProgressSchema,
  result: TestResultSchema,
  error: TestErrorSchema
})

const PreservedPromptFlow = CommandFlow.makeCommandFlow({
  intent: TestIntentSchema,
  draft: TestDraftSchema,
  progress: TestProgressSchema,
  result: TestResultSchema,
  error: TestErrorSchema,
  preservePromptOnRestore: true
})

const StandardFlowJson = JsonString.jsonString(StandardFlow.State)
const encodeStandardFlow = Schema.encodeSync(StandardFlowJson)
const decodeStandardFlow = Schema.decodeSync(StandardFlowJson)
const isStandardFlowState = Schema.is(StandardFlow.State)

const PreservedFlowJson = JsonString.jsonString(PreservedPromptFlow.State)
const encodePreservedFlow = Schema.encodeSync(PreservedFlowJson)
const decodePreservedFlow = Schema.decodeSync(PreservedFlowJson)
const isPreservedFlowState = Schema.is(PreservedPromptFlow.State)

const WarehouseModelJson = JsonString.jsonString(WarehouseState.WarehouseConsoleSpec.model)
const encodeWarehouseModel = Schema.encodeSync(WarehouseModelJson)
const decodeWarehouseModel = Schema.decodeSync(WarehouseModelJson)
const isWarehouseModel = Schema.is(WarehouseState.WarehouseConsoleSpec.model)

const WarehouseHarness = WarehouseState.WarehouseConsoleSpec.make({
  init: WarehouseState.initWarehouseModel,
  update: WarehouseState.updateWarehouseModel,
  view: (h) => h.div
})

// ---------------------------------------------------------------------------
// CommandFlow Bounded State-Space Exploration
// ---------------------------------------------------------------------------

type FlowState = CommandFlow.CommandFlowState<TestIntent, TestDraft, TestProgress, TestResult, TestError>

type FlowAction =
  | { readonly _tag: "OpenPrompt"; readonly intent: TestIntent; readonly draft: TestDraft }
  | { readonly _tag: "UpdateDraft"; readonly draft: TestDraft }
  | { readonly _tag: "CancelPrompt" }
  | { readonly _tag: "Start"; readonly intent: TestIntent; readonly progress: TestProgress | null }
  | { readonly _tag: "StartFromPrompt"; readonly progress: TestProgress | null }
  | { readonly _tag: "Progressed"; readonly progress: TestProgress }
  | { readonly _tag: "Succeeded"; readonly intent: TestIntent; readonly result: TestResult }
  | {
      readonly _tag: "Failed"
      readonly intent: TestIntent
      readonly error: TestError
      readonly draft?: TestDraft | null | undefined
    }
  | { readonly _tag: "CancelRunning" }
  | { readonly _tag: "Dismiss" }
  | { readonly _tag: "Restore" }

const INTENTS: ReadonlyArray<TestIntent> = [
  { _tag: "Dispatch", cartId: "c1" },
  { _tag: "Dispatch", cartId: "c2" }
]
const DRAFTS: ReadonlyArray<TestDraft> = [{ note: "d1" }, { note: "d2" }]
const PROGRESSES: ReadonlyArray<TestProgress> = [{ step: 1 }, { step: 2 }]
const RESULTS: ReadonlyArray<TestResult> = [{ batchId: "BATCH-0001" }]
const ERRORS: ReadonlyArray<TestError> = [{ code: "E1" }, { code: "E2" }]

const MAX_FLOW_ATTEMPT = 2

const flowActionsFor = (state: FlowState): ReadonlyArray<FlowAction> => {
  const canIncrementAttempt = (state._tag !== "Running" && state._tag !== "Failed") || state.attempt < MAX_FLOW_ATTEMPT
  const actions: Array<FlowAction> = [
    ...INTENTS.map((intent): FlowAction => ({ _tag: "OpenPrompt", intent, draft: DRAFTS[0] ?? { note: "d1" } })),
    ...DRAFTS.map((draft): FlowAction => ({ _tag: "UpdateDraft", draft })),
    { _tag: "CancelPrompt" },
    ...(canIncrementAttempt
      ? INTENTS.flatMap((intent): ReadonlyArray<FlowAction> => [
          { _tag: "Start", intent, progress: null },
          { _tag: "Start", intent, progress: PROGRESSES[0] ?? { step: 1 } }
        ])
      : []),
    { _tag: "StartFromPrompt", progress: null },
    { _tag: "StartFromPrompt", progress: PROGRESSES[0] ?? { step: 1 } },
    ...PROGRESSES.map((progress): FlowAction => ({ _tag: "Progressed", progress })),
    ...INTENTS.flatMap((intent) => RESULTS.map((result): FlowAction => ({ _tag: "Succeeded", intent, result }))),
    ...INTENTS.flatMap((intent) =>
      ERRORS.flatMap((error): ReadonlyArray<FlowAction> => [
        { _tag: "Failed", intent, error },
        { _tag: "Failed", intent, error, draft: DRAFTS[1] ?? { note: "d2" } }
      ])
    ),
    { _tag: "CancelRunning" },
    { _tag: "Dismiss" },
    { _tag: "Restore" }
  ]
  return actions
}

const applyFlowAction = (
  flow: typeof StandardFlow | typeof PreservedPromptFlow,
  state: FlowState,
  action: FlowAction
): FlowState => {
  switch (action._tag) {
    case "OpenPrompt":
      return flow.openPrompt(action.intent, action.draft)
    case "UpdateDraft":
      return flow.updateDraft(state, () => action.draft)
    case "CancelPrompt":
      return flow.cancelPrompt(state)
    case "Start":
      return flow.start(state, action.intent, action.progress)
    case "StartFromPrompt":
      return flow.startFromPrompt(state, action.progress)
    case "Progressed":
      return flow.progressed(state, action.progress)
    case "Succeeded":
      return flow.succeeded(action.intent, action.result)
    case "Failed":
      return flow.failed(state, {
        intent: action.intent,
        error: action.error,
        ...(action.draft === undefined ? {} : { draft: action.draft })
      })
    case "CancelRunning":
      return flow.cancelRunning(state)
    case "Dismiss":
      return flow.dismiss()
    case "Restore":
      return flow.restore(state)
  }
}

const checkFlowSpace = (
  flow: typeof StandardFlow | typeof PreservedPromptFlow,
  options: {
    readonly preservePromptOnRestore: boolean
    readonly encode: (state: FlowState) => string
    readonly decode: (json: string) => FlowState
    readonly isState: (u: unknown) => boolean
  }
) =>
  exploreStateSpace<FlowState, FlowAction>({
    initialStates: [flow.idle],
    actions: flowActionsFor,
    step: (state, action) => applyFlowAction(flow, state, action),
    canonicalize: options.encode,
    stateInvariant: (state) => {
      if (!options.isState(state)) return "State failed Schema.is"
      const encoded = options.encode(state)
      if (options.encode(options.decode(encoded)) !== encoded) return "JSON round-trip mismatch"
      const restored = flow.restore(state)
      if (flow.isRunning(restored)) return "restore(state) remained Running"
      if (options.encode(flow.restore(restored)) !== options.encode(restored)) return "restore is not idempotent"
      if (options.preservePromptOnRestore) {
        if (state._tag === "Prompting" && options.encode(restored) !== encoded) {
          return "preservePromptOnRestore=true dropped Prompting state"
        }
      } else if (flow.isPrompting(restored)) {
        return "preservePromptOnRestore=false kept Prompting state"
      }
      if (
        (state._tag === "Running" || state._tag === "Failed") &&
        (!Number.isInteger(state.attempt) || state.attempt < 1)
      ) {
        return `Invalid attempt count ${String(state.attempt)}`
      }
      return null
    },
    transitionInvariant: (prev, action, next) => {
      if (action._tag === "Start" && (prev._tag === "Running" || prev._tag === "Failed")) {
        if (next._tag !== "Running" || next.attempt !== prev.attempt + 1) {
          return "Start did not increment attempt monotonically"
        }
      }
      if (action._tag === "Failed" && action.draft === undefined && prev._tag === "Prompting") {
        if (next._tag !== "Failed" || JSON.stringify(next.draft) !== JSON.stringify(prev.draft)) {
          return "Failed from Prompting dropped draft"
        }
      }
      if (
        (action._tag === "UpdateDraft" || action._tag === "CancelPrompt" || action._tag === "StartFromPrompt") &&
        prev._tag !== "Prompting" &&
        options.encode(next) !== options.encode(prev)
      ) {
        return `${action._tag} mutated non-Prompting state`
      }
      if (
        (action._tag === "Progressed" || action._tag === "CancelRunning") &&
        prev._tag !== "Running" &&
        options.encode(next) !== options.encode(prev)
      ) {
        return `${action._tag} mutated non-Running state`
      }
      return null
    },
    maxDepth: 16,
    maxStates: 20_000
  })

// ---------------------------------------------------------------------------
// WarehouseConsoleSpec Bounded State-Space Exploration via Story
// ---------------------------------------------------------------------------

const firstSampleCart: Warehouse.WarehouseCart = {
  id: "cart-101",
  code: "CART-101",
  station: null,
  status: "Free",
  pickCount: 6,
  valueCents: 14_500,
  warningCount: 0,
  blockReason: null,
  blockNote: null,
  lastBatchId: null
}

const sampleCarts: ReadonlyArray<Warehouse.WarehouseCart> = [
  firstSampleCart,
  {
    id: "cart-102",
    code: "CART-102",
    station: null,
    status: "Free",
    pickCount: 4,
    valueCents: 8_900,
    warningCount: 2,
    blockReason: null,
    blockNote: null,
    lastBatchId: null
  }
]

const stubSpan = {
  traceId: "11111111111111111111111111111111",
  spanId: "2222222222222222",
  sampled: true
} as const

const preflightReleaseClean: Warehouse.PreflightReleaseResult = {
  cartId: "cart-101",
  cartCode: "CART-101",
  pickCount: 6
}

const preflightDispatchClean: Warehouse.PreflightDispatchResult = {
  cartId: "cart-101",
  cartCode: "CART-101",
  pickCount: 6,
  valueCents: 14_500,
  warningCount: 0
}

const preflightDispatchWarned: Warehouse.PreflightDispatchResult = {
  cartId: "cart-102",
  cartCode: "CART-102",
  pickCount: 4,
  valueCents: 8_900,
  warningCount: 2
}

const sessionExpiredError = new Warehouse.SessionExpiredError({ action: "dispatchCart" })
const conflictError = new Warehouse.ResourceCheckoutConflictError({
  reason: "spot-has-cart",
  resourceType: "packing-station",
  resourceName: "Bay-A2"
})
const blockValidationError = new ApiError.ApiError({ message: "Notes required" })

type WarehouseExplorerAction =
  | { readonly _tag: "Msg"; readonly msg: WarehouseState.WarehouseMsg }
  | { readonly _tag: "Restore" }

const msgAction = (msg: WarehouseState.WarehouseMsg): WarehouseExplorerAction => ({ _tag: "Msg", msg })

const warehouseActionsFor = (model: WarehouseState.WarehouseModel): ReadonlyArray<WarehouseExplorerAction> => {
  const actions: Array<WarehouseExplorerAction> = [{ _tag: "Restore" }]
  const flowAttempt = model.flow._tag === "Running" || model.flow._tag === "Failed" ? model.flow.attempt : 0

  // Always allow close/refresh/submit guards to test state-guard invariants
  if (model.sessionPrompt !== null) {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseSessionPrompt()),
      msgAction(WarehouseState.WarehouseMessage.ConfirmedSessionRefresh()),
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseBlockDialog()),
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseReleaseAlert()),
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseDispatchModal())
    )
    if (model.sessionPrompt.refreshing) {
      actions.push(
        msgAction(WarehouseState.WarehouseMessage.SucceededSessionRefresh({ span: stubSpan })),
        msgAction(WarehouseState.WarehouseMessage.FailedSessionRefresh({ error: blockValidationError }))
      )
    }
    return actions
  }

  if (model.blockDialog !== null) {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseBlockDialog()),
      msgAction(WarehouseState.WarehouseMessage.ChangedBlockReason({ reason: "damage" })),
      msgAction(WarehouseState.WarehouseMessage.ChangedBlockNote({ note: "Bent wheel" })),
      msgAction(WarehouseState.WarehouseMessage.BlurredBlockField({ path: "note" })),
      msgAction(WarehouseState.WarehouseMessage.SubmittedBlockForm())
    )
    if (model.blockDialog.submitting) {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.SucceededBlock({
            cartCode: model.blockDialog.cartCode,
            reason: model.blockDialog.form.values.reason
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: {
              _tag: "RetryBlock",
              cartId: model.blockDialog.cartId,
              cartCode: model.blockDialog.cartCode,
              reason: model.blockDialog.form.values.reason,
              note: model.blockDialog.form.values.note
            },
            intent: { _tag: "Block", cartId: model.blockDialog.cartId, cartCode: model.blockDialog.cartCode },
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: true
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: {
              _tag: "RetryBlock",
              cartId: model.blockDialog.cartId,
              cartCode: model.blockDialog.cartCode,
              reason: model.blockDialog.form.values.reason,
              note: model.blockDialog.form.values.note
            },
            intent: { _tag: "Block", cartId: model.blockDialog.cartId, cartCode: model.blockDialog.cartCode },
            error: blockValidationError,
            span: stubSpan,
            fromBlockDialog: true
          })
        )
      )
    }
    return actions
  }

  if (model.releaseAlert !== null) {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseReleaseAlert()),
      msgAction(WarehouseState.WarehouseMessage.ConfirmedReleaseCart())
    )
    if (model.releaseAlert.submitting) {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.SucceededRelease({
            cartCode: model.releaseAlert.preflight.cartCode,
            clearedPicks: model.releaseAlert.preflight.pickCount
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryRelease", preflight: model.releaseAlert.preflight },
            intent: {
              _tag: "Release",
              cartId: model.releaseAlert.preflight.cartId,
              cartCode: model.releaseAlert.preflight.cartCode
            },
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: false
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryRelease", preflight: model.releaseAlert.preflight },
            intent: {
              _tag: "Release",
              cartId: model.releaseAlert.preflight.cartId,
              cartCode: model.releaseAlert.preflight.cartCode
            },
            error: conflictError,
            span: stubSpan,
            fromBlockDialog: false
          })
        )
      )
    }
    return actions
  }

  if (model.dispatchModal !== null) {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.RequestedCloseDispatchModal()),
      msgAction(WarehouseState.WarehouseMessage.ChangedDispatchAuditNote({ note: "Verified OK" })),
      msgAction(WarehouseState.WarehouseMessage.ConfirmedDispatchCart())
    )
    return actions
  }

  if (model.preparing !== null) {
    if (model.preparing.action === "release") {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.SucceededPreflightRelease({
            preflight: preflightReleaseClean,
            span: stubSpan
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryPreflightRelease", cartId: "cart-101", cartCode: "CART-101" },
            intent: { _tag: "Release", cartId: "cart-101", cartCode: "CART-101" },
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: false
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryPreflightRelease", cartId: "cart-101", cartCode: "CART-101" },
            intent: { _tag: "Release", cartId: "cart-101", cartCode: "CART-101" },
            error: conflictError,
            span: stubSpan,
            fromBlockDialog: false
          })
        )
      )
    } else {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.SucceededPreflightDispatch({
            preflight: preflightDispatchClean,
            span: stubSpan
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.SucceededPreflightDispatch({
            preflight: preflightDispatchWarned,
            span: stubSpan
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryPreflightDispatch", cartId: "cart-101", cartCode: "CART-101" },
            intent: { _tag: "Dispatch", cartId: "cart-101", cartCode: "CART-101" },
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: false
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryPreflightDispatch", cartId: "cart-101", cartCode: "CART-101" },
            intent: { _tag: "Dispatch", cartId: "cart-101", cartCode: "CART-101" },
            error: conflictError,
            span: stubSpan,
            fromBlockDialog: false
          })
        )
      )
    }
    return actions
  }

  if (model.flow._tag === "Running") {
    if (model.flow.intent._tag === "Dispatch") {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.ProgressedDispatch({
            cartId: model.flow.intent.cartId,
            cartCode: model.flow.intent.cartCode,
            step: "reserve",
            completed: 2,
            total: 4,
            batchId: null
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.ProgressedDispatch({
            cartId: model.flow.intent.cartId,
            cartCode: model.flow.intent.cartCode,
            step: "erp",
            completed: 4,
            total: 4,
            batchId: "BATCH-0001"
          })
        ),
        msgAction(WarehouseState.WarehouseMessage.ClickedCancelDispatch({ cartId: model.flow.intent.cartId })),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryDispatchStream", preflight: preflightDispatchClean, auditNote: "" },
            intent: model.flow.intent,
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: false
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: { _tag: "RetryDispatchStream", preflight: preflightDispatchClean, auditNote: "" },
            intent: model.flow.intent,
            error: conflictError,
            span: stubSpan,
            fromBlockDialog: false
          })
        )
      )
    } else if (model.flow.intent._tag === "Unblock") {
      actions.push(
        msgAction(
          WarehouseState.WarehouseMessage.SucceededUnblock({
            cartId: model.flow.intent.cartId,
            cartCode: model.flow.intent.cartCode
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: {
              _tag: "RetryUnblock",
              cartId: model.flow.intent.cartId,
              cartCode: model.flow.intent.cartCode
            },
            intent: model.flow.intent,
            error: conflictError,
            span: stubSpan,
            fromBlockDialog: false
          })
        ),
        msgAction(
          WarehouseState.WarehouseMessage.FailedAction({
            retry: {
              _tag: "RetryUnblock",
              cartId: model.flow.intent.cartId,
              cartCode: model.flow.intent.cartCode
            },
            intent: model.flow.intent,
            error: sessionExpiredError,
            span: stubSpan,
            fromBlockDialog: false
          })
        )
      )
    }
    return actions
  }

  // Idle / Succeeded / Failed with no active modal or pending command
  if (model.flow._tag === "Idle" && model.lastRetry === null) {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.ToggledSimSessionExpired()),
      msgAction(WarehouseState.WarehouseMessage.ToggledOptInToasts()),
      msgAction(WarehouseState.WarehouseMessage.ClickedUnblock({ cartId: "cart-101", cartCode: "CART-101" })),
      msgAction(WarehouseState.WarehouseMessage.ClickedOpenBlockDialog({ cartId: "cart-101", cartCode: "CART-101" })),
      msgAction(WarehouseState.WarehouseMessage.ClickedReleaseCart({ cartId: "cart-101", cartCode: "CART-101" })),
      msgAction(WarehouseState.WarehouseMessage.ClickedDispatchCart({ cartId: "cart-101", cartCode: "CART-101" }))
    )
  }

  if (model.flow._tag === "Succeeded" || model.flow._tag === "Failed") {
    actions.push(
      msgAction(WarehouseState.WarehouseMessage.ClickedDismissBanner()),
      msgAction(
        WarehouseState.WarehouseMessage.ProgressedDispatch({
          cartId: "cart-101",
          cartCode: "CART-101",
          step: "erp",
          completed: 4,
          total: 4,
          batchId: "BATCH-9999"
        })
      )
    )
  }
  if (model.lastRetry !== null && flowAttempt < 2) {
    actions.push(msgAction(WarehouseState.WarehouseMessage.ClickedRetryLastError()))
  }

  return actions
}

const stepWarehouseViaStory = (
  model: WarehouseState.WarehouseModel,
  action: WarehouseExplorerAction
): WarehouseState.WarehouseModel => {
  if (action._tag === "Restore") {
    const restoreFn = WarehouseState.WarehouseConsoleSpec.restore
    return typeof restoreFn === "function" ? restoreFn(model, {}) : model
  }
  return Story.start(WarehouseHarness, {})
    .given(model, { carts: sampleCarts }, [[I18n.I18nProvider, I18n.configForLocale("en")]])
    .send(action.msg).model
}

const checkWarehouseStateInvariant = (model: WarehouseState.WarehouseModel): string | null => {
  if (!isWarehouseModel(model)) return "Model failed WarehouseModelSchema.is"
  const encoded = encodeWarehouseModel(model)
  if (encodeWarehouseModel(decodeWarehouseModel(encoded)) !== encoded) return "WarehouseModel JSON round-trip failed"

  const activeOwners =
    Number(model.blockDialog !== null) + Number(model.releaseAlert !== null) + Number(model.dispatchModal !== null)
  if (activeOwners > 1) {
    return `Multiple primary dialogs active simultaneously (${activeOwners})`
  }

  // Matches exact open predicates in src/warehouse/components/WarehouseDialogs.ts
  const openDialogCount =
    Number(model.blockDialog !== null && model.sessionPrompt === null) +
    Number(model.releaseAlert !== null && model.sessionPrompt === null) +
    Number(
      model.dispatchModal !== null && model.dispatchModal.preflight.warningCount === 0 && model.sessionPrompt === null
    ) +
    Number(
      model.dispatchModal !== null && model.dispatchModal.preflight.warningCount > 0 && model.sessionPrompt === null
    ) +
    Number(model.sessionPrompt !== null)
  if (openDialogCount > 1) {
    return `Modal exclusivity violated: ${openDialogCount} popups open at once`
  }

  const restoreFn = WarehouseState.WarehouseConsoleSpec.restore
  if (typeof restoreFn !== "function") return "WarehouseConsoleSpec.restore missing"
  const restored = restoreFn(model, {})
  if (restored.preparing !== null) return "restore did not clear preparing"
  if (restored.flow._tag === "Running") return "restore left flow in Running"
  if (restored.blockDialog?.submitting === true) return "restore left blockDialog.submitting=true"
  if (restored.releaseAlert?.submitting === true) return "restore left releaseAlert.submitting=true"
  if (restored.sessionPrompt?.refreshing === true) return "restore left sessionPrompt.refreshing=true"
  if (encodeWarehouseModel(restoreFn(restored, {})) !== encodeWarehouseModel(restored)) {
    return "WarehouseConsoleSpec.restore is not idempotent"
  }
  return null
}

const checkWarehouseTransitionInvariant = (
  prev: WarehouseState.WarehouseModel,
  action: WarehouseExplorerAction,
  next: WarehouseState.WarehouseModel
): string | null => {
  if (action._tag !== "Msg") return null
  if (
    action.msg._tag === "RequestedCloseBlockDialog" &&
    prev.blockDialog?.submitting === true &&
    encodeWarehouseModel(next) !== encodeWarehouseModel(prev)
  ) {
    return "RequestedCloseBlockDialog modified model while submitting=true"
  }
  if (
    action.msg._tag === "RequestedCloseReleaseAlert" &&
    prev.releaseAlert?.submitting === true &&
    encodeWarehouseModel(next) !== encodeWarehouseModel(prev)
  ) {
    return "RequestedCloseReleaseAlert modified model while submitting=true"
  }
  if (
    (action.msg._tag === "RequestedCloseBlockDialog" ||
      action.msg._tag === "RequestedCloseReleaseAlert" ||
      action.msg._tag === "RequestedCloseDispatchModal") &&
    prev.sessionPrompt !== null &&
    encodeWarehouseModel(next) !== encodeWarehouseModel(prev)
  ) {
    return `${action.msg._tag} modified model while sessionPrompt is active`
  }
  if (
    action.msg._tag === "ProgressedDispatch" &&
    (prev.flow._tag !== "Running" ||
      prev.flow.intent._tag !== "Dispatch" ||
      prev.flow.intent.cartId !== action.msg.cartId) &&
    encodeWarehouseModel(next) !== encodeWarehouseModel(prev)
  ) {
    return "Late ProgressedDispatch modified model outside matching running dispatch"
  }
  if (
    (action.msg._tag === "RequestedCloseSessionPrompt" || action.msg._tag === "ConfirmedSessionRefresh") &&
    prev.sessionPrompt?.refreshing === true &&
    encodeWarehouseModel(next) !== encodeWarehouseModel(prev)
  ) {
    return `${action.msg._tag} modified model while refreshing=true`
  }
  return null
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe("Formal Bounded State-Space Exploration (BFS + @effect/ui Story)", () => {
  beforeAll(() =>
    Effect.promise(async () => {
      await I18n.preloadLocale("en")
      await I18n.preloadLocale("de")
    })
  )

  it("finds minimal-depth shortest counterexample traces via BFS (negative control)", () => {
    type Action = "step" | "shortcut" | "bad"
    const result = exploreStateSpace<number, Action>({
      initialStates: [0],
      actions: (n) => (n === 0 ? ["step", "shortcut"] : n === 1 ? ["step"] : n === 2 ? ["bad"] : []),
      step: (n, action) => {
        if (n === 0 && action === "step") return 1
        if (n === 0 && action === "shortcut") return 2
        if (n === 1 && action === "step") return 2
        if (n === 2 && action === "bad") return 99
        return n
      },
      canonicalize: (n) => String(n),
      stateInvariant: (n) => (n === 99 ? "Reached forbidden state 99" : null)
    })

    expect(result.counterexample).toEqual({
      kind: "state",
      reason: "Reached forbidden state 99",
      state: 99,
      // BFS discovers length-2 trace ["shortcut", "bad"] rather than length-3 ["step", "step", "bad"]
      trace: ["shortcut", "bad"]
    })
  })

  it("exhaustively explores CommandFlow state space (standard & preservePromptOnRestore)", () => {
    const standard = checkFlowSpace(StandardFlow, {
      preservePromptOnRestore: false,
      encode: encodeStandardFlow,
      decode: decodeStandardFlow,
      isState: isStandardFlowState
    })
    expect(standard.counterexample).toBeNull()
    expect(standard.exhaustedWithinBound).toBe(true)
    expect(standard.visitedStates).toBe(39)
    expect(standard.transitionsExplored).toBe(958)
    expect(standard.maxDepthReached).toBe(3)

    const preserved = checkFlowSpace(PreservedPromptFlow, {
      preservePromptOnRestore: true,
      encode: encodePreservedFlow,
      decode: decodePreservedFlow,
      isState: isPreservedFlowState
    })
    expect(preserved.counterexample).toBeNull()
    expect(preserved.exhaustedWithinBound).toBe(true)
    expect(preserved.visitedStates).toBe(39)
    expect(preserved.transitionsExplored).toBe(958)
    expect(preserved.maxDepthReached).toBe(3)
  })

  it("exhaustively explores WarehouseConsoleSpec via Story across modals, session pauses, retries, and restore", () => {
    const initialModel = Story.start(WarehouseHarness, {}).model
    const explored = exploreStateSpace<WarehouseState.WarehouseModel, WarehouseExplorerAction>({
      initialStates: [initialModel],
      actions: warehouseActionsFor,
      step: stepWarehouseViaStory,
      canonicalize: encodeWarehouseModel,
      stateInvariant: checkWarehouseStateInvariant,
      transitionInvariant: checkWarehouseTransitionInvariant,
      maxDepth: 20,
      maxStates: 25_000
    })

    expect(explored.counterexample).toBeNull()
    expect(explored.exhaustedWithinBound).toBe(true)
    expect(explored.visitedStates).toBe(1126)
    expect(explored.transitionsExplored).toBe(6662)
    expect(explored.maxDepthReached).toBe(12)
  })

  it.effect(
    "verifies Story streaming dispatch, Command.interrupt cancel, toast sends, and session-expired draft replay",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(WarehouseHarness, {})
        s.given((m) => m, { carts: sampleCarts }, [
          [I18n.I18nProvider, I18n.configForLocale("en")],
          [ToastProvider, {}]
        ])
          .send(WarehouseState.WarehouseMessage.ToggledOptInToasts())
          .send(WarehouseState.WarehouseMessage.ClickedDispatchCart({ cartId: "cart-101", cartCode: "CART-101" }))
          .expectExact(WarehouseCommands.PreflightDispatchCart)
          .check((record) => {
            expect(record.pending[0]?.command.args).toEqual({
              cartId: "cart-101",
              simulateConflict: false,
              simulateExpired: false
            })
          })
          .resolve(WarehouseCommands.PreflightDispatchCart, preflightDispatchClean)
          .send(WarehouseState.WarehouseMessage.ConfirmedDispatchCart())
          .sent(ToastProvider, {
            _tag: "RequestedAdd",
            toast: {
              id: "warehouse-dispatch-cart-101",
              title: "Dispatching CART-101…",
              type: "loading"
            }
          })
          .expectExact(WarehouseCommands.DispatchCartBatch)
          .check((record) => {
            expect(record.pending[0]?.command.args).toEqual({
              cartId: "cart-101",
              auditNote: "",
              simulateExpired: false
            })
          })
          .next(WarehouseCommands.DispatchCartBatch, { step: "validate", completed: 1, total: 4, batchId: null })
          .send(WarehouseState.WarehouseMessage.ClickedCancelDispatch({ cartId: "cart-101" }))
          .sent(ToastProvider, { _tag: "RequestedClose", id: "warehouse-dispatch-cart-101" })
          .expectNone()

        expect(s.interrupted).toHaveLength(1)
        expect(s.model.flow._tag).toBe("Succeeded")

        // Session expiry during BlockCart preserves draft note across RefreshSession -> automatic replay
        s.send(WarehouseState.WarehouseMessage.ToggledSimSessionExpired())
          .send(WarehouseState.WarehouseMessage.ClickedOpenBlockDialog({ cartId: "cart-101", cartCode: "CART-101" }))
          .send(WarehouseState.WarehouseMessage.ChangedBlockReason({ reason: "damage" }))
          .send(WarehouseState.WarehouseMessage.ChangedBlockNote({ note: "Bent handle" }))
          .send(WarehouseState.WarehouseMessage.SubmittedBlockForm())
          .expectExact(WarehouseCommands.BlockCart)
          .check((record) => {
            expect(record.pending[0]?.command.args).toEqual({
              cartId: "cart-101",
              reason: "damage",
              note: "Bent handle",
              simulateExpired: true
            })
          })
          .fail(WarehouseCommands.BlockCart, new Warehouse.SessionExpiredError({ action: "blockCart" }))

        expect(s.model.sessionPrompt).not.toBeNull()
        expect(s.model.blockDialog?.submitting).toBe(false)

        s.send(WarehouseState.WarehouseMessage.ConfirmedSessionRefresh())
          .expectExact(WarehouseCommands.RefreshSession)
          .resolve(WarehouseCommands.RefreshSession, { renewed: true })
          .expectExact(WarehouseCommands.BlockCart)
          .check((record) => {
            expect(record.pending[0]?.command.args).toEqual({
              cartId: "cart-101",
              reason: "damage",
              note: "Bent handle",
              simulateExpired: false
            })
          })
          .resolve(WarehouseCommands.BlockCart, {
            ...firstSampleCart,
            status: "Blocked",
            blockReason: "damage",
            blockNote: "Bent handle"
          })
          .sent(ToastProvider, {
            _tag: "RequestedAdd",
            toast: {
              id: "block-cart-101",
              title: "Warehouse action completed",
              type: "success",
              description: "Cart CART-101 blocked (Hardware / wheel damage).",
              timeout: 4000
            }
          })
          .expectNone()

        expect(s.model.blockDialog).toBeNull()
        expect(s.model.sessionPrompt).toBeNull()
        expect(s.model.flow._tag).toBe("Succeeded")
      })
  )

  it("maintains Story replay determinism across independent component cursors", () => {
    const runScript = () => {
      const s = Story.start(WarehouseHarness, {})
      return s
        .given((m) => m, { carts: sampleCarts }, [
          [I18n.I18nProvider, I18n.configForLocale("de")],
          [ToastProvider, {}]
        ])
        .send(WarehouseState.WarehouseMessage.ToggledOptInToasts())
        .send(WarehouseState.WarehouseMessage.ClickedReleaseCart({ cartId: "cart-101", cartCode: "CART-101" }))
        .resolve(WarehouseCommands.PreflightReleaseCart, preflightReleaseClean)
        .send(WarehouseState.WarehouseMessage.ConfirmedReleaseCart())
        .resolve(WarehouseCommands.ReleaseCart, {
          cart: {
            ...(sampleCarts[0] ?? {
              id: "cart-101",
              code: "CART-101",
              station: null,
              status: "Free",
              pickCount: 0,
              valueCents: 0,
              warningCount: 0,
              blockReason: null,
              blockNote: null,
              lastBatchId: null
            }),
            pickCount: 0,
            valueCents: 0
          },
          clearedPicks: 6
        })
    }

    const first = runScript()
    const second = runScript()
    expect(encodeWarehouseModel(first.model)).toBe(encodeWarehouseModel(second.model))
    expect(first.current.sent).toEqual(second.current.sent)
    expect(first.pending).toEqual(second.pending)
  })
})
