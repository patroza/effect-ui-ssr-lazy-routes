import { Schema } from "effect"
import * as JsonString from "../../src/lib/jsonString.ts"
import type * as Warehouse from "../../src/warehouse/domain/Warehouse.ts"

const ItfEmptyTuple = Schema.Struct({
  "#tup": Schema.Tuple([])
})

const ItfBigInt = Schema.Struct({
  "#bigint": Schema.String
})
type ItfBigIntValue = typeof ItfBigInt.Type

const QuintCartStatus = Schema.Literals(["Free", "InUse", "Blocked", "Dispatched"])
type QuintCartStatusTag = typeof QuintCartStatus.Type

const QuintBlockReasonOpt = Schema.Literals([
  "NoReason",
  "ReasonMaintenance",
  "ReasonDamage",
  "ReasonInventory",
  "ReasonOther"
])

const QuintStationOpt = Schema.Literals(["NoStation", "StationPackB"])

const unitVariant = <S extends Schema.Top>(tag: S) =>
  Schema.Struct({
    tag,
    value: ItfEmptyTuple
  })

const itfOption = <S extends Schema.Top>(inner: S) =>
  Schema.Union([
    Schema.Struct({
      tag: Schema.Literal("None"),
      value: ItfEmptyTuple
    }),
    Schema.Struct({
      tag: Schema.Literal("Some"),
      value: inner
    })
  ])

const itfMap = <K extends Schema.Top, V extends Schema.Top>(key: K, value: V) =>
  Schema.Struct({
    "#map": Schema.Array(Schema.Tuple([key, value]))
  })

const QuintCart = Schema.Struct({
  id: Schema.String,
  status: unitVariant(QuintCartStatus),
  station: unitVariant(QuintStationOpt),
  blockReason: unitVariant(QuintBlockReasonOpt),
  hasNote: Schema.Boolean,
  pickCount: ItfBigInt,
  warningCount: ItfBigInt,
  lastBatch: ItfBigInt
})
export type QuintCart = typeof QuintCart.Type

const QuintFlowState = Schema.Union([
  Schema.Struct({ tag: Schema.Literal("FlowIdle"), value: ItfEmptyTuple }),
  Schema.Struct({ tag: Schema.Literal("FlowPrompting"), value: Schema.String }),
  Schema.Struct({
    tag: Schema.Literal("FlowRunning"),
    value: Schema.Struct({
      actionKind: Schema.String,
      attempt: ItfBigInt,
      cartId: Schema.String,
      step: ItfBigInt
    })
  }),
  Schema.Struct({ tag: Schema.Literal("FlowSucceeded"), value: Schema.String }),
  Schema.Struct({
    tag: Schema.Literal("FlowFailed"),
    value: Schema.Struct({
      actionKind: Schema.String,
      attempt: ItfBigInt,
      cartId: Schema.String
    })
  })
])

const QuintDialogState = Schema.Union([
  Schema.Struct({ tag: Schema.Literal("NoDialog"), value: ItfEmptyTuple }),
  Schema.Struct({
    tag: Schema.Literal("BlockDialog"),
    value: Schema.Struct({
      cartId: Schema.String,
      reason: unitVariant(QuintBlockReasonOpt),
      submitting: Schema.Boolean,
      validNote: Schema.Boolean
    })
  }),
  Schema.Struct({
    tag: Schema.Literal("ReleaseAlert"),
    value: Schema.Struct({
      cartId: Schema.String,
      originSpanId: ItfBigInt,
      originTraceId: ItfBigInt,
      submitting: Schema.Boolean
    })
  }),
  Schema.Struct({
    tag: Schema.Literal("DispatchModal"),
    value: Schema.Struct({
      cartId: Schema.String,
      originSpanId: ItfBigInt,
      originTraceId: ItfBigInt,
      validAuditNote: Schema.Boolean,
      warningCount: ItfBigInt
    })
  })
])

const QuintSessionPromptState = Schema.Union([
  Schema.Struct({ tag: Schema.Literal("NoSession"), value: ItfEmptyTuple }),
  Schema.Struct({
    tag: Schema.Literal("SessionActive"),
    value: Schema.Struct({
      cartId: Schema.String,
      parentSpanId: ItfBigInt,
      pendingKind: Schema.String,
      reason: unitVariant(QuintBlockReasonOpt),
      refreshing: Schema.Boolean,
      simulateConflict: Schema.Boolean,
      traceId: ItfBigInt,
      validNote: Schema.Boolean
    })
  })
])

const QuintSpanRecord = Schema.Struct({
  parentSpanId: ItfBigInt,
  parentTraceId: ItfBigInt,
  spanId: ItfBigInt,
  traceId: ItfBigInt
})

const QuintOperatorState = Schema.Struct({
  dialog: QuintDialogState,
  flow: QuintFlowState,
  justRestored: Schema.Boolean,
  lastSpan: QuintSpanRecord,
  optimisticUnblockCartId: Schema.String,
  sessionPrompt: QuintSessionPromptState
})

const QuintActionEvent = Schema.Struct({
  cartId: Schema.String,
  kind: Schema.String,
  op: Schema.String,
  outcome: Schema.String,
  preStatus: unitVariant(QuintCartStatus),
  reason: Schema.String,
  simulateConflict: Schema.Boolean,
  simulateExpired: Schema.Boolean,
  stepKey: Schema.String,
  validNote: Schema.Boolean
})

const QuintNondetPicks = Schema.Struct({
  cid: itfOption(Schema.String),
  opId: itfOption(Schema.String),
  reason: itfOption(unitVariant(QuintBlockReasonOpt)),
  simConflict: itfOption(Schema.Boolean),
  simExpired: itfOption(Schema.Boolean),
  validNote: itfOption(Schema.Boolean)
})

const WarehouseItfState = Schema.Struct({
  "#meta": Schema.Struct({
    index: Schema.Finite
  }),
  carts: itfMap(Schema.String, QuintCart),
  lastAction: QuintActionEvent,
  nextBatch: ItfBigInt,
  nextSpanId: ItfBigInt,
  operators: itfMap(Schema.String, QuintOperatorState),
  prevNextBatch: ItfBigInt,
  "mbt::actionTaken": Schema.optionalKey(Schema.String),
  "mbt::nondetPicks": Schema.optionalKey(QuintNondetPicks)
})

const WarehouseItfTrace = Schema.Struct({
  "#meta": Schema.Struct({
    format: Schema.Literal("ITF"),
    "format-description": Schema.optionalKey(Schema.String),
    source: Schema.String,
    status: Schema.String,
    description: Schema.optionalKey(Schema.String),
    timestamp: Schema.optionalKey(Schema.Finite)
  }),
  vars: Schema.Array(Schema.String),
  states: Schema.Array(WarehouseItfState)
})
export type WarehouseItfTrace = typeof WarehouseItfTrace.Type

const WarehouseItfTraceJson = JsonString.jsonString(WarehouseItfTrace)

/** Module-hoisted JSON decoder for Quint `warehouse_workflow.qnt` ITF traces. */
export const decodeWarehouseItfTrace = Schema.decodeSync(WarehouseItfTraceJson)

/** Module-hoisted JSON encoder for normalized Quint `warehouse_workflow.qnt` ITF traces. */
export const encodeWarehouseItfTrace = Schema.encodeSync(WarehouseItfTraceJson)

/** Removes wall-clock timestamp/description fields from ITF `#meta` for deterministic diffs. */
export const stripVolatileItfMeta = (trace: WarehouseItfTrace): WarehouseItfTrace => {
  const { description: _desc, timestamp: _ts, ...stableMeta } = trace["#meta"]
  return {
    ...trace,
    "#meta": stableMeta
  }
}

export const parseItfBigInt = (value: ItfBigIntValue): number => Number(value["#bigint"])

export const toCartStatus = (status: QuintCartStatusTag): Warehouse.CartStatus => status

export const toStation = (station: typeof QuintStationOpt.Type): string | null =>
  station === "StationPackB" ? "Packstation B" : null

export const toBlockReason = (reason: typeof QuintBlockReasonOpt.Type): Warehouse.BlockReason | null => {
  switch (reason) {
    case "NoReason":
      return null
    case "ReasonMaintenance":
      return "maintenance"
    case "ReasonDamage":
      return "damage"
    case "ReasonInventory":
      return "inventory"
    case "ReasonOther":
      return "other"
  }
}
