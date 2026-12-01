// -*- mode: Bluespec; -*-
module warehouse_workflow {
  type CartStatus =
    | Free
    | InUse
    | Blocked
    | Dispatched

  type BlockReasonOpt =
    | NoReason
    | ReasonMaintenance
    | ReasonDamage
    | ReasonInventory
    | ReasonOther

  type StationOpt =
    | NoStation
    | StationPackB

  type Cart = {
    id: str,
    status: CartStatus,
    station: StationOpt,
    blockReason: BlockReasonOpt,
    hasNote: bool,
    pickCount: int,
    warningCount: int,
    lastBatch: int
  }

  type CommandFlowState =
    | FlowIdle
    | FlowPrompting(str)
    | FlowRunning({ actionKind: str, cartId: str, step: int, attempt: int })
    | FlowSucceeded(str)
    | FlowFailed({ actionKind: str, cartId: str, attempt: int })

  type DialogState =
    | NoDialog
    | BlockDialog({ cartId: str, reason: BlockReasonOpt, validNote: bool, submitting: bool })
    | ReleaseAlert({ cartId: str, originTraceId: int, originSpanId: int, submitting: bool })
    | DispatchModal({ cartId: str, warningCount: int, validAuditNote: bool, originTraceId: int, originSpanId: int })

  type SessionPromptState =
    | NoSession
    | SessionActive({
        pendingKind: str,
        cartId: str,
        reason: BlockReasonOpt,
        validNote: bool,
        simulateConflict: bool,
        traceId: int,
        parentSpanId: int,
        refreshing: bool
      })

  type SpanRecord = {
    traceId: int,
    spanId: int,
    parentTraceId: int,
    parentSpanId: int
  }

  type OperatorState = {
    flow: CommandFlowState,
    dialog: DialogState,
    sessionPrompt: SessionPromptState,
    optimisticUnblockCartId: str,
    justRestored: bool,
    lastSpan: SpanRecord
  }

  type ActionEvent = {
    kind: str,
    op: str,
    cartId: str,
    reason: str,
    validNote: bool,
    stepKey: str,
    simulateConflict: bool,
    simulateExpired: bool,
    outcome: str,
    preStatus: CartStatus
  }

  type WorldSnapshot = {
    carts: str -> Cart,
    nextBatch: int,
    prevNextBatch: int,
    operators: str -> OperatorState,
    nextSpanId: int,
    lastAction: ActionEvent
  }

  type TransitionResult = {
    ok: bool,
    world: WorldSnapshot
  }

  pure val CART_IDS = Set("cart-101", "cart-102", "cart-204", "cart-309")
  pure val OPS = Set("op1", "op2")
  pure val REASONS = Set(ReasonMaintenance, ReasonDamage, ReasonInventory, ReasonOther)
  pure val BOOLS = Set(false, true)

  pure def reasonLabel(r: BlockReasonOpt): str = match r {
    | NoReason => "none"
    | ReasonMaintenance => "maintenance"
    | ReasonDamage => "damage"
    | ReasonInventory => "inventory"
    | ReasonOther => "other"
  }

  pure def stepName(stepNum: int): str = {
    if (stepNum == 1) "validate"
    else if (stepNum == 2) "reserve"
    else if (stepNum == 3) "print"
    else "erp"
  }

  pure def isFlowRunning(flow: CommandFlowState): bool = match flow {
    | FlowRunning(_) => true
    | _ => false
  }

  pure def isFlowPrompting(flow: CommandFlowState): bool = match flow {
    | FlowPrompting(_) => true
    | _ => false
  }

  pure def prevAttempt(flow: CommandFlowState): int = match flow {
    | FlowRunning(r) => r.attempt
    | FlowFailed(f) => f.attempt
    | _ => 0
  }

  pure def maxInt(a: int, b: int): int = if (a >= b) a else b

  pure def dialogIsSubmitting(d: DialogState): bool = match d {
    | BlockDialog(b) => b.submitting
    | ReleaseAlert(r) => r.submitting
    | _ => false
  }

  pure def sessionIsRefreshing(s: SessionPromptState): bool = match s {
    | SessionActive(a) => a.refreshing
    | NoSession => false
  }

  pure def reject(w: WorldSnapshot): TransitionResult = { ok: false, world: w }

  pure def accept(
    cartsVal: str -> Cart,
    nextBatchVal: int,
    prevBatchVal: int,
    opsVal: str -> OperatorState,
    nextSpanVal: int,
    ev: ActionEvent
  ): TransitionResult = {
    ok: true,
    world: {
      carts: cartsVal,
      nextBatch: nextBatchVal,
      prevNextBatch: prevBatchVal,
      operators: opsVal,
      nextSpanId: nextSpanVal,
      lastAction: ev
    }
  }

  pure val seedCarts: str -> Cart = Map(
    "cart-101" -> {
      id: "cart-101",
      status: Free,
      station: NoStation,
      blockReason: NoReason,
      hasNote: false,
      pickCount: 6,
      warningCount: 0,
      lastBatch: 0
    },
    "cart-102" -> {
      id: "cart-102",
      status: Free,
      station: NoStation,
      blockReason: NoReason,
      hasNote: false,
      pickCount: 4,
      warningCount: 2,
      lastBatch: 0
    },
    "cart-204" -> {
      id: "cart-204",
      status: InUse,
      station: StationPackB,
      blockReason: NoReason,
      hasNote: false,
      pickCount: 8,
      warningCount: 0,
      lastBatch: 0
    },
    "cart-309" -> {
      id: "cart-309",
      status: Blocked,
      station: NoStation,
      blockReason: ReasonMaintenance,
      hasNote: true,
      pickCount: 0,
      warningCount: 0,
      lastBatch: 0
    }
  )

  pure val seedOperators: str -> OperatorState = Map(
    "op1" -> {
      flow: FlowIdle,
      dialog: NoDialog,
      sessionPrompt: NoSession,
      optimisticUnblockCartId: "",
      justRestored: false,
      lastSpan: { traceId: 1, spanId: 1, parentTraceId: 0, parentSpanId: 0 }
    },
    "op2" -> {
      flow: FlowIdle,
      dialog: NoDialog,
      sessionPrompt: NoSession,
      optimisticUnblockCartId: "",
      justRestored: false,
      lastSpan: { traceId: 2, spanId: 2, parentTraceId: 0, parentSpanId: 0 }
    }
  )

  pure def stepStartUnblock(w: WorldSnapshot, opId: str, cid: str): TransitionResult = {
    val op = w.operators.get(opId)
    val c = w.carts.get(cid)
    if (isFlowRunning(op.flow) or op.dialog != NoDialog or op.sessionPrompt != NoSession or c.status != Blocked) {
      reject(w)
    } else {
      val newSpanId = w.nextSpanId
      val nextOp = {
        ...op,
        flow: FlowRunning({ actionKind: "Unblock", cartId: cid, step: 0, attempt: prevAttempt(op.flow) + 1 }),
        optimisticUnblockCartId: cid,
        justRestored: false,
        lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
      }
      accept(
        w.carts,
        w.nextBatch,
        w.nextBatch,
        w.operators.set(opId, nextOp),
        newSpanId + 1,
        {
          kind: "StartUnblock",
          op: opId,
          cartId: cid,
          reason: "none",
          validNote: false,
          stepKey: "",
          simulateConflict: false,
          simulateExpired: false,
          outcome: "ClientPending",
          preStatus: c.status
        }
      )
    }
  }

  pure def stepSettleUnblock(w: WorldSnapshot, opId: str, simConflict: bool, simExpired: bool): TransitionResult = {
    val op = w.operators.get(opId)
    match op.flow {
      | FlowRunning(r) =>
        if (r.actionKind != "Unblock") {
          reject(w)
        } else {
          val cid = r.cartId
          val c = w.carts.get(cid)
          if (simExpired) {
            val nextOp = {
              ...op,
              flow: FlowIdle,
              optimisticUnblockCartId: "",
              justRestored: false,
              sessionPrompt: SessionActive({
                pendingKind: "RetryUnblock",
                cartId: cid,
                reason: NoReason,
                validNote: false,
                simulateConflict: simConflict,
                traceId: op.lastSpan.traceId,
                parentSpanId: op.lastSpan.spanId,
                refreshing: false
              })
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "UnblockCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: simConflict,
                simulateExpired: true,
                outcome: "SessionExpired",
                preStatus: c.status
              }
            )
          } else if (simConflict or c.status == InUse) {
            val nextOp = {
              ...op,
              flow: FlowFailed({ actionKind: "Unblock", cartId: cid, attempt: maxInt(1, r.attempt) }),
              optimisticUnblockCartId: "",
              justRestored: false
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "UnblockCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: simConflict,
                simulateExpired: false,
                outcome: "ConflictError",
                preStatus: c.status
              }
            )
          } else {
            val nextCart = { ...c, status: Free, station: NoStation, blockReason: NoReason, hasNote: false }
            val nextOp = {
              ...op,
              flow: FlowSucceeded("Unblock"),
              optimisticUnblockCartId: "",
              justRestored: false
            }
            accept(
              w.carts.set(cid, nextCart),
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "UnblockCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "CommittedUnblock",
                preStatus: c.status
              }
            )
          }
        }
      | _ => reject(w)
    }
  }

  pure def stepOpenBlockDialog(
    w: WorldSnapshot,
    opId: str,
    cid: str,
    r: BlockReasonOpt,
    hasValidNote: bool
  ): TransitionResult = {
    val op = w.operators.get(opId)
    val c = w.carts.get(cid)
    if (op.dialog != NoDialog or op.sessionPrompt != NoSession or isFlowRunning(op.flow) or r == NoReason or c.status == Blocked) {
      reject(w)
    } else {
      val nextOp = {
        ...op,
        flow: FlowPrompting("Block"),
        dialog: BlockDialog({ cartId: cid, reason: r, validNote: hasValidNote, submitting: false }),
        justRestored: false
      }
      accept(
        w.carts,
        w.nextBatch,
        w.nextBatch,
        w.operators.set(opId, nextOp),
        w.nextSpanId,
        {
          kind: "OpenBlockDialog",
          op: opId,
          cartId: cid,
          reason: reasonLabel(r),
          validNote: hasValidNote,
          stepKey: "",
          simulateConflict: false,
          simulateExpired: false,
          outcome: "ClientPrompting",
          preStatus: c.status
        }
      )
    }
  }

  pure def stepUpdateBlockDialogNote(
    w: WorldSnapshot,
    opId: str,
    r: BlockReasonOpt,
    hasValidNote: bool
  ): TransitionResult = {
    val op = w.operators.get(opId)
    match op.dialog {
      | BlockDialog(d) =>
        if (d.submitting or op.sessionPrompt != NoSession or r == NoReason) {
          reject(w)
        } else {
          val c = w.carts.get(d.cartId)
          val nextOp = {
            ...op,
            dialog: BlockDialog({ ...d, reason: r, validNote: hasValidNote }),
            justRestored: false
          }
          accept(
            w.carts,
            w.nextBatch,
            w.nextBatch,
            w.operators.set(opId, nextOp),
            w.nextSpanId,
            {
              kind: "UpdateBlockDialog",
              op: opId,
              cartId: d.cartId,
              reason: reasonLabel(r),
              validNote: hasValidNote,
              stepKey: "",
              simulateConflict: false,
              simulateExpired: false,
              outcome: "ClientPrompting",
              preStatus: c.status
            }
          )
        }
      | _ => reject(w)
    }
  }

  pure def stepCloseDialog(w: WorldSnapshot, opId: str): TransitionResult = {
    val op = w.operators.get(opId)
    if (op.dialog == NoDialog or dialogIsSubmitting(op.dialog) or op.sessionPrompt != NoSession) {
      reject(w)
    } else {
      val nextFlow = if (isFlowPrompting(op.flow)) FlowIdle else op.flow
      val nextOp = {
        ...op,
        flow: nextFlow,
        dialog: NoDialog,
        justRestored: false
      }
      accept(
        w.carts,
        w.nextBatch,
        w.nextBatch,
        w.operators.set(opId, nextOp),
        w.nextSpanId,
        {
          kind: "CloseDialog",
          op: opId,
          cartId: "",
          reason: "none",
          validNote: false,
          stepKey: "",
          simulateConflict: false,
          simulateExpired: false,
          outcome: "ClientClosed",
          preStatus: Free
        }
      )
    }
  }

  pure def stepSubmitBlockDialog(w: WorldSnapshot, opId: str, simExpired: bool): TransitionResult = {
    val op = w.operators.get(opId)
    match op.dialog {
      | BlockDialog(d) =>
        if (d.submitting or op.sessionPrompt != NoSession) {
          reject(w)
        } else {
          val cid = d.cartId
          val c = w.carts.get(cid)
          val requiresLongNote = d.reason == ReasonDamage or d.reason == ReasonOther
          val newSpanId = w.nextSpanId
          if (simExpired) {
            val nextOp = {
              ...op,
              flow: FlowIdle,
              justRestored: false,
              lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 },
              sessionPrompt: SessionActive({
                pendingKind: "RetryBlock",
                cartId: cid,
                reason: d.reason,
                validNote: d.validNote,
                simulateConflict: false,
                traceId: newSpanId,
                parentSpanId: newSpanId,
                refreshing: false
              })
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "BlockCart",
                op: opId,
                cartId: cid,
                reason: reasonLabel(d.reason),
                validNote: d.validNote,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: true,
                outcome: "SessionExpired",
                preStatus: c.status
              }
            )
          } else if (requiresLongNote and not(d.validNote)) {
            val nextOp = {
              ...op,
              justRestored: false,
              lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "BlockCart",
                op: opId,
                cartId: cid,
                reason: reasonLabel(d.reason),
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ApiError",
                preStatus: c.status
              }
            )
          } else {
            val nextCart = {
              ...c,
              status: Blocked,
              station: NoStation,
              blockReason: d.reason,
              hasNote: d.validNote
            }
            val nextOp = {
              ...op,
              flow: FlowSucceeded("Block"),
              dialog: NoDialog,
              justRestored: false,
              lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
            }
            accept(
              w.carts.set(cid, nextCart),
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "BlockCart",
                op: opId,
                cartId: cid,
                reason: reasonLabel(d.reason),
                validNote: d.validNote,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "CommittedBlock",
                preStatus: c.status
              }
            )
          }
        }
      | _ => reject(w)
    }
  }

  pure def stepPreflightRelease(w: WorldSnapshot, opId: str, cid: str, simExpired: bool): TransitionResult = {
    val op = w.operators.get(opId)
    val c = w.carts.get(cid)
    if (op.dialog != NoDialog or op.sessionPrompt != NoSession or isFlowRunning(op.flow)) {
      reject(w)
    } else {
      val newSpanId = w.nextSpanId
      if (simExpired) {
        val nextOp = {
          ...op,
          flow: FlowIdle,
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 },
          sessionPrompt: SessionActive({
            pendingKind: "RetryPreflightRelease",
            cartId: cid,
            reason: NoReason,
            validNote: false,
            simulateConflict: false,
            traceId: newSpanId,
            parentSpanId: newSpanId,
            refreshing: false
          })
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightRelease",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: true,
            outcome: "SessionExpired",
            preStatus: c.status
          }
        )
      } else if (c.status == InUse) {
        val nextOp = {
          ...op,
          flow: FlowFailed({ actionKind: "Release", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightRelease",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: false,
            outcome: "CartInUseError",
            preStatus: c.status
          }
        )
      } else if (c.status == Blocked) {
        val nextOp = {
          ...op,
          flow: FlowFailed({ actionKind: "Release", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightRelease",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: false,
            outcome: "ApiError",
            preStatus: c.status
          }
        )
      } else {
        val nextOp = {
          ...op,
          flow: FlowPrompting("Release"),
          dialog: ReleaseAlert({ cartId: cid, originTraceId: newSpanId, originSpanId: newSpanId, submitting: false }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightRelease",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: false,
            outcome: "PreflightOk",
            preStatus: c.status
          }
        )
      }
    }
  }

  pure def stepConfirmRelease(w: WorldSnapshot, opId: str, simExpired: bool): TransitionResult = {
    val op = w.operators.get(opId)
    match op.dialog {
      | ReleaseAlert(r) =>
        if (r.submitting or op.sessionPrompt != NoSession) {
          reject(w)
        } else {
          val cid = r.cartId
          val c = w.carts.get(cid)
          val newSpanId = w.nextSpanId
          val continuedSpan = {
            traceId: r.originTraceId,
            spanId: newSpanId,
            parentTraceId: r.originTraceId,
            parentSpanId: r.originSpanId
          }
          if (simExpired) {
            val nextOp = {
              ...op,
              flow: FlowIdle,
              justRestored: false,
              lastSpan: continuedSpan,
              sessionPrompt: SessionActive({
                pendingKind: "RetryRelease",
                cartId: cid,
                reason: NoReason,
                validNote: false,
                simulateConflict: false,
                traceId: r.originTraceId,
                parentSpanId: newSpanId,
                refreshing: false
              })
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "ReleaseCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: true,
                outcome: "SessionExpired",
                preStatus: c.status
              }
            )
          } else if (c.status == InUse) {
            val nextOp = {
              ...op,
              dialog: NoDialog,
              flow: FlowFailed({ actionKind: "Release", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
              justRestored: false,
              lastSpan: continuedSpan
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "ReleaseCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "CartInUseError",
                preStatus: c.status
              }
            )
          } else if (c.status == Blocked) {
            val nextOp = {
              ...op,
              dialog: NoDialog,
              flow: FlowFailed({ actionKind: "Release", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
              justRestored: false,
              lastSpan: continuedSpan
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "ReleaseCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ApiError",
                preStatus: c.status
              }
            )
          } else {
            val nextCart = {
              ...c,
              status: Free,
              station: NoStation,
              blockReason: NoReason,
              hasNote: false,
              pickCount: 0,
              warningCount: 0
            }
            val nextOp = {
              ...op,
              dialog: NoDialog,
              flow: FlowSucceeded("Release"),
              justRestored: false,
              lastSpan: continuedSpan
            }
            accept(
              w.carts.set(cid, nextCart),
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              newSpanId + 1,
              {
                kind: "ReleaseCart",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "CommittedRelease",
                preStatus: c.status
              }
            )
          }
        }
      | _ => reject(w)
    }
  }

  pure def stepPreflightDispatch(
    w: WorldSnapshot,
    opId: str,
    cid: str,
    simConflict: bool,
    simExpired: bool
  ): TransitionResult = {
    val op = w.operators.get(opId)
    val c = w.carts.get(cid)
    if (op.dialog != NoDialog or op.sessionPrompt != NoSession or isFlowRunning(op.flow)) {
      reject(w)
    } else {
      val newSpanId = w.nextSpanId
      if (simExpired) {
        val nextOp = {
          ...op,
          flow: FlowIdle,
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 },
          sessionPrompt: SessionActive({
            pendingKind: "RetryPreflightDispatch",
            cartId: cid,
            reason: NoReason,
            validNote: false,
            simulateConflict: simConflict,
            traceId: newSpanId,
            parentSpanId: newSpanId,
            refreshing: false
          })
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightDispatch",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: simConflict,
            simulateExpired: true,
            outcome: "SessionExpired",
            preStatus: c.status
          }
        )
      } else if (simConflict or c.status == InUse) {
        val nextOp = {
          ...op,
          flow: FlowFailed({ actionKind: "Dispatch", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightDispatch",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: simConflict,
            simulateExpired: false,
            outcome: "ConflictError",
            preStatus: c.status
          }
        )
      } else if (c.status == Blocked) {
        val nextOp = {
          ...op,
          flow: FlowFailed({ actionKind: "Dispatch", cartId: cid, attempt: maxInt(1, prevAttempt(op.flow)) }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightDispatch",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: false,
            outcome: "ApiError",
            preStatus: c.status
          }
        )
      } else {
        val nextOp = {
          ...op,
          flow: FlowPrompting("Dispatch"),
          dialog: DispatchModal({
            cartId: cid,
            warningCount: c.warningCount,
            validAuditNote: false,
            originTraceId: newSpanId,
            originSpanId: newSpanId
          }),
          justRestored: false,
          lastSpan: { traceId: newSpanId, spanId: newSpanId, parentTraceId: 0, parentSpanId: 0 }
        }
        accept(
          w.carts,
          w.nextBatch,
          w.nextBatch,
          w.operators.set(opId, nextOp),
          newSpanId + 1,
          {
            kind: "PreflightDispatch",
            op: opId,
            cartId: cid,
            reason: "none",
            validNote: false,
            stepKey: "",
            simulateConflict: false,
            simulateExpired: false,
            outcome: "PreflightOk",
            preStatus: c.status
          }
        )
      }
    }
  }

  pure def stepConfirmDispatch(w: WorldSnapshot, opId: str, validAuditNote: bool): TransitionResult = {
    val op = w.operators.get(opId)
    match op.dialog {
      | DispatchModal(d) =>
        if (op.sessionPrompt != NoSession or (d.warningCount > 0 and not(validAuditNote))) {
          reject(w)
        } else {
          val newSpanId = w.nextSpanId
          val nextOp = {
            ...op,
            dialog: NoDialog,
            flow: FlowRunning({ actionKind: "Dispatch", cartId: d.cartId, step: 0, attempt: prevAttempt(op.flow) + 1 }),
            justRestored: false,
            lastSpan: {
              traceId: d.originTraceId,
              spanId: newSpanId,
              parentTraceId: d.originTraceId,
              parentSpanId: d.originSpanId
            }
          }
          accept(
            w.carts,
            w.nextBatch,
            w.nextBatch,
            w.operators.set(opId, nextOp),
            newSpanId + 1,
            {
              kind: "StartDispatchStream",
              op: opId,
              cartId: d.cartId,
              reason: "none",
              validNote: validAuditNote,
              stepKey: "",
              simulateConflict: false,
              simulateExpired: false,
              outcome: "ClientPending",
              preStatus: w.carts.get(d.cartId).status
            }
          )
        }
      | _ => reject(w)
    }
  }

  pure def stepDispatchStep(w: WorldSnapshot, opId: str, validAuditNote: bool, simExpired: bool): TransitionResult = {
    val op = w.operators.get(opId)
    match op.flow {
      | FlowRunning(r) =>
        if (r.actionKind != "Dispatch" or r.step >= 4) {
          reject(w)
        } else {
          val cid = r.cartId
          val c = w.carts.get(cid)
          val nextStepNum = r.step + 1
          val sk = stepName(nextStepNum)
          if (simExpired) {
            val nextOp = {
              ...op,
              flow: FlowIdle,
              justRestored: false,
              sessionPrompt: SessionActive({
                pendingKind: "RetryDispatchStream",
                cartId: cid,
                reason: NoReason,
                validNote: validAuditNote,
                simulateConflict: false,
                traceId: op.lastSpan.traceId,
                parentSpanId: op.lastSpan.spanId,
                refreshing: false
              })
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: validAuditNote,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: true,
                outcome: "SessionExpired",
                preStatus: c.status
              }
            )
          } else if (c.status == InUse) {
            val nextOp = {
              ...op,
              flow: FlowFailed({ actionKind: "Dispatch", cartId: cid, attempt: maxInt(1, r.attempt) }),
              justRestored: false
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: validAuditNote,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ConflictError",
                preStatus: c.status
              }
            )
          } else if (c.status == Blocked) {
            val nextOp = {
              ...op,
              flow: FlowFailed({ actionKind: "Dispatch", cartId: cid, attempt: maxInt(1, r.attempt) }),
              justRestored: false
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: validAuditNote,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ApiError",
                preStatus: c.status
              }
            )
          } else if (nextStepNum == 1 and c.warningCount > 0 and not(validAuditNote)) {
            val nextOp = {
              ...op,
              flow: FlowFailed({ actionKind: "Dispatch", cartId: cid, attempt: maxInt(1, r.attempt) }),
              justRestored: false
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: false,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ApiError",
                preStatus: c.status
              }
            )
          } else if (nextStepNum < 4) {
            val nextOp = {
              ...op,
              flow: FlowRunning({ actionKind: "Dispatch", cartId: cid, step: nextStepNum, attempt: r.attempt }),
              justRestored: false
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: validAuditNote,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: false,
                outcome: "StepOk",
                preStatus: c.status
              }
            )
          } else {
            val allocated = w.nextBatch
            val nextCart = {
              ...c,
              status: Dispatched,
              station: NoStation,
              blockReason: NoReason,
              hasNote: validAuditNote,
              lastBatch: allocated
            }
            val nextOp = {
              ...op,
              flow: FlowSucceeded("Dispatch"),
              justRestored: false
            }
            accept(
              w.carts.set(cid, nextCart),
              allocated + 1,
              allocated,
              w.operators.set(opId, nextOp),
              w.nextSpanId,
              {
                kind: "DispatchCartStep",
                op: opId,
                cartId: cid,
                reason: "none",
                validNote: validAuditNote,
                stepKey: sk,
                simulateConflict: false,
                simulateExpired: false,
                outcome: "CommittedDispatch",
                preStatus: c.status
              }
            )
          }
        }
      | _ => reject(w)
    }
  }

  pure def stepCancelDispatch(w: WorldSnapshot, opId: str): TransitionResult = {
    val op = w.operators.get(opId)
    match op.flow {
      | FlowRunning(r) =>
        if (r.actionKind != "Dispatch") {
          reject(w)
        } else {
          val nextOp = {
            ...op,
            flow: FlowSucceeded("Cancelled"),
            justRestored: false
          }
          accept(
            w.carts,
            w.nextBatch,
            w.nextBatch,
            w.operators.set(opId, nextOp),
            w.nextSpanId,
            {
              kind: "CancelDispatch",
              op: opId,
              cartId: r.cartId,
              reason: "none",
              validNote: false,
              stepKey: "",
              simulateConflict: false,
              simulateExpired: false,
              outcome: "Interrupted",
              preStatus: w.carts.get(r.cartId).status
            }
          )
        }
      | _ => reject(w)
    }
  }

  pure def stepConfirmSessionRefresh(w: WorldSnapshot, opId: str): TransitionResult = {
    val op = w.operators.get(opId)
    match op.sessionPrompt {
      | SessionActive(s) =>
        if (s.refreshing) {
          reject(w)
        } else {
          val c = w.carts.get(s.cartId)
          val refreshSpanId = w.nextSpanId
          val replaySpanId = w.nextSpanId + 1
          val unifiedSpan = {
            traceId: s.traceId,
            spanId: replaySpanId,
            parentTraceId: s.traceId,
            parentSpanId: refreshSpanId
          }
          if (s.pendingKind == "RetryBlock") {
            val requiresLongNote = s.reason == ReasonDamage or s.reason == ReasonOther
            if (requiresLongNote and not(s.validNote)) {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayBlockCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: reasonLabel(s.reason),
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "ApiError",
                  preStatus: c.status
                }
              )
            } else {
              val nextCart = {
                ...c,
                status: Blocked,
                station: NoStation,
                blockReason: s.reason,
                hasNote: s.validNote
              }
              val nextOp = {
                ...op,
                dialog: NoDialog,
                sessionPrompt: NoSession,
                flow: FlowSucceeded("Block"),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts.set(s.cartId, nextCart),
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayBlockCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: reasonLabel(s.reason),
                  validNote: s.validNote,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "CommittedBlock",
                  preStatus: c.status
                }
              )
            }
          } else if (s.pendingKind == "RetryUnblock") {
            if (s.simulateConflict or c.status == InUse) {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowFailed({ actionKind: "Unblock", cartId: s.cartId, attempt: maxInt(1, prevAttempt(op.flow)) }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayUnblockCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: s.simulateConflict,
                  simulateExpired: false,
                  outcome: "ConflictError",
                  preStatus: c.status
                }
              )
            } else {
              val nextCart = { ...c, status: Free, station: NoStation, blockReason: NoReason, hasNote: false }
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowSucceeded("Unblock"),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts.set(s.cartId, nextCart),
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayUnblockCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "CommittedUnblock",
                  preStatus: c.status
                }
              )
            }
          } else if (s.pendingKind == "RetryPreflightRelease") {
            if (c.status == InUse or c.status == Blocked) {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowFailed({ actionKind: "Release", cartId: s.cartId, attempt: maxInt(1, prevAttempt(op.flow)) }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayPreflightRelease",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: if (c.status == InUse) "CartInUseError" else "ApiError",
                  preStatus: c.status
                }
              )
            } else {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowPrompting("Release"),
                dialog: ReleaseAlert({
                  cartId: s.cartId,
                  originTraceId: s.traceId,
                  originSpanId: replaySpanId,
                  submitting: false
                }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayPreflightRelease",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "PreflightOk",
                  preStatus: c.status
                }
              )
            }
          } else if (s.pendingKind == "RetryRelease") {
            if (c.status == InUse or c.status == Blocked) {
              val nextOp = {
                ...op,
                dialog: NoDialog,
                sessionPrompt: NoSession,
                flow: FlowFailed({ actionKind: "Release", cartId: s.cartId, attempt: maxInt(1, prevAttempt(op.flow)) }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayReleaseCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: if (c.status == InUse) "CartInUseError" else "ApiError",
                  preStatus: c.status
                }
              )
            } else {
              val nextCart = {
                ...c,
                status: Free,
                station: NoStation,
                blockReason: NoReason,
                hasNote: false,
                pickCount: 0,
                warningCount: 0
              }
              val nextOp = {
                ...op,
                dialog: NoDialog,
                sessionPrompt: NoSession,
                flow: FlowSucceeded("Release"),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts.set(s.cartId, nextCart),
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayReleaseCart",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "CommittedRelease",
                  preStatus: c.status
                }
              )
            }
          } else if (s.pendingKind == "RetryPreflightDispatch") {
            if (s.simulateConflict or c.status == InUse or c.status == Blocked) {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowFailed({ actionKind: "Dispatch", cartId: s.cartId, attempt: maxInt(1, prevAttempt(op.flow)) }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayPreflightDispatch",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: s.simulateConflict,
                  simulateExpired: false,
                  outcome: if (c.status == Blocked and not(s.simulateConflict)) "ApiError" else "ConflictError",
                  preStatus: c.status
                }
              )
            } else {
              val nextOp = {
                ...op,
                sessionPrompt: NoSession,
                flow: FlowPrompting("Dispatch"),
                dialog: DispatchModal({
                  cartId: s.cartId,
                  warningCount: c.warningCount,
                  validAuditNote: false,
                  originTraceId: s.traceId,
                  originSpanId: replaySpanId
                }),
                justRestored: false,
                lastSpan: unifiedSpan
              }
              accept(
                w.carts,
                w.nextBatch,
                w.nextBatch,
                w.operators.set(opId, nextOp),
                replaySpanId + 1,
                {
                  kind: "ReplayPreflightDispatch",
                  op: opId,
                  cartId: s.cartId,
                  reason: "none",
                  validNote: false,
                  stepKey: "",
                  simulateConflict: false,
                  simulateExpired: false,
                  outcome: "PreflightOk",
                  preStatus: c.status
                }
              )
            }
          } else {
            val nextOp = {
              ...op,
              dialog: NoDialog,
              sessionPrompt: NoSession,
              flow: FlowRunning({ actionKind: "Dispatch", cartId: s.cartId, step: 0, attempt: prevAttempt(op.flow) + 1 }),
              justRestored: false,
              lastSpan: unifiedSpan
            }
            accept(
              w.carts,
              w.nextBatch,
              w.nextBatch,
              w.operators.set(opId, nextOp),
              replaySpanId + 1,
              {
                kind: "ReplayStartDispatch",
                op: opId,
                cartId: s.cartId,
                reason: "none",
                validNote: s.validNote,
                stepKey: "",
                simulateConflict: false,
                simulateExpired: false,
                outcome: "ClientPending",
                preStatus: c.status
              }
            )
          }
        }
      | NoSession => reject(w)
    }
  }

  pure def stepHistoryRestore(w: WorldSnapshot, opId: str): TransitionResult = {
    val op = w.operators.get(opId)
    val restoredFlow = if (isFlowRunning(op.flow) or isFlowPrompting(op.flow)) FlowIdle else op.flow
    val restoredDialog = match op.dialog {
      | BlockDialog(b) => BlockDialog({ ...b, submitting: false })
      | ReleaseAlert(r) => ReleaseAlert({ ...r, submitting: false })
      | _ => NoDialog
    }
    val restoredSession = match op.sessionPrompt {
      | SessionActive(s) => SessionActive({ ...s, refreshing: false })
      | NoSession => NoSession
    }
    val nextOp = {
      ...op,
      flow: restoredFlow,
      dialog: restoredDialog,
      sessionPrompt: restoredSession,
      optimisticUnblockCartId: "",
      justRestored: true
    }
    accept(
      w.carts,
      w.nextBatch,
      w.nextBatch,
      w.operators.set(opId, nextOp),
      w.nextSpanId,
      {
        kind: "HistoryRestore",
        op: opId,
        cartId: "",
        reason: "none",
        validNote: false,
        stepKey: "",
        simulateConflict: false,
        simulateExpired: false,
        outcome: "Restored",
        preStatus: Free
      }
    )
  }

  pure def stepBuggyUnguardedDispatchErp(w: WorldSnapshot, opId: str, cid: str): TransitionResult = {
    val op = w.operators.get(opId)
    val c = w.carts.get(cid)
    val allocated = w.nextBatch
    // Intentionally omits Blocked / InUse checks and keeps stale blockReason/station
    val nextCart = { ...c, status: Dispatched, hasNote: true, lastBatch: allocated }
    val nextOp = { ...op, flow: FlowSucceeded("Dispatch"), justRestored: false }
    accept(
      w.carts.set(cid, nextCart),
      allocated + 1,
      allocated,
      w.operators.set(opId, nextOp),
      w.nextSpanId,
      {
        kind: "BuggyDispatchErp",
        op: opId,
        cartId: cid,
        reason: "none",
        validNote: true,
        stepKey: "erp",
        simulateConflict: false,
        simulateExpired: false,
        outcome: "CommittedDispatch",
        preStatus: c.status
      }
    )
  }

  var carts: str -> Cart
  var nextBatch: int
  var prevNextBatch: int
  var operators: str -> OperatorState
  var nextSpanId: int
  var lastAction: ActionEvent

  pure def currentWorld(
    c: str -> Cart,
    nb: int,
    pnb: int,
    ops: str -> OperatorState,
    ns: int,
    la: ActionEvent
  ): WorldSnapshot = {
    carts: c,
    nextBatch: nb,
    prevNextBatch: pnb,
    operators: ops,
    nextSpanId: ns,
    lastAction: la
  }

  action commitTransition(res: TransitionResult): bool = all {
    res.ok,
    carts' = res.world.carts,
    nextBatch' = res.world.nextBatch,
    prevNextBatch' = res.world.prevNextBatch,
    operators' = res.world.operators,
    nextSpanId' = res.world.nextSpanId,
    lastAction' = res.world.lastAction
  }

  action init: bool = all {
    carts' = seedCarts,
    nextBatch' = 1,
    prevNextBatch' = 1,
    operators' = seedOperators,
    nextSpanId' = 3,
    lastAction' = {
      kind: "Init",
      op: "system",
      cartId: "",
      reason: "none",
      validNote: false,
      stepKey: "",
      simulateConflict: false,
      simulateExpired: false,
      outcome: "Initialized",
      preStatus: Free
    }
  }

  action startUnblock(opId: str, cid: str): bool =
    commitTransition(stepStartUnblock(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, cid))

  action settleUnblock(opId: str, simConflict: bool, simExpired: bool): bool =
    commitTransition(stepSettleUnblock(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, simConflict, simExpired))

  action openBlockDialog(opId: str, cid: str, r: BlockReasonOpt, hasValidNote: bool): bool =
    commitTransition(stepOpenBlockDialog(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, cid, r, hasValidNote))

  action updateBlockDialogNote(opId: str, r: BlockReasonOpt, hasValidNote: bool): bool =
    commitTransition(stepUpdateBlockDialogNote(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, r, hasValidNote))

  action closeDialog(opId: str): bool =
    commitTransition(stepCloseDialog(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId))

  action submitBlockDialog(opId: str, simExpired: bool): bool =
    commitTransition(stepSubmitBlockDialog(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, simExpired))

  action preflightRelease(opId: str, cid: str, simExpired: bool): bool =
    commitTransition(stepPreflightRelease(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, cid, simExpired))

  action confirmRelease(opId: str, simExpired: bool): bool =
    commitTransition(stepConfirmRelease(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, simExpired))

  action preflightDispatch(opId: str, cid: str, simConflict: bool, simExpired: bool): bool =
    commitTransition(stepPreflightDispatch(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, cid, simConflict, simExpired))

  action confirmDispatch(opId: str, validAuditNote: bool): bool =
    commitTransition(stepConfirmDispatch(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, validAuditNote))

  action dispatchStep(opId: str, validAuditNote: bool, simExpired: bool): bool =
    commitTransition(stepDispatchStep(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, validAuditNote, simExpired))

  action cancelDispatch(opId: str): bool =
    commitTransition(stepCancelDispatch(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId))

  action confirmSessionRefresh(opId: str): bool =
    commitTransition(stepConfirmSessionRefresh(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId))

  action historyRestore(opId: str): bool =
    commitTransition(stepHistoryRestore(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId))

  action buggyUnguardedDispatchErp(opId: str, cid: str): bool =
    commitTransition(stepBuggyUnguardedDispatchErp(currentWorld(carts, nextBatch, prevNextBatch, operators, nextSpanId, lastAction), opId, cid))

  action step: bool = {
    nondet opId = oneOf(OPS)
    nondet cid = oneOf(CART_IDS)
    nondet reason = oneOf(REASONS)
    nondet validNote = oneOf(BOOLS)
    nondet simConflict = oneOf(BOOLS)
    nondet simExpired = oneOf(BOOLS)
    any {
      startUnblock(opId, cid),
      settleUnblock(opId, simConflict, simExpired),
      openBlockDialog(opId, cid, reason, validNote),
      updateBlockDialogNote(opId, reason, validNote),
      closeDialog(opId),
      submitBlockDialog(opId, simExpired),
      preflightRelease(opId, cid, simExpired),
      confirmRelease(opId, simExpired),
      preflightDispatch(opId, cid, simConflict, simExpired),
      confirmDispatch(opId, validNote),
      dispatchStep(opId, validNote, simExpired),
      cancelDispatch(opId),
      confirmSessionRefresh(opId),
      historyRestore(opId)
    }
  }

  // --- Safety Invariants ---

  // Inv 1: Cart status and side metadata remain strictly consistent
  val cartRepresentationInv: bool = CART_IDS.forall(cid => {
    val c = carts.get(cid)
    and {
      (c.status == Blocked).iff(c.blockReason != NoReason),
      (c.status == InUse).iff(c.station != NoStation)
    }
  })

  // Inv 2: Neither ReleaseCart nor DispatchCartStep can succeed on Blocked or InUse carts
  val noDispatchedWhileBlockedOrInUse: bool = and {
    (lastAction.outcome == "CommittedDispatch" or lastAction.outcome == "CommittedRelease").implies(
      lastAction.preStatus != Blocked and lastAction.preStatus != InUse
    ),
    CART_IDS.forall(cid => {
      val c = carts.get(cid)
      (c.status == Dispatched).implies(and {
        c.blockReason == NoReason,
        c.station == NoStation,
        c.lastBatch >= 1
      })
    })
  }

  // Inv 3: Batch numbers are strictly monotonic and increment iff an "erp" commit occurred
  val batchMonotonicity: bool = and {
    nextBatch >= 1,
    nextBatch >= prevNextBatch,
    (lastAction.outcome == "CommittedDispatch").implies(nextBatch == prevNextBatch + 1),
    (lastAction.outcome != "CommittedDispatch").implies(nextBatch == prevNextBatch),
    CART_IDS.forall(cid => {
      val c = carts.get(cid)
      c.lastBatch >= 0 and c.lastBatch < nextBatch
    })
  }

  // Inv 4: History restore never leaves live Running/Prompting states, optimistic patches, or submitting flags
  val noRunningAfterRestore: bool = OPS.forall(opId => {
    val op = operators.get(opId)
    op.justRestored.implies(and {
      not(isFlowRunning(op.flow)),
      not(isFlowPrompting(op.flow)),
      op.optimisticUnblockCartId == "",
      not(dialogIsSubmitting(op.dialog)),
      not(sessionIsRefreshing(op.sessionPrompt))
    })
  })

  // Inv 5: Command.withParentSpan preserves unified traceId and strict span causality across prompts/refresh
  val unifiedTraceParenting: bool = OPS.forall(opId => {
    val op = operators.get(opId)
    val dOk = match op.dialog {
      | ReleaseAlert(r) => r.originTraceId >= 1 and r.originSpanId >= 1
      | DispatchModal(d) => d.originTraceId >= 1 and d.originSpanId >= 1
      | _ => true
    }
    val sOk = match op.sessionPrompt {
      | SessionActive(s) => s.traceId >= 1 and s.parentSpanId >= 1
      | NoSession => true
    }
    and {
      op.lastSpan.traceId >= 1,
      op.lastSpan.spanId >= 1,
      (op.lastSpan.parentSpanId > 0).implies(
        op.lastSpan.traceId == op.lastSpan.parentTraceId and op.lastSpan.spanId > op.lastSpan.parentSpanId
      ),
      dOk,
      sOk
    }
  })

  val allInvariants: bool = and {
    cartRepresentationInv,
    noDispatchedWhileBlockedOrInUse,
    batchMonotonicity,
    noRunningAfterRestore,
    unifiedTraceParenting
  }

  // --- Quint Scenario Tests ---

  run happyPathDispatchAndOptimisticUnblockTest = init
    .then(startUnblock("op1", "cart-309"))
    .expect(operators.get("op1").optimisticUnblockCartId == "cart-309")
    .then(settleUnblock("op1", true, false))
    .expect(
      carts.get("cart-309").status == Blocked and
      operators.get("op1").optimisticUnblockCartId == "" and
      lastAction.outcome == "ConflictError"
    )
    .then(startUnblock("op1", "cart-309"))
    .then(settleUnblock("op1", false, false))
    .expect(carts.get("cart-309").status == Free and lastAction.outcome == "CommittedUnblock")
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(dispatchStep("op1", false, false))
    .then(dispatchStep("op1", false, false))
    .then(dispatchStep("op1", false, false))
    .then(dispatchStep("op1", false, false))
    .expect(and {
      allInvariants,
      carts.get("cart-101").status == Dispatched,
      carts.get("cart-101").lastBatch == 1,
      nextBatch == 2
    })

  run sessionExpiryRecoveryTest = init
    .then(openBlockDialog("op1", "cart-101", ReasonDamage, true))
    .then(submitBlockDialog("op1", true))
    .expect(lastAction.outcome == "SessionExpired")
    .then(confirmSessionRefresh("op1"))
    .expect(and {
      allInvariants,
      carts.get("cart-101").status == Blocked,
      carts.get("cart-101").blockReason == ReasonDamage,
      carts.get("cart-101").hasNote,
      operators.get("op1").lastSpan.parentSpanId > 0,
      operators.get("op1").lastSpan.traceId == operators.get("op1").lastSpan.parentTraceId
    })

  run midStreamCancelAndRestoreTest = init
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(dispatchStep("op1", false, false))
    .then(dispatchStep("op1", false, false))
    .then(cancelDispatch("op1"))
    .expect(
      carts.get("cart-101").status == Free and
      nextBatch == 1 and
      lastAction.outcome == "Interrupted"
    )
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(historyRestore("op1"))
    .expect(and {
      allInvariants,
      operators.get("op1").justRestored,
      operators.get("op1").flow == FlowIdle,
      carts.get("cart-101").status == Free,
      nextBatch == 1
    })

  run guardedConcurrentBlockRejectsDispatchTest = init
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(dispatchStep("op1", false, false))
    .then(openBlockDialog("op2", "cart-101", ReasonDamage, true))
    .then(submitBlockDialog("op2", false))
    .expect(carts.get("cart-101").status == Blocked and carts.get("cart-101").blockReason == ReasonDamage)
    .then(dispatchStep("op1", false, false))
    .expect(and {
      allInvariants,
      lastAction.outcome == "ApiError",
      carts.get("cart-101").status == Blocked,
      carts.get("cart-101").lastBatch == 0,
      nextBatch == 1
    })

  // Negative control: unguarded dispatch after concurrent block violates both representation and dispatch safety invariants
  run unguardedDispatchCounterexampleTest = init
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(dispatchStep("op1", false, false))
    .then(openBlockDialog("op2", "cart-101", ReasonDamage, true))
    .then(submitBlockDialog("op2", false))
    .then(buggyUnguardedDispatchErp("op1", "cart-101"))
    .expect(and {
      not(cartRepresentationInv),
      not(noDispatchedWhileBlockedOrInUse),
      carts.get("cart-101").status == Dispatched,
      carts.get("cart-101").blockReason == ReasonDamage
    })

  // Comprehensive deterministic multi-operator conformance trace replayed 1:1 against WarehouseStore in Vitest
  run conformanceScenarioTest = init
    .then(startUnblock("op1", "cart-309"))
    .then(settleUnblock("op1", true, false))
    .then(startUnblock("op1", "cart-309"))
    .then(settleUnblock("op1", false, false))
    .then(preflightDispatch("op1", "cart-101", false, false))
    .then(confirmDispatch("op1", false))
    .then(dispatchStep("op1", false, false))
    .then(openBlockDialog("op2", "cart-101", ReasonDamage, false))
    .then(submitBlockDialog("op2", false))
    .then(historyRestore("op2"))
    .then(updateBlockDialogNote("op2", ReasonDamage, true))
    .then(submitBlockDialog("op2", false))
    .then(dispatchStep("op1", false, false))
    .then(preflightRelease("op1", "cart-101", false))
    .then(preflightRelease("op2", "cart-204", false))
    .then(preflightDispatch("op2", "cart-102", false, true))
    .then(confirmSessionRefresh("op2"))
    .then(confirmDispatch("op2", true))
    .then(dispatchStep("op2", true, false))
    .then(dispatchStep("op2", true, false))
    .then(dispatchStep("op2", true, false))
    .then(dispatchStep("op2", true, false))
    .then(preflightRelease("op1", "cart-309", false))
    .then(confirmRelease("op1", false))
    .expect(and {
      allInvariants,
      carts.get("cart-101").status == Blocked,
      carts.get("cart-101").blockReason == ReasonDamage,
      carts.get("cart-102").status == Dispatched,
      carts.get("cart-102").lastBatch == 1,
      carts.get("cart-204").status == InUse,
      carts.get("cart-309").status == Free,
      nextBatch == 2
    })
}
