import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ToastProvider } from "@effect/ui-kit"
import { Effect, Schema } from "effect"
import type * as SchemaForm from "../form/SchemaForm.ts"
import * as I18n from "../i18n/I18n.ts"
import * as CommandFlow from "../workflow/CommandFlow.ts"
import * as WarehouseCommands from "./commands/WarehouseCommands.ts"
import * as Warehouse from "./domain/Warehouse.ts"
import * as GetWarehouseCarts from "./queries/GetWarehouseCarts.ts"

const BlockDraftSchema = Warehouse.getBlockCartSchemaForm("en").State

export const PendingRetryAction = Schema.Union([
  Schema.TaggedStruct("RetryUnblock", {
    cartId: Schema.String,
    cartCode: Schema.String
  }),
  Schema.TaggedStruct("RetryBlock", {
    cartId: Schema.String,
    cartCode: Schema.String,
    reason: Warehouse.BlockReason,
    note: Schema.String
  }),
  Schema.TaggedStruct("RetryPreflightRelease", {
    cartId: Schema.String,
    cartCode: Schema.String
  }),
  Schema.TaggedStruct("RetryRelease", {
    preflight: Warehouse.PreflightReleaseResult,
    draft: Schema.String
  }),
  Schema.TaggedStruct("RetryPreflightDispatch", {
    cartId: Schema.String,
    cartCode: Schema.String
  }),
  Schema.TaggedStruct("RetryDispatchStream", {
    preflight: Warehouse.PreflightDispatchResult,
    draft: Schema.String
  })
])
export type PendingRetryAction = typeof PendingRetryAction.Type

export const WorkflowIntent = Schema.Union([
  Schema.TaggedStruct("Unblock", { cartId: Schema.String, cartCode: Schema.String }),
  Schema.TaggedStruct("Block", { cartId: Schema.String, cartCode: Schema.String }),
  Schema.TaggedStruct("Release", { cartId: Schema.String, cartCode: Schema.String }),
  Schema.TaggedStruct("Dispatch", { cartId: Schema.String, cartCode: Schema.String })
])
export type WorkflowIntent = typeof WorkflowIntent.Type

const WorkflowSuccess = Schema.Struct({
  message: Schema.String
})

const WarehouseFlow = CommandFlow.makeCommandFlow({
  intent: WorkflowIntent,
  draft: Schema.Null,
  progress: Schema.Null,
  result: WorkflowSuccess,
  error: Warehouse.WarehouseDomainError
})

const BlockDialogState = Schema.Struct({
  cartId: Schema.String,
  cartCode: Schema.String,
  form: BlockDraftSchema,
  submitting: Schema.Boolean,
  failure: Schema.NullOr(Warehouse.WarehouseDomainError)
})

const ActiveReleaseState = Schema.Struct({
  runId: Schema.Finite,
  cartId: Schema.String,
  cartCode: Schema.String,
  phase: Schema.Literals(["preflighting", "confirming", "executing"]),
  resume: Schema.NullOr(
    Schema.Struct({
      preflight: Warehouse.PreflightReleaseResult,
      draft: Schema.String
    })
  )
})

const ActiveDispatchState = Schema.Struct({
  runId: Schema.Finite,
  cartId: Schema.String,
  cartCode: Schema.String,
  phase: Schema.Literals(["preflighting", "confirming", "executing"]),
  resume: Schema.NullOr(
    Schema.Struct({
      preflight: Warehouse.PreflightDispatchResult,
      draft: Schema.String
    })
  )
})

const SessionPromptState = Schema.Struct({
  pending: PendingRetryAction,
  refreshing: Schema.Boolean
})

const WarehouseModelSchema = Schema.Struct({
  simSessionExpired: Schema.Boolean,
  simCheckoutConflict: Schema.Boolean,
  toastsEnabled: Schema.Boolean,
  nextRunId: Schema.Finite,
  blockDialog: Schema.NullOr(BlockDialogState),
  activeRelease: Schema.NullOr(ActiveReleaseState),
  activeDispatch: Schema.NullOr(ActiveDispatchState),
  sessionPrompt: Schema.NullOr(SessionPromptState),
  lastRetry: Schema.NullOr(PendingRetryAction),
  flow: WarehouseFlow.State
})
export type WarehouseModel = typeof WarehouseModelSchema.Type

export const WarehouseMessage = UiSchema.TaggedEnum({
  ToggledSimSessionExpired: {},
  ToggledSimCheckoutConflict: {},
  ToggledOptInToasts: {},
  ClickedRefreshCarts: {},
  ClickedUnblock: { cartId: Schema.String, cartCode: Schema.String },
  SucceededUnblock: { cartId: Schema.String, cartCode: Schema.String },
  ClickedOpenBlockDialog: { cartId: Schema.String, cartCode: Schema.String },
  ChangedBlockReason: { reason: Warehouse.BlockReason },
  ChangedBlockNote: { note: Schema.String },
  BlurredBlockField: { path: Warehouse.BlockCartFieldPath },
  RequestedCloseBlockDialog: {},
  SubmittedBlockForm: {},
  SucceededBlock: { cartCode: Schema.String, reason: Warehouse.BlockReason },
  ClickedReleaseCart: { cartId: Schema.String, cartCode: Schema.String },
  ReleasePreflightReady: {},
  ReleaseStarted: {},
  ReleaseCompleted: { cartId: Schema.String, cartCode: Schema.String, clearedPicks: Schema.Finite },
  ReleaseFailed: {
    cartId: Schema.String,
    cartCode: Schema.String,
    phase: Schema.Literals(["preflight", "execute"]),
    error: Warehouse.WarehouseDomainError,
    preflight: Schema.NullOr(Warehouse.PreflightReleaseResult),
    draft: Schema.NullOr(Schema.String)
  },
  ReleaseCancelled: {},
  ClickedDispatchCart: { cartId: Schema.String, cartCode: Schema.String },
  DispatchPreflightReady: {},
  DispatchStarted: { cartId: Schema.String, cartCode: Schema.String },
  DispatchCompleted: { cartId: Schema.String, cartCode: Schema.String, batchId: Schema.String },
  DispatchFailed: {
    cartId: Schema.String,
    cartCode: Schema.String,
    phase: Schema.Literals(["preflight", "execute"]),
    error: Warehouse.WarehouseDomainError,
    preflight: Schema.NullOr(Warehouse.PreflightDispatchResult),
    draft: Schema.NullOr(Schema.String)
  },
  DispatchCancelled: {
    cartId: Schema.String,
    cartCode: Schema.String,
    phase: Schema.Literals(["confirming", "executing"])
  },
  FailedAction: {
    retry: PendingRetryAction,
    intent: WorkflowIntent,
    error: Warehouse.WarehouseDomainError,
    fromBlockDialog: Schema.Boolean
  },
  ClickedRetryLastError: {},
  ClickedDismissBanner: {},
  RequestedCloseSessionPrompt: {},
  ConfirmedSessionRefresh: {},
  SucceededSessionRefresh: {},
  FailedSessionRefresh: { error: Warehouse.WarehouseDomainError }
})
export type WarehouseMsg = typeof WarehouseMessage.Type

const RefreshCarts = Command.make("warehouse/RefreshCarts", { args: {} }, () =>
  GetWarehouseCarts.GetWarehouseCarts.invalidate({}).pipe(Effect.as(Component.noop))
)

const dispatchToastId = (cartId: string): string => `warehouse-dispatch-${cartId}`

const intentOfAction = (action: PendingRetryAction): WorkflowIntent => {
  switch (action._tag) {
    case "RetryUnblock":
      return { _tag: "Unblock", cartId: action.cartId, cartCode: action.cartCode }
    case "RetryBlock":
      return { _tag: "Block", cartId: action.cartId, cartCode: action.cartCode }
    case "RetryPreflightRelease":
      return { _tag: "Release", cartId: action.cartId, cartCode: action.cartCode }
    case "RetryRelease":
      return { _tag: "Release", cartId: action.preflight.cartId, cartCode: action.preflight.cartCode }
    case "RetryPreflightDispatch":
      return { _tag: "Dispatch", cartId: action.cartId, cartCode: action.cartCode }
    case "RetryDispatchStream":
      return { _tag: "Dispatch", cartId: action.preflight.cartId, cartCode: action.preflight.cartCode }
  }
}

export const WarehouseConsoleSpec = Html.component({
  name: "WarehouseConsole",
  model: WarehouseModelSchema,
  message: WarehouseMessage,
  reads: {
    i18n: I18n.I18nProvider,
    toastProvider: { owner: ToastProvider, optional: true }
  },
  queries: {
    carts: { query: GetWarehouseCarts.GetWarehouseCarts, args: () => ({}) }
  },
  restore: (model) => ({
    ...model,
    activeRelease: null,
    activeDispatch: null,
    flow: WarehouseFlow.restore(model.flow),
    blockDialog: model.blockDialog === null ? null : { ...model.blockDialog, submitting: false },
    sessionPrompt: model.sessionPrompt === null ? null : { ...model.sessionPrompt, refreshing: false }
  })
})

export const initWarehouseModel = WarehouseConsoleSpec.init(() => ({
  simSessionExpired: false,
  simCheckoutConflict: false,
  toastsEnabled: false,
  nextRunId: 1,
  blockDialog: null,
  activeRelease: null,
  activeDispatch: null,
  sessionPrompt: null,
  lastRetry: null,
  flow: WarehouseFlow.idle
}))

export const updateWarehouseModel = WarehouseConsoleSpec.update(($, message) => {
  const { locale } = $.reads.i18n
  const { t } = I18n.translatorFor(locale)
  const blockForm = Warehouse.getBlockCartSchemaForm(locale)

  const sendToast = (
    step: ReturnType<typeof $.set>,
    id: string,
    title: string,
    type: "loading" | "success" | "error",
    options?: {
      readonly updateExisting?: boolean
      readonly description?: string | undefined
      readonly timeout?: number | undefined
    }
  ) => {
    if (!$.model.toastsEnabled) return step
    if (options?.updateExisting === true) {
      return step.send(ToastProvider, {
        _tag: "RequestedUpdate",
        id,
        title,
        type,
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(options.timeout === undefined ? {} : { timeout: options.timeout })
      })
    }
    return step.send(ToastProvider, {
      _tag: "RequestedAdd",
      toast: {
        id,
        title,
        type,
        ...(options?.description === undefined ? {} : { description: options.description }),
        ...(options?.timeout === undefined ? {} : { timeout: options.timeout })
      }
    })
  }

  const updateBlockDialog = (updater: (dialog: typeof BlockDialogState.Type) => typeof BlockDialogState.Type) =>
    $.model.blockDialog === null ? $.model : $.evolve({ blockDialog: updater($.model.blockDialog) })

  const handleFailure = (params: {
    readonly retry: PendingRetryAction
    readonly intent: WorkflowIntent
    readonly error: Warehouse.WarehouseDomainError
    readonly fromBlockDialog: boolean
    readonly clearRelease?: boolean
    readonly clearDispatch?: boolean
    readonly wasDispatchExecuting?: boolean
  }) => {
    const { retry, intent, error, fromBlockDialog } = params
    const clearWorkflows = {
      ...(params.clearRelease === true ? { activeRelease: null } : {}),
      ...(params.clearDispatch === true ? { activeDispatch: null } : {})
    }

    if (error._tag === "SessionExpiredError") {
      const paused = $.evolve({
        ...clearWorkflows,
        blockDialog: $.model.blockDialog === null ? null : { ...$.model.blockDialog, submitting: false },
        flow: WarehouseFlow.idle,
        sessionPrompt: {
          pending: retry,
          refreshing: false
        }
      })
      return params.wasDispatchExecuting === true && $.model.toastsEnabled
        ? paused.send(ToastProvider, { _tag: "RequestedClose", id: dispatchToastId(intent.cartId) })
        : paused
    }

    const description = Warehouse.describeWarehouseFailure(t, error)
    if (fromBlockDialog && $.model.blockDialog !== null) {
      return sendToast(
        $.evolve({
          blockDialog: {
            ...$.model.blockDialog,
            submitting: false,
            failure: error
          }
        }),
        `action-error-${intent.cartId}`,
        t("warehouse.toastActionError"),
        "error",
        { description, timeout: 4000 }
      )
    }

    const nextFlow = WarehouseFlow.failed($.model.flow, { intent, error })
    const nextStep = $.evolve({
      ...clearWorkflows,
      flow: nextFlow,
      lastRetry: retry
    })

    if (params.wasDispatchExecuting === true) {
      return sendToast(
        nextStep,
        dispatchToastId(intent.cartId),
        t("warehouse.toastDispatchError", { cartCode: intent.cartCode }),
        "error",
        { updateExisting: true, description, timeout: 4000 }
      )
    }
    if (intent._tag === "Dispatch") {
      return sendToast(
        nextStep,
        dispatchToastId(intent.cartId),
        t("warehouse.toastDispatchError", { cartCode: intent.cartCode }),
        "error",
        { description, timeout: 4000 }
      )
    }
    return sendToast(nextStep, `action-error-${intent.cartId}`, t("warehouse.toastActionError"), "error", {
      description,
      timeout: 4000
    })
  }

  const startPendingAction = (
    action: PendingRetryAction,
    overrides?: {
      readonly simulateExpired?: boolean
      readonly clearSessionPrompt?: boolean
      readonly blockFormSubmitted?: SchemaForm.FormState<Warehouse.BlockCartFormValues>
    }
  ) => {
    const model = $.model
    const intent = intentOfAction(action)
    const simulateExpired = overrides?.simulateExpired ?? model.simSessionExpired
    const extraEvolve = overrides?.clearSessionPrompt === true ? { sessionPrompt: null } : {}

    switch (action._tag) {
      case "RetryUnblock":
        return $.evolve({
          ...extraEvolve,
          lastRetry: action,
          flow: WarehouseFlow.start(model.flow, intent, null)
        }).run(
          WarehouseCommands.UnblockCart.make({
            cartId: action.cartId,
            simulateConflict: model.simCheckoutConflict,
            simulateExpired
          }).pipe(
            Command.afterRefetch("2 seconds"),
            Command.match({
              onSuccess: (value) => WarehouseMessage.SucceededUnblock({ cartId: value.id, cartCode: value.code }),
              onFailure: (error) =>
                WarehouseMessage.FailedAction({ retry: action, intent, error, fromBlockDialog: false })
            })
          )
        )

      case "RetryBlock": {
        const blockDialog =
          model.blockDialog === null
            ? null
            : {
                ...model.blockDialog,
                ...(overrides?.blockFormSubmitted === undefined ? {} : { form: overrides.blockFormSubmitted }),
                submitting: true,
                failure: null
              }
        return $.evolve({
          ...extraEvolve,
          blockDialog,
          lastRetry: action,
          flow: blockDialog === null ? WarehouseFlow.start(model.flow, intent, null) : model.flow
        }).run(
          WarehouseCommands.BlockCart.make({
            cartId: action.cartId,
            reason: action.reason,
            note: action.note,
            simulateExpired
          }).pipe(
            Command.match({
              onSuccess: (value) => WarehouseMessage.SucceededBlock({ cartCode: value.code, reason: action.reason }),
              onFailure: (error) =>
                WarehouseMessage.FailedAction({ retry: action, intent, error, fromBlockDialog: true })
            })
          )
        )
      }

      case "RetryPreflightRelease":
        return $.evolve({
          ...extraEvolve,
          nextRunId: model.nextRunId + 1,
          activeRelease: {
            runId: model.nextRunId,
            cartId: action.cartId,
            cartCode: action.cartCode,
            phase: "preflighting",
            resume: null
          },
          lastRetry: action,
          flow: WarehouseFlow.idle
        })

      case "RetryRelease":
        return $.evolve({
          ...extraEvolve,
          nextRunId: model.nextRunId + 1,
          activeRelease: {
            runId: model.nextRunId,
            cartId: action.preflight.cartId,
            cartCode: action.preflight.cartCode,
            phase: "executing",
            resume: { preflight: action.preflight, draft: action.draft }
          },
          lastRetry: action,
          flow: WarehouseFlow.idle
        })

      case "RetryPreflightDispatch":
        return $.evolve({
          ...extraEvolve,
          nextRunId: model.nextRunId + 1,
          activeDispatch: {
            runId: model.nextRunId,
            cartId: action.cartId,
            cartCode: action.cartCode,
            phase: "preflighting",
            resume: null
          },
          lastRetry: action,
          flow: WarehouseFlow.idle
        })

      case "RetryDispatchStream":
        return $.evolve({
          ...extraEvolve,
          nextRunId: model.nextRunId + 1,
          activeDispatch: {
            runId: model.nextRunId,
            cartId: action.preflight.cartId,
            cartCode: action.preflight.cartCode,
            phase: "executing",
            resume: { preflight: action.preflight, draft: action.draft }
          },
          lastRetry: action,
          flow: WarehouseFlow.idle
        })
    }
  }

  return WarehouseMessage.match(message, {
    ToggledSimSessionExpired: () => $.evolve({ simSessionExpired: !$.model.simSessionExpired }),
    ToggledSimCheckoutConflict: () => $.evolve({ simCheckoutConflict: !$.model.simCheckoutConflict }),
    ToggledOptInToasts: () => $.evolve({ toastsEnabled: !$.model.toastsEnabled }),
    ClickedRefreshCarts: () => $.run(RefreshCarts.make()),

    ClickedUnblock: ({ cartId, cartCode }) => startPendingAction({ _tag: "RetryUnblock", cartId, cartCode }),

    SucceededUnblock: ({ cartId, cartCode }) => {
      const description = t("warehouse.successUnblock", { cartCode })
      const nextFlow = WarehouseFlow.succeeded({ _tag: "Unblock", cartId, cartCode }, { message: description })
      return sendToast(
        $.evolve({ flow: nextFlow, lastRetry: null }),
        `unblock-${cartId}`,
        t("warehouse.toastActionSuccess"),
        "success",
        { description, timeout: 4000 }
      )
    },

    ClickedOpenBlockDialog: ({ cartId, cartCode }) =>
      $.evolve({
        blockDialog: {
          cartId,
          cartCode,
          form: blockForm.init(Warehouse.defaultBlockCartFormValues),
          submitting: false,
          failure: null
        }
      }),

    ChangedBlockReason: ({ reason }) =>
      updateBlockDialog((dialog) => ({
        ...dialog,
        form: blockForm.update(dialog.form, "reason", (v) => ({ ...v, reason })),
        failure: null
      })),

    ChangedBlockNote: ({ note }) =>
      updateBlockDialog((dialog) => ({
        ...dialog,
        form: blockForm.update(dialog.form, "note", (v) => ({ ...v, note })),
        failure: null
      })),

    BlurredBlockField: ({ path }) =>
      updateBlockDialog((dialog) => ({
        ...dialog,
        form: blockForm.blur(dialog.form, path)
      })),

    RequestedCloseBlockDialog: () =>
      $.model.blockDialog?.submitting === true ? $.model : $.evolve({ blockDialog: null }),

    SubmittedBlockForm: () => {
      const dialog = $.model.blockDialog
      if (dialog === null || dialog.submitting) return $.model
      const submitted = blockForm.submit(dialog.form)
      const derived = blockForm.derive(submitted)
      if (derived.decoded._tag === "None") {
        return $.evolve({ blockDialog: { ...dialog, form: submitted } })
      }
      return startPendingAction(
        {
          _tag: "RetryBlock",
          cartId: dialog.cartId,
          cartCode: dialog.cartCode,
          reason: derived.decoded.value.reason,
          note: derived.decoded.value.note
        },
        { blockFormSubmitted: submitted }
      )
    },

    SucceededBlock: ({ cartCode, reason }) => {
      const cartId = $.model.blockDialog?.cartId ?? "cart"
      const reasonLabel = Warehouse.blockReasonLabel(t, reason)
      const description = t("warehouse.successBlock", { cartCode, reason: reasonLabel })
      const nextFlow = WarehouseFlow.succeeded({ _tag: "Block", cartId, cartCode }, { message: description })
      return sendToast(
        $.evolve({ blockDialog: null, flow: nextFlow, lastRetry: null }),
        `block-${cartId}`,
        t("warehouse.toastActionSuccess"),
        "success",
        { description, timeout: 4000 }
      )
    },

    ClickedReleaseCart: ({ cartId, cartCode }) =>
      startPendingAction({ _tag: "RetryPreflightRelease", cartId, cartCode }),

    ReleasePreflightReady: () =>
      $.model.activeRelease === null
        ? $.model
        : $.evolve({
            activeRelease: { ...$.model.activeRelease, phase: "confirming" },
            lastRetry: null
          }),

    ReleaseStarted: () =>
      $.model.activeRelease === null
        ? $.model
        : $.evolve({
            activeRelease: { ...$.model.activeRelease, phase: "executing" }
          }),

    ReleaseCompleted: ({ cartId, cartCode, clearedPicks }) => {
      const description = t("warehouse.successRelease", { cartCode, clearedPicks })
      const nextFlow = WarehouseFlow.succeeded({ _tag: "Release", cartId, cartCode }, { message: description })
      return sendToast(
        $.evolve({ activeRelease: null, lastRetry: null, flow: nextFlow }),
        `release-${cartId}`,
        t("warehouse.toastActionSuccess"),
        "success",
        { description, timeout: 4000 }
      )
    },

    ReleaseFailed: ({ cartId, cartCode, phase, error, preflight, draft }) =>
      handleFailure({
        retry:
          phase === "execute" && preflight !== null
            ? { _tag: "RetryRelease", preflight, draft: draft ?? "" }
            : { _tag: "RetryPreflightRelease", cartId, cartCode },
        intent: { _tag: "Release", cartId, cartCode },
        error,
        fromBlockDialog: false,
        clearRelease: true
      }),

    ReleaseCancelled: () => $.evolve({ activeRelease: null }),

    ClickedDispatchCart: ({ cartId, cartCode }) =>
      startPendingAction({ _tag: "RetryPreflightDispatch", cartId, cartCode }),

    DispatchPreflightReady: () =>
      $.model.activeDispatch === null
        ? $.model
        : $.evolve({
            activeDispatch: { ...$.model.activeDispatch, phase: "confirming" },
            lastRetry: null
          }),

    DispatchStarted: ({ cartId, cartCode }) => {
      const nextStep =
        $.model.activeDispatch === null
          ? $.set($.model)
          : $.evolve({ activeDispatch: { ...$.model.activeDispatch, phase: "executing" } })
      return sendToast(nextStep, dispatchToastId(cartId), t("warehouse.toastDispatchRunning", { cartCode }), "loading")
    },

    DispatchCompleted: ({ cartId, cartCode, batchId }) => {
      const message = t("warehouse.successDispatch", { batchId, cartCode })
      const nextFlow = WarehouseFlow.succeeded({ _tag: "Dispatch", cartId, cartCode }, { message })
      return sendToast(
        $.evolve({ activeDispatch: null, flow: nextFlow, lastRetry: null }),
        dispatchToastId(cartId),
        t("warehouse.toastDispatchSuccess", { batchId }),
        "success",
        { updateExisting: true, description: message, timeout: 4000 }
      )
    },

    DispatchFailed: ({ cartId, cartCode, phase, error, preflight, draft }) =>
      handleFailure({
        retry:
          phase === "execute" && preflight !== null
            ? { _tag: "RetryDispatchStream", preflight, draft: draft ?? "" }
            : { _tag: "RetryPreflightDispatch", cartId, cartCode },
        intent: { _tag: "Dispatch", cartId, cartCode },
        error,
        fromBlockDialog: false,
        clearDispatch: true,
        wasDispatchExecuting: phase === "execute"
      }),

    DispatchCancelled: ({ cartId, cartCode, phase }) => {
      if (phase === "confirming") {
        return $.evolve({ activeDispatch: null })
      }
      const next = $.evolve({
        activeDispatch: null,
        flow: WarehouseFlow.succeeded(
          { _tag: "Dispatch", cartId, cartCode },
          { message: t("warehouse.bannerCancelled") }
        ),
        lastRetry: null
      })
      return $.model.toastsEnabled
        ? next.send(ToastProvider, { _tag: "RequestedClose", id: dispatchToastId(cartId) })
        : next
    },

    FailedAction: ({ retry, intent, error, fromBlockDialog }) =>
      handleFailure({ retry, intent, error, fromBlockDialog }),

    ClickedRetryLastError: () => {
      const retry = $.model.lastRetry
      if (retry === null) return $.model
      return startPendingAction(retry)
    },

    ClickedDismissBanner: () => $.evolve({ flow: WarehouseFlow.dismiss(), lastRetry: null }),

    RequestedCloseSessionPrompt: () => {
      const prompt = $.model.sessionPrompt
      if (prompt === null || prompt.refreshing) return $.model
      return $.evolve({
        sessionPrompt: null,
        flow: WarehouseFlow.failed($.model.flow, {
          intent: intentOfAction(prompt.pending),
          error: new Warehouse.SessionExpiredError({ action: t("warehouse.sessionDialogDeclined") })
        })
      })
    },

    ConfirmedSessionRefresh: () => {
      const prompt = $.model.sessionPrompt
      if (prompt === null || prompt.refreshing) return $.model
      return $.evolve({
        simSessionExpired: false,
        sessionPrompt: { ...prompt, refreshing: true }
      }).run(
        WarehouseCommands.RefreshSession.make().pipe(
          Command.match({
            onSuccess: () => WarehouseMessage.SucceededSessionRefresh(),
            onFailure: (error) => WarehouseMessage.FailedSessionRefresh({ error })
          })
        )
      )
    },

    SucceededSessionRefresh: () => {
      const prompt = $.model.sessionPrompt
      if (prompt === null) return $.model
      return startPendingAction(prompt.pending, {
        simulateExpired: false,
        clearSessionPrompt: true
      })
    },

    FailedSessionRefresh: ({ error }) => {
      const prompt = $.model.sessionPrompt
      return $.evolve({
        sessionPrompt: null,
        flow: WarehouseFlow.failed($.model.flow, {
          intent:
            prompt === null
              ? { _tag: "Unblock", cartId: "session", cartCode: "session" }
              : intentOfAction(prompt.pending),
          error
        })
      })
    }
  })
})
