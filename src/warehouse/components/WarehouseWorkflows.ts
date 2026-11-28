import { Command } from "@effect/ui"
import { Input } from "@effect/ui-kit"
import { Schema } from "effect"
import * as Design from "../../design/classes.ts"
import * as CommandResult from "../../design/commandResult.ts"
import * as I18n from "../../i18n/I18n.ts"
import * as ConfirmedAction from "../../workflow/ConfirmedAction.ts"
import * as WarehouseCommands from "../commands/WarehouseCommands.ts"
import * as Warehouse from "../domain/Warehouse.ts"
import * as WarehouseDialogs from "./WarehouseDialogs.ts"

const ReleaseWorkflowProps = Schema.Struct({
  cartId: Schema.String,
  simulateExpired: Schema.Boolean,
  locale: I18n.AppLocale,
  resume: Schema.NullOr(
    Schema.Struct({
      preflight: Warehouse.PreflightReleaseResult,
      draft: Schema.String
    })
  )
})

/**
 * Encapsulated GitHub-style repeat-to-confirm Release workflow.
 *
 * Mounted on demand when `model.activeRelease !== null`: runs
 * `PreflightReleaseCart` on mount, keeps the preflight `Command.SpanContext`
 * and typed confirmation input private, blocks mismatching submissions with
 * 0 RPC calls, and executes `ReleaseCart` parented to the private span.
 */
export const ReleaseCartWorkflow = ConfirmedAction.makeConfirmedAction({
  name: "ReleaseCartWorkflow",
  props: ReleaseWorkflowProps,
  preflight: Warehouse.PreflightReleaseResult,
  draft: Schema.String,
  result: Warehouse.ReleaseCartResult,
  error: Warehouse.WarehouseDomainError,
  initialDraft: () => "",
  validateDraft: (preflight, draft, props) =>
    draft.trim() === preflight.cartCode
      ? null
      : I18n.translatorFor(props.locale).t("warehouse.releaseConfirmError", { cartCode: preflight.cartCode }),
  runPreflight: ({ cartId, simulateExpired }) =>
    WarehouseCommands.PreflightReleaseCart.make({ cartId, simulateExpired }),
  runExecute: ({ simulateExpired }, preflight) =>
    WarehouseCommands.ReleaseCart.make({ cartId: preflight.cartId, simulateExpired }),
  resumeFromProps: (props) => props.resume,
  view: ({ h, props, state, actions }) => {
    const { t } = I18n.translatorFor(props.locale)
    const open = state._tag === "Confirming" || state._tag === "Executing"
    const isExecuting = state._tag === "Executing"

    return WarehouseDialogs.modalDialog(h, {
      key: "release-confirm-dialog",
      open,
      onClose: () => (isExecuting ? undefined : actions.cancel),
      popupTestId: "release-alert-popup",
      titleText: open ? t("warehouse.releaseAlertTitle", { cartCode: state.preflight.cartCode }) : "",
      descriptionText: open
        ? t("warehouse.releaseAlertDescription", {
            cartCode: state.preflight.cartCode,
            pickCount: state.preflight.pickCount
          })
        : "",
      ready: open,
      body: !open
        ? undefined
        : h.div.class("flex flex-col gap-1.5").children(
            h.label
              .attr("for", "release-confirm-input")
              .class("text-sm font-medium")
              .children(t("warehouse.releaseConfirmLabel", { cartCode: state.preflight.cartCode })),
            Input(h, {
              props: { value: state.draft, disabled: isExecuting },
              onUpdate: ({ value }) => actions.changeDraft(value)
            })
              .class(Design.ui.input)
              .attrs({
                id: "release-confirm-input",
                placeholder: state.preflight.cartCode,
                "data-testid": "release-confirm-input"
              }),
            state._tag === "Confirming" && state.validationError !== null
              ? h.p
                  .class("text-sm font-medium text-red-600 dark:text-red-400")
                  .attr("data-testid", "release-confirm-error")
                  .children(state.validationError)
              : undefined
          ),
      cancelLabel: t("common.cancel"),
      cancelTestId: "release-alert-cancel",
      submitLabel: t("warehouse.releaseConfirm"),
      submitBusyLabel: t("common.loading"),
      submitBusy: isExecuting,
      submitVariant: "danger",
      submitTestId: "release-alert-confirm",
      onSubmit: actions.submit
    })
  }
})

const DispatchWorkflowProps = Schema.Struct({
  cartId: Schema.String,
  simulateConflict: Schema.Boolean,
  simulateExpired: Schema.Boolean,
  locale: I18n.AppLocale,
  resume: Schema.NullOr(
    Schema.Struct({
      preflight: Warehouse.PreflightDispatchResult,
      draft: Schema.String
    })
  )
})

/**
 * Encapsulated conditional Yes/No + Supervisor Audit-Note Streaming Dispatch workflow.
 *
 * Mounted on demand when `model.activeDispatch !== null`: runs
 * `PreflightDispatchCart` on mount, renders either a clean Yes/No `AlertDialog`
 * (0 warnings) or a supervisor audit-note `Dialog` (> 0 warnings, min 5 chars),
 * runs streaming `DispatchCartBatch` parented to the private preflight span,
 * renders the inline `Progress` panel, and supports mid-stream cancellation via
 * `Command.interrupt(DispatchCartBatch, { cartId })`.
 */
export const DispatchCartWorkflow = ConfirmedAction.makeConfirmedAction({
  name: "DispatchCartWorkflow",
  props: DispatchWorkflowProps,
  preflight: Warehouse.PreflightDispatchResult,
  draft: Schema.String,
  result: Warehouse.DispatchStepResult,
  error: Warehouse.WarehouseDomainError,
  initialDraft: () => "",
  validateDraft: (preflight, draft, props) =>
    preflight.warningCount > 0 && draft.trim().length < 5
      ? I18n.translatorFor(props.locale).t("warehouse.dispatchNoteError")
      : null,
  runPreflight: ({ cartId, simulateConflict, simulateExpired }) =>
    WarehouseCommands.PreflightDispatchCart.make({ cartId, simulateConflict, simulateExpired }),
  runExecute: ({ simulateExpired }, preflight, draft) =>
    WarehouseCommands.DispatchCartBatch.make({
      cartId: preflight.cartId,
      auditNote: draft,
      simulateExpired
    }),
  interruptExecute: (_props, preflight) =>
    Command.interrupt(WarehouseCommands.DispatchCartBatch, { cartId: preflight.cartId }),
  isFinal: (value) => value.step === "erp" && value.batchId !== null,
  resumeFromProps: (props) => props.resume,
  view: ({ h, props, state, actions }) => {
    const { formatCurrency, t } = I18n.translatorFor(props.locale)
    const isConfirming = state._tag === "Confirming"
    const isCleanConfirm = isConfirming && state.preflight.warningCount === 0
    const isWarnConfirm = isConfirming && state.preflight.warningCount > 0
    const currentStep = state._tag === "Executing" ? (state.progress?.step ?? "validate") : "validate"
    const completed = state._tag === "Executing" ? (state.progress?.completed ?? 0) : 0
    const total = state._tag === "Executing" ? (state.progress?.total ?? 4) : 4

    return h.div.class("contents").children(
      state._tag === "Executing"
        ? CommandResult.commandProgressPanel(h, {
            label: t("warehouse.progressRunningTitle", {
              cartCode: state.preflight.cartCode,
              step: Warehouse.dispatchStepLabel(t, currentStep),
              completed,
              total
            }),
            value: completed,
            max: total,
            valueText: `${completed}/${total}`,
            cancelLabel: t("warehouse.progressCancel"),
            testId: "dispatch-progress-panel",
            onCancel: actions.cancelRunning
          })
        : undefined,

      WarehouseDialogs.confirmAlertDialog(h, {
        key: "dispatch-alert-dialog",
        open: isCleanConfirm,
        onClose: () => actions.cancel,
        popupTestId: "dispatch-alert-popup",
        titleText: isCleanConfirm ? t("warehouse.dispatchTitleClean", { cartCode: state.preflight.cartCode }) : "",
        descriptionText: isCleanConfirm
          ? t("warehouse.dispatchDescClean", {
              pickCount: state.preflight.pickCount,
              value: formatCurrency(state.preflight.valueCents)
            })
          : "",
        cancelLabel: t("common.cancel"),
        cancelTestId: "dispatch-cancel",
        confirmLabel: t("warehouse.dispatchConfirm"),
        confirmVariant: "primary",
        confirmTestId: "dispatch-confirm",
        onConfirm: actions.submit
      }),

      WarehouseDialogs.modalDialog(h, {
        key: "dispatch-warn-dialog",
        open: isWarnConfirm,
        onClose: () => actions.cancel,
        popupTestId: "dispatch-warn-popup",
        titleText: isWarnConfirm ? t("warehouse.dispatchTitleWarn", { cartCode: state.preflight.cartCode }) : "",
        descriptionText: isWarnConfirm
          ? t("warehouse.dispatchDescWarn", {
              cartCode: state.preflight.cartCode,
              warningCount: state.preflight.warningCount
            })
          : "",
        ready: isWarnConfirm,
        body: !isWarnConfirm
          ? undefined
          : h.div.class("flex flex-col gap-1.5").children(
              h.label
                .attr("for", "dispatch-audit-note")
                .class("text-sm font-medium")
                .children(t("warehouse.dispatchNoteLabel")),
              Input(h, {
                props: { value: state.draft },
                onUpdate: ({ value }) => actions.changeDraft(value)
              })
                .class(Design.ui.input)
                .attrs({
                  id: "dispatch-audit-note",
                  placeholder: t("warehouse.dispatchNotePlaceholder"),
                  "data-testid": "dispatch-audit-input"
                }),
              state.validationError !== null
                ? h.p
                    .class("text-sm font-medium text-red-600 dark:text-red-400")
                    .attr("data-testid", "dispatch-audit-error")
                    .children(state.validationError)
                : undefined
            ),
        cancelLabel: t("common.cancel"),
        cancelTestId: "dispatch-warn-cancel",
        submitLabel: t("warehouse.dispatchConfirm"),
        submitTestId: "dispatch-warn-confirm",
        onSubmit: actions.submit
      })
    )
  }
})
