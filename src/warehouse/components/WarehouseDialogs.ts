import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { AlertDialog, type AlertDialogParts, Dialog, Input, makeRadioGroup } from "@effect/ui-kit"
import * as Design from "../../design/classes.ts"
import * as CommandResult from "../../design/commandResult.ts"
import * as FormControls from "../../form/FormControls.ts"
import type * as SchemaForm from "../../form/SchemaForm.ts"
import type * as I18n from "../../i18n/I18n.ts"
import * as AlertDialogUi from "../../ui/alert-dialog.ts"
import * as DialogUi from "../../ui/dialog.ts"
import * as Warehouse from "../domain/Warehouse.ts"
import * as WarehouseState from "../WarehouseState.ts"

const BlockReasonRadioGroup = makeRadioGroup({ value: Warehouse.BlockReason })
const blockReasonItems = Warehouse.BlockReason.literals.map((value) => ({ value }))

const blockReasonRadioClass = `${Design.ui.button} data-[checked]:border-neutral-900 data-[checked]:bg-neutral-900 data-[checked]:text-white dark:data-[checked]:border-neutral-100 dark:data-[checked]:bg-neutral-100 dark:data-[checked]:text-neutral-900`

const confirmAlertDialog = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string
    readonly open: boolean
    readonly onClose: () => M
    readonly popupTestId: string
    readonly titleText: string
    readonly descriptionText: string
    readonly cancelLabel: string
    readonly cancelTestId: string
    readonly confirmLabel: string
    readonly confirmBusyLabel?: string | undefined
    readonly confirmBusy?: boolean | undefined
    readonly confirmVariant: "primary" | "danger"
    readonly confirmTestId: string
    readonly onConfirm: M
  }
) =>
  AlertDialog(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: options.onClose,
      Settled: () => undefined
    },
    view: (alert: AlertDialogParts) =>
      h.div.class("contents").children(
        alert.portal(h.div)?.children(
          AlertDialogUi.AlertDialogBackdrop(h, alert),
          AlertDialogUi.AlertDialogViewport(h, alert).children(
            AlertDialogUi.AlertDialogPopup(h, alert)
              .attr("data-testid", options.popupTestId)
              .children(
                options.open
                  ? AlertDialogUi.AlertDialogHeader(h).children(
                      AlertDialogUi.AlertDialogTitle(h, alert).children(options.titleText),
                      AlertDialogUi.AlertDialogDescription(h, alert).children(options.descriptionText)
                    )
                  : undefined,
                options.open
                  ? AlertDialogUi.AlertDialogFooter(h).children(
                      alert
                        .initialFocus(alert.close(h.button.class(Design.ui.button)))
                        .attr("data-testid", options.cancelTestId)
                        .children(options.cancelLabel),
                      CommandResult.commandButton(h, {
                        label: options.confirmLabel,
                        busyLabel: options.confirmBusyLabel,
                        busy: options.confirmBusy,
                        variant: options.confirmVariant,
                        testId: options.confirmTestId,
                        onPress: options.onConfirm
                      })
                    )
                  : undefined
              )
          )
        )
      )
  })

const modalDialog = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string
    readonly open: boolean
    readonly onClose: () => M
    readonly popupTestId: string
    readonly titleText: string
    readonly descriptionText: string
    readonly ready: boolean
    readonly body: View.Input<M, never>
    readonly cancelLabel: string
    readonly cancelTestId: string
    readonly submitLabel: string
    readonly submitBusyLabel?: string | undefined
    readonly submitBusy?: boolean | undefined
    readonly submitTestId: string
    readonly onSubmit: M
  }
) =>
  Dialog(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: options.onClose,
      Settled: () => undefined
    },
    view: (dialog) =>
      h.div.class("contents").children(
        dialog.portal(h.div)?.children(
          DialogUi.DialogBackdrop(h, dialog),
          DialogUi.DialogViewport(h, dialog).children(
            DialogUi.DialogPopup(h, dialog)
              .attr("data-testid", options.popupTestId)
              .children(
                options.ready
                  ? DialogUi.DialogHeader(h).children(
                      DialogUi.DialogTitle(h, dialog).children(options.titleText),
                      DialogUi.DialogDescription(h, dialog).children(options.descriptionText)
                    )
                  : undefined,
                options.ready ? options.body : undefined,
                options.ready
                  ? DialogUi.DialogFooter(h).children(
                      dialog
                        .close(h.button.class(Design.ui.button))
                        .attr("data-testid", options.cancelTestId)
                        .children(options.cancelLabel),
                      CommandResult.commandButton(h, {
                        label: options.submitLabel,
                        busyLabel: options.submitBusyLabel,
                        busy: options.submitBusy,
                        variant: "primary",
                        testId: options.submitTestId,
                        onPress: options.onSubmit
                      })
                    )
                  : undefined
              )
          )
        )
      )
  })

export const renderWarehouseDialogs = (
  h: Html.H<WarehouseState.WarehouseMsg>,
  model: WarehouseState.WarehouseModel,
  blockForm: Warehouse.BlockCartSchemaFormController,
  blockDerived:
    | SchemaForm.DerivedFormState<Warehouse.BlockCartFormValues, SchemaForm.FieldPath<Warehouse.BlockCartFormValues>>
    | undefined,
  i18n: I18n.I18nTranslator
) => {
  const { formatCurrency, t } = i18n
  const blockDialogModel = model.blockDialog
  const releaseAlertModel = model.releaseAlert
  const dispatchModalModel = model.dispatchModal
  const sessionPromptModel = model.sessionPrompt

  return [
    modalDialog(h, {
      key: "block-cart-dialog",
      open: blockDialogModel !== null && sessionPromptModel === null,
      onClose: () => WarehouseState.WarehouseMessage.RequestedCloseBlockDialog(),
      popupTestId: "block-dialog-popup",
      titleText:
        blockDialogModel === null ? "" : t("warehouse.blockDialogTitle", { cartCode: blockDialogModel.cartCode }),
      descriptionText: t("warehouse.blockDialogDescription"),
      ready: blockDialogModel !== null && blockDerived !== undefined,
      body:
        blockDialogModel === null || blockDerived === undefined
          ? undefined
          : [
              blockDialogModel.failure === null
                ? undefined
                : CommandResult.commandErrorBanner(h, {
                    title: Warehouse.describeWarehouseFailure(t, blockDialogModel.failure)
                  }),
              h.div.class("flex flex-col gap-1.5").children(
                h.span
                  .attr("id", "block-reason-label")
                  .class("text-sm font-medium")
                  .children(blockForm.labelFor("reason")),
                BlockReasonRadioGroup(h, {
                  props: {
                    value: blockDialogModel.form.values.reason,
                    items: blockReasonItems,
                    disabled: blockDialogModel.submitting
                  },
                  onEmit: {
                    Picked: ({ value }) => WarehouseState.WarehouseMessage.ChangedBlockReason({ reason: value })
                  },
                  view: (radioGroup) =>
                    radioGroup
                      .root(h.div.class("flex flex-wrap gap-2").attr("aria-labelledby", "block-reason-label"))
                      .children(
                        Warehouse.BlockReason.literals.map((reason) =>
                          radioGroup
                            .radio({ element: h.button.class(blockReasonRadioClass), value: reason })
                            .attr("data-testid", `block-reason-${reason}`)
                            .children(Warehouse.blockReasonLabel(t, reason))
                        )
                      )
                })
              ),
              FormControls.textField(h, {
                fieldKey: "block-note-field",
                name: "note",
                label: blockForm.labelFor("note"),
                description: blockForm.meta["note"]?.description,
                value: blockDialogModel.form.values.note,
                state: blockDerived.field("note"),
                required:
                  blockDialogModel.form.values.reason === "damage" || blockDialogModel.form.values.reason === "other",
                disabled: blockDialogModel.submitting,
                testId: "block-note-input",
                errorTestId: "block-note-error",
                onUpdate: (note) => WarehouseState.WarehouseMessage.ChangedBlockNote({ note }),
                onBlur: WarehouseState.WarehouseMessage.BlurredBlockField({ path: "note" })
              })
            ],
      cancelLabel: t("common.cancel"),
      cancelTestId: "block-dialog-cancel",
      submitLabel: t("warehouse.blockSubmit"),
      submitBusyLabel: t("warehouse.blockSubmitting"),
      submitBusy: blockDialogModel?.submitting,
      submitTestId: "block-dialog-submit",
      onSubmit: WarehouseState.WarehouseMessage.SubmittedBlockForm()
    }),

    confirmAlertDialog(h, {
      key: "release-alert-dialog",
      open: releaseAlertModel !== null && sessionPromptModel === null,
      onClose: () => WarehouseState.WarehouseMessage.RequestedCloseReleaseAlert(),
      popupTestId: "release-alert-popup",
      titleText:
        releaseAlertModel === null
          ? ""
          : t("warehouse.releaseAlertTitle", { cartCode: releaseAlertModel.preflight.cartCode }),
      descriptionText: t("warehouse.releaseAlertDescription"),
      cancelLabel: t("common.cancel"),
      cancelTestId: "release-alert-cancel",
      confirmLabel: t("warehouse.releaseConfirm"),
      confirmBusyLabel: t("common.loading"),
      confirmBusy: releaseAlertModel?.submitting,
      confirmVariant: "danger",
      confirmTestId: "release-alert-confirm",
      onConfirm: WarehouseState.WarehouseMessage.ConfirmedReleaseCart()
    }),

    confirmAlertDialog(h, {
      key: "dispatch-alert-dialog",
      open:
        dispatchModalModel !== null && dispatchModalModel.preflight.warningCount === 0 && sessionPromptModel === null,
      onClose: () => WarehouseState.WarehouseMessage.RequestedCloseDispatchModal(),
      popupTestId: "dispatch-alert-popup",
      titleText:
        dispatchModalModel === null
          ? ""
          : t("warehouse.dispatchTitleClean", { cartCode: dispatchModalModel.preflight.cartCode }),
      descriptionText:
        dispatchModalModel === null
          ? ""
          : t("warehouse.dispatchDescClean", {
              pickCount: dispatchModalModel.preflight.pickCount,
              value: formatCurrency(dispatchModalModel.preflight.valueCents)
            }),
      cancelLabel: t("common.cancel"),
      cancelTestId: "dispatch-cancel",
      confirmLabel: t("warehouse.dispatchConfirm"),
      confirmVariant: "primary",
      confirmTestId: "dispatch-confirm",
      onConfirm: WarehouseState.WarehouseMessage.ConfirmedDispatchCart()
    }),

    modalDialog(h, {
      key: "dispatch-warn-dialog",
      open: dispatchModalModel !== null && dispatchModalModel.preflight.warningCount > 0 && sessionPromptModel === null,
      onClose: () => WarehouseState.WarehouseMessage.RequestedCloseDispatchModal(),
      popupTestId: "dispatch-warn-popup",
      titleText:
        dispatchModalModel === null
          ? ""
          : t("warehouse.dispatchTitleWarn", { cartCode: dispatchModalModel.preflight.cartCode }),
      descriptionText:
        dispatchModalModel === null
          ? ""
          : t("warehouse.dispatchDescWarn", {
              cartCode: dispatchModalModel.preflight.cartCode,
              warningCount: dispatchModalModel.preflight.warningCount
            }),
      ready: dispatchModalModel !== null,
      body:
        dispatchModalModel === null
          ? undefined
          : h.div.class("flex flex-col gap-1.5").children(
              h.label
                .attr("for", "dispatch-audit-note")
                .class("text-sm font-medium")
                .children(t("warehouse.dispatchNoteLabel")),
              Input(h, {
                props: { value: dispatchModalModel.auditNote },
                onUpdate: ({ value }) => WarehouseState.WarehouseMessage.ChangedDispatchAuditNote({ note: value })
              })
                .class(Design.ui.input)
                .attrs({
                  id: "dispatch-audit-note",
                  placeholder: t("warehouse.dispatchNotePlaceholder"),
                  "data-testid": "dispatch-audit-input"
                }),
              dispatchModalModel.noteError
                ? h.p
                    .class("text-sm font-medium text-red-600 dark:text-red-400")
                    .attr("data-testid", "dispatch-audit-error")
                    .children(t("warehouse.dispatchNoteError"))
                : undefined
            ),
      cancelLabel: t("common.cancel"),
      cancelTestId: "dispatch-warn-cancel",
      submitLabel: t("warehouse.dispatchConfirm"),
      submitTestId: "dispatch-warn-confirm",
      onSubmit: WarehouseState.WarehouseMessage.ConfirmedDispatchCart()
    }),

    confirmAlertDialog(h, {
      key: "session-expired-alert",
      open: sessionPromptModel !== null,
      onClose: () => WarehouseState.WarehouseMessage.RequestedCloseSessionPrompt(),
      popupTestId: "session-expired-popup",
      titleText: t("warehouse.sessionDialogTitle"),
      descriptionText: t("warehouse.sessionDialogBody"),
      cancelLabel: t("common.cancel"),
      cancelTestId: "session-expired-cancel",
      confirmLabel: t("warehouse.sessionDialogConfirm"),
      confirmBusyLabel: t("warehouse.sessionDialogSubmitting"),
      confirmBusy: sessionPromptModel?.refreshing,
      confirmVariant: "primary",
      confirmTestId: "session-expired-confirm",
      onConfirm: WarehouseState.WarehouseMessage.ConfirmedSessionRefresh()
    })
  ]
}
