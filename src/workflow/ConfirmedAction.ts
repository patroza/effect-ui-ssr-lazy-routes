import { Command, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"

/**
 * View-facing state of a `ConfirmedAction` child workflow.
 *
 * Notice `Command.SpanContext` is intentionally absent here — the span captured
 * from `runPreflight` stays private inside the child component's `Model` and
 * `update`, never leaking into `view`, `props`, `events`, or any parent.
 */
export type ConfirmedActionViewState<Preflight, Draft, Result> =
  | { readonly _tag: "Preflighting" }
  | {
      readonly _tag: "Confirming"
      readonly preflight: Preflight
      readonly draft: Draft
      readonly validationError: string | null
    }
  | {
      readonly _tag: "Executing"
      readonly preflight: Preflight
      readonly draft: Draft
      readonly progress: Result | null
    }

/** Internal messages handled by a `ConfirmedAction` workflow instance. */
export type ConfirmedActionMessage<Preflight, Draft, Result, Err> =
  | { readonly _tag: "SucceededPreflight"; readonly preflight: Preflight; readonly span: Command.SpanContext }
  | { readonly _tag: "FailedPreflight"; readonly error: Err }
  | { readonly _tag: "ChangedDraft"; readonly draft: Draft }
  | { readonly _tag: "SubmittedConfirm" }
  | { readonly _tag: "RequestedCancel" }
  | { readonly _tag: "RequestedCancelRunning" }
  | { readonly _tag: "ExecutedValue"; readonly value: Result }
  | { readonly _tag: "FailedExecute"; readonly error: Err }

/** Action builders passed to a `ConfirmedAction` component's `view`. */
export interface ConfirmedActionViewActions<Preflight, Draft, Result, Err> {
  readonly changeDraft: (draft: Draft) => ConfirmedActionMessage<Preflight, Draft, Result, Err>
  readonly submit: ConfirmedActionMessage<Preflight, Draft, Result, Err>
  readonly cancel: ConfirmedActionMessage<Preflight, Draft, Result, Err>
  readonly cancelRunning: ConfirmedActionMessage<Preflight, Draft, Result, Err>
}

/** Pure domain events emitted up to the parent — zero `Command.SpanContext`. */
export type ConfirmedActionEvent<Preflight, Draft, Result, Err> =
  | { readonly _tag: "PreflightReady"; readonly preflight: Preflight }
  | { readonly _tag: "Started"; readonly preflight: Preflight; readonly draft: Draft }
  | { readonly _tag: "Progressed"; readonly preflight: Preflight; readonly draft: Draft; readonly progress: Result }
  | { readonly _tag: "Completed"; readonly preflight: Preflight; readonly draft: Draft; readonly result: Result }
  | {
      readonly _tag: "Failed"
      readonly phase: "preflight" | "execute"
      readonly error: Err
      readonly preflight: Preflight | null
      readonly draft: Draft | null
    }
  | { readonly _tag: "Cancelled"; readonly phase: "confirming" | "executing" }

/**
 * Reusable encapsulated `@effect/ui` child workflow component factory
 * (mounted-on-demand ownership pattern).
 *
 * Mount the returned component conditionally when an action starts (keyed by
 * target id). On mount (`init`), it runs `runPreflight(props)` and captures the
 * preflight's `Command.SpanContext` privately inside its own `Model`. While
 * open, it owns arbitrary interactive modal draft state (yes/no, audit notes,
 * GitHub-style repeat-name inputs) and client validation. On confirm, it pipes
 * `runExecute(props, preflight, draft)` (both `"Effect"` and `"Stream"`
 * Commands) through `Command.withParentSpan(privateSpan)` so preflight, human
 * think-time, execution, RPC server spans, and invalidated query refetches
 * unify under one OTel `traceId` — while emitting only pure domain events up to
 * the parent. Unmounting wipes both draft and span automatically.
 */
export const makeConfirmedAction = <
  const Name extends string,
  Props,
  Preflight,
  Draft,
  Result,
  Err,
  RPreflight,
  RExecute,
  RView = never
>(options: {
  readonly name: Name
  readonly props: Schema.Codec<Props, unknown>
  readonly preflight: Schema.Codec<Preflight, unknown>
  readonly draft: Schema.Codec<Draft, unknown>
  readonly result: Schema.Codec<Result, unknown>
  readonly error: Schema.Codec<Err, unknown>
  readonly initialDraft: (preflight: Preflight, props: Props) => Draft
  readonly validateDraft?: (preflight: Preflight, draft: Draft, props: Props) => string | null
  readonly runPreflight: (props: Props) => Command.Unmatched<Preflight, Err, RPreflight, "Effect">
  readonly runExecute: (
    props: Props,
    preflight: Preflight,
    draft: Draft
  ) => Command.Unmatched<Result, Err, RExecute, "Effect"> | Command.Unmatched<Result, Err, RExecute, "Stream">
  readonly interruptExecute?: (props: Props, preflight: Preflight, draft: Draft) => Command.Interrupt
  readonly isFinal?: (value: Result, props: Props, preflight: Preflight, draft: Draft) => boolean
  readonly resumeFromProps?: (props: Props) => { readonly preflight: Preflight; readonly draft: Draft } | null
  readonly restore?: false | undefined
  readonly view: (context: {
    readonly h: Html.H<ConfirmedActionMessage<Preflight, Draft, Result, Err>>
    readonly props: Props
    readonly state: ConfirmedActionViewState<Preflight, Draft, Result>
    readonly actions: ConfirmedActionViewActions<Preflight, Draft, Result, Err>
  }) => View.Content<ConfirmedActionMessage<Preflight, Draft, Result, Err>, RView>
}) => {
  type Msg = ConfirmedActionMessage<Preflight, Draft, Result, Err>
  type Evt = ConfirmedActionEvent<Preflight, Draft, Result, Err>

  const ModelSchema = Schema.Union([
    Schema.TaggedStruct("Preflighting", {}),
    Schema.TaggedStruct("Confirming", {
      preflight: options.preflight,
      span: Command.SpanContext,
      draft: options.draft,
      validationError: Schema.NullOr(Schema.String)
    }),
    Schema.TaggedStruct("Executing", {
      preflight: options.preflight,
      draft: options.draft,
      progress: Schema.NullOr(options.result)
    })
  ])

  const MessageSchema = Schema.Union([
    Schema.TaggedStruct("SucceededPreflight", {
      preflight: options.preflight,
      span: Command.SpanContext
    }),
    Schema.TaggedStruct("FailedPreflight", {
      error: options.error
    }),
    Schema.TaggedStruct("ChangedDraft", {
      draft: options.draft
    }),
    Schema.TaggedStruct("SubmittedConfirm", {}),
    Schema.TaggedStruct("RequestedCancel", {}),
    Schema.TaggedStruct("RequestedCancelRunning", {}),
    Schema.TaggedStruct("ExecutedValue", {
      value: options.result
    }),
    Schema.TaggedStruct("FailedExecute", {
      error: options.error
    })
  ])

  const EventSchema = Schema.Union([
    Schema.TaggedStruct("PreflightReady", {
      preflight: options.preflight
    }),
    Schema.TaggedStruct("Started", {
      preflight: options.preflight,
      draft: options.draft
    }),
    Schema.TaggedStruct("Progressed", {
      preflight: options.preflight,
      draft: options.draft,
      progress: options.result
    }),
    Schema.TaggedStruct("Completed", {
      preflight: options.preflight,
      draft: options.draft,
      result: options.result
    }),
    Schema.TaggedStruct("Failed", {
      phase: Schema.Literals(["preflight", "execute"]),
      error: options.error,
      preflight: Schema.NullOr(options.preflight),
      draft: Schema.NullOr(options.draft)
    }),
    Schema.TaggedStruct("Cancelled", {
      phase: Schema.Literals(["confirming", "executing"])
    })
  ])

  const actions: ConfirmedActionViewActions<Preflight, Draft, Result, Err> = {
    changeDraft: (draft) => ({ _tag: "ChangedDraft", draft }),
    submit: { _tag: "SubmittedConfirm" },
    cancel: { _tag: "RequestedCancel" },
    cancelRunning: { _tag: "RequestedCancelRunning" }
  }

  const issuePreflight = (props: Props) =>
    options.runPreflight(props).pipe(
      Command.match({
        onSuccess: (preflight, span): Msg => ({ _tag: "SucceededPreflight", preflight, span }),
        onFailure: (error): Msg => ({ _tag: "FailedPreflight", error })
      })
    )

  const issueExecute = (props: Props, preflight: Preflight, draft: Draft, parentSpan: Command.SpanContext | null) => {
    const command = options.runExecute(props, preflight, draft)
    const matchOptions = {
      onSuccess: (value: Result): Msg => ({ _tag: "ExecutedValue", value }),
      onFailure: (error: Err): Msg => ({ _tag: "FailedExecute", error })
    }
    return command._tag === "Stream"
      ? command.pipe(Command.withParentSpan(parentSpan), Command.match(matchOptions))
      : command.pipe(Command.withParentSpan(parentSpan), Command.match(matchOptions))
  }

  return Html.component({
    name: options.name,
    props: options.props,
    model: ModelSchema,
    message: MessageSchema,
    events: EventSchema,
    restore: options.restore ?? false
  }).make({
    init: ($) => {
      const resumed = options.resumeFromProps?.($.props) ?? null
      if (resumed !== null) {
        const startedEvent: Evt = {
          _tag: "Started",
          preflight: resumed.preflight,
          draft: resumed.draft
        }
        return $.set({
          _tag: "Executing",
          preflight: resumed.preflight,
          draft: resumed.draft,
          progress: null
        })
          .emit(startedEvent)
          .run(issueExecute($.props, resumed.preflight, resumed.draft, null))
      }
      return $.set({ _tag: "Preflighting" }).run(issuePreflight($.props))
    },

    update: ($, message) => {
      switch (message._tag) {
        case "SucceededPreflight": {
          const readyEvent: Evt = { _tag: "PreflightReady", preflight: message.preflight }
          return $.set({
            _tag: "Confirming",
            preflight: message.preflight,
            span: message.span,
            draft: options.initialDraft(message.preflight, $.props),
            validationError: null
          }).emit(readyEvent)
        }

        case "FailedPreflight": {
          const failedEvent: Evt = {
            _tag: "Failed",
            phase: "preflight",
            error: message.error,
            preflight: null,
            draft: null
          }
          return $.emit(failedEvent)
        }

        case "ChangedDraft": {
          if ($.model._tag !== "Confirming") return $.model
          return $.set({
            ...$.model,
            draft: message.draft,
            validationError: null
          })
        }

        case "SubmittedConfirm": {
          if ($.model._tag !== "Confirming") return $.model
          const validationError = options.validateDraft?.($.model.preflight, $.model.draft, $.props) ?? null
          if (validationError !== null) {
            return $.set({
              ...$.model,
              validationError
            })
          }
          const startedEvent: Evt = {
            _tag: "Started",
            preflight: $.model.preflight,
            draft: $.model.draft
          }
          return $.set({
            _tag: "Executing",
            preflight: $.model.preflight,
            draft: $.model.draft,
            progress: null
          })
            .emit(startedEvent)
            .run(issueExecute($.props, $.model.preflight, $.model.draft, $.model.span))
        }

        case "RequestedCancel": {
          if ($.model._tag !== "Confirming") return $.model
          const cancelledEvent: Evt = { _tag: "Cancelled", phase: "confirming" }
          return $.emit(cancelledEvent)
        }

        case "RequestedCancelRunning": {
          if ($.model._tag !== "Executing") return $.model
          const cancelledEvent: Evt = { _tag: "Cancelled", phase: "executing" }
          if (options.interruptExecute !== undefined) {
            return $.emit(cancelledEvent).run(options.interruptExecute($.props, $.model.preflight, $.model.draft))
          }
          return $.emit(cancelledEvent)
        }

        case "ExecutedValue": {
          if ($.model._tag !== "Executing") return $.model
          const isFinal = options.isFinal
            ? options.isFinal(message.value, $.props, $.model.preflight, $.model.draft)
            : true
          if (!isFinal) {
            const progressedEvent: Evt = {
              _tag: "Progressed",
              preflight: $.model.preflight,
              draft: $.model.draft,
              progress: message.value
            }
            return $.set({
              ...$.model,
              progress: message.value
            }).emit(progressedEvent)
          }
          const completedEvent: Evt = {
            _tag: "Completed",
            preflight: $.model.preflight,
            draft: $.model.draft,
            result: message.value
          }
          return $.emit(completedEvent)
        }

        case "FailedExecute": {
          if ($.model._tag !== "Executing") return $.model
          const failedEvent: Evt = {
            _tag: "Failed",
            phase: "execute",
            error: message.error,
            preflight: $.model.preflight,
            draft: $.model.draft
          }
          return $.emit(failedEvent)
        }
      }
    },

    view: (h, model) => {
      const state: ConfirmedActionViewState<Preflight, Draft, Result> =
        model._tag === "Confirming"
          ? {
              _tag: "Confirming",
              preflight: model.preflight,
              draft: model.draft,
              validationError: model.validationError
            }
          : model
      return options.view({ h, props: h.props, state, actions })
    }
  })
}
